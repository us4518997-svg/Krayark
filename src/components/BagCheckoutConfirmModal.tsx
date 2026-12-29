import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { motion } from 'framer-motion';
import { Lock, ShieldCheck, MapPin, Package, Loader2, AlertTriangle, Pencil } from 'lucide-react';
import { Modal } from './Modal';
import { AddressGuardModal } from './AddressGuardModal';
import { useMarket } from '../context/MarketContext';
import { calculateNetCashBounty } from '../utils/netCashBounty';
import type { BagItem } from '../types';
import { supabase } from '../lib/supabase';
import { getVariantStock } from '../utils/variantStock';
import {
  createRazorpayOrder,
  verifyRazorpayPayment,
  openLiveRazorpayCheckout,
  type CreateRazorpayOrderResponse,
} from '../lib/razorpay';


type CheckoutOutcome = 'succeeded' | 'partial' | null;

export function BagCheckoutConfirmModal({
  open,
  onClose,
  items,
  lineBounties,
  totalRetail,
  appliedBrandCredits,
}: {
  open: boolean;
  onClose: () => void;
  items: BagItem[];
  lineBounties: Array<{ productId: string; bounty: number }>;
  totalRetail: number;
  appliedBrandCredits: Record<string, number>;
}) {
    const {
      addresses,
      checkoutBag,
      refreshAllMarketData,
      pushToast,
      products,
      syndicateWaves,
      clearBag,
      refetchProducts,
      refreshSyndicateWaves,
    } = useMarket();
    const navigate = useNavigate();
    const [processing, setProcessing] = useState(false);
    const [outcome, setOutcome] = useState<CheckoutOutcome>(null);
    const [addressEditorOpen, setAddressEditorOpen] = useState(false);
    const [selectedAddressId, setSelectedAddressId] = useState<string | null>(null);
    const [mockCheckoutState, setMockCheckoutState] = useState<{
      anchorOrderId: string;
      rzpOrder: CreateRazorpayOrderResponse;
    } | null>(null);
    const [verifyingMock, setVerifyingMock] = useState(false);


  const savedAddresses = addresses;
  const selectedAddress = useMemo(
    () =>
      savedAddresses.find((a) => a.id === selectedAddressId) ??
      savedAddresses.find((a) => a.isDefault) ??
      savedAddresses[0] ??
      null,
    [savedAddresses, selectedAddressId],
  );

  const lineBountyMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const entry of lineBounties) map.set(entry.productId, entry.bounty);
    return map;
  }, [lineBounties]);

  const itemCount = items.reduce((sum, i) => sum + (Math.max(1, Number(i.quantity) || 1)), 0);

  // Per-item proportional bounty when Brand Credit is applied: each item's
  // cashback scales with the net cash actually paid for that item's brand.
  const itemBreakdowns = useMemo(
    () =>
      items.map((item) => {
        const lineBounty = lineBountyMap.get(item.productId) ?? item.autoBounty;
        const qty = Math.max(1, Number(item.quantity) || 1);
        const gross = item.priceInr * qty;
        const credit = Math.min(appliedBrandCredits[item.brandName] ?? 0, gross);
        return {
          item,
          breakdown: calculateNetCashBounty(gross, credit, lineBounty * qty),
        };
      }),
    [items, lineBountyMap, appliedBrandCredits],
  );
  const totals = itemBreakdowns.reduce(
    (acc, { breakdown }) => ({
      gross: acc.gross + breakdown.grossSubtotal,
      credit: acc.credit + breakdown.brandCreditUsed,
      netCash: acc.netCash + breakdown.netCashPaid,
      bounty: acc.bounty + breakdown.effectiveBounty,
    }),
    { gross: 0, credit: 0, netCash: 0, bounty: 0 },
  );
  const totalStoreCreditEquivalent = Math.round(totals.bounty * 1.25);

    const completeBagUi = async () => {
    clearBag();
    setMockCheckoutState(null);
    setVerifyingMock(false);
    setProcessing(false);
    setOutcome('succeeded');
    pushToast('success', 'Payment verified! Orders placed and flips locked in escrow.');
    void refetchProducts();
    void refreshSyndicateWaves();
    await refreshAllMarketData();
    navigate('/consumer/orders');
    window.scrollTo({ top: 0, behavior: 'auto' });
    setTimeout(() => {
      setOutcome(null);
      onClose();
    }, 1400);
  };

  const cancelPendingBag = async (anchorOrderId: string) => {
    await supabase.rpc('cancel_pending_payment_order', { p_order_id: anchorOrderId });
    void refetchProducts();
  };

  const handleConfirmMockPayment = async () => {
    if (!mockCheckoutState?.rzpOrder.mock_checkout || verifyingMock) return;
    setVerifyingMock(true);
    try {
      await verifyRazorpayPayment(supabase, {
        razorpay_order_id: mockCheckoutState.rzpOrder.razorpay_order_id,
        razorpay_payment_id: mockCheckoutState.rzpOrder.mock_checkout.razorpay_payment_id,
        razorpay_signature: mockCheckoutState.rzpOrder.mock_checkout.razorpay_signature,
      });
      await completeBagUi();
    } catch (err) {
      setVerifyingMock(false);
      pushToast('error', err instanceof Error ? err.message : 'Payment verification failed.');
    }
  };

  const handleCancelMockPayment = () => {
    const anchorId = mockCheckoutState?.anchorOrderId;
    setMockCheckoutState(null);
    setVerifyingMock(false);
    setProcessing(false);
    if (anchorId) {
      void cancelPendingBag(anchorId);
    }
    pushToast('error', 'Payment cancelled. Your items are still in your bag.');
  };

  const handleConfirm = async () => {
    if (processing || !selectedAddress || items.length === 0) return;
    setProcessing(true);

    // Zero-cash bag (100% covered by Brand Credit) uses legacy checkoutBag directly
    if (totals.netCash <= 0) {
      try {
        const result = await checkoutBag(selectedAddress.id, appliedBrandCredits);
        if (result.failedItems.length === 0) {
          setOutcome('succeeded');
          await refreshAllMarketData();
          pushToast('success', 'Checkout complete! Orders placed and flips locked in escrow.');
          navigate('/consumer/orders');
          window.scrollTo({ top: 0, behavior: 'auto' });
          setTimeout(() => {
            setOutcome(null);
            onClose();
          }, 1400);
        } else {
          setOutcome('partial');
          const first = result.failedItems[0];
          pushToast('error', first?.error ?? 'Some items could not be checked out.');
        }
      } catch {
        setOutcome('partial');
        pushToast('error', 'Checkout failed. Your items are still in your bag — please try again.');
      } finally {
        setProcessing(false);
      }
      return;
    }

    let anchorOrderId: string | null = null;
    try {
      const { data: authData, error: authErr } = await supabase.auth.getUser();
      const user = authData?.user;
      if (authErr || !user) {
        setProcessing(false);
        pushToast('error', 'Please sign in to complete payment.');
        return;
      }

      // 1. Validate live variant stock for every item before creating any orders
      const uniqueProductIds = Array.from(new Set(items.map((i) => i.productId)));
      const stockMap = new Map<string, Record<string, unknown>>();
      for (const pid of uniqueProductIds) {
        const { data: prodRow, error: stockErr } = await supabase
          .from('products')
          .select('stock_quantity, variants, variant_combinations')
          .eq('id', pid)
          .maybeSingle();
        if (stockErr || !prodRow) {
          throw new Error('Could not verify live stock. Please try again.');
        }
        stockMap.set(pid, prodRow as Record<string, unknown>);
      }

      for (const item of items) {
        const qty = Math.max(1, Number(item.quantity) || 1);
        const liveRow = stockMap.get(item.productId);
        if (!liveRow || getVariantStock(liveRow, item.size, item.color) < qty) {
          throw new Error(
            `${item.productTitle} (${item.size} · ${item.color}) no longer has enough stock.`,
          );
        }
      }

      // 2. Insert pending_payment rows linked by a shared bag_checkout_id
      const bagCheckoutId = crypto.randomUUID();
      const remainingCredit: Record<string, number> = { ...appliedBrandCredits };

      for (const item of items) {
        const qty = Math.max(1, Number(item.quantity) || 1);
        const unitPrice = item.priceInr;
        const linePrice = unitPrice * qty;
        const availBrandCredit = Math.max(0, Number(remainingCredit[item.brandName] ?? 0));
        const creditApplied = Math.min(availBrandCredit, linePrice);
        remainingCredit[item.brandName] = Math.max(0, availBrandCredit - creditApplied);
        const netPaid = Math.max(0, linePrice - creditApplied);

        const activeWave = syndicateWaves.find(
          (w) =>
            w.status === 'active' &&
            w.productId === item.productId &&
            Date.now() < w.startTime + w.durationMs,
        );
        const product = products.find((p) => p.id === item.productId);
        const lineBounty = lineBountyMap.get(item.productId) ?? item.autoBounty;
        const breakdown = calculateNetCashBounty(linePrice, creditApplied, lineBounty * qty);
        const hasImageBounty = Boolean(
          activeWave?.hasImageBounty && Number(activeWave.imageBountyAmount) > 0,
        );
        const imageReviewBounty = hasImageBounty
          ? Number(activeWave?.imageBountyAmount ?? 0) * qty
          : 0;
        const productBounty = Math.max(0, Math.round(breakdown.effectiveBounty));
        const totalBounty = productBounty + imageReviewBounty;
        const orderId = crypto.randomUUID();

        const { error: insertErr } = await supabase.from('orders').insert({
          id: orderId,
          bag_checkout_id: bagCheckoutId,
          product_id: String(item.productId),
          product_name: item.productTitle,
          product_title: item.productTitle,
          product_image: item.image || null,
          image_url: item.image || null,
          brand_name: item.brandName,
          brand_id: product?.brandId ?? null,
          buyer_id: user.id,
          consumer_id: user.id,
          user_id: user.id,
          consumer_email: user.email ?? null,
          wave_id: activeWave?.id ?? null,
          quantity: qty,
          unit_price: unitPrice,
          price: unitPrice,
          total_price: linePrice,
          total_amount: netPaid,
          net_cash_paid: netPaid,
          store_credit_used: creditApplied,
          token_discount_used: creditApplied,
          product_bounty: productBounty,
          bounty_amount: totalBounty,
          cashback: totalBounty,
          has_image_bounty: hasImageBounty,
          image_review_bounty: imageReviewBounty,
          image_escrow_held: hasImageBounty,
          review_status: hasImageBounty ? 'pending' : 'none',
          status: 'pending_payment',
          order_status: 'pending_payment',
          delivery_status: 'pending_payment',
          tracking_status: 'pending',
          escrow_status: 'pending',
          bounty_status: 'pending',
          payment_status: 'pending',
          payment_method: 'razorpay',
          size: item.size,
          color: item.color,
          selected_size: item.size,
          selected_color: item.color,
          address: selectedAddress as unknown as Record<string, unknown>,
          is_shipped: false,
          is_delivered: false,
          is_disputed: false,
          dispute_status: 'none',
          dispute_resolved: false,
        });

        if (insertErr) {
          throw new Error(`Could not create order for ${item.productTitle}: ${insertErr.message}`);
        }
        if (!anchorOrderId) anchorOrderId = orderId;
      }

      if (!anchorOrderId) {
        throw new Error('No orders were created.');
      }

      // 3. Create one Razorpay order covering the entire bag
      const rzpOrder = await createRazorpayOrder(supabase, {
        order_id: anchorOrderId,
        product_id: String(items[0].productId),
        quantity: Math.max(1, Number(items[0].quantity) || 1),
      });

      // 4. Mock Mode -> open confirmation sheet; Live Mode -> open Razorpay popup
      if (rzpOrder.mock_mode && rzpOrder.mock_checkout) {
        setMockCheckoutState({ anchorOrderId, rzpOrder });
        setProcessing(false);
        return;
      }

      const paymentResult = await openLiveRazorpayCheckout({
        order: rzpOrder,
        buyerEmail: user.email ?? '',
        description: rzpOrder.product_name,
      });

      await verifyRazorpayPayment(supabase, paymentResult);
      await completeBagUi();
    } catch (err) {
      if (anchorOrderId) {
        void cancelPendingBag(anchorOrderId);
      }
      setProcessing(false);
      const msg = err instanceof Error ? err.message : 'Payment failed. Please try again.';
      pushToast(
        'error',
        msg === 'PAYMENT_CANCELLED'
          ? 'Payment cancelled. Your items are still in your bag.'
          : msg,
      );
    }
  };


  const handleAddressSaved = (addressId: string) => {
    setSelectedAddressId(addressId);
    setAddressEditorOpen(false);
  };

  return (
    <>
      <Modal open={open} onClose={processing ? () => {} : onClose} title="Confirm Escrow Checkout" maxWidth="max-w-lg">
        {outcome === 'succeeded' ? (
          <motion.div
            initial={{ opacity: 0, scale: 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
            className="flex flex-col items-center justify-center gap-3 py-8"
          >
            <ShieldCheck size={48} className="text-[#00E676]" />
            <p className="text-lg font-bold text-white">Orders Locked in Escrow!</p>
            <p className="text-sm text-platinum/70">Your flips are safe until delivery.</p>
          </motion.div>
        ) : (
          <div className="space-y-5">
            {/* Header badge */}
            <div className="flex items-center gap-2 rounded-xl border border-[#1F1F24] bg-[#060608] px-3.5 py-2.5">
              <Package size={14} className="text-[#00E676]" />
              <span className="text-xs font-semibold text-white">
                {items.length} item{items.length === 1 ? '' : 's'} · {itemCount} unit{itemCount === 1 ? '' : 's'}
              </span>
            </div>

            {/* Delivery address */}
            {selectedAddress ? (
              <div className="rounded-xl border border-[#1F1F24] bg-[#060608] p-4">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="mb-1 text-[10px] font-medium uppercase tracking-[0.15em] text-platinum/60">
                      Shipping To
                    </p>
                    <p className="text-sm text-white">{selectedAddress.fullName}</p>
                    <p className="text-xs text-platinum">
                      {selectedAddress.houseNo}, {selectedAddress.area}, {selectedAddress.city}, {selectedAddress.state} {selectedAddress.pincode}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setAddressEditorOpen(true)}
                    className="inline-flex items-center gap-1 text-xs font-semibold text-[#00E676] hover:text-white"
                  >
                    <Pencil size={11} />
                    Change
                  </button>
                </div>
              </div>
            ) : (
              <div className="rounded-xl border border-amber-400/20 bg-amber-400/5 p-4">
                <p className="flex items-center gap-1.5 text-xs font-semibold text-amber-400">
                  <AlertTriangle size={13} />
                  A shipping address is required before checkout.
                </p>
                <button
                  type="button"
                  onClick={() => setAddressEditorOpen(true)}
                  className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-amber-400/40 px-3 py-2 text-xs font-semibold text-amber-400 transition-colors hover:bg-amber-400/10"
                >
                  <MapPin size={13} />
                  Add shipping address
                </button>
              </div>
            )}

            {/* Itemized summary */}
            <div className="space-y-2.5 rounded-xl border border-[#1F1F24] bg-[#060608] p-4">
              <p className="text-[10px] font-semibold uppercase tracking-[0.15em] text-platinum/60">
                Order Summary
              </p>
              {items.map((item) => {
                const qty = Math.max(1, Number(item.quantity) || 1);
                return (
                  <div key={item.id} className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-semibold text-white">{item.productTitle}</p>
                      <p className="text-[10px] text-platinum">{item.brandName}</p>
                      <p className="text-[10px] text-platinum/70">
                        {item.size} · {item.color} · × {qty}
                      </p>
                    </div>
                    <div className="text-right">
                      <p className="text-xs font-bold text-white">
                        ₹{(item.priceInr * qty).toLocaleString('en-IN')}
                      </p>
                      <p className="text-[10px] font-semibold text-[#00E676]">
                        +₹{(itemBreakdowns.find((b) => b.item.id === item.id)?.breakdown.effectiveBounty ?? 0).toLocaleString('en-IN')}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Escrow totals */}
            <div className="space-y-2 rounded-xl border border-[#1F1F24] bg-[#060608] p-4">
              <div className="flex justify-between text-xs">
                <span className="text-platinum">Order Subtotal</span>
                <span className="font-semibold text-white">₹{totals.gross.toLocaleString('en-IN')}</span>
              </div>
              {totals.credit > 0 && (
                <div className="flex justify-between text-xs">
                  <span className="text-amber-300">Brand Credit Applied</span>
                  <span className="font-semibold text-amber-300">-₹{totals.credit.toLocaleString('en-IN')}</span>
                </div>
              )}
              <div className="flex justify-between text-xs">
                <span className="text-platinum">Net Cash Held in Escrow</span>
                <span className="font-bold text-white">₹{totals.netCash.toLocaleString('en-IN')}</span>
              </div>
              <div className="flex justify-between text-xs">
                <span className="text-platinum">Flips Unlocked on Delivery</span>
                <span className="text-right">
                  <span className="block font-semibold text-[#00E676]">₹{totals.bounty.toLocaleString('en-IN')}</span>
                  {totals.bounty > 0 && (
                    <span className="block text-[9px] font-medium text-[#00E676]/80">
                      or ₹{totalStoreCreditEquivalent.toLocaleString('en-IN')} with 1.25x Store Credit
                    </span>
                  )}
                </span>
              </div>
              {totals.credit > 0 && (
                <p className="text-[10px] italic text-platinum/60">
                  Flips are calculated proportionally on net cash paid (excluding Brand Credit).
                </p>
              )}
              <div className="flex justify-between border-t border-[#1F1F24] pt-2 text-xs">
                <span className="text-platinum">Retail Total</span>
                <span className="font-semibold text-white">₹{totalRetail.toLocaleString('en-IN')}</span>
              </div>
              <p className="flex items-start gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-[10px] leading-relaxed text-emerald-400">
                <ShieldCheck size={12} className="mt-0.5 shrink-0" />
                Payment is held safely in escrow until delivery is confirmed. Flips unlock immediately upon delivery.
              </p>
            </div>

            {/* Footer buttons */}
            <div className="flex gap-3">
              <button
                type="button"
                onClick={onClose}
                disabled={processing}
                className="flex-1 rounded-xl border border-[#1F1F24] bg-[#060608] px-4 py-3 text-sm font-semibold text-platinum transition-all duration-300 hover:text-white disabled:cursor-not-allowed disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirm}
                disabled={processing || !selectedAddress}
                className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-[#00E676] px-4 py-3 text-sm font-semibold text-[#060608] transition-all duration-300 hover:bg-[#00C853] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {processing ? (
                  <>
                    <Loader2 size={15} className="animate-spin" />
                    Processing...
                  </>
                ) : (
                  <>
                    <Lock size={15} />
                    {outcome === 'partial' ? 'Retry Checkout' : `Confirm & Lock ₹${totals.netCash.toLocaleString('en-IN')} in Escrow`}
                  </>
                )}
              </button>
            </div>
          </div>
        )}
      </Modal>
      <AddressGuardModal
        open={addressEditorOpen}
        onClose={() => setAddressEditorOpen(false)}
        onComplete={handleAddressSaved}
        initialAddress={selectedAddress}
      />
            {mockCheckoutState && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
          <div className="w-full max-w-sm rounded-2xl border border-emerald-500/30 bg-[#0D1014] p-5 text-white shadow-2xl">
            <div className="mb-3 flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-emerald-400">
                <ShieldCheck size={14} /> Razorpay Checkout
              </span>
              <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-300">
                MOCK MODE
              </span>
            </div>

            <p className="text-sm font-semibold">{mockCheckoutState.rzpOrder.product_name}</p>
            <p className="mt-1 text-2xl font-bold text-emerald-400">
              ₹{mockCheckoutState.rzpOrder.amount_inr.toLocaleString('en-IN')}
            </p>
            <p className="mt-2 break-all font-mono text-[10px] text-white/50">
              Order ID: {mockCheckoutState.rzpOrder.razorpay_order_id}
            </p>

            <p className="mt-3 rounded-lg border border-white/10 bg-white/5 p-2.5 text-[11px] text-white/70">
              Single Razorpay payment covering all {items.length} bag item{items.length === 1 ? '' : 's'}. Confirming verifies HMAC-SHA256 on the server and locks escrow.
            </p>

            <div className="mt-4 flex flex-col gap-2">
              <button
                type="button"
                onClick={handleConfirmMockPayment}
                disabled={verifyingMock}
                className="w-full rounded-xl bg-[#00E676] px-4 py-2.5 text-sm font-semibold text-[#060608] transition hover:bg-[#00C853] disabled:opacity-50"
              >
                {verifyingMock ? 'Verifying Signature...' : 'Complete Mock Payment'}
              </button>
              <button
                type="button"
                onClick={handleCancelMockPayment}
                disabled={verifyingMock}
                className="w-full rounded-xl border border-white/15 px-4 py-2 text-xs font-medium text-white/70 transition hover:bg-white/5"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

    </>
  );
}
