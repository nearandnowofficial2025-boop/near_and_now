/**
 * KeepCheck day-to-day endpoints: refund of a cancelled order, rider
 * controls, order detail and search.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Request } from 'express';
import { supabaseAdmin } from '../config/database.js';
import { databaseService } from '../services/database.service.js';
import { owesRefund, requiredRiderDocs, cleanTerm, riderAction, refundOrder, getOrderDetail, listOrders, search } from './adminOps.controller.js';
import { installFakeSupabase, hasFilter, mockRes, type Result } from '../test/fakeSupabase.js';

const ok = (data: unknown): Result => ({ data, error: null });
afterEach(() => vi.restoreAllMocks());
const req = (params: object, body: object = {}, query: object = {}) => ({ params, body, query, adminId: 'admin1' }) as unknown as Request;

describe('owesRefund', () => {
  it('is true only for a cancelled order still holding money', () => {
    expect(owesRefund({ status: 'order_cancelled', payment_status: 'paid', total_amount: 100, refunded_amount: 0 })).toBe(true);
    expect(owesRefund({ status: 'order_cancelled', payment_status: 'partially_refunded', total_amount: 100, refunded_amount: 40 })).toBe(true);
    expect(owesRefund({ status: 'order_cancelled', payment_status: 'partially_refunded', total_amount: 100, refunded_amount: 100 })).toBe(false);
    expect(owesRefund({ status: 'order_cancelled', payment_status: 'refunded', total_amount: 100, refunded_amount: 100 })).toBe(false);
    expect(owesRefund({ status: 'order_cancelled', payment_status: 'pending', total_amount: 100, refunded_amount: 0 })).toBe(false);
    expect(owesRefund({ status: 'in_transit', payment_status: 'paid', total_amount: 100, refunded_amount: 0 })).toBe(false);
  });
});

describe('requiredRiderDocs', () => {
  it('leaves out the registration for a cycle or e-bike only', () => {
    expect(requiredRiderDocs('cycle')).not.toContain('vehicle_registration');
    expect(requiredRiderDocs('e-bike')).not.toContain('vehicle_registration');
    expect(requiredRiderDocs('bike')).toContain('vehicle_registration');
    expect(requiredRiderDocs(null)).toContain('vehicle_registration');
  });
});

describe('cleanTerm', () => {
  it('removes filter syntax from a search term', () => {
    expect(cleanTerm('asha),phone.ilike.(%')).toBe('asha phone.ilike.');
    expect(cleanTerm('  NN-48213 ')).toBe('NN-48213');
    expect(cleanTerm('+91 98300 12345')).toBe('+91 98300 12345');
  });
});

describe('riderAction', () => {
  const rider = { user_id: 'r1', name: 'Ravi', vehicle_type: 'cycle', status: 'pending_verification', is_approved: false, is_online: false, deleted_at: null };

  it('refuses to approve while a required document is not approved, and writes nothing', async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'delivery_partners' && c.op === 'select') return ok(rider);
      if (c.table === 'delivery_partner_verification_documents') return ok([{ doc_type: 'aadhaar_front', status: 'approved' }]);
      return ok(null);
    });
    const res = mockRes();
    await riderAction(req({ id: 'r1' }, { action: 'approve' }), res as any);
    expect(res.statusCode).toBe(409);
    expect(fake.calls.some((c) => c.table === 'delivery_partners' && c.op === 'update')).toBe(false);
  });

  it('approves when every required document is approved', async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'delivery_partners' && c.op === 'select') return ok(rider);
      if (c.table === 'delivery_partner_verification_documents') return ok(requiredRiderDocs('cycle').map((doc_type) => ({ doc_type, status: 'approved' })));
      return ok(null);
    });
    const res = mockRes();
    await riderAction(req({ id: 'r1' }, { action: 'approve' }), res as any);
    expect((res.body as any).success).toBe(true);
    const update = fake.calls.find((c) => c.table === 'delivery_partners' && c.op === 'update')!;
    expect(update.payload).toMatchObject({ is_approved: true, status: 'active', approved_by: 'admin1' });
    expect(hasFilter(update, 'eq', 'user_id', 'r1')).toBe(true);
    expect(fake.calls.some((c) => c.table === 'audit_logs' && c.op === 'insert')).toBe(true);
  });

  it('suspends: not approved, offline, status suspended', async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c) => (c.table === 'delivery_partners' && c.op === 'select' ? ok({ ...rider, is_approved: true, status: 'active' }) : ok(null)));
    const res = mockRes();
    await riderAction(req({ id: 'r1' }, { action: 'suspend' }), res as any);
    expect(fake.calls.find((c) => c.table === 'delivery_partners' && c.op === 'update')!.payload).toEqual({ is_approved: false, status: 'suspended', is_online: false });
  });

  it('force offline touches only is_online', async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c) => (c.table === 'delivery_partners' && c.op === 'select' ? ok({ ...rider, is_online: true }) : ok(null)));
    const res = mockRes();
    await riderAction(req({ id: 'r1' }, { action: 'force_offline' }), res as any);
    expect(fake.calls.find((c) => c.table === 'delivery_partners' && c.op === 'update')!.payload).toEqual({ is_online: false });
  });

  it('rejects an unknown action and a removed rider', async () => {
    installFakeSupabase(supabaseAdmin, (c) => (c.table === 'delivery_partners' ? ok({ ...rider, deleted_at: '2026-01-01' }) : ok(null)));
    const bad = mockRes();
    await riderAction(req({ id: 'r1' }, { action: 'delete' }), bad as any);
    expect(bad.statusCode).toBe(400);
    const gone = mockRes();
    await riderAction(req({ id: 'r1' }, { action: 'suspend' }), gone as any);
    expect(gone.statusCode).toBe(404);
  });
});

describe('refundCancelledOrder', () => {
  it('refuses an order that is not cancelled, and moves no money', async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c) => (c.table === 'customer_orders' ? ok({ id: 'o1', status: 'in_transit', payment_status: 'paid', total_amount: 100 }) : ok(null)));
    await expect(databaseService.refundCancelledOrder('o1')).rejects.toMatchObject({ status: 409 });
    expect(fake.calls.some((c) => c.op !== 'select')).toBe(false);
  });

  it('credits the wallet back for a cancelled wallet order and marks it refunded', async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'customer_orders' && c.op === 'select') return ok({ id: 'o1', status: 'order_cancelled', payment_status: 'paid', payment_method: 'wallet', total_amount: 250, refunded_amount: 0, customer_id: 'u1', razorpay_payment_id: null });
      if (c.table === 'customer_orders' && c.op === 'update') return ok([{ id: 'o1' }]); // the booking matches the row (B21)
      if (c.table === 'order_addition_requests') return ok([]);
      return ok(null);
    });
    const result = await databaseService.refundCancelledOrder('o1');
    expect(result.refunded).toBe(250);
    expect(fake.calls.find((c) => c.table === 'rpc:credit_wallet')!.payload).toMatchObject({ p_user_id: 'u1', p_amount: 250, p_reference_id: 'o1' });
    const mark = fake.calls.find((c) => c.table === 'customer_orders' && c.op === 'update')!;
    expect(mark.payload).toMatchObject({ refunded_amount: 250, payment_status: 'refunded' });
  });

  it('refunds nothing for an order already refunded in full', async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'customer_orders') return ok({ id: 'o1', status: 'order_cancelled', payment_status: 'refunded', payment_method: 'wallet', total_amount: 250, refunded_amount: 250, customer_id: 'u1' });
      return ok([]);
    });
    expect((await databaseService.refundCancelledOrder('o1')).refunded).toBe(0);
    expect(fake.calls.some((c) => c.table.startsWith('rpc:'))).toBe(false);
  });
});

describe('refundOrder', () => {
  it('answers 502 when money is owed and none went back', async () => {
    vi.spyOn(databaseService, 'refundCancelledOrder').mockResolvedValue({ refunded: 0, payment_status: 'paid', refunded_amount: 0, total_amount: 300 });
    installFakeSupabase(supabaseAdmin, () => ok(null));
    const res = mockRes();
    await refundOrder(req({ id: 'o1' }), res as any);
    expect(res.statusCode).toBe(502);
    expect((res.body as any).still_owed).toBe(300);
  });

  it('reports what went back', async () => {
    vi.spyOn(databaseService, 'refundCancelledOrder').mockResolvedValue({ refunded: 300, payment_status: 'refunded', refunded_amount: 300, total_amount: 300 });
    const fake = installFakeSupabase(supabaseAdmin, () => ok(null));
    const res = mockRes();
    await refundOrder(req({ id: 'o1' }), res as any);
    expect(res.body).toMatchObject({ success: true, refunded: 300, still_owed: 0 });
    expect(fake.calls.some((c) => c.table === 'audit_logs')).toBe(true);
  });
});

describe('getOrderDetail', () => {
  it('puts the items under their store and never returns the delivery code', async () => {
    installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'customer_orders') return ok({ id: 'o1', order_code: 'NN-1', status: 'order_cancelled', payment_status: 'paid', payment_method: 'razorpay', total_amount: 300, refunded_amount: 0, customer_id: 'u1', delivery_address: '12 MG Road', delivery_latitude: '22.5', delivery_longitude: '88.3', delivery_otp: '4821', assigned_driver_id: 'r1', notes: '{"split_upi_amount":100}' });
      if (c.table === 'app_users') return ok({ name: 'Anita', phone: '98', email: null });
      if (c.table === 'store_orders') return ok([{ id: 'so1', store_id: 's1', status: 'order_cancelled', subtotal_amount: 280 }]);
      if (c.table === 'order_status_history') return ok([{ status: 'pending_at_store', notes: null, created_at: '2026-12-02T05:00:00Z' }]);
      if (c.table === 'stores') return ok([{ id: 's1', name: 'Fresh Mart', phone: '9', latitude: '22.6', longitude: '88.4' }]);
      if (c.table === 'order_items') return ok([{ id: 'i1', store_order_id: 'so1', product_name: 'Rice', unit: '1 kg', unit_price: 70, quantity: 4 }]);
      if (c.table === 'delivery_partners') return ok({ user_id: 'r1', name: 'Ravi', phone: '97', vehicle_type: 'bike', vehicle_number: 'WB1', is_online: true });
      if (c.table === 'driver_locations') return ok({ latitude: '22.55', longitude: '88.35', updated_at: '2026-12-02T05:10:00Z' });
      return ok(null);
    });
    const res = mockRes();
    await getOrderDetail(req({ id: 'o1' }), res as any);
    const body = res.body as any;
    expect(body.stores[0]).toMatchObject({ name: 'Fresh Mart', lat: 22.6 });
    expect(body.stores[0].items[0]).toMatchObject({ name: 'Rice', quantity: 4, price: 70 });
    expect(body.money.refund_owed).toBe(300);
    expect(body.rider).toMatchObject({ id: 'r1', lat: 22.55 });
    expect(body.customer).toMatchObject({ name: 'Anita', lat: 22.5 });
    expect(body.order.note).toBeNull();
    expect(JSON.stringify(body)).not.toContain('4821');
  });
});

describe('listOrders', () => {
  it('lists only cancelled orders that still owe money under scope=refunds', async () => {
    installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'customer_orders') return ok([
        { id: 'a', order_code: 'A', status: 'order_cancelled', payment_status: 'paid', total_amount: 100, refunded_amount: 0 },
        { id: 'b', order_code: 'B', status: 'order_cancelled', payment_status: 'partially_refunded', total_amount: 100, refunded_amount: 100 },
      ]);
      return ok([]);
    });
    const res = mockRes();
    await listOrders(req({}, {}, { scope: 'refunds' }), res as any);
    expect((res.body as any).orders.map((o: any) => o.id)).toEqual(['a']);
  });
});

describe('search', () => {
  it('returns nothing for a one-letter term without touching the database', async () => {
    const fake = installFakeSupabase(supabaseAdmin, () => ok([]));
    const res = mockRes();
    await search(req({}, {}, { q: 'a' }), res as any);
    expect((res.body as any).orders).toEqual([]);
    expect(fake.calls).toHaveLength(0);
  });

  it('searches orders by code and people by name or phone', async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'stores') return ok([{ id: 's1', name: 'Asha General', phone: '+919830012345', is_active: true, is_approved: true }]);
      return ok([]);
    });
    const res = mockRes();
    await search(req({}, {}, { q: '98300 12345' }), res as any);
    expect((res.body as any).stores[0]).toMatchObject({ id: 's1', online: true });
    const stores = fake.calls.find((c) => c.table === 'stores')!;
    expect(hasFilter(stores, 'or', 'name.ilike.%98300 12345%,phone.ilike.%9830012345%')).toBe(true);
  });
});
