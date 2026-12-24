import { createHash } from 'crypto';
import { supabaseAdmin } from '../config/database.js';

/**
 * One checkout, one order (migration 20261202000000_order_placement_claims).
 *
 * The customer app stops waiting for "Place order" after 30 seconds and asks
 * the customer to try again while the first attempt may still be running, so
 * two attempts for the same cart could both place an order. A claim is taken
 * before placing: the second attempt does not get it, waits for the first to
 * finish and is answered with the first one's order.
 *
 * If the claims table is not there yet (migration not applied) or the
 * database errors, the guard reports 'unavailable' and checkout proceeds as it
 * did before: an order is never refused because the guard is broken.
 *
 * How long a checkout is remembered (migration 20261225000000): 24 hours when
 * the app names it with an Idempotency-Key, 2 minutes when only the cart is
 * known (the same cart again later is a new order).
 */

export type Claim =
  /**
   * `unfinishedSince`: when an earlier attempt at this same checkout started, if it never reported how it ended (its
   * answer was lost, or its request died). It may have placed the order, so look for one before placing another.
   */
  | { state: 'claimed'; unfinishedSince?: string }
  | { state: 'held'; orderId: string | null }
  | { state: 'unavailable' };

/**
 * What makes two attempts "the same checkout": the app's Idempotency-Key when
 * it sends one, otherwise the cart itself (what, how many, how much, how paid).
 */
export function claimKeyFor(body: any, idempotencyHeader: unknown): string {
  const header = typeof idempotencyHeader === 'string' ? idempotencyHeader.trim() : '';
  if (header.length >= 8 && header.length <= 120 && /^[\w.:-]+$/.test(header)) return `key:${header}`;
  const items = (Array.isArray(body?.items) ? body.items : [])
    .map((i: any) => `${i?.master_product_id ?? i?.product_id ?? i?.id ?? i?.name}x${Number(i?.quantity) || 0}`)
    .sort();
  const cart = JSON.stringify({ items, total: Math.round(Number(body?.order_total) || 0), pay: body?.payment_method ?? null });
  return `cart:${createHash('sha256').update(cart).digest('hex').slice(0, 40)}`;
}

export async function claimOrderPlacement(customerId: string, key: string): Promise<Claim> {
  try {
    const { data, error } = await supabaseAdmin.rpc('claim_order_placement', { p_customer_id: customerId, p_claim_key: key });
    if (error) throw error;
    const row = (Array.isArray(data) ? data[0] : data) as {
      out_claimed: boolean;
      out_order_id: string | null;
      /** Missing until migration 20261225000000 is applied. */
      out_unfinished_since?: string | null;
    } | null;
    if (!row) return { state: 'unavailable' };
    if (!row.out_claimed) return { state: 'held', orderId: row.out_order_id ?? null };
    return row.out_unfinished_since ? { state: 'claimed', unfinishedSince: row.out_unfinished_since } : { state: 'claimed' };
  } catch (err) {
    console.warn('[orderPlacementGuard] claim unavailable, placing without it:', err instanceof Error ? err.message : err);
    return { state: 'unavailable' };
  }
}

/**
 * Where another attempt's claim stands: 'placed' with its order, 'pending'
 * while it is still running, or 'gone' when that attempt failed and released
 * the claim (the row was deleted). 'gone' matters: the waiting request used to
 * read it as "still running" and sat out its whole wait before answering 409,
 * when it could have placed the order itself straight away. A read error is
 * reported as 'pending' (keep waiting; never place a second order on a guess).
 */
export async function claimStatus(
  customerId: string,
  key: string
): Promise<{ state: 'placed'; orderId: string } | { state: 'pending' } | { state: 'gone' }> {
  const { data, error } = await supabaseAdmin.from('order_placement_claims').select('order_id').eq('customer_id', customerId).eq('claim_key', key).maybeSingle();
  if (error) return { state: 'pending' };
  if (!data) return { state: 'gone' };
  const orderId = (data as { order_id: string | null }).order_id;
  return orderId ? { state: 'placed', orderId } : { state: 'pending' };
}

/** Records the order this claim produced, so a repeat of the same checkout is answered with it. */
export async function completeOrderPlacement(customerId: string, key: string, orderId: string): Promise<void> {
  const { error } = await supabaseAdmin.from('order_placement_claims').update({ order_id: orderId }).eq('customer_id', customerId).eq('claim_key', key);
  if (error) console.error('[orderPlacementGuard] could not record the order on its claim:', error.message);
}

/** The attempt failed: let the customer try again straight away. */
export async function releaseOrderPlacement(customerId: string, key: string): Promise<void> {
  const { error } = await supabaseAdmin.from('order_placement_claims').delete().eq('customer_id', customerId).eq('claim_key', key).is('order_id', null);
  if (error) console.error('[orderPlacementGuard] could not release the claim:', error.message);
}
