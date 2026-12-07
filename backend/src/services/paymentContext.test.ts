/**
 * B5 (docs/bug-register-2026-12.md): customer_orders has no razorpay_order_id
 * column. getOrderPaymentContext selected it, so its query always failed and
 * fell back to one without `notes`: split_upi_amount was always null and a
 * split cash + UPI order was charged its full total. updateOrderPaymentStatus
 * wrote the same column, so every paid update failed once before its fallback,
 * and the "paid after cancel" update never recorded the payment id at all.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { supabaseAdmin } from '../config/database.js';
import { databaseService } from './database.service.js';
import { installFakeSupabase, type Result } from '../test/fakeSupabase.js';

const ok = (data: unknown): Result => ({ data, error: null });
const ORDER = {
  id: 'o1',
  customer_id: 'c1',
  total_amount: 500,
  payment_status: 'pending',
  status: 'pending_at_store',
  razorpay_payment_id: null,
};

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const selected = (fake: ReturnType<typeof installFakeSupabase>) =>
  fake.on('customer_orders', 'select').map((c) => String(c.columns ?? ''));

describe('getOrderPaymentContext', () => {
  it('reads the split UPI amount from notes, without the missing razorpay_order_id column', async () => {
    const notes = JSON.stringify({ split_upi_amount: 200, split_cash_amount: 300, note: null });
    const fake = installFakeSupabase(supabaseAdmin, (c) =>
      c.table === 'customer_orders' && c.op === 'select' ? ok({ ...ORDER, notes }) : undefined
    );
    const ctx = await databaseService.getOrderPaymentContext('o1');
    expect(ctx?.split_upi_amount).toBe(200);
    expect(ctx).not.toHaveProperty('notes');
    expect(selected(fake).every((cols) => !cols.includes('razorpay_order_id'))).toBe(true);
  });

  it('returns null split for a plain-text delivery note', async () => {
    installFakeSupabase(supabaseAdmin, (c) =>
      c.table === 'customer_orders' && c.op === 'select' ? ok({ ...ORDER, notes: 'Ring the bell twice' }) : undefined
    );
    const ctx = await databaseService.getOrderPaymentContext('o1');
    expect(ctx?.split_upi_amount).toBeNull();
    expect(ctx?.total_amount).toBe(500);
  });
});

describe('updateOrderPaymentStatus', () => {
  it('records the payment id on an order cancelled before the payment landed', async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'customer_orders' && c.op === 'select') return ok({ ...ORDER, status: 'order_cancelled', notes: null });
      if (c.op === 'update' || c.op === 'insert') return ok(null);
      return undefined;
    });
    const result = await databaseService.updateOrderPaymentStatus('o1', 'paid', 'pay_1', 'order_rzp_1');
    expect(result).toMatchObject({ success: false, cancelled: true });
    const update = fake.on('customer_orders', 'update')[0].payload as Record<string, unknown>;
    expect(update.razorpay_payment_id).toBe('pay_1');
    expect(update).not.toHaveProperty('razorpay_order_id');
  });
});
