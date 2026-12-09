/**
 * B21 (2026-12-10): refunds book themselves on customer_orders.refunded_amount
 * with a compare-and-swap, so two refunds of one order at the same moment can
 * neither credit a wallet twice nor wipe out each other's booking.
 *
 * The fake order row below behaves like the database: an update guarded on
 * refunded_amount matches only while the stored value is still the one the
 * caller read. Every call takes 1 ms, so two refunds started together both
 * read the order before either writes, as in the real race.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Request } from 'express';
import { supabaseAdmin } from '../config/database.js';
import { databaseService } from './database.service.js';
import { paymentService } from './payment.service.js';
import { PaymentController } from '../controllers/payment.controller.js';
import { installFakeSupabase, mockRes, type Call, type Result } from '../test/fakeSupabase.js';
import { addToRefunded } from './refundLedger.js';

const ok = (data: unknown): Result => ({ data, error: null });
const filterValue = (c: Call, method: string, column: string) => c.filters.find(([m, col]) => m === method && col === column)?.[2];

type OrderRow = Record<string, unknown> & { refunded_amount: number; payment_status: string };

/** A responder whose customer_orders row honours the refunded_amount guard. */
function ledgerDb(row: OrderRow, extra: (c: Call) => Result | undefined = () => undefined) {
  return (c: Call): Result | undefined => {
    const own = extra(c);
    if (own) return own;
    if (c.table === 'customer_orders' && c.op === 'select') return ok({ ...row });
    if (c.table === 'customer_orders' && c.op === 'update') {
      const guard = filterValue(c, 'eq', 'refunded_amount');
      if (guard !== undefined && Number(guard) !== row.refunded_amount) return ok([]);
      Object.assign(row, c.payload as object);
      return ok([{ id: row.id }]);
    }
    if (c.table === 'order_addition_requests') return ok([]);
    return undefined;
  };
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('B21: wallet refunds are booked before the credit', () => {
  const walletOrder = (): OrderRow => ({
    id: 'o1', status: 'order_cancelled', payment_status: 'paid', payment_method: 'wallet',
    total_amount: 250, refunded_amount: 0, customer_id: 'u1', razorpay_payment_id: null, notes: null,
  });

  it('two refunds of one cancelled wallet order at once credit the wallet once', async () => {
    const row = walletOrder();
    const fake = installFakeSupabase(supabaseAdmin, ledgerDb(row), { latencyMs: 1 });
    const [a, b] = await Promise.all([
      databaseService.refundCancelledOrder('o1'),
      databaseService.refundCancelledOrder('o1'),
    ]);
    expect(fake.on('rpc:credit_wallet')).toHaveLength(1);
    expect(fake.on('rpc:credit_wallet')[0].payload).toMatchObject({ p_user_id: 'u1', p_amount: 250, p_reference_id: 'o1' });
    expect([a.refunded, b.refunded].sort()).toEqual([0, 250]);
    expect(row).toMatchObject({ refunded_amount: 250, payment_status: 'refunded' });
  });

  it('books with a guard on the amount it read, in one write', async () => {
    const row = walletOrder();
    const fake = installFakeSupabase(supabaseAdmin, ledgerDb(row));
    await databaseService.refundCancelledOrder('o1');
    const writes = fake.on('customer_orders', 'update');
    expect(writes).toHaveLength(1);
    expect(writes[0].payload).toEqual({ refunded_amount: 250, payment_status: 'refunded' });
    expect(filterValue(writes[0], 'eq', 'refunded_amount')).toBe(0);
  });

  it('a failed credit takes the booking back, so the money still shows as owed', async () => {
    const row = walletOrder();
    installFakeSupabase(supabaseAdmin, ledgerDb(row, (c) =>
      c.table === 'rpc:credit_wallet' ? { data: null, error: { message: 'wallet locked' } } : undefined
    ));
    const result = await databaseService.refundCancelledOrder('o1');
    expect(result.refunded).toBe(0);
    expect(row).toMatchObject({ refunded_amount: 0, payment_status: 'paid' });
  });
});

describe('B21: missing-item refunds (resolveItemRefund)', () => {
  const notification = (id: string, amount: number, method: 'wallet' | 'razorpay') => ({
    id, type: 'refund_required',
    data: { order_id: 'o1', refund_amount: amount, refund_method: method, refund_eligible: true, resolved: false, payment_id: method === 'razorpay' ? 'pay_1' : undefined },
  });

  function itemRefundDb(row: OrderRow, notes: Record<string, ReturnType<typeof notification>>, extra: (c: Call) => Result | undefined = () => undefined) {
    return ledgerDb(row, (c) => {
      const own = extra(c);
      if (own) return own;
      if (c.table === 'admin_notifications' && c.op === 'select') return ok(notes[String(filterValue(c, 'eq', 'id'))] ?? null);
      if (c.table === 'admin_notifications' && c.op === 'update') return ok([{ id: filterValue(c, 'eq', 'id') }]);
      return undefined;
    });
  }

  async function resolve(id: string) {
    const res = mockRes();
    await new PaymentController().resolveItemRefund({ params: { notificationId: id } } as unknown as Request, res as never);
    return res;
  }

  it('two Razorpay item refunds of one order at once are both kept on the order', async () => {
    vi.spyOn(paymentService, 'processRefund').mockResolvedValue({ id: 'rf', status: 'processed', amount: 0 } as never);
    const row: OrderRow = { id: 'o1', total_amount: 100, refunded_amount: 0, payment_status: 'paid', payment_method: 'razorpay', razorpay_payment_id: 'pay_1', customer_id: 'u1' };
    installFakeSupabase(supabaseAdmin, itemRefundDb(row, { n1: notification('n1', 20, 'razorpay'), n2: notification('n2', 30, 'razorpay') }), { latencyMs: 1 });
    const [r1, r2] = await Promise.all([resolve('n1'), resolve('n2')]);
    expect([r1.statusCode, r2.statusCode]).toEqual([200, 200]);
    // Before B21 the later write left 20 or 30 here.
    expect(row).toMatchObject({ refunded_amount: 50, payment_status: 'partially_refunded' });
  });

  it('a wallet item refund is refused with 409, crediting nothing, when the order changed first', async () => {
    const row: OrderRow = { id: 'o1', total_amount: 100, refunded_amount: 0, payment_status: 'paid', payment_method: 'wallet', razorpay_payment_id: null, customer_id: 'u1' };
    const fake = installFakeSupabase(supabaseAdmin, itemRefundDb(row, { n1: notification('n1', 20, 'wallet') }, (c) =>
      // Another refund lands between the read and the booking.
      c.table === 'customer_orders' && c.op === 'update' ? ok([]) : undefined
    ));
    const res = await resolve('n1');
    expect(res.statusCode).toBe(409);
    expect(fake.on('rpc:credit_wallet')).toHaveLength(0);
    // The notification claim is handed back so the admin can retry.
    const notificationWrites = fake.on('admin_notifications', 'update').map((c) => (c.payload as { data: { resolved: boolean } }).data.resolved);
    expect(notificationWrites).toEqual([true, false]);
  });

  it('a wallet item refund books once and credits once', async () => {
    const row: OrderRow = { id: 'o1', total_amount: 100, refunded_amount: 0, payment_status: 'paid', payment_method: 'wallet', razorpay_payment_id: null, customer_id: 'u1' };
    const fake = installFakeSupabase(supabaseAdmin, itemRefundDb(row, { n1: notification('n1', 20, 'wallet') }));
    const res = await resolve('n1');
    expect(res.statusCode).toBe(200);
    expect(fake.on('rpc:credit_wallet')).toHaveLength(1);
    expect(fake.on('customer_orders', 'update')).toHaveLength(1);
    expect(row).toMatchObject({ refunded_amount: 20, payment_status: 'partially_refunded' });
  });
});

describe('B21: addToRefunded', () => {
  it('re-reads and adds to what another refund just booked', async () => {
    const row: OrderRow = { id: 'o1', total_amount: 100, refunded_amount: 30, payment_status: 'partially_refunded' };
    installFakeSupabase(supabaseAdmin, ledgerDb(row));
    // The caller read the order before the other 30 was booked.
    const total = await addToRefunded('o1', 20, { known: { refunded_amount: 0, total_amount: 100 }, setStatus: true });
    expect(total).toBe(50);
    expect(row).toMatchObject({ refunded_amount: 50, payment_status: 'partially_refunded' });
  });

  it('caps at the order total when asked, and gives up (null) after three lost races', async () => {
    const row: OrderRow = { id: 'o1', total_amount: 100, refunded_amount: 90, payment_status: 'partially_refunded' };
    installFakeSupabase(supabaseAdmin, ledgerDb(row));
    expect(await addToRefunded('o1', 20, { setStatus: true, capAtTotal: true })).toBe(100);
    expect(row.payment_status).toBe('refunded');

    const fake = installFakeSupabase(supabaseAdmin, (c) =>
      c.op === 'select' ? ok({ refunded_amount: 0, total_amount: 100 }) : c.op === 'update' ? ok([]) : undefined
    );
    expect(await addToRefunded('o1', 20, { setStatus: true })).toBeNull();
    expect(fake.on('customer_orders', 'update')).toHaveLength(3);
  });
});
