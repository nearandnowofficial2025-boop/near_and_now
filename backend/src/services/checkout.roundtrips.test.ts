/**
 * placeCheckoutOrder (B5, perf/optimisation-2026-10-05 part 2) — the payment
 * path. Locks: the order returned, the exact place_multi_store_order payload,
 * the duplicate-order shortcut, which error wins at every failure point and
 * when several fail together, and the post-order side effects. Then the
 * number of sequential DB round trips.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { supabaseAdmin } from '../config/database.js';
import { AppError } from '../utils/httpError.js';
import { databaseService } from './database.service.js';
import { notificationService } from './notification.service.js';
import { installFakeSupabase, type Call, type Result } from '../test/fakeSupabase.js';

const ok = (data: unknown): Result => ({ data, error: null });
const fail = (message: string): Result => ({ data: null, error: { message } });
const KOLKATA = { lat: 22.5726, lng: 88.3639 };
const northOf = (km: number) => ({ latitude: KOLKATA.lat + km / 111.195, longitude: KOLKATA.lng });
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(notificationService, 'notifyShopkeeperNewOrder').mockResolvedValue(undefined);
});
afterEach(() => vi.restoreAllMocks());

type Fail = 'orderCode' | 'stores' | 'noStores' | 'stock' | 'prices' | 'couponInvalid' | 'duplicate' | 'couponUsedUp' | 'placeFails';

function setup(fails: Fail[] = []) {
  const has = (f: Fail) => fails.includes(f);
  return (c: Call): Result | undefined => {
    switch (c.table) {
      case 'rpc:generate_next_order_number':
        return has('orderCode') ? fail('sequence unavailable') : ok('NN20261005-0042');
      case 'stores':
        if (has('stores')) return fail('stores down');
        return ok(has('noStores') ? [] : [{ id: 'S1', ...northOf(0.8) }, { id: 'S2', ...northOf(2.1) }]);
      case 'products':
        if (has('stock')) return fail('stock down');
        return ok([
          { id: 'p-s1-1', store_id: 'S1', master_product_id: U(1) },
          { id: 'p-s1-2', store_id: 'S1', master_product_id: U(2) },
          { id: 'p-s2-3', store_id: 'S2', master_product_id: U(3) },
        ]);
      case 'master_products':
        if (has('prices')) return fail('prices down');
        return ok([
          { id: U(1), discounted_price: 40, gst_rate: 5, is_loose: false, min_quantity: null, max_quantity: null, is_active: true },
          { id: U(2), discounted_price: 25.5, gst_rate: 0, is_loose: true, min_quantity: null, max_quantity: null, is_active: true },
          { id: U(3), discounted_price: 100, gst_rate: 12, is_loose: false, min_quantity: 1, max_quantity: 5, is_active: true },
        ]);
      case 'coupons':
        if (c.filters.some(([m, col]) => m === 'eq' && col === 'id')) return ok([{ code: 'SAVE10' }]);
        if (has('couponInvalid')) return ok([]);
        return ok([{ id: 'cp1', code: 'SAVE10', is_active: true, valid_from: '2026-01-01T00:00:00Z', valid_until: null, min_order_value: 0, usage_limit: null, usage_count: 0, per_user_limit: 3, applies_to_first_n_orders: null, coupon_type: 'percent', discount_value: 10, max_discount: null }]);
      case 'coupon_redemptions':
        return ok([]);
      case 'customer_orders':
        if (c.op === 'select' && has('duplicate')) {
          return ok([{ id: 'dup-1', payment_status: 'pending', total_amount: 246, subtotal_amount: 256.5, delivery_fee: 0, discount_amount: 25.65, gstin: null, gstin_business_name: null, receiver_name: null, receiver_phone: null, receiver_address: null, tip_amount: 0, created_at: '2026-10-05T09:59:50Z', order_code: 'NN20261005-0041' }]);
        }
        return ok([]);
      case 'rpc:place_broadcast_order':
        if (has('placeFails')) return fail('place_broadcast_order failed');
        return ok({ id: 'order-1', placed_at: '2026-10-05T10:00:00Z' });
      case 'rpc:record_coupon_redemption_if_available':
        return ok(has('couponUsedUp') ? null : 'redemption-1'); // the reservation id, or null at a limit (B19)
      case 'rpc:release_coupon_redemption':
        return ok(true);
      case 'rpc:attach_coupon_redemption':
        return ok(true);
      default:
        return undefined;
    }
  };
}

// Catalogue prices include GST (utils/catalogPrice.ts): Milk 40 × 2 + loose
// Rice 25.5 × 3 + Ghee 100 = 256.5; SAVE10 takes 25.65; + ₹9.50 + ₹5.50 fees
// = 245.85, which the apps round to 246.
const ORDER = {
  user_id: '00000000-0000-0000-0000-000000000001',
  customer_name: 'Asha',
  customer_phone: '+919999999999',
  order_total: 246,
  subtotal: 256.5,
  delivery_fee: 0,
  payment_status: 'pending',
  payment_method: 'cod',
  coupon_id: 'cp1',
  items: [
    { product_id: U(1), name: 'Milk', price: 1, quantity: 2 },
    { product_id: U(2), name: 'Rice (loose)', price: 1, quantity: 3 },
    { product_id: U(3), name: 'Ghee', price: 1, quantity: 1 },
  ],
  shipping_address: { address: '1 Park St', latitude: KOLKATA.lat, longitude: KOLKATA.lng },
};

async function place(fails: Fail[] = [], order: Record<string, unknown> = ORDER, latencyMs?: number) {
  const fake = installFakeSupabase(supabaseAdmin, setup(fails), latencyMs ? { latencyMs } : {});
  try {
    const result = await databaseService.placeCheckoutOrder(order as never);
    return { fake, result, error: null as string | null };
  } catch (e) {
    return { fake, result: null, error: (e as Error).message };
  }
}

describe('placeCheckoutOrder', () => {
  it('returns the same order and writes the same payload', async () => {
    const { fake, result, error } = await place();
    expect(error).toBeNull();
    expect(JSON.stringify(result, null, 1)).toMatchSnapshot('result');
    // delivery_otp is a fresh random 4-digit code per order: check its shape, then mask it.
    const payload = structuredClone(fake.on('rpc:place_broadcast_order')[0].payload) as { p_customer_order: { delivery_otp: string } };
    expect(payload.p_customer_order.delivery_otp).toMatch(/^\d{4}$/);
    payload.p_customer_order.delivery_otp = '####';
    expect(JSON.stringify(payload, null, 1)).toMatchSnapshot('place payload');
    expect(fake.on('rpc:record_coupon_redemption_if_available')).toHaveLength(1);
  });

  // 2026-11-08: catalogue prices include GST, so items are charged as stored.
  it('charges catalogue prices as stored, with no GST added on top', async () => {
    const { fake, error } = await place();
    expect(error).toBeNull();
    const payload = fake.on('rpc:place_broadcast_order')[0].payload as {
      p_customer_order: { subtotal_amount: number; total_amount: number };
      p_items: Array<{ product_name: string; unit_price: number }>;
    };
    const prices = Object.fromEntries(payload.p_items.map((i) => [i.product_name, i.unit_price]));
    expect(prices).toEqual({ Milk: 40, 'Rice (loose)': 25.5, Ghee: 100 });
    expect(payload.p_customer_order.subtotal_amount).toBe(256.5);
    expect(payload.p_customer_order.total_amount).toBe(246);
  });

  // App builds from before 2026-11-08 add GST on top and send a higher total;
  // the order is placed at the server's total instead.
  it('charges the server total when the app sends a higher one', async () => {
    const oldAppTotal = 279.15; // the same cart priced with GST added on top
    const { fake, result, error } = await place([], { ...ORDER, order_total: oldAppTotal });
    expect(error).toBeNull();
    expect(result?.order_total).toBe(246);
    const co = (fake.on('rpc:place_broadcast_order')[0].payload as { p_customer_order: { total_amount: number } }).p_customer_order;
    expect(co.total_amount).toBe(246);
    // The double-tap check looks for the total actually stored, not the client's.
    const dedupes = fake.on('customer_orders', 'select').filter((c) => c.filters.some(([m, col]) => m === 'eq' && col === 'total_amount'));
    expect(dedupes.some((c) => c.filters.some(([m, col, v]) => m === 'eq' && col === 'total_amount' && v === 246))).toBe(true);
  });

  it('keeps a total within ₹1 of the server total as sent (rounding)', async () => {
    const { result, error } = await place([], { ...ORDER, order_total: 246.5 });
    expect(error).toBeNull();
    expect(result?.order_total).toBe(246.5);
  });

  it('returns the recent duplicate instead of placing again', async () => {
    const { fake, result } = await place(['duplicate']);
    expect(JSON.stringify(result, null, 1)).toMatchSnapshot('duplicate result');
    expect(fake.on('rpc:place_broadcast_order')).toHaveLength(0);
  });

  it('the same error wins at every failure point, alone and combined', async () => {
    const cases: Record<string, [Fail[], Record<string, unknown>?]> = {
      orderCode: [['orderCode']],
      stores: [['stores']],
      noStores: [['noStores']],
      stock: [['stock']],
      prices: [['prices']],
      couponInvalid: [['couponInvalid']],
      'orderCode+noStores+prices': [['orderCode', 'noStores', 'prices']],
      'stores+prices': [['stores', 'prices']],
      'noStores+prices': [['noStores', 'prices']],
      'stock+prices': [['stock', 'prices']],
      'prices+couponInvalid': [['prices', 'couponInvalid']],
      'orderCode+malformedItem': [['orderCode'], { ...ORDER, items: [{ product_id: 'not-a-uuid', name: 'Junk', price: 1, quantity: 1 }] }],
      malformedItem: [[], { ...ORDER, items: [{ product_id: 'not-a-uuid', name: 'Junk', price: 1, quantity: 1 }] }],
      'malformedItem+stores': [['stores'], { ...ORDER, items: [{ product_id: 'not-a-uuid', name: 'Junk', price: 1, quantity: 1 }] }],
      unknownProduct: [[], { ...ORDER, items: [{ product_id: U(9), name: 'Saffron', price: 1, quantity: 1 }] }],
      tooMany: [[], { ...ORDER, items: [{ product_id: U(3), name: 'Ghee', price: 1, quantity: 9 }] }],
      totalTooLow: [[], { ...ORDER, order_total: 10 }],
      'couponInvalid+totalTooLow': [['couponInvalid'], { ...ORDER, order_total: 10 }],
      splitMismatch: [[], { ...ORDER, split_upi_amount: 100, split_cash_amount: 1 }],
    };
    const outcomes: Record<string, string | null> = {};
    for (const [name, [fails, order]] of Object.entries(cases)) {
      const { error, fake } = await place(fails, order);
      outcomes[name] = error;
      expect(fake.on('rpc:place_broadcast_order'), name).toHaveLength(0);
    }
    expect(JSON.stringify(outcomes, null, 1)).toMatchSnapshot('errors');
  });

  it('never copies an inline data: image into order_items (2026-10-26); links are kept', async () => {
    const inline = `data:image/jpeg;base64,${'A'.repeat(4000)}`;
    const { fake, error } = await place([], {
      ...ORDER,
      items: [
        { product_id: U(1), name: 'Milk', price: 1, quantity: 2, image: inline },
        { product_id: U(2), name: 'Rice (loose)', price: 1, quantity: 3, image: 'https://cdn.example.com/rice.jpg' },
        { product_id: U(3), name: 'Ghee', price: 1, quantity: 1 },
      ],
    });
    expect(error).toBeNull();
    const payload = fake.on('rpc:place_broadcast_order')[0].payload as {
      p_items: Array<{ product_name: string; image_url: string | null }>;
    };
    const images = Object.fromEntries(payload.p_items.map((i) => [i.product_name, i.image_url]));
    expect(images).toEqual({ Milk: null, 'Rice (loose)': 'https://cdn.example.com/rice.jpg', Ghee: null });
  });

  // 2026-10-27: a split whose UPI share is 0 was stored as an unpaid online
  // order — hidden from stores, then cancelled as abandoned.
  it('stores an all-cash split as cash on delivery, with the plain delivery note', async () => {
    const total = ORDER.order_total;
    const { fake, error } = await place([], {
      ...ORDER,
      payment_method: 'Split — Cash ₹279 + UPI ₹0',
      split_cash_amount: total,
      split_upi_amount: 0,
      notes: 'Ring the bell',
    });
    expect(error).toBeNull();
    const co = (fake.on('rpc:place_broadcast_order')[0].payload as { p_customer_order: { payment_method: string; notes: string | null } }).p_customer_order;
    expect(co.payment_method).toBe('cod');
    expect(co.notes).toBe('Ring the bell');
  });

  it('keeps a real split (UPI share > 0) as an online payment with its amounts', async () => {
    const total = ORDER.order_total;
    const { fake, error } = await place([], {
      ...ORDER,
      payment_method: 'Split — Cash ₹179 + UPI ₹100',
      split_cash_amount: total - 100,
      split_upi_amount: 100,
    });
    expect(error).toBeNull();
    const co = (fake.on('rpc:place_broadcast_order')[0].payload as { p_customer_order: { payment_method: string; notes: string } }).p_customer_order;
    expect(co.payment_method).toBe('razorpay');
    expect(JSON.parse(co.notes)).toMatchObject({ split_upi_amount: 100 });
  });

  it("prefixes the order code with today's Indian date (00:30 IST is already the next day)", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-26T19:00:00Z')); // 00:30 IST, 27 Oct
    try {
      const { fake } = await place();
      expect(fake.on('rpc:generate_next_order_number')[0].payload).toEqual({ prefix_input: 'NN20261027' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads nothing past an invalid item list (as before)', async () => {
    const { fake } = await place([], { ...ORDER, items: [{ product_id: 'not-a-uuid', name: 'Junk', price: 1, quantity: 1 }] });
    expect(fake.calls.map((c) => c.table)).toEqual(['rpc:generate_next_order_number']);
  });

  // B19: the coupon is reserved before the order exists.
  it('refuses with 409 COUPON_USED_UP and places nothing when the coupon was just used up', async () => {
    const fake = installFakeSupabase(supabaseAdmin, setup(['couponUsedUp']));
    const err = await databaseService.placeCheckoutOrder(ORDER as never).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err).toMatchObject({ status: 409, code: 'COUPON_USED_UP' });
    expect(fake.on('rpc:place_broadcast_order')).toHaveLength(0);
  });

  it('gives the reservation back when placing the order fails', async () => {
    const { fake, error } = await place(['placeFails']);
    expect(error).toMatch(/place_broadcast_order failed/);
    expect(fake.on('rpc:release_coupon_redemption')[0].payload).toMatchObject({ p_redemption_id: 'redemption-1' });
    expect(fake.on('rpc:attach_coupon_redemption')).toHaveLength(0);
  });

  it('round trips: 8 sequential for a checkout with a coupon (was 11)', async () => {
    // 8, not 7, since B19: the coupon is reserved before placing and the order attached after (the old
    // post-placement record was one call, and always failed). Correct coupon limits cost one round trip.
    const { fake, error } = await place([], ORDER, 15);
    expect(error).toBeNull();
    expect(fake.roundTrips()).toBe(8);
    const reserve = fake.on('rpc:record_coupon_redemption_if_available')[0];
    expect(reserve.payload).toMatchObject({ p_coupon_id: 'cp1', p_order_id: null });
    expect(fake.on('rpc:attach_coupon_redemption')[0].payload).toMatchObject({ p_redemption_id: 'redemption-1', p_order_id: 'order-1' });
  });
});

// Internal payment-test items (master_products.fees_waived, 2026-11-19): a
// cart of only those pays no platform/handling fee; one normal item and both
// fees apply as usual.
describe('placeCheckoutOrder — fees_waived test items', () => {
  const withTestItem = (c: Call): Result | undefined =>
    c.table === 'master_products'
      ? ok([
          { id: U(1), discounted_price: 1, gst_rate: 0, is_loose: false, min_quantity: 1, max_quantity: 5, is_active: true, fees_waived: true },
          { id: U(3), discounted_price: 100, gst_rate: 12, is_loose: false, min_quantity: 1, max_quantity: 5, is_active: true, fees_waived: false },
        ])
      : setup()(c);
  const TEST_ORDER = { ...ORDER, coupon_id: undefined, items: [{ product_id: U(1), name: 'Payment Test Item ₹1', price: 1, quantity: 1 }] };

  async function placeWith(order: Record<string, unknown>) {
    const fake = installFakeSupabase(supabaseAdmin, withTestItem);
    try {
      const result = await databaseService.placeCheckoutOrder(order as never);
      return { fake, result, error: null as string | null };
    } catch (e) {
      return { fake, result: null, error: (e as Error).message };
    }
  }
  const totalOf = (fake: ReturnType<typeof installFakeSupabase>) =>
    (fake.on('rpc:place_broadcast_order')[0].payload as { p_customer_order: { total_amount: number } }).p_customer_order.total_amount;

  it('charges only the item price for a cart of test items', async () => {
    const { fake, error } = await placeWith({ ...TEST_ORDER, order_total: 1 });
    expect(error).toBeNull();
    expect(totalOf(fake)).toBe(1);
  });

  it('charges the item price when an app that still adds the fees sends ₹16', async () => {
    const { fake, result, error } = await placeWith({ ...TEST_ORDER, order_total: 16 });
    expect(error).toBeNull();
    expect(result?.order_total).toBe(1);
    expect(totalOf(fake)).toBe(1);
  });

  it('keeps both fees when a normal item is in the cart', async () => {
    const mixed = { ...TEST_ORDER, items: [...TEST_ORDER.items, { product_id: U(3), name: 'Ghee', price: 1, quantity: 1 }] };
    const ok116 = await placeWith({ ...mixed, order_total: 116 });
    expect(ok116.error).toBeNull();
    expect(totalOf(ok116.fake)).toBe(116);
    const short = await placeWith({ ...mixed, order_total: 101 });
    expect(short.error).toMatch(/does not match item prices/);
  });
});
