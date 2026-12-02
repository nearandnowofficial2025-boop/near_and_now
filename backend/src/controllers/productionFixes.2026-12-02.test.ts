/**
 * 2026-12-02 production fixes: one checkout = one order, orders waiting for a
 * rider are re-offered, the pickup code cannot be skipped, a customer can
 * cancel only until a rider is assigned, and an admin cannot put an order
 * into a rider stage with no rider.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Request } from 'express';
import { supabaseAdmin } from '../config/database.js';
import { databaseService } from '../services/database.service.js';
import { notificationService } from '../services/notification.service.js';
import * as contingency from '../services/contingency.service.js';
import { claimKeyFor, claimOrderPlacement } from '../utils/orderPlacementGuard.js';
import { DeliveryPartnerController } from './deliveryPartner.controller.js';
import { OrdersController } from './orders.controller.js';
import { redispatchWaitingOrders, broadcastToNearbyDrivers } from './shopkeeper.controller.js';
import { installFakeSupabase, mockRes, type Call, type Result } from '../test/fakeSupabase.js';

const ok = (data: unknown): Result => ({ data, error: null });
const KOLKATA = { lat: 22.5726, lng: 88.3639 };

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(contingency, 'isShutdownActive').mockResolvedValue(false);
});
afterEach(() => vi.restoreAllMocks());

describe('order placement claim', () => {
  const cart = { items: [{ id: 'p1', quantity: 2 }, { id: 'p2', quantity: 1 }], order_total: 340, payment_method: 'cod' };

  it('gives the same cart the same key whatever the item order, and a different cart a different key', () => {
    const shuffled = { ...cart, items: [...cart.items].reverse() };
    expect(claimKeyFor(cart, undefined)).toBe(claimKeyFor(shuffled, undefined));
    expect(claimKeyFor({ ...cart, order_total: 341 }, undefined)).not.toBe(claimKeyFor(cart, undefined));
    expect(claimKeyFor({ ...cart, payment_method: 'razorpay' }, undefined)).not.toBe(claimKeyFor(cart, undefined));
  });

  it("uses the app's Idempotency-Key when it is a sane one, and ignores junk", () => {
    expect(claimKeyFor(cart, 'checkout-7f3a9c21')).toBe('key:checkout-7f3a9c21');
    expect(claimKeyFor(cart, 'x')).toMatch(/^cart:/);
    expect(claimKeyFor(cart, 'a b;drop table')).toMatch(/^cart:/);
  });

  it('is unavailable, never an error, when the claims function is missing', async () => {
    installFakeSupabase(supabaseAdmin, (c) => (c.table === 'rpc:claim_order_placement' ? { data: null, error: { message: 'function does not exist' } } : undefined));
    expect(await claimOrderPlacement('c1', 'k')).toEqual({ state: 'unavailable' });
  });

  const place = (res: ReturnType<typeof mockRes>) =>
    new OrdersController().placeCheckout({ body: cart, headers: {}, customerId: 'c1' } as unknown as Request, res as never);

  it('first attempt places the order and records it on the claim', async () => {
    const placed = vi.spyOn(databaseService, 'placeCheckoutOrder').mockResolvedValue({ id: 'o1' } as never);
    const fake = installFakeSupabase(supabaseAdmin, (c) => (c.table === 'rpc:claim_order_placement' ? ok([{ out_claimed: true, out_order_id: null }]) : ok(null)));
    const res = mockRes();
    await place(res);
    expect(res.statusCode).toBe(201);
    expect(placed).toHaveBeenCalledTimes(1);
    expect(placed.mock.calls[0][1]).not.toHaveProperty('knownDuplicateOrderId');
    expect(fake.on('order_placement_claims', 'update')[0].payload).toEqual({ order_id: 'o1' });
  });

  it('a repeat of a finished checkout is answered with the first order, not a new one', async () => {
    const placed = vi.spyOn(databaseService, 'placeCheckoutOrder').mockResolvedValue({ id: 'o1' } as never);
    const fake = installFakeSupabase(supabaseAdmin, (c) => (c.table === 'rpc:claim_order_placement' ? ok([{ out_claimed: false, out_order_id: 'o1' }]) : ok(null)));
    const res = mockRes();
    await place(res);
    expect(res.statusCode).toBe(201);
    expect(placed.mock.calls[0][1]).toMatchObject({ knownDuplicateOrderId: 'o1' });
    expect(fake.on('order_placement_claims', 'update')).toHaveLength(0);
  });

  it('a repeat while the first is still running waits, then answers 409 instead of placing a second order', async () => {
    vi.useFakeTimers();
    const placed = vi.spyOn(databaseService, 'placeCheckoutOrder').mockResolvedValue({ id: 'o2' } as never);
    installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'rpc:claim_order_placement') return ok([{ out_claimed: false, out_order_id: null }]);
      if (c.table === 'order_placement_claims') return ok({ order_id: null });
      return ok(null);
    });
    const res = mockRes();
    const done = place(res);
    await vi.advanceTimersByTimeAsync(20 * 600 + 100);
    await done;
    vi.useRealTimers();
    expect(res.statusCode).toBe(409);
    expect((res.body as any).code).toBe('ORDER_IN_PROGRESS');
    expect(placed).not.toHaveBeenCalled();
  });

  it('releases the claim when placing fails, so the customer can try again at once', async () => {
    vi.spyOn(databaseService, 'placeCheckoutOrder').mockRejectedValue(new Error('No store nearby has these items'));
    const fake = installFakeSupabase(supabaseAdmin, (c) => (c.table === 'rpc:claim_order_placement' ? ok([{ out_claimed: true, out_order_id: null }]) : ok(null)));
    const res = mockRes();
    await place(res);
    expect(res.statusCode).toBe(400);
    expect(fake.on('order_placement_claims', 'delete')).toHaveLength(1);
  });

  it('places the order as before when the guard is unavailable', async () => {
    const placed = vi.spyOn(databaseService, 'placeCheckoutOrder').mockResolvedValue({ id: 'o1' } as never);
    installFakeSupabase(supabaseAdmin, (c) => (c.table === 'rpc:claim_order_placement' ? { data: null, error: { message: 'missing' } } : ok(null)));
    const res = mockRes();
    await place(res);
    expect(res.statusCode).toBe(201);
    expect(placed).toHaveBeenCalledTimes(1);
  });
});

describe('orders waiting for a rider are offered again', () => {
  const world = (existingOffers: unknown[]) => (c: Call) => {
    if (c.table === 'customer_orders') return ok([{ id: 'o1' }]);
    if (c.table === 'order_store_allocations') return ok({ store_id: 's1' });
    if (c.table === 'stores') return ok({ latitude: KOLKATA.lat, longitude: KOLKATA.lng });
    if (c.table === 'driver_locations') return ok([{ delivery_partner_id: 'r1', latitude: KOLKATA.lat + 0.01, longitude: KOLKATA.lng }, { delivery_partner_id: 'r2', latitude: KOLKATA.lat + 0.02, longitude: KOLKATA.lng }]);
    if (c.table === 'delivery_partners') return ok([{ user_id: 'r1', expo_push_token: 't1' }, { user_id: 'r2', expo_push_token: 't2' }]);
    if (c.table === 'driver_order_offers' && c.op === 'select') return ok(existingOffers);
    return ok(null);
  };

  it('offers a waiting order to the riders near its store', async () => {
    const push = vi.spyOn(notificationService, 'sendExpoPushBatchToDrivers').mockResolvedValue(undefined as never);
    const fake = installFakeSupabase(supabaseAdmin, world([]));
    expect(await redispatchWaitingOrders()).toBe(1);
    const waiting = fake.on('customer_orders', 'select')[0];
    expect(waiting.filters).toEqual(expect.arrayContaining([['eq', 'status', 'ready_for_pickup'], ['is', 'assigned_driver_id', null]]));
    expect(fake.on('driver_order_offers', 'upsert')[0].payload).toEqual([
      { order_id: 'o1', driver_id: 'r1', status: 'pending' },
      { order_id: 'o1', driver_id: 'r2', status: 'pending' },
    ]);
    await new Promise((r) => setTimeout(r, 0));
    expect(push.mock.calls[0][0]).toHaveLength(2);
  });

  it('does not ping a rider every minute who already has the offer; only the newly offered one', async () => {
    const push = vi.spyOn(notificationService, 'sendExpoPushBatchToDrivers').mockResolvedValue(undefined as never);
    installFakeSupabase(supabaseAdmin, world([{ driver_id: 'r1', status: 'pending' }]));
    await redispatchWaitingOrders();
    await new Promise((r) => setTimeout(r, 0));
    expect(push.mock.calls[0][0]).toEqual([{ user_id: 'r2', expo_push_token: 't2' }]);
  });

  it('fails loudly when the offers cannot be written', async () => {
    vi.spyOn(notificationService, 'sendExpoPushBatchToDrivers').mockResolvedValue(undefined as never);
    installFakeSupabase(supabaseAdmin, (c) => (c.table === 'driver_order_offers' && c.op === 'upsert' ? { data: null, error: { message: 'permission denied' } } : world([])(c)));
    await expect(broadcastToNearbyDrivers('o1')).rejects.toThrow(/could not write rider offers/);
  });
});

describe('pickup needs the shop\'s code', () => {
  const ctrl = new DeliveryPartnerController();
  const req = () => ({ params: { orderId: 'o1' }, riderId: 'r1', body: {} }) as unknown as Request;

  afterEach(() => { delete process.env.REQUIRE_PICKUP_CODE; });

  it('with the flag off (default), an old rider app can still pick up without the code', async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'delivery_partners') return ok({ is_approved: true, status: 'active', is_online: true });
      if (c.table === 'order_store_allocations') return ok([{ id: 'a1', status: 'accepted' }]);
      if (c.table === 'customer_orders' && c.op === 'update') return ok([{ id: 'o1' }]);
      return ok(null);
    });
    const res = mockRes();
    await ctrl.markPickedUp(req(), res as never);
    expect(res.statusCode ?? 200).toBe(200);
    expect(fake.on('customer_orders', 'update')).toHaveLength(1);
  });

  it('refuses "picked up" while a store has not had its code entered, and changes nothing', async () => {
    process.env.REQUIRE_PICKUP_CODE = 'true';
    const fake = installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'delivery_partners') return ok({ is_approved: true, status: 'active', is_online: true });
      if (c.table === 'order_store_allocations') return ok([{ id: 'a1', status: 'accepted' }]);
      return ok(null);
    });
    const res = mockRes();
    await ctrl.markPickedUp(req(), res as never);
    expect(res.statusCode).toBe(409);
    expect((res.body as any).code).toBe('PICKUP_CODE_REQUIRED');
    expect(fake.on('customer_orders', 'update')).toHaveLength(0);
  });

  it('allows it once every store is picked up by code', async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'delivery_partners') return ok({ is_approved: true, status: 'active', is_online: true });
      if (c.table === 'order_store_allocations') return ok([]);
      if (c.table === 'customer_orders' && c.op === 'update') return ok([{ id: 'o1' }]);
      return ok(null);
    });
    const res = mockRes();
    await ctrl.markPickedUp(req(), res as never);
    expect(res.statusCode ?? 200).toBe(200);
    expect(fake.on('customer_orders', 'update')).toHaveLength(1);
  });
});

describe('customer cancel: until a rider is assigned', () => {
  const cancel = async (order: Record<string, unknown>) => {
    vi.spyOn(databaseService, 'getOrderById').mockResolvedValue({ id: 'o1', customer_id: 'c1', ...order } as never);
    const cancelOrder = vi.spyOn(databaseService, 'cancelOrder').mockResolvedValue({ id: 'o1' } as never);
    const res = mockRes();
    await new OrdersController().cancelOrder({ params: { orderId: 'o1' }, customerId: 'c1' } as unknown as Request, res as never);
    return { res, cancelOrder };
  };

  it.each(['pending_at_store', 'store_accepted', 'preparing_order', 'ready_for_pickup'])('allowed at %s with no rider', async (status) => {
    const { res, cancelOrder } = await cancel({ status, assigned_driver_id: null });
    expect((res.body as any).success).toBe(true);
    expect(cancelOrder).toHaveBeenCalledWith('o1');
  });

  it.each(['delivery_partner_assigned', 'picking_up', 'order_picked_up', 'in_transit'])('refused at %s', async (status) => {
    const { res, cancelOrder } = await cancel({ status, assigned_driver_id: null });
    expect(res.statusCode).toBe(400);
    expect(cancelOrder).not.toHaveBeenCalled();
  });

  it('refused when the order row carries a rider, whatever the status says', async () => {
    const { res, cancelOrder } = await cancel({ status: 'ready_for_pickup', assigned_driver_id: 'r1' });
    expect(res.statusCode).toBe(400);
    expect(cancelOrder).not.toHaveBeenCalled();
  });
});

describe('admin status change', () => {
  it('refuses a rider stage on an order no rider has', async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c) => (c.table === 'customer_orders' && c.op === 'select' ? ok({ id: 'o1', status: 'ready_for_pickup', assigned_driver_id: null }) : ok(null)));
    const res = mockRes();
    await new OrdersController().updateOrderStatus({ params: { orderId: 'o1' }, body: { status: 'delivery_partner_assigned' } } as unknown as Request, res as never);
    expect(res.statusCode).toBe(409);
    expect((res.body as any).code).toBe('NO_RIDER_ASSIGNED');
    expect(fake.on('customer_orders', 'update')).toHaveLength(0);
  });
});
