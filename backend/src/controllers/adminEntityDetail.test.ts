/**
 * Store and rider pages for KeepCheck: the numbers on them come from
 * summarise(), so it is tested directly; the handlers are checked for the
 * shape they return and for not leaking secrets.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Request } from 'express';
import { supabaseAdmin } from '../config/database.js';
import { summarise, getStoreDetail, getRiderDetail, type StatRow } from './adminEntityDetail.controller.js';
import { installFakeSupabase, hasFilter, mockRes, type Result } from '../test/fakeSupabase.js';

const ok = (data: unknown, extra: object = {}): Result => ({ data, error: null, ...extra }) as Result;
afterEach(() => vi.restoreAllMocks());

// 2026-12-02 12:00 IST.
const NOW = Date.parse('2026-12-02T06:30:00.000Z');
const row = (over: Partial<StatRow>): StatRow => ({ key: Math.random().toString(), created_at: '2026-12-02T05:00:00.000Z', status: 'order_delivered', amount: 100, ...over });

describe('summarise', () => {
  it('counts today by the India-time day, not the UTC day', () => {
    const s = summarise(
      [
        row({ created_at: '2026-12-01T19:00:00.000Z', delivered_at: 'x' }), // 00:30 IST on the 2nd: today
        row({ created_at: '2026-12-01T18:00:00.000Z', delivered_at: 'x' }), // 23:30 IST on the 1st: yesterday
      ],
      NOW,
    );
    expect(s.today.orders).toBe(1);
    expect(s.week.orders).toBe(2);
    expect(s.days).toHaveLength(7);
    expect(s.days[6]).toMatchObject({ date: '2026-12-02', orders: 1 });
    expect(s.days[5]).toMatchObject({ date: '2026-12-01', orders: 1 });
  });

  it('counts money only for delivered orders and works out the completion rate', () => {
    const s = summarise(
      [
        row({ amount: 250 }),
        row({ status: 'order_cancelled', amount: 400 }),
        row({ status: 'preparing_order', amount: 90 }),
      ],
      NOW,
    );
    expect(s.lifetime).toEqual({ orders: 3, delivered: 1, cancelled: 1, amount: 250 });
    expect(s.open_now).toBe(1);
    expect(s.completion_rate).toBe(50);
  });

  it('treats rows with one key as one order and adds their amounts', () => {
    const s = summarise([row({ key: 'o1', amount: 20 }), row({ key: 'o1', amount: 15 })], NOW);
    expect(s.lifetime.orders).toBe(1);
    expect(s.lifetime.amount).toBe(35);
  });

  it('averages the step time and ignores a forgotten order', () => {
    const s = summarise(
      [
        row({ started_at: '2026-12-02T05:00:00.000Z', finished_at: '2026-12-02T05:10:00.000Z' }),
        row({ started_at: '2026-12-02T05:00:00.000Z', finished_at: '2026-12-02T05:20:00.000Z' }),
        row({ started_at: '2026-12-01T05:00:00.000Z', finished_at: '2026-12-02T05:00:00.000Z' }),
      ],
      NOW,
    );
    expect(s.avg_step_minutes).toBe(15);
  });

  it('has no rate and no average with nothing to go on', () => {
    const s = summarise([], NOW);
    expect(s.completion_rate).toBeNull();
    expect(s.avg_step_minutes).toBeNull();
    expect(s.last_order_at).toBeNull();
  });
});

describe('getStoreDetail', () => {
  it('returns the store, its pictures and whether it is certified', async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'stores') return ok({ id: 's1', owner_id: 'u1', name: 'Fresh Mart', phone: '9', latitude: '22.5', longitude: '88.3', is_active: true, is_approved: true, image_url: 'https://x/cover.jpg', expo_push_token: 'secret' });
      if (c.table === 'app_users') return ok({ name: 'Asha', phone: '98', email: null, password_hash: 'secret' });
      if (c.table === 'store_images') return ok([]);
      if (c.table === 'store_verification_documents') return ok(['aadhaar_front', 'aadhaar_back', 'pan_front', 'pan_back'].map((doc_type) => ({ doc_type, status: 'approved', storage_path: 'p' })));
      if (c.table === 'products') return ok(null, { count: 12 });
      if (c.table === 'store_payouts') return ok([{ net_amount: 100, status: 'pending' }, { net_amount: 40, status: 'paid' }]);
      if (c.table === 'store_orders') return ok([{ id: 'so1', customer_order_id: 'co1', status: 'order_delivered', subtotal_amount: 300, created_at: new Date().toISOString(), delivered_at: new Date().toISOString() }]);
      if (c.table === 'customer_orders') return ok([{ id: 'co1', order_code: 'NN-1' }]);
      return ok([]);
    });
    const res = mockRes();
    await getStoreDetail({ params: { id: 's1' } } as unknown as Request, res as any);
    const body = res.body as any;
    expect(body.success).toBe(true);
    expect(body.certified).toBe(true);
    expect(body.images).toEqual([{ id: 'cover', url: 'https://x/cover.jpg', status: 'approved' }]);
    expect(body.payouts).toEqual({ pending: 100, paid: 40 });
    expect(body.stats.lifetime.amount).toBe(300);
    expect(body.recent[0].code).toBe('NN-1');
    expect(JSON.stringify(body)).not.toContain('secret');
    expect(fake.calls.some((c) => c.table === 'store_orders' && hasFilter(c, 'eq', 'store_id', 's1'))).toBe(true);
  });

  it('is not certified while an identity document is not approved', async () => {
    installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'stores') return ok({ id: 's1', owner_id: 'u1', name: 'Fresh Mart', is_active: false, is_approved: true });
      if (c.table === 'store_verification_documents') return ok([{ doc_type: 'aadhaar_front', status: 'approved', storage_path: 'p' }]);
      if (c.table === 'app_users') return ok(null);
      return ok([]);
    });
    const res = mockRes();
    await getStoreDetail({ params: { id: 's1' } } as unknown as Request, res as any);
    expect((res.body as any).certified).toBe(false);
  });

  it('answers 404 for a deleted store', async () => {
    installFakeSupabase(supabaseAdmin, (c) => (c.table === 'stores' ? ok({ id: 's1', deleted_at: '2026-01-01' }) : ok([])));
    const res = mockRes();
    await getStoreDetail({ params: { id: 's1' } } as unknown as Request, res as any);
    expect(res.statusCode).toBe(404);
  });
});

describe('getRiderDetail', () => {
  it('looks the rider up by user_id and never returns the session token', async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'delivery_partners') return ok({ user_id: 'r1', name: 'Ravi', phone: '9', vehicle_type: 'cycle', is_online: true, status: 'active', is_approved: true, session_token: 'secret', expo_push_token: 'secret', upi_id: 'ravi@upi', profile_image_url: 'https://x/r.jpg' });
      if (c.table === 'driver_locations') return ok({ latitude: '22.5', longitude: '88.3', updated_at: new Date().toISOString(), speed: null });
      if (c.table === 'delivery_partners_payouts') return ok([{ amount: 30, status: 'pending', created_at: new Date().toISOString() }, { amount: 20, status: 'paid', created_at: '2026-01-01T00:00:00.000Z' }]);
      if (c.table === 'store_orders') return ok([
        { customer_order_id: 'co1', status: 'order_delivered', delivery_fee: 20, created_at: new Date().toISOString(), delivered_at: new Date().toISOString() },
        { customer_order_id: 'co1', status: 'order_delivered', delivery_fee: 10, created_at: new Date().toISOString(), delivered_at: new Date().toISOString() },
      ]);
      return ok([]);
    });
    const res = mockRes();
    await getRiderDetail({ params: { id: 'r1' } } as unknown as Request, res as any);
    const body = res.body as any;
    expect(body.success).toBe(true);
    expect(body.certified).toBe(true);
    expect(body.rider.upi_on_file).toBe(true);
    expect(body.stats.lifetime.delivered).toBe(1);
    expect(body.earnings).toMatchObject({ today: 30, lifetime: 50, pending: 30, paid: 20 });
    expect(body.images[0]).toMatchObject({ id: 'profile' });
    // A cycle needs no registration certificate.
    expect(body.documents.find((d: any) => d.doc_type === 'vehicle_registration').required).toBe(false);
    const text = JSON.stringify(body);
    expect(text).not.toContain('secret');
    expect(text).not.toContain('ravi@upi');
    expect(fake.calls.some((c) => c.table === 'delivery_partners' && hasFilter(c, 'eq', 'user_id', 'r1'))).toBe(true);
  });
});
