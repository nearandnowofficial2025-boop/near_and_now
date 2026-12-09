/**
 * customer_orders.refunded_amount is each order's refund ledger (B21, 2026-12-10).
 *
 * Every refund path used to read it, move the money, then write "what I read
 * plus what I refunded" back. Two refunds at the same moment both read the
 * same value, so:
 *  - for a wallet-paid order both credited the wallet (a wallet credit has no
 *    gateway cap, unlike Razorpay, which refuses a refund past what a payment
 *    captured);
 *  - either way the later write wiped out the earlier refund, so the order
 *    showed less refunded than it was, and a later full refund asked Razorpay
 *    for too much and was refused outright.
 *
 * These helpers compare-and-swap on the value last read: of two changes at
 * once, one wins and the other sees the new value.
 */
import { supabaseAdmin } from '../config/database.js';

/** The ledger fields of a customer_orders row, as read. */
export type RefundLedgerRow = {
  refunded_amount?: unknown;
  total_amount?: unknown;
  payment_status?: unknown;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

export function refundStatusFor(refunded: number, total: number): 'refunded' | 'partially_refunded' {
  return refunded >= total - 0.01 ? 'refunded' : 'partially_refunded';
}

/** refunded_amount exactly as stored, for the compare-and-swap filter (the column is NOT NULL, default 0). */
const storedRefunded = (row: RefundLedgerRow) => (row.refunded_amount ?? 0) as number | string;

async function swap(orderId: string, from: RefundLedgerRow, update: Record<string, unknown>): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from('customer_orders')
    .update(update)
    .eq('id', orderId)
    .eq('refunded_amount', storedRefunded(from))
    .select('id');
  if (error) throw error;
  return Array.isArray(data) && data.length > 0;
}

/**
 * Books `amount` BEFORE a wallet credit, only if refunded_amount is still what
 * `known` says. False means another refund changed the order first: credit
 * nothing. If the credit then fails, undo with releaseRefundClaim.
 * `setStatus`: also set payment_status (not for a cash order, where only
 * online add-ons were paid).
 */
export async function claimRefund(orderId: string, known: RefundLedgerRow, amount: number, setStatus: boolean): Promise<boolean> {
  const next = round2((Number(known.refunded_amount) || 0) + amount);
  const update: Record<string, unknown> = { refunded_amount: next };
  if (setStatus) update.payment_status = refundStatusFor(next, Number(known.total_amount) || 0);
  return swap(orderId, known, update);
}

/** Undoes claimRefund after a failed credit, unless something else has changed the order since. */
export async function releaseRefundClaim(orderId: string, known: RefundLedgerRow, amount: number, restoreStatus: boolean): Promise<void> {
  const claimed = { refunded_amount: round2((Number(known.refunded_amount) || 0) + amount) };
  const update: Record<string, unknown> = { refunded_amount: storedRefunded(known) };
  if (restoreStatus && known.payment_status != null) update.payment_status = known.payment_status;
  try {
    if (await swap(orderId, claimed, update)) return;
    console.error('CRITICAL: a wallet refund failed and its booking could not be undone (the order changed meanwhile); refunded_amount now overstates what went back', { orderId, amount });
  } catch (error) {
    console.error('CRITICAL: a wallet refund failed and its booking could not be undone; refunded_amount now overstates what went back', error, { orderId, amount });
  }
}

/**
 * Adds an amount already refunded (through Razorpay) to refunded_amount, and
 * sets payment_status when `setStatus`. Starts from `known` if given, and
 * re-reads and retries (3 tries) when someone else changed the order first.
 * `capAtTotal`: never book more than the order total. Returns the new total,
 * or null if it could not be booked (the caller logs or throws).
 */
export async function addToRefunded(
  orderId: string,
  amount: number,
  opts: { known?: RefundLedgerRow; setStatus: boolean; capAtTotal?: boolean }
): Promise<number | null> {
  let row: RefundLedgerRow | null = opts.known ?? null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!row) {
      const { data, error } = await supabaseAdmin
        .from('customer_orders')
        .select('refunded_amount, total_amount')
        .eq('id', orderId)
        .maybeSingle();
      if (error) {
        console.error('addToRefunded: could not read the order', error, { orderId });
        return null;
      }
      if (!data) return null;
      row = data as RefundLedgerRow;
    }
    const total = Number(row.total_amount) || 0;
    let next = round2((Number(row.refunded_amount) || 0) + amount);
    if (opts.capAtTotal) next = Math.min(next, total);
    const update: Record<string, unknown> = { refunded_amount: next };
    if (opts.setStatus) update.payment_status = refundStatusFor(next, total);
    try {
      if (await swap(orderId, row, update)) return next;
    } catch (error) {
      console.error('addToRefunded: could not write the order', error, { orderId });
      return null;
    }
    row = null; // changed by someone else: read it again
  }
  return null;
}
