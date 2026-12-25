import { useState, useEffect, useMemo, useRef } from 'react';
import { Filter, Wallet, Lock, TrendingUp, ArrowDownToLine, Loader2 } from 'lucide-react';
import { BrandLayout } from '../components/BrandLayout';
import { useMarket } from '../context/MarketContext';
import { supabase } from '../lib/supabase';
import { orderNet, isBrandOrderDelivered, isBrandOrderCancelled } from '../utils/brandRevenue';
import type { Order, WalletTransaction } from '../types';

type LedgerFilter = 'All' | 'Money In' | 'Money Out' | 'Flips & Refunds';

type WalletLedgerRow = {
  id: string;
  user_id: string;
  order_id: string | null;
  type: string;
  amount: number;
  balance_after: number;
  description: string | null;
  created_at: string;
};

// The legacy wallet_ledger.type check constraint predates brand settlement
// entries. We write the canonical type first; if the DB rejects it we fall
// back to the closest allowed legacy type and tag the description so rows
// are still recognisable on read.
const RELEASE_TAG = '[BRAND_SETTLEMENT_RELEASE]';
const PAYOUT_TAG = '[BRAND_PAYOUT]';

const isPayoutRow = (r: WalletLedgerRow): boolean =>
  r.type === 'BRAND_PAYOUT' || (r.description ?? '').startsWith(PAYOUT_TAG);
const isReleaseRow = (r: WalletLedgerRow): boolean =>
  r.type === 'BRAND_SETTLEMENT_RELEASE' || (r.description ?? '').startsWith(RELEASE_TAG);

// Display-time copy scrub: legacy ledger descriptions may contain the word
// "bounty" — the UI always shows "Flips" (DB rows are never modified).
function flipsCopy(text: string): string {
  return String(text ?? '').replace(/Bounty/g, 'Flips').replace(/bounty/g, 'Flips');
}

// Brand ledger derived live from this brand's own orders (loaded in
// MarketContext with brand_id filter) — no separate transactions table needed.
function deriveBrandLedger(orders: Order[]): WalletTransaction[] {
  const txs: WalletTransaction[] = [];
  let running = 0;
  const ordered = [...orders].sort((a, b) => a.timestamp - b.timestamp);
  for (const o of ordered) {
    const isCancelled = o.status === 'cancelled' || o.status === 'refunded' || o.refunded;
    if (isCancelled) continue;

    // Money In: net cash paid by the buyer lands in settlement.
    const qty = Math.max(1, o.quantity ?? 1);
    const gross = o.totalAmount ?? o.priceAtPurchase ?? o.priceInr;
    const creditApplied = o.brandCreditApplied ?? 0;
    const netCashIn = Math.max(0, gross - creditApplied);
    if (netCashIn > 0) {
      running += netCashIn;
      txs.push({
        id: `in-${o.id}`,
        type: 'SANDBOX_PAYMENT',
        amount: netCashIn,
        description: `Order payment received for ${o.productTitle}${qty > 1 ? ` (${qty} units)` : ''}`,
        timestamp: o.timestamp,
        orderId: o.id,
        wallet: 'brand',
        direction: 'credit',
        category: 'credit',
        runningBalance: running,
      });
    }

    // Money Out: flips escrowed against this order.
    const flips = o.bountyAmount ?? o.productBounty ?? 0;
    if (flips > 0) {
      running -= flips;
      txs.push({
        id: `flips-${o.id}`,
        type: 'BOUNTY_ESCROW_DEDUCTION',
        amount: flips,
        description: `Flips funded for ${o.productTitle}`,
        timestamp: o.timestamp + 1,
        orderId: o.id,
        wallet: 'brand',
        direction: 'debit',
        category: 'debit',
        runningBalance: running,
      });
    }

    // Money In (settlement): escrow released to the brand on delivery.
    const delivered = o.deliveredAt || o.status === 'delivered' || o.is_delivered || o.trackingStatus === 'Delivered';
    const payout = o.brandNetPayout ?? Math.max(0, o.priceInr - flips - (o.platformFee ?? 0));
    if (delivered && (o.escrowStatus === 'released' || o.brandPayoutReleased) && payout > 0) {
      running += payout;
      txs.push({
        id: `payout-${o.id}`,
        type: 'ESCROW_RELEASE',
        amount: payout,
        description: `Escrow released to brand for ${o.productTitle}`,
        timestamp: o.deliveredAt ?? o.timestamp + 2,
        orderId: o.id,
        wallet: 'brand',
        direction: 'credit',
        category: 'credit',
        runningBalance: running,
      });
    }
  }
  return txs.reverse();
}

export function BrandWallet() {
  const { orders, authUser, products, pushToast } = useMarket();
  const [filter, setFilter] = useState<LedgerFilter>('All');
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [withdrawing, setWithdrawing] = useState(false);
  const [persistedRows, setPersistedRows] = useState<WalletLedgerRow[]>([]);
  const [persistedLoaded, setPersistedLoaded] = useState(false);
  const inFlightRef = useRef<Set<string>>(new Set());
  const lastSyncRef = useRef('');

  // Only this brand's orders (same ownership rule as BrandOrders: brand_id).
  const ownProductIds = useMemo(
    () => new Set(products.filter((p) => p.brandId === authUser?.id).map((p) => String(p.id))),
    [products, authUser?.id],
  );
  const brandOrders = useMemo(
    () =>
      orders.filter(
        (o) =>
          (authUser?.id && o.brandName && products.find((p) => String(p.id) === String(o.productId))?.brandId === authUser.id) ||
          ownProductIds.has(String(o.productId)),
      ),
    [orders, products, authUser?.id, ownProductIds],
  );

  const orderFlips = (o: Order): number => o.bountyAmount ?? o.productBounty ?? 0;
  const orderPayout = (o: Order): number => {
    const flips = orderFlips(o);
    return o.brandNetPayout ?? Math.max(0, o.priceInr - flips - (o.platformFee ?? 0));
  };
  const isDeliveredOrder = (o: Order): boolean => isBrandOrderDelivered(o);

  // Locked in escrow: shared value with Brand Home's "Pending Escrow Balance".
  // Net revenue (gross − flips) across active, undelivered, non-refunded
  // brand orders still holding funds.
  const lockedEscrow = useMemo(() => {
    let sum = 0;
    for (const o of brandOrders) {
      if (isBrandOrderCancelled(o)) continue;
      const released = o.escrowStatus === 'released' || !!o.brandPayoutReleased;
      if (isDeliveredOrder(o) && released) continue;
      sum += orderNet(o);
    }
    return Math.round(sum);
  }, [brandOrders]);

  // Load persisted ledger rows (releases + withdrawals) for this brand.
  const refreshPersisted = async () => {
    if (!authUser?.id) return;
    const { data, error } = await supabase
      .from('wallet_ledger')
      .select('id,user_id,order_id,type,amount,balance_after,description,created_at')
      .eq('user_id', authUser.id)
      .order('created_at', { ascending: true });
    if (error) {
      pushToast('error', `Could not load saved wallet entries: ${error.message}`);
      setPersistedRows([]);
    } else {
      setPersistedRows((data ?? []) as WalletLedgerRow[]);
    }
    setPersistedLoaded(true);
  };

  useEffect(() => {
    setPersistedLoaded(false);
    void refreshPersisted();
  }, [authUser?.id]);

  // Dedupe persisted rows by order_id + type (withdrawals have no order_id
  // and are always kept).
  const dedupedPersisted = useMemo(() => {
    const seen = new Set<string>();
    return persistedRows.filter((r) => {
      if (!r.order_id) return true;
      const key = `${r.order_id}_${r.type}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [persistedRows]);

  const persistedReleaseOrderIds = useMemo(
    () =>
      new Set(
        dedupedPersisted
          .filter((r) => isReleaseRow(r) && r.order_id)
          .map((r) => String(r.order_id)),
      ),
    [dedupedPersisted],
  );

  // Merge order-derived entries with persisted ledger rows: a persisted
  // BRAND_SETTLEMENT_RELEASE row replaces its order-derived duplicate, and
  // persisted withdrawals survive every refresh. Final list is deduped
  // strictly by order_id + type so repeated backfills never inflate counts.
  const transactions = useMemo(() => {
    const derived = deriveBrandLedger(brandOrders).filter(
      (tx) => !(tx.id.startsWith('payout-') && persistedReleaseOrderIds.has(String(tx.orderId ?? ''))),
    );
    const persisted: WalletTransaction[] = dedupedPersisted.map((r) => ({
      id: `db-${r.id}`,
      type: isPayoutRow(r) ? 'WITHDRAWAL' : 'ESCROW_RELEASE',
      amount: Math.abs(Number(r.amount) || 0),
      description: flipsCopy((r.description ?? '').replace(/^(\[BRAND_SETTLEMENT_RELEASE\]|\[BRAND_PAYOUT\])\s*/, '')),
      timestamp: new Date(r.created_at).getTime() || Date.now(),
      orderId: r.order_id ?? undefined,
      wallet: 'brand',
      direction: isPayoutRow(r) ? 'debit' : 'credit',
      category: isPayoutRow(r) ? 'debit' : 'credit',
    }));
    const merged = [...derived, ...persisted].sort((a, b) => a.timestamp - b.timestamp);
    const seen = new Set<string>();
    const deduped = merged.filter((tx) => {
      if (!tx.orderId) return true;
      const key = `${tx.orderId}_${tx.type}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    let running = 0;
    const withBalances = deduped.map((tx) => {
      running += tx.direction === 'debit' || tx.category === 'debit' ? -tx.amount : tx.amount;
      return { ...tx, runningBalance: running };
    });
    return withBalances.reverse();
  }, [brandOrders, dedupedPersisted, persistedReleaseOrderIds]);

  // Available settlement: net revenue of delivered/settled brand orders
  // (orderGross − flips via the shared helper) minus persisted BRAND_PAYOUT
  // withdrawals. Together: AVAILABLE + LOCKED + PAYOUTS = Brand Home NET REVENUE.
  const availableSettlement = useMemo(() => {
    let settledNet = 0;
    for (const o of brandOrders) {
      if (isBrandOrderCancelled(o)) continue;
      if (!isDeliveredOrder(o)) continue;
      const released = o.escrowStatus === 'released' || !!o.brandPayoutReleased;
      if (!released) continue;
      settledNet += orderNet(o);
    }
    const payouts = dedupedPersisted
      .filter(isPayoutRow)
      .reduce((sum, r) => sum + Math.abs(Number(r.amount) || 0), 0);
    return Math.max(0, Math.round(settledNet - payouts));
  }, [brandOrders, dedupedPersisted]);

  // Sync computed balances to this brand's profiles row.
  const syncProfiles = async (walletBalance: number, escrowBalance: number) => {
    if (!authUser?.id) return;
    const { error } = await supabase
      .from('profiles')
      .update({ wallet_balance: walletBalance, escrow_balance: escrowBalance })
      .eq('id', authUser.id);
    if (error) {
      pushToast('error', `Could not save wallet balances: ${error.message}`);
    }
  };

  // Persist balances whenever the computed figures change (delivery
  // confirmations and withdrawals both shift these values).
  useEffect(() => {
    if (!authUser?.id) return;
    const sig = `${availableSettlement}:${lockedEscrow}`;
    if (lastSyncRef.current === sig) return;
    lastSyncRef.current = sig;
    void syncProfiles(availableSettlement, lockedEscrow);
  }, [availableSettlement, lockedEscrow, authUser?.id]);

  // Backfill: any delivered-and-released order without a persisted settlement
  // release row gets one, so earnings survive refreshes as real ledger rows.
  useEffect(() => {
    if (!persistedLoaded || !authUser?.id) return;
    const targets = brandOrders.filter((o) => {
      if (!isDeliveredOrder(o)) return false;
      const released = o.escrowStatus === 'released' || !!o.brandPayoutReleased;
      if (!released) return false;
      if (persistedReleaseOrderIds.has(String(o.id))) return false;
      if (inFlightRef.current.has(String(o.id))) return false;
      return orderPayout(o) > 0;
    });
    if (targets.length === 0) return;
    targets.forEach((o) => inFlightRef.current.add(String(o.id)));
    void (async () => {
      let failed = false;
      let lastError = '';
      for (const o of targets) {
        const amount = Math.round(orderPayout(o));
        let { error } = await supabase.from('wallet_ledger').insert({
          user_id: authUser.id,
          order_id: o.id,
          type: 'BRAND_SETTLEMENT_RELEASE',
          amount,
          balance_after: availableSettlement,
          description: `Escrow released for ${o.productTitle}`,
        });
        if (error && error.code === '23514') {
          ({ error } = await supabase.from('wallet_ledger').insert({
            user_id: authUser.id,
            order_id: o.id,
            type: 'BASE_BOUNTY_RELEASE',
            amount,
            balance_after: availableSettlement,
            description: `${RELEASE_TAG} Escrow released for ${o.productTitle}`,
          }));
        }
        if (error) {
          failed = true;
          lastError = error.message;
          break;
        }
      }
      if (failed) {
        pushToast('error', `Some settlement releases could not be saved: ${lastError}`);
      } else {
        pushToast('success', 'Settlement releases recorded for delivered orders.');
      }
      await refreshPersisted();
    })();
  }, [brandOrders, persistedLoaded, persistedReleaseOrderIds, availableSettlement, authUser?.id]);

  const handleWithdraw = async () => {
    const amt = Math.round(Number(withdrawAmount));
    if (!authUser?.id || !amt || amt <= 0) return;
    if (amt > availableSettlement) {
      pushToast('error', 'Withdrawal amount exceeds your available settlement.');
      return;
    }
    setWithdrawing(true);
    const balanceAfter = availableSettlement - amt;
    let { error } = await supabase.from('wallet_ledger').insert({
      user_id: authUser.id,
      order_id: null,
      type: 'BRAND_PAYOUT',
      amount: -amt,
      balance_after: balanceAfter,
      description: `Settlement withdrawal — ₹${amt.toLocaleString('en-IN')} paid out`,
    });
    if (error && error.code === '23514') {
      ({ error } = await supabase.from('wallet_ledger').insert({
        user_id: authUser.id,
        order_id: null,
        type: 'WALLET_DEPOSIT',
        amount: -amt,
        balance_after: balanceAfter,
        description: `${PAYOUT_TAG} Settlement withdrawal — ₹${amt.toLocaleString('en-IN')} paid out`,
      }));
    }
    if (error) {
      pushToast('error', `Withdrawal failed: ${error.message}`);
      setWithdrawing(false);
      return;
    }
    const { error: profileError } = await supabase
      .from('profiles')
      .update({ wallet_balance: balanceAfter, escrow_balance: lockedEscrow })
      .eq('id', authUser.id);
    if (profileError) {
      pushToast('error', `Payout recorded but balance save failed: ${profileError.message}`);
    } else {
      pushToast('success', `₹${amt.toLocaleString('en-IN')} settlement withdrawal recorded.`);
    }
    setWithdrawAmount('');
    lastSyncRef.current = `${balanceAfter}:${lockedEscrow}`;
    await refreshPersisted();
    setWithdrawing(false);
  };

  const filteredTransactions = transactions.filter((tx) => {
    if (filter === 'All') return true;
    if (filter === 'Money In') return isCredit(tx);
    if (filter === 'Money Out') return isDebit(tx);
    return ['PRODUCT_BOUNTY_CASHBACK', 'IMAGE_REVIEW_BOUNTY', 'bounty_release', 'image_review_bounty', 'REFUND', 'FAILED_DELIVERY_REFUND', 'admin_refund', 'UNCLAIMED_BOUNTY_RETURN', 'IMAGE_REVIEW_BOUNTY_EXPIRED', 'BOUNTY_ESCROW_DEDUCTION'].includes(tx.type);
  });

  return (
    <BrandLayout>
      <div className="mb-8">
        <h1 className="text-3xl font-bold tracking-tighter text-white">Financial Ledger</h1>
        <p className="mt-1.5 text-sm text-platinum">Review every settlement, escrow release, and returned Flips in one place.</p>
      </div>
      <div className="mb-4 grid gap-4 sm:grid-cols-3">
        <SummaryCard icon={<Wallet size={16} />} label="Available Settlement" value={`₹${availableSettlement.toLocaleString('en-IN')}`} accent="text-[#00E676]" />
        <SummaryCard
          icon={<Lock size={16} />}
          label="Locked in Escrow"
          value={`₹${lockedEscrow.toLocaleString('en-IN')}`}
          accent="text-amber-400"
          sub="Releases automatically once the buyer confirms delivery."
        />
        <SummaryCard icon={<TrendingUp size={16} />} label="Ledger Entries" value={transactions.length.toLocaleString('en-IN')} accent="text-white" />
      </div>

      {/* Settlement withdrawal */}
      <div className="mb-8 rounded-2xl border border-[#1F1F24] bg-[#111114] p-5">
        <div className="mb-3 flex items-center gap-2">
          <ArrowDownToLine size={15} className="text-[#00E676]" />
          <h2 className="text-xs font-semibold uppercase tracking-[0.15em] text-white">Withdraw Settlement</h2>
        </div>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <input
            type="number"
            min={1}
            max={availableSettlement}
            value={withdrawAmount}
            onChange={(e) => setWithdrawAmount(e.target.value)}
            placeholder={`Max ₹${availableSettlement.toLocaleString('en-IN')}`}
            disabled={availableSettlement <= 0}
            className="w-full rounded-xl border border-[#1F1F24] bg-[#060608] px-4 py-2.5 text-sm text-white placeholder:text-platinum/50 outline-none focus:border-[#00E676] disabled:opacity-50 sm:max-w-xs"
          />
          <button
            type="button"
            onClick={() => void handleWithdraw()}
            disabled={withdrawing || availableSettlement <= 0 || !Number(withdrawAmount)}
            className="inline-flex shrink-0 items-center justify-center gap-2 rounded-xl bg-[#00E676] px-5 py-2.5 text-sm font-semibold text-[#060608] transition-all hover:bg-[#00C853] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {withdrawing ? <Loader2 size={15} className="animate-spin" /> : <ArrowDownToLine size={15} />}
            {withdrawing ? 'Recording…' : 'Record Payout'}
          </button>
        </div>
        <p className="mt-2 text-[10px] text-platinum/60">
          Withdrawals are recorded in your ledger and reduce your available settlement permanently.
        </p>
      </div>

      <TransactionLedger transactions={filteredTransactions} filter={filter} onFilterChange={setFilter} />
    </BrandLayout>
  );
}

function SummaryCard({ icon, label, value, accent, sub }: { icon: React.ReactNode; label: string; value: string; accent: string; sub?: string }) {
  return (
    <div className="rounded-2xl border border-[#1F1F24] bg-[#111114] p-6">
      <div className="flex items-center gap-2 text-platinum">{icon}<span className="text-xs font-medium uppercase tracking-[0.15em]">{label}</span></div>
      <p className={`mt-4 text-3xl font-bold tracking-tight ${accent}`}>{value}</p>
      {sub && <p className="text-xs text-slate-400 mt-1">{sub}</p>}
    </div>
  );
}

function TransactionLedger({ transactions, filter, onFilterChange }: { transactions: WalletTransaction[]; filter: LedgerFilter; onFilterChange: (filter: LedgerFilter) => void }) {
  const filters: LedgerFilter[] = ['All', 'Money In', 'Money Out', 'Flips & Refunds'];
  return (
    <section>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Filter size={15} className="text-[#00E676]" />
          <h2 className="text-sm font-semibold uppercase tracking-[0.15em] text-white">Transaction Audit Ledger</h2>
        </div>
        <div className="flex flex-wrap gap-2">
          {filters.map((item) => (
            <button
              key={item}
              onClick={() => onFilterChange(item)}
              className={`rounded-full border px-3 py-1.5 text-[11px] font-semibold transition-colors ${filter === item ? 'border-[#00E676]/40 bg-[#00E676]/10 text-[#00E676]' : 'border-[#1F1F24] bg-[#111114] text-platinum hover:text-white'}`}
            >
              {item === 'Money In' && '🟢 '}
              {item === 'Money Out' && '🔴 '}
              {item === 'Flips & Refunds' && '🛡️ '}
              {item}
            </button>
          ))}
        </div>
      </div>
      <div className="overflow-hidden rounded-2xl border border-[#1F1F24] bg-[#111114]">
        {transactions.length === 0 ? (
          <p className="p-6 text-sm text-platinum">No transactions match this filter.</p>
        ) : (
          <div className="overflow-x-auto scrollbar-thin">
            <table className="w-full min-w-[760px] text-left">
              <thead>
                <tr className="border-b border-[#1F1F24] bg-[#060608]/60">
                  <th className="px-5 py-3 text-[10px] uppercase tracking-[0.15em] text-platinum">Timestamp &amp; Date</th>
                  <th className="px-5 py-3 text-[10px] uppercase tracking-[0.15em] text-platinum">Transaction Tag</th>
                  <th className="px-5 py-3 text-[10px] uppercase tracking-[0.15em] text-platinum">Order Reference</th>
                  <th className="px-5 py-3 text-right text-[10px] uppercase tracking-[0.15em] text-platinum">Amount</th>
                  <th className="px-5 py-3 text-right text-[10px] uppercase tracking-[0.15em] text-platinum">Running Balance</th>
                </tr>
              </thead>
              <tbody>
                {transactions.map((tx) => {
                  const credit = isCredit(tx);
                  return (
                    <tr key={tx.id} className="border-b border-[#1F1F24] last:border-0 hover:bg-[#060608]/40">
                      <td className="px-5 py-3 text-xs text-platinum">{new Date(tx.timestamp).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</td>
                      <td className="px-5 py-3">
                        <span className="inline-flex items-center gap-1.5 rounded-md border border-[#1F1F24] bg-[#060608] px-2 py-1 font-mono text-[10px] text-sky-300">
                          {credit ? '🟢' : '🔴'} [{getLedgerTag(tx)}]
                        </span>
                        {tx.description && (
                          <span className="mt-1 block max-w-[240px] text-[9px] leading-snug text-platinum/60">
                            {flipsCopy(tx.description)}
                          </span>
                        )}
                      </td>
                      <td className="px-5 py-3 font-mono text-[11px] text-platinum">{tx.orderId ? `#${tx.orderId.slice(-6).toUpperCase()}` : '—'}</td>
                      <td className={`px-5 py-3 text-right font-mono text-xs font-bold ${credit ? 'text-emerald-400' : 'text-red-400'}`}>
                        {credit ? '↙️ +' : '↗️ -'}₹{tx.amount.toLocaleString('en-IN')}
                      </td>
                      <td className="px-5 py-3 text-right font-mono text-xs text-white">{tx.runningBalance === undefined ? '—' : `₹${tx.runningBalance.toLocaleString('en-IN')}`}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}

function getLedgerTag(tx: WalletTransaction): string {
  if (tx.type === 'ORDER_PAYMENT' || tx.type === 'SANDBOX_PAYMENT') return 'ORDER_PAYMENT';
  if (tx.type === 'WITHDRAWAL') return 'WITHDRAWAL';
  if (tx.type === 'PLATFORM_FEE_DEDUCTION') return 'PLATFORM_FEE';
  if (tx.type === 'BOUNTY_ESCROW_DEDUCTION') return 'BOUNTY_ESCROW';
  if (tx.type === 'PRODUCT_BOUNTY_CASHBACK' || tx.type === 'bounty_release') return 'PRODUCT_BOUNTY';
  if (tx.type === 'IMAGE_REVIEW_BOUNTY' || tx.type === 'image_review_bounty') return 'IMAGE_BOUNTY';
  if (tx.type === 'ESCROW_RELEASE' || tx.type === 'admin_release' || tx.type === 'brand_payout') return 'ESCROW_RELEASE';
  if (tx.type === 'FAILED_DELIVERY_REFUND') return 'FAILED_DELIVERY_REFUND';
  if (tx.type === 'UNCLAIMED_BOUNTY_RETURN' || tx.type === 'IMAGE_REVIEW_BOUNTY_EXPIRED') return 'UNCLAIMED_BOUNTY_RETURN';
  return 'REFUND';
}

function isCredit(tx: WalletTransaction): boolean {
  if (tx.direction === 'credit' || tx.category === 'credit') return true;
  if (tx.direction === 'debit' || tx.category === 'debit') return false;
  return !['cashout', 'platform_fee', 'brand_payout', 'ESCROW_RELEASE', 'ORDER_PAYMENT', 'WITHDRAWAL', 'PLATFORM_FEE_DEDUCTION', 'BOUNTY_ESCROW_DEDUCTION'].includes(tx.type);
}

function isDebit(tx: WalletTransaction): boolean {
  return !isCredit(tx);
}
