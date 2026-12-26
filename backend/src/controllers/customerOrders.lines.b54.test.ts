/**
 * B54, B55, B57 (docs/bug-register-2026-12.md).
 *
 * B54: lines no shop holds (waiting, cancelled or dropped as unavailable) were never sent to the customer.
 * B55: the app matches a product through `products.master_product_id`, which was never sent, so Reorder found nothing.
 * B57: an admin's status change could overwrite a cancellation that landed at the same moment.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Request } from 'express';

vi.mock('../services/notification.service.js', () => ({ notificationService: { sendOrderNotification: vi.fn(async () => {}) } }));

import { supabaseAdmin } from '../config/database.js';
import { databaseService } from '../services/database.service.js';
import { notificationService } from '../services/notification.service.js';
import { OrdersController } from './orders.controller.js';
import { DeliveryPartnerController } from './deliveryPartner.controller.js';
import { getOrderDetail } from './adminOps.controller.js';
import { installFakeSupabase, hasFilter, mockRes, type Call, type Result } from '../test/fakeSupabase.js';

const ok = (data: unknown): Result => ({ data, error: null });
afterEach(() => vi.restoreAllMocks());

const line = (name: string, extra: object = {}) => ({
  id: `i-${name}`, product_name: name, product_id: `store-row-${name}`, master_product_id: `master-${name}`, item_status: 'confirmed', ...extra,
});
const waiting = (name: string) => line(name, { product_id: null, item_status: 'pending' });
const dropped = (name: string) => line(name, { product_id: null, item_status: 'unavailable' });

interface Sent {
  store_orders: Array<{ id: string; store_id: string | null; status: string; order_items: Array<{ product_name: string; products?: unknown }> }>;
  unassigned_items: Array<{ product_name: string; item_status: string }>;
}
/** What every build of the app lists: the lines of the stores. */
const listed = (o: Sent) => o.store_orders.flatMap((so) => so.order_items.map((i) => i.product_name));

/** The same order through each of the three reads the customer app uses. */
async function readAll(order: object, allocations: object[] = []): Promise<Sent[]> {
  const fake = installFakeSupabase(supabaseAdmin, (c: Call) => {
    if (c.table === 'customer_orders') return ok([structuredClone(order)]);
    if (c.table === 'order_store_allocations') return ok(allocations);
    return undefined;
  });
  const list = (await databaseService.getCustomerOrders('c1')) as unknown as Sent[];
  const one = (await databaseService.getOrderById('o1')) as unknown as Sent;
  const tracked = (await databaseService.getOrderTracking('o1', 'c1')) as unknown as Sent;
  for (const read of fake.on('customer_orders')) {
    expect(read.columns).toContain('unassigned_items:order_items!order_items_customer_order_id_fkey');
    expect(hasFilter(read, 'is', 'unassigned_items.store_order_id', null)).toBe(true);
  }
  return [list[0], one, tracked];
}

describe('B54: every line of an order reaches the customer', () => {
  it('an order still waiting for a shop lists its items, with no store and nothing accepted', async () => {
    for (const o of await readAll({ id: 'o1', status: 'pending_at_store', store_orders: [], unassigned_items: [waiting('Milk'), waiting('Rice')] })) {
      expect(listed(o)).toEqual(['Milk', 'Rice']);
      expect(o.store_orders).toHaveLength(1);
      expect(o.store_orders[0]).toMatchObject({ store_id: null, status: 'pending_at_store' });
      expect(o.unassigned_items).toEqual([]); // not sent twice
    }
  });

  it('a cancelled order no shop took lists its items', async () => {
    for (const o of await readAll({ id: 'o1', status: 'order_cancelled', store_orders: [], unassigned_items: [dropped('Milk'), waiting('Rice')] })) {
      expect(listed(o)).toEqual(['Milk', 'Rice']);
    }
  });

  it('a delivered order keeps a dropped item apart, so an older app does not show it as delivered', async () => {
    const order = {
      id: 'o1', status: 'order_delivered',
      store_orders: [{ id: 'so1', store_id: 's1', status: 'order_delivered', order_items: [line('Milk')] }],
      unassigned_items: [dropped('Rice')],
    };
    for (const o of await readAll(order, [{ store_id: 's1', status: 'picked_up' }])) {
      expect(listed(o)).toEqual(['Milk']);
      expect(o.store_orders).toHaveLength(1); // one shop stays one shop
      expect(o.unassigned_items).toMatchObject([{ product_name: 'Rice', item_status: 'unavailable' }]);
    }
  });

  it('an order whose only shop let go of its items still lists them', async () => {
    const order = {
      id: 'o1', status: 'pending_at_store',
      store_orders: [{ id: 'so1', store_id: 's1', status: 'order_cancelled', order_items: [] }],
      unassigned_items: [waiting('Milk'), dropped('Rice')],
    };
    const [list, one, tracked] = await readAll(order, [{ store_id: 's1', status: 'rejected' }]);
    for (const o of [list, one, tracked]) {
      expect(listed(o)).toEqual(['Milk']);
      expect(o.store_orders).toHaveLength(1);
      expect(o.unassigned_items).toMatchObject([{ product_name: 'Rice' }]);
    }
    expect(tracked.store_orders[0].store_id).toBeNull(); // the shop that declined is not shown
  });

  it('an order that does not exist is still null', async () => {
    installFakeSupabase(supabaseAdmin, () => ok([]));
    expect(await databaseService.getOrderById('nope')).toBeNull();
    expect(await databaseService.getOrderTracking('nope', 'c1')).toBeNull();
  });
});

describe('B55: each line carries its catalogue product', () => {
  it('in the shape the app reads, on store lines and on lines without a store', async () => {
    const order = {
      id: 'o1', status: 'order_delivered',
      store_orders: [{ id: 'so1', store_id: 's1', status: 'order_delivered', order_items: [line('Milk'), line('Old', { master_product_id: null })] }],
      unassigned_items: [dropped('Rice')],
    };
    for (const o of await readAll(order)) {
      expect(o.store_orders[0].order_items[0].products).toEqual({ master_product_id: 'master-Milk' });
      expect(o.store_orders[0].order_items[1].products).toBeUndefined();
      expect(o.unassigned_items[0]).toMatchObject({ products: { master_product_id: 'master-Rice' } });
    }
  });
});

describe('the other reads of an order\'s lines', () => {
  it('the admin detail lists the lines no store holds', async () => {
    installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'customer_orders') return ok({ id: 'o1', status: 'pending_at_store', total_amount: 100 });
      if (c.table === 'order_items' && hasFilter(c, 'eq', 'customer_order_id', 'o1')) return ok([{ store_order_id: null, product_name: 'Milk', quantity: 1, unit_price: 30, item_status: 'pending' }]);
      return ok(c.terminal ? null : []);
    });
    const res = mockRes();
    await getOrderDetail({ params: { id: 'o1' } } as unknown as Request, res as never);
    expect((res.body as { unassigned_items: unknown[] }).unassigned_items).toEqual([{ name: 'Milk', unit: null, price: 30, quantity: 1, status: 'pending' }]);
  });

  it('the rider\'s single order leaves out dropped items', async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'store_orders') return ok([{ store_id: 's1' }]);
      if (c.table === 'customer_orders') return ok({ id: 'o1', status: 'in_transit' });
      return ok(c.terminal ? null : []);
    });
    await new DeliveryPartnerController().getOrderById({ params: { orderId: 'o1' }, riderId: 'r1' } as unknown as Request, mockRes() as never);
    expect(hasFilter(fake.on('order_items')[0], 'neq', 'item_status', 'unavailable')).toBe(true);
  });
});

describe('B57: an admin status change that loses the race', () => {
  /** The order as the admin's request read it, and what it has become by the time the write runs. */
  async function change(now: string) {
    vi.mocked(notificationService.sendOrderNotification).mockClear();
    const fake = installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table !== 'customer_orders') return undefined;
      if (c.op === 'select') return ok({ id: 'o1', status: 'store_accepted', assigned_driver_id: null });
      const guard = c.filters.find(([m, col]) => m === 'eq' && col === 'status');
      return ok(!guard || guard[2] === now ? [{ id: 'o1', status: 'preparing_order' }] : []);
    });
    const res = mockRes();
    await new OrdersController().updateOrderStatus({ params: { orderId: 'o1' }, body: { status: 'preparing_order' } } as unknown as Request, res as never);
    return { fake, res };
  }

  it('leaves a just-cancelled order cancelled and tells the admin', async () => {
    const { fake, res } = await change('order_cancelled');
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({ code: 'ORDER_CHANGED' });
    expect(fake.on('store_orders', 'update')).toHaveLength(0);
    expect(fake.on('order_status_history', 'insert')).toHaveLength(0);
    expect(notificationService.sendOrderNotification).not.toHaveBeenCalled();
  });

  it('goes through when nothing changed in between', async () => {
    const { fake, res } = await change('store_accepted');
    expect(res.statusCode).toBe(200);
    expect(fake.on('store_orders', 'update')).toHaveLength(1);
  });
});
