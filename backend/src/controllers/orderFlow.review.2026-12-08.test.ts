/**
 * Order-flow review, 8 Dec 2026 (docs/bug-register-2026-12.md):
 *  B23  an admin moving an order past pickup by hand left the shops' allocations at 'accepted'
 *  B24  the last pickup code wrote "picked up" with no status guard
 *  B26  nobody was told when an order sat ready with no rider
 *  O12  "Mark delivered" waited for the customer's push
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Request } from 'express';
import { supabaseAdmin } from '../config/database.js';
import { notificationService } from '../services/notification.service.js';
import { invoiceService } from '../services/invoice.service.js';
import { DeliveryPartnerController } from './deliveryPartner.controller.js';
import { OrdersController } from './orders.controller.js';
import { ShopkeeperController, alertOrdersWaitingForRider, shopAllocationStatus, WAITING_FOR_RIDER_ALERT_TYPE } from './shopkeeper.controller.js';
import { installFakeSupabase, hasFilter, mockRes, type Call, type Result } from '../test/fakeSupabase.js';

const ok = (data: unknown): Result => ({ data, error: null });
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(notificationService, 'sendOrderNotification').mockResolvedValue(undefined);
  vi.spyOn(invoiceService, 'generateForOrder').mockResolvedValue({ invoiceId: 'inv1', invoiceNumber: 'INV-1' });
});
afterEach(() => vi.restoreAllMocks());

// ---------------------------------------------------------------------------
describe('B23: what a shop sees for an allocation that lags behind its order', () => {
  it('the order decides once it is handed over, finished or cancelled', () => {
    expect(shopAllocationStatus('accepted', 'ready_for_pickup')).toBe('accepted');
    expect(shopAllocationStatus('accepted', 'picking_up')).toBe('accepted'); // this stop may still be waiting
    expect(shopAllocationStatus('accepted', 'order_picked_up')).toBe('picked_up');
    expect(shopAllocationStatus('accepted', 'in_transit')).toBe('picked_up');
    expect(shopAllocationStatus('accepted', 'order_delivered')).toBe('picked_up');
    expect(shopAllocationStatus('accepted', 'order_cancelled')).toBe('cancelled');
    expect(shopAllocationStatus('pending_acceptance', 'order_delivered')).toBe('rejected');
    expect(shopAllocationStatus('pending_acceptance', 'pending_at_store')).toBe('pending_acceptance');
    expect(shopAllocationStatus('rejected', 'order_delivered')).toBe('rejected');
  });

  const allocations = [
    { id: 'a-ready', order_id: 'o1', store_id: 's1', sequence_number: 1, pickup_code: '1111', status: 'accepted', accepted_item_ids: ['i1'], accepted_at: '2026-12-08T10:00:00Z', created_at: '2026-12-08T10:00:00Z' },
    { id: 'a-done', order_id: 'o2', store_id: 's1', sequence_number: 1, pickup_code: '2222', status: 'accepted', accepted_item_ids: ['i2'], accepted_at: '2026-12-08T09:00:00Z', created_at: '2026-12-08T09:00:00Z' },
    { id: 'a-handed', order_id: 'o3', store_id: 's1', sequence_number: 1, pickup_code: '3333', status: 'accepted', accepted_item_ids: ['i3'], accepted_at: '2026-12-08T08:00:00Z', created_at: '2026-12-08T08:00:00Z' },
  ];
  const order = (id: string, status: string) => ({
    id, order_code: `NN-${id}`, status, total_amount: 100, delivery_address: 'Garia', delivery_latitude: 22.47, delivery_longitude: 88.39,
    placed_at: '2026-12-08T08:00:00Z', receiver_name: null, receiver_phone: null, receiver_address: null,
    payment_status: 'pending', payment_method: 'cod', updated_at: '2026-12-08T08:00:00Z',
  });
  const list = async (query: Record<string, string>) => {
    installFakeSupabase(supabaseAdmin, (c: Call) => {
      if (c.table === 'order_store_allocations') {
        const statuses = (c.filters.find(([m, col]) => m === 'in' && col === 'status')?.[2] as string[]) ?? [];
        return ok(allocations.filter((a) => statuses.includes(a.status)));
      }
      if (c.table === 'order_store_offers') return ok([]);
      if (c.table === 'customer_orders') return ok([order('o1', 'ready_for_pickup'), order('o2', 'order_delivered'), order('o3', 'order_picked_up')]);
      if (c.table === 'order_items') return ok([]);
      if (c.table === 'stores') return ok([{ id: 's1', name: 'Jana', latitude: 22.47, longitude: 88.39 }]);
      return undefined;
    });
    const res = mockRes();
    await new ShopkeeperController().getIncomingOrders({ query, shopkeeperStoreIds: ['s1'] } as unknown as Request, res as never);
    return (res.body as { orders: Array<Record<string, unknown>> }).orders;
  };

  it("the active list (the shop's Active tab and Home count) leaves out orders already handed over", async () => {
    const orders = await list({ active: 'true' });
    expect(orders.map((o) => o.allocation_id)).toEqual(['a-ready']);
    expect(orders[0]).toMatchObject({ alloc_status: 'accepted', pickup_code: '1111' });
  });

  it('the full list shows them as picked up, without the pickup code', async () => {
    const byId = Object.fromEntries((await list({})).map((o) => [o.allocation_id, o]));
    expect(byId['a-done']).toMatchObject({ alloc_status: 'picked_up', pickup_code: null });
    expect(byId['a-handed']).toMatchObject({ alloc_status: 'picked_up', pickup_code: null });
    expect(byId['a-ready']).toMatchObject({ alloc_status: 'accepted', pickup_code: '1111' });
  });

  it("an admin's manual \"picked up\" closes the shops' open pickups", async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c: Call) => {
      if (c.table === 'customer_orders' && c.op === 'select') return ok({ id: 'o1', status: 'delivery_partner_assigned', assigned_driver_id: 'r1' });
      if (c.table === 'customer_orders' && c.op === 'update') return ok({ id: 'o1', status: 'order_picked_up' });
      return undefined;
    });
    const res = mockRes();
    await new OrdersController().updateOrderStatus(
      { params: { orderId: 'o1' }, body: { status: 'order_picked_up' } } as unknown as Request,
      res as never
    );
    expect(res.statusCode).toBe(200);
    const [closed] = fake.on('order_store_allocations', 'update');
    expect(closed.payload).toMatchObject({ status: 'picked_up' });
    expect(hasFilter(closed, 'eq', 'order_id', 'o1')).toBe(true);
    expect(hasFilter(closed, 'eq', 'status', 'accepted')).toBe(true); // a declined store's row is left alone
  });

  it("a manual move that is not past pickup leaves the shops' allocations alone", async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c: Call) => {
      if (c.table === 'customer_orders' && c.op === 'select') return ok({ id: 'o1', status: 'store_accepted', assigned_driver_id: null });
      if (c.table === 'customer_orders' && c.op === 'update') return ok({ id: 'o1', status: 'preparing_order' });
      return undefined;
    });
    await new OrdersController().updateOrderStatus(
      { params: { orderId: 'o1' }, body: { status: 'preparing_order' } } as unknown as Request,
      mockRes() as never
    );
    expect(fake.on('order_store_allocations', 'update')).toHaveLength(0);
  });

  it('the rider reaches the delivery step on an order an admin marked picked up', async () => {
    installFakeSupabase(supabaseAdmin, (c: Call) => {
      if (c.table === 'customer_orders') {
        return ok({ id: 'o1', order_code: 'NN1', status: 'order_picked_up', total_amount: 100, payment_method: 'razorpay', notes: null, assigned_driver_id: 'r1' });
      }
      if (c.table === 'order_store_allocations') {
        return ok([{ id: 'a1', store_id: 's1', sequence_number: 1, status: 'accepted', pickup_code: '1111', accepted_item_ids: [], accepted_at: null, picked_up_at: null }]);
      }
      if (c.table === 'stores' || c.table === 'order_items' || c.table === 'order_addition_requests') return ok([]);
      return undefined;
    });
    const res = mockRes();
    await new DeliveryPartnerController().getPickupSequence({ params: { orderId: 'o1' }, riderId: 'r1' } as unknown as Request, res as never);
    const body = res.body as { order: { all_picked_up: boolean }; stops: Array<Record<string, unknown>> };
    expect(body.order.all_picked_up).toBe(true);
    expect(body.stops[0]).toMatchObject({ picked_up: true, pickup_code_required: false, status: 'picked_up' });
  });
});

// ---------------------------------------------------------------------------
describe('B24: the last pickup code', () => {
  function world(orderStatus: string) {
    return installFakeSupabase(supabaseAdmin, (c: Call) => {
      if (c.table === 'customer_orders' && c.op === 'select') return ok({ id: 'o1', status: orderStatus });
      if (c.table === 'order_store_allocations' && c.op === 'select' && String(c.columns).includes('pickup_code')) {
        return ok({ id: 'a1', pickup_code: '4321', status: 'accepted' });
      }
      if (c.table === 'order_store_allocations' && c.op === 'select') return ok([]); // nothing left to collect
      return undefined;
    });
  }
  const verify = async () => {
    const res = mockRes();
    await new DeliveryPartnerController().verifyPickupCode(
      { params: { orderId: 'o1', allocationId: 'a1' }, body: { code: '4321' }, riderId: 'r1' } as unknown as Request,
      res as never
    );
    return res;
  };

  it('moves the order on only from the pickup stage, and never stamps a closed store row', async () => {
    const fake = world('picking_up');
    const res = await verify();
    expect(res.body).toMatchObject({ success: true, all_stores_done: true });
    const [orderWrite] = fake.on('customer_orders', 'update');
    expect(orderWrite.payload).toMatchObject({ status: 'order_picked_up' });
    expect(hasFilter(orderWrite, 'in', 'status', ['delivery_partner_assigned', 'picking_up'])).toBe(true);
    const [storeWrite] = fake.on('store_orders', 'update');
    expect(hasFilter(storeWrite, 'neq', 'status', 'order_cancelled')).toBe(true);
  });

  it('a code typed after an admin delivered the order changes nothing', async () => {
    const fake = world('order_delivered');
    const res = await verify();
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ success: true, already_done: true });
    expect(fake.calls.filter((c) => c.op !== 'select')).toHaveLength(0);
  });

  it('a cancelled order refuses the code', async () => {
    const fake = world('order_cancelled');
    const res = await verify();
    expect(res.statusCode).toBe(409);
    expect(fake.calls.filter((c) => c.op !== 'select')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
describe('B26: orders ready with no rider are raised with the admins', () => {
  const NOW = Date.parse('2026-12-08T12:00:00Z');
  const minsAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();

  function world(history: Array<{ customer_order_id: string; created_at: string }>, sent: Array<Record<string, unknown>> = []) {
    const stored = new Set<string>(); // the primary key: one row per id
    return installFakeSupabase(supabaseAdmin, (c: Call) => {
      if (c.table === 'order_status_history') return ok(history);
      if (c.table === 'admin_notifications' && c.op === 'select') return ok(sent.map((data) => ({ data })));
      if (c.table === 'admin_notifications' && c.op === 'upsert') {
        const added = (c.payload as Array<{ id: string }>).filter((r) => !stored.has(r.id));
        added.forEach((r) => stored.add(r.id));
        return ok(added.map(({ id }) => ({ id })));
      }
      if (c.table === 'customer_orders') return ok([{ id: 'o1', order_code: 'NN1' }, { id: 'o2', order_code: 'NN2' }]);
      return undefined;
    });
  }

  it('nothing before 5 minutes, and no alert lookup at all', async () => {
    const fake = world([{ customer_order_id: 'o1', created_at: minsAgo(3) }]);
    expect(await alertOrdersWaitingForRider(['o1'], NOW)).toBe(0);
    expect(fake.on('admin_notifications')).toHaveLength(0);
  });

  it('one alert at 5 minutes, counted from the latest "ready for pickup"', async () => {
    const fake = world([
      { customer_order_id: 'o1', created_at: minsAgo(40) }, // a rider took it and released it since
      { customer_order_id: 'o1', created_at: minsAgo(6) },
    ]);
    expect(await alertOrdersWaitingForRider(['o1'], NOW)).toBe(1);
    const [insert] = fake.on('admin_notifications', 'upsert');
    expect(insert.payload).toEqual([
      expect.objectContaining({
        type: WAITING_FOR_RIDER_ALERT_TYPE,
        title: 'Order #NN1 is waiting for a rider',
        data: { order_id: 'o1', order_code: 'NN1', ready_at: minsAgo(6), minutes: 5 },
      }),
    ]);
  });

  it('is not repeated by the next sweep, and sends the 15-minute one once due', async () => {
    const history = [{ customer_order_id: 'o1', created_at: minsAgo(16) }];
    const fiveSent = { order_id: 'o1', ready_at: minsAgo(16), minutes: 5 };
    const fake = world(history, [fiveSent]);
    expect(await alertOrdersWaitingForRider(['o1'], NOW)).toBe(1);
    expect((fake.on('admin_notifications', 'upsert')[0].payload as Array<{ title: string }>)[0].title).toBe('Order #NN1 still has no rider');

    const again = world(history, [fiveSent, { ...fiveSent, minutes: 15 }]);
    expect(await alertOrdersWaitingForRider(['o1'], NOW)).toBe(0);
    expect(again.on('admin_notifications').filter((c) => c.op !== 'select')).toHaveLength(0);
  });

  it('B53: two sweeps at the same moment raise it once', async () => {
    const fake = world([
      { customer_order_id: 'o1', created_at: minsAgo(6) },
      { customer_order_id: 'o2', created_at: minsAgo(6) },
    ]);
    const sent = await Promise.all([alertOrdersWaitingForRider(['o1', 'o2'], NOW), alertOrdersWaitingForRider(['o1', 'o2'], NOW)]);
    expect(sent.sort()).toEqual([0, 2]); // one sweep raises both orders, the other neither
    const [a, b] = fake.on('admin_notifications', 'upsert').map((c) => (c.payload as Array<{ id: string }>).map((r) => r.id));
    expect(a).toEqual(b);
    expect(new Set(a).size).toBe(2);
    expect(a[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

// ---------------------------------------------------------------------------
describe("O12: the rider's \"Mark delivered\" does not wait for the customer's push", () => {
  it('answers while the push is still being sent', async () => {
    vi.spyOn(notificationService, 'sendOrderNotification').mockImplementation(() => new Promise(() => {}));
    installFakeSupabase(supabaseAdmin, (c: Call) => {
      if (c.table === 'delivery_partners') return ok({ is_approved: true, is_online: true, status: 'active' });
      if (c.table === 'customer_orders' && c.op === 'select' && String(c.columns).includes('delivery_otp_verified_at')) {
        return ok({ delivery_otp_verified_at: '2026-12-08T11:59:00Z' });
      }
      if (c.table === 'customer_orders' && c.op === 'update') return ok([{ id: 'o1' }]);
      return undefined; // settlement reads find nothing: no payout or cash record in this test
    });
    const res = mockRes();
    await new DeliveryPartnerController().markDelivered({ params: { orderId: 'o1' }, riderId: 'r1' } as unknown as Request, res as never);
    await flush();
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ success: true });
    expect(notificationService.sendOrderNotification).toHaveBeenCalledWith('o1', 'order_delivered');
  });
});
