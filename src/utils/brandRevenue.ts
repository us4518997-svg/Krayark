import type { Order } from '../types';

/**
 * Single source of truth for brand revenue / flips / settlement math.
 * Every brand screen (Dashboard, Analytics, Ledger) filters orders through
 * these helpers so all figures reconcile.
 */

export const isBrandOrderCancelled = (o?: Order | null): boolean =>
  !o ||
  ['cancelled', 'refunded'].includes(String(o.status || '').toLowerCase()) ||
  o.refunded === true ||
  String(o.disputeStatus || '') === 'resolved_refunded';

export const isBrandOrderDelivered = (o?: Order | null): boolean =>
  !!o &&
  !!(o.is_delivered ||
    String(o.status || '').toLowerCase() === 'delivered' ||
    o.trackingStatus === 'Delivered');

export const isBrandOrderDisputed = (o?: Order | null): boolean =>
  !!o && String(o.disputeStatus || '') === 'open';

/** Gross revenue for one order (unit price × quantity, VIP credit already excluded upstream). */
export const orderGross = (o?: Order | null): number =>
  !o ? 0 : Number(o.totalAmount ?? o.priceAtPurchase ?? o.priceInr ?? 0) || 0;

/** Flips committed on one order — exact order flips field, never re-multiplied. */
export const orderFlips = (o?: Order | null): number =>
  !o ? 0 : Number(o.bountyAmount ?? o.productBounty ?? 0) || 0;

/** Net revenue for one order = gross − flips. */
export const orderNet = (o: Order): number => Math.max(0, orderGross(o) - orderFlips(o));

/** Filter to the logged-in brand's own orders (via product → brand_id ownership map). */
export function filterBrandOrders(orders: Order[] | null | undefined, brandUserId: string | undefined, productIdToBrandId: Map<string, string>): Order[] {
  if (!brandUserId) return [];
  return (orders || []).filter((o) => o && productIdToBrandId.get(String(o.productId)) === brandUserId);
}

/** Split brand orders into (settled delivered, active undelivered/disputed). */
export function splitBySettlement(brandOrders: Order[] | null | undefined): { settled: Order[]; active: Order[] } {
  const settled: Order[] = [];
  const active: Order[] = [];
  for (const o of brandOrders || []) {
    if (isBrandOrderCancelled(o)) continue;
    if (isBrandOrderDelivered(o)) settled.push(o);
    else active.push(o);
  }
  return { settled, active };
}
