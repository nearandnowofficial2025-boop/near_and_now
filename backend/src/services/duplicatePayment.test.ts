/**
 * B18 (docs/bug-register-2026-12.md): a pending order offers both "pay online" and "pay with wallet".
 * A customer whose online payment had not confirmed yet could pay with the wallet too; the online
 * payment was then captured (verify) or already captured (webhook) and kept, with no refund and no alert.
 * Pins: a payment for an order settled another way is never captured, is refunded when captured, and an
 * admin is told; a retried verify of the payment that did pay the order still succeeds.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Request } from 'express';
import { supabaseAdmin } from '../config/database.js';
import { paymentService } from './payment.service.js';
import { PaymentController } from '../controllers/payment.controller.js';
import { installFakeSupabase, mockRes, type Result } from '../test/fakeSupabase.js';

const ok = (data: unknown): Result => ({ data, error: null });

const ORDER = {
  id: 'o1',
  customer_id: 'c1',
  total_amount: 250,
  status: 'pending_at_store',
  notes: null,
};
const payment = (status: 'authorized' | 'captured', id = 'pay_card') => ({
  id,
  status,
  amount: 25000,
  order_id: 'order_rzp',
  notes: { internal_order_id: 'o1' },
});
const verifyReq = (paymentId = 'pay_card') =>
  ({
    customerId: 'c1',
    body: { paymentId, razorpayOrderId: 'order_rzp', signature: 'sig', internalOrderId: 'o1' },
  }) as unknown as Request;

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(paymentService, 'verifyPayment').mockResolvedValue(true as never);
});
afterEach(() => vi.restoreAllMocks());

describe('isPaidByAnotherPayment', () => {
  it.each([
    [{ payment_status: 'paid', payment_method: 'wallet', razorpay_payment_id: 'pay_card' }, true],
    [{ payment_status: 'paid', payment_method: 'razorpay', razorpay_payment_id: 'pay_other' }, true],
    [{ payment_status: 'paid', payment_method: 'razorpay', razorpay_payment_id: 'pay_card' }, false],
    [{ payment_status: 'pending', payment_method: 'razorpay', razorpay_payment_id: null }, false],
    [{ payment_status: 'authorized', payment_method: 'razorpay', razorpay_payment_id: 'pay_card' }, false],
  ])('%o → %s', (order, expected) => {
    expect(paymentService.isPaidByAnotherPayment(order, 'pay_card')).toBe(expected);
  });
});

describe('verify for an order the wallet already paid', () => {
  it('does not capture an authorized payment, answers ALREADY_PAID and tells an admin', async () => {
    vi.spyOn(paymentService, 'getPaymentDetails').mockResolvedValue(payment('authorized') as never);
    const capture = vi.spyOn(paymentService, 'ensurePaymentCaptured');
    const refund = vi.spyOn(paymentService, 'processRefund');
    const fake = installFakeSupabase(supabaseAdmin, (c) =>
      c.table === 'customer_orders' && c.op === 'select'
        ? ok({ ...ORDER, payment_status: 'paid', payment_method: 'wallet', razorpay_payment_id: null })
        : c.op === 'insert' ? ok(null) : undefined
    );
    const res = mockRes();
    await new PaymentController().verifyPayment(verifyReq(), res as never);

    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'ALREADY_PAID' });
    expect(capture).not.toHaveBeenCalled();
    expect(refund).not.toHaveBeenCalled();
    expect(fake.on('customer_orders', 'update')).toHaveLength(0);
    expect(fake.on('admin_notifications', 'insert')[0].payload).toMatchObject({
      type: 'duplicate_payment',
      data: { order_id: 'o1', payment_id: 'pay_card', reason: 'duplicate_payment', resolved: true },
    });
  });

  it('refunds a payment that is already captured', async () => {
    vi.spyOn(paymentService, 'getPaymentDetails').mockResolvedValue(payment('captured') as never);
    const refund = vi.spyOn(paymentService, 'processRefund').mockResolvedValue({ id: 'rfnd_1', status: 'processed', amount: 250 });
    installFakeSupabase(supabaseAdmin, (c) =>
      c.table === 'customer_orders' && c.op === 'select'
        ? ok({ ...ORDER, payment_status: 'paid', payment_method: 'wallet', razorpay_payment_id: null })
        : c.op === 'insert' ? ok(null) : undefined
    );
    const res = mockRes();
    await new PaymentController().verifyPayment(verifyReq(), res as never);

    expect(res.statusCode).toBe(409);
    expect(refund).toHaveBeenCalledWith(expect.objectContaining({ paymentId: 'pay_card', amount: 250 }));
  });
});

describe('webhook payment.captured for an order already paid', () => {
  const captured = (id: string) => ({ event: 'payment.captured', id: 'evt1', payload: { payment: { entity: payment('captured', id) } } });

  it('refunds a second payment, and flags it for an admin when the refund fails', async () => {
    vi.spyOn(paymentService, 'processRefund').mockRejectedValue(new Error('Razorpay down'));
    const fake = installFakeSupabase(supabaseAdmin, (c) =>
      c.table === 'customer_orders' && c.op === 'select'
        ? ok({ ...ORDER, payment_status: 'paid', payment_method: 'razorpay', razorpay_payment_id: 'pay_first' })
        : c.op === 'insert' ? ok(null) : undefined
    );
    await paymentService.processWebhookEvent(captured('pay_second'));
    expect(fake.on('admin_notifications', 'insert')[0].payload).toMatchObject({
      type: 'refund_required',
      data: { order_id: 'o1', payment_id: 'pay_second', refund_amount: 250, refund_eligible: true, resolved: false },
    });
    expect(fake.on('customer_orders', 'update')).toHaveLength(0);
  });

  it('skips quietly when the captured payment is the one that paid the order', async () => {
    const refund = vi.spyOn(paymentService, 'processRefund');
    const fake = installFakeSupabase(supabaseAdmin, (c) =>
      c.table === 'customer_orders' && c.op === 'select'
        ? ok({ ...ORDER, payment_status: 'paid', payment_method: 'razorpay', razorpay_payment_id: 'pay_card' })
        : undefined
    );
    await paymentService.processWebhookEvent(captured('pay_card'));
    expect(refund).not.toHaveBeenCalled();
    expect(fake.on('admin_notifications', 'insert')).toHaveLength(0);
  });
});
