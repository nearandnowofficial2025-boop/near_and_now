/**
 * The checkout channel (2026-12-24): a second function that only places
 * orders, short deadlines on the reads, and no way for a lost answer or two
 * channels at once to place one checkout twice.
 */
import type { AddressInfo } from 'node:net';
import type { Express, Request } from 'express';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { supabaseAdmin } from '../config/database.js';
import checkoutApp from '../checkoutServer.js';
import mainApp from '../server.js';
import * as contingency from '../services/contingency.service.js';
import { databaseService, OrderOutcomeUnknownError } from '../services/database.service.js';
import { notificationService } from '../services/notification.service.js';
import * as gst from '../services/gstVerification.service.js';
import { CHECKOUT_READ_TIMEOUTS_MS, DB_CALL_TIMEOUT_MS, instrumentedFetch, withCheckoutReads } from '../utils/requestMetrics.js';
import { installFakeSupabase, mockRes, type Call, type Result } from '../test/fakeSupabase.js';
import { CHECKOUT_GSTIN_WAIT_MS, placeCheckout } from './checkout.controller.js';

const ok = (data: unknown): Result => ({ data, error: null });
const PRODUCT = '00000000-0000-4000-8000-000000000001';
const CUSTOMER = '00000000-0000-4000-8000-0000000000c1';
const BODY = {
  user_id: CUSTOMER, customer_name: 'Asha', customer_phone: '+919999999999',
  order_total: 95, subtotal: 80, delivery_fee: 0, payment_status: 'pending', payment_method: 'cod',
  items: [{ product_id: PRODUCT, name: 'Milk', price: 40, quantity: 2 }],
  shipping_address: { address: '1 Park St', latitude: 22.5726, longitude: 88.3639 },
};

/** A small in-memory database: the claims table and customer_orders behave like the real ones. */
function database(placeOrder?: ((write: () => Result) => Result | Promise<Result>) | null, override?: (c: Call) => Result | undefined) {
  const claims = new Map<string, string | null>();
  const orders: Array<{ id: string; order_code: string; customer_id: string }> = [];
  let code = 0;
  const responder = (c: Call): Result | undefined => {
    const special = override?.(c);
    if (special) return special;
    const arg = c.payload as Record<string, any>;
    const eq = (col: string) => c.filters.find(([m, k]) => m === 'eq' && k === col)?.[2];
    switch (c.table) {
      case 'app_users': return ok([{ id: CUSTOMER, role: 'customer', session_token_issued_at: new Date().toISOString(), is_suspended: false }]);
      case 'rpc:contingency_is_active': return ok(false);
      case 'rpc:claim_order_placement': {
        const key = arg.p_claim_key;
        if (claims.has(key)) return ok([{ out_claimed: false, out_order_id: claims.get(key) }]);
        claims.set(key, null);
        return ok([{ out_claimed: true, out_order_id: null }]);
      }
      case 'order_placement_claims': {
        const key = eq('claim_key') as string;
        if (c.op === 'update') { claims.set(key, arg.order_id); return ok(null); }
        if (c.op === 'delete') { claims.delete(key); return ok(null); }
        return ok(claims.has(key) ? [{ order_id: claims.get(key) }] : []);
      }
      case 'rpc:generate_next_order_number': return ok(`NN-${++code}`);
      case 'stores': return ok([{ id: 'S1', latitude: 22.573, longitude: 88.364 }]);
      case 'products': return ok([{ id: 'p1', store_id: 'S1', master_product_id: PRODUCT }]);
      case 'master_products': return ok([{ id: PRODUCT, discounted_price: 40, is_loose: false, is_active: true }]);
      case 'rpc:loose_prices_near': return ok([]);
      case 'customer_orders': {
        const row = orders.find((o) => o.order_code === eq('order_code') || o.id === eq('id'));
        return ok(row ? [row] : []);
      }
      case 'rpc:place_broadcast_order': {
        const write = () => {
          const o = { id: `order-${orders.length + 1}`, order_code: arg.p_customer_order.order_code, customer_id: CUSTOMER };
          orders.push(o);
          return ok({ id: o.id, placed_at: '2026-12-24T10:00:00Z' });
        };
        return (placeOrder ? placeOrder(write) : write()) as Result;
      }
      default: return ok(null);
    }
  };
  const fake = installFakeSupabase(supabaseAdmin, responder, { latencyMs: 5 });
  return { fake, orders, claims };
}

async function serve<T>(apps: Express[], fn: (bases: string[]) => Promise<T>): Promise<T> {
  const servers = await Promise.all(apps.map((a) => new Promise<ReturnType<Express['listen']>>((r) => { const s = a.listen(0, '127.0.0.1', () => r(s)); })));
  try {
    return await fn(servers.map((s) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`));
  } finally {
    for (const s of servers) { s.closeAllConnections(); s.close(); }
  }
}

const post = (url: string, key: string, body: unknown = BODY) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer t', 'idempotency-key': key }, body: JSON.stringify(body) });

beforeEach(() => {
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  vi.spyOn(notificationService, 'notifyShopkeeperNewOrder').mockResolvedValue(undefined);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('two channels, one order', () => {
  it('the same checkout sent to both channels at once places one order and answers both with it', async () => {
    const db = database();
    await serve([checkoutApp, mainApp], async ([lane, main]) => {
      const answers = await Promise.all([post(`${lane}/api/checkout/place`, 'co-same-key-1'), post(`${main}/api/orders/place`, 'co-same-key-1')]);
      expect(answers.map((r) => r.status)).toEqual([201, 201]);
      const bodies = await Promise.all(answers.map((r) => r.json() as Promise<{ id: string }>));
      expect(bodies.map((b) => b.id)).toEqual(['order-1', 'order-1']);
    });
    expect(db.orders).toHaveLength(1);
  });

  it('keeps the same gate on the new channel: login, validation, unknown paths', async () => {
    database();
    await serve([checkoutApp], async ([lane]) => {
      expect((await fetch(`${lane}/api/checkout/place`, { method: 'POST' })).status).toBe(401);
      expect((await post(`${lane}/api/checkout/place`, 'co-bad-body-1', { items: [] })).status).toBe(400);
      expect((await fetch(`${lane}/api/orders/customer/x`)).status).toBe(404);
      const ready = await fetch(`${lane}/api/checkout/ready`);
      expect([ready.status, await ready.json()]).toEqual([200, { ready: true }]);
    });
  });
});

describe('B52: an item that cannot be bought is named to the app', () => {
  const GONE = '00000000-0000-4000-8000-000000000002';
  const GONE_TOO = '00000000-0000-4000-8000-000000000003';
  const add = (...ids: string[]) => ({ ...BODY, items: [...BODY.items, ...ids.map((id) => ({ product_id: id, name: `Rice ${id.slice(-1)}`, price: 40, quantity: 1 }))] });
  const master = (id: string, is_active = true) => ({ id, discounted_price: 40, is_loose: false, is_active });

  it('sold by no open shop nearby: 400 with a code and exactly those ids, and no order', async () => {
    const db = database(null, (c) => (c.table === 'master_products' ? ok([master(PRODUCT), master(GONE)]) : undefined));
    await serve([checkoutApp], async ([lane]) => {
      const res = await post(`${lane}/api/checkout/place`, 'co-gone-item-1', add(GONE));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Product(s) not available from any store near you: Rice 2',
        code: 'ITEMS_UNAVAILABLE',
        product_ids: [GONE],
      });
    });
    expect(db.orders).toHaveLength(0);
  });

  it('taken off the catalogue: every such item is named, not only the first', async () => {
    database(null, (c) => (c.table === 'master_products' ? ok([master(PRODUCT), master(GONE, false)]) : undefined));
    await serve([checkoutApp], async ([lane]) => {
      const res = await post(`${lane}/api/checkout/place`, 'co-gone-item-2', add(GONE, GONE_TOO));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'ITEMS_UNAVAILABLE', product_ids: [GONE, GONE_TOO], error: 'Product(s) not available: Rice 2, Rice 3' });
    });
  });
});

describe('no answer while the order is being written', () => {
  const noAnswer = { data: null, error: { message: 'AbortError: timed out', code: '' }, status: 0 } as Result;
  const call = async (key: string) => {
    vi.spyOn(contingency, 'isShutdownActive').mockResolvedValue(false);
    const res = mockRes();
    await placeCheckout({ body: structuredClone(BODY), headers: { 'idempotency-key': key }, customerId: CUSTOMER } as unknown as Request, res as never);
    return res;
  };

  it('finds the order that was written and answers with it', async () => {
    const db = database((write) => { write(); return noAnswer; });
    const res = await call('co-lost-answer');
    expect(res.statusCode).toBe(201);
    expect(db.orders).toHaveLength(1);
    expect(db.claims.get('key:co-lost-answer')).toBe('order-1');
  });

  it('keeps the claim when the outcome is unknown, so a retry cannot place a second order', async () => {
    const db = database(() => noAnswer);
    const res = await call('co-unknown-1');
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'ORDER_IN_PROGRESS' });
    expect(db.claims.has('key:co-unknown-1')).toBe(true);
    expect(new OrderOutcomeUnknownError()).toBeInstanceOf(Error);
  });

  it('a refusal by the database still frees the claim at once', async () => {
    const db = database(() => ({ data: null, error: { message: 'NO_STORES', code: 'P0001' }, status: 400 }) as Result);
    await call('co-refused-1');
    expect(db.claims.has('key:co-refused-1')).toBe(false);
  });
});

describe('paying again after an answer was lost', () => {
  const EARLIER = { id: 'order-earlier', order_code: 'NN-9', customer_id: CUSTOMER, total_amount: 95, subtotal_amount: 80, payment_status: 'pending' };
  const SINCE = '2026-12-25T09:58:00+00:00';
  const takeover = (c: Call) => (c.table === 'rpc:claim_order_placement' ? ok([{ out_claimed: true, out_order_id: null, out_unfinished_since: SINCE }]) : undefined);
  const heldBy = (c: Call) => (c.table === 'rpc:claim_order_placement' ? ok([{ out_claimed: false, out_order_id: EARLIER.id }]) : undefined);
  /** The first attempt used the customer's only go at this coupon. */
  const couponUsed = (c: Call) =>
    c.table === 'coupons' ? ok([{ id: 'cp1', code: 'ONCE', is_active: true, valid_from: '2026-01-01T00:00:00Z', valid_until: null, min_order_value: 0, usage_limit: null, usage_count: 1, per_user_limit: 1, coupon_type: 'flat', discount_value: 10 }]) :
    c.table === 'coupon_redemptions' ? ok([{ id: 'r1' }]) : undefined;
  const pay = async (extra: Record<string, unknown> = {}) => {
    vi.spyOn(contingency, 'isShutdownActive').mockResolvedValue(false);
    const res = mockRes();
    await placeCheckout({ body: { ...structuredClone(BODY), ...extra }, headers: { 'idempotency-key': 'co-again-1' }, customerId: CUSTOMER } as unknown as Request, res as never);
    return res;
  };

  it('finds the order the unfinished attempt wrote, instead of placing another', async () => {
    const db = database(null, (c) => takeover(c) ?? couponUsed(c) ?? (c.table === 'customer_orders' ? ok([EARLIER]) : undefined));
    const res = await pay({ coupon_id: 'cp1' });
    expect(res.statusCode).toBe(201);
    expect(res.body).toMatchObject({ id: EARLIER.id, order_number: 'NN-9' });
    expect(db.fake.on('rpc:place_broadcast_order')).toHaveLength(0);
    expect(db.claims.get('key:co-again-1')).toBe(EARLIER.id);
    expect(db.fake.on('customer_orders')[0].filters).toEqual(expect.arrayContaining([
      ['eq', 'customer_id', CUSTOMER], ['eq', 'total_amount', 95], ['gte', 'created_at', SINCE], ['neq', 'status', 'order_cancelled'],
    ]));
  });

  it('places the order when the unfinished attempt wrote none', async () => {
    const db = database(null, takeover);
    const res = await pay();
    expect(res.statusCode).toBe(201);
    expect(db.orders).toHaveLength(1);
  });

  it('does not place a second order when the first cannot be looked up', async () => {
    const db = database(null, (c) => takeover(c) ?? (c.table === 'customer_orders' ? { data: null, error: { message: 'timed out' } } : undefined));
    const res = await pay();
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'ORDER_IN_PROGRESS' });
    expect(db.fake.on('rpc:place_broadcast_order')).toHaveLength(0);
    expect(db.fake.on('order_placement_claims', 'delete')).toHaveLength(0);
  });

  it("answers with the order already placed, not 'You have already used this coupon'", async () => {
    const db = database(null, (c) => heldBy(c) ?? couponUsed(c) ?? (c.table === 'customer_orders' ? ok([EARLIER]) : undefined));
    const res = await pay({ coupon_id: 'cp1' });
    expect(res.statusCode).toBe(201);
    expect(res.body).toMatchObject({ id: EARLIER.id });
    expect(db.fake.on('rpc:place_broadcast_order')).toHaveLength(0);
  });
});

describe('deadlines', () => {
  /** A connection that never answers, as after an instance resumes with a dead socket. */
  const deadSocket = () => vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => new Promise((_resolve, reject) => {
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
  }));
  /** Real AbortSignal.timeout, 1000x faster, with the requested deadlines recorded. */
  const fastClock = () => {
    const real = AbortSignal.timeout.bind(AbortSignal);
    return vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => real(ms / 1000));
  };
  // The real client, so its own retry loop is part of the test.
  const read = async () => {
    const { createClient } = await import('@supabase/supabase-js');
    return createClient('http://db.test', 'k', { global: { fetch: instrumentedFetch } }).from('stores').select('id');
  };

  it('a stalled read ends at its deadline instead of being repeated four times', async () => {
    const net = deadSocket();
    const clock = fastClock();
    const { error } = await read();
    expect(error?.message).toMatch(/^AbortError/);
    expect(net).toHaveBeenCalledTimes(1);
    expect(clock.mock.calls).toEqual([[DB_CALL_TIMEOUT_MS]]);
  });

  it('while placing an order: 4 s, one more try, then an answer', async () => {
    const net = deadSocket();
    const clock = fastClock();
    const { error } = await withCheckoutReads(read);
    expect(error?.message).toMatch(/^AbortError/);
    expect(net).toHaveBeenCalledTimes(2);
    expect(clock.mock.calls.map(([ms]) => ms)).toEqual(CHECKOUT_READ_TIMEOUTS_MS);
  });

  it('never repeats a write', async () => {
    const net = deadSocket();
    fastClock();
    await expect(withCheckoutReads(() => instrumentedFetch('http://db.test/rpc/place', { method: 'POST' }))).rejects.toThrow();
    expect(net).toHaveBeenCalledTimes(1);
  });

  it('a slow GST registry does not hold the order', async () => {
    vi.useFakeTimers();
    vi.spyOn(contingency, 'isShutdownActive').mockResolvedValue(false);
    vi.spyOn(gst, 'verifyGstin').mockReturnValue(new Promise(() => {}));
    const placed = vi.spyOn(databaseService, 'placeCheckoutOrder').mockResolvedValue({ id: 'o1' } as never);
    installFakeSupabase(supabaseAdmin, () => ok([{ out_claimed: true, out_order_id: null }]));
    const res = mockRes();
    const done = placeCheckout({ body: { ...BODY, gstin: '27AAPFU0939F1ZV' }, headers: {}, customerId: CUSTOMER } as unknown as Request, res as never);
    await vi.advanceTimersByTimeAsync(CHECKOUT_GSTIN_WAIT_MS);
    await done;
    expect(placed).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(201);
  });
});
