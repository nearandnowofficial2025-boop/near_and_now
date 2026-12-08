/**
 * B20 (docs/bug-register-2026-12.md): an admin marking an order delivered by hand (PATCH /api/orders/:id/status,
 * e.g. when the rider's app failed) paid the rider but skipped the doorstep cash record for a COD order, so the
 * rider's cash ledger missed it, and wrote no invoice. Both paths now run settleDeliveredOrder.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Request } from 'express';
import { supabaseAdmin } from '../config/database.js';
import { notificationService } from '../services/notification.service.js';
import { invoiceService } from '../services/invoice.service.js';
import { settleDeliveredOrder } from './deliveryPartner.controller.js';
import { OrdersController } from './orders.controller.js';
import { installFakeSupabase, mockRes, type Call, type Result } from '../test/fakeSupabase.js';

const ok = (data: unknown): Result => ({ data, error: null });
const COD_ORDER = { id: 'o1', customer_id: 'c1', order_code: 'NN100', tip_amount: 20, total_amount: 250, payment_method: 'cod', notes: null };

let savedFlag: string | undefined;
beforeEach(() => {
  savedFlag = process.env.COD_COLLECTION_ENABLED;
  process.env.COD_COLLECTION_ENABLED = 'true';
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(notificationService, 'sendOrderNotification').mockResolvedValue(undefined);
  vi.spyOn(invoiceService, 'generateForOrder').mockResolvedValue({ invoiceId: 'inv1', invoiceNumber: 'INV-1' });
});
afterEach(() => {
  if (savedFlag === undefined) delete process.env.COD_COLLECTION_ENABLED; else process.env.COD_COLLECTION_ENABLED = savedFlag;
  vi.restoreAllMocks();
});

function world(extra: (c: Call) => Result | undefined = () => undefined) {
  return installFakeSupabase(supabaseAdmin, (c) => {
    const hit = extra(c);
    if (hit) return hit;
    if (c.table === 'customer_orders' && c.op === 'select') return ok(COD_ORDER);
    if (c.table === 'delivery_partners_payouts' && c.op === 'select') return ok(null);
    if (c.table === 'order_store_allocations') return ok({ store_id: 's1' });
    if (c.table === 'order_addition_requests') return ok([]);
    if (c.table === 'order_cod_collections' && c.op === 'select') return ok(null);
    if (c.table === 'order_cod_collections' && c.op === 'insert') return ok({ customer_order_id: 'o1', status: 'cash_collected' });
    return undefined;
  });
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('settleDeliveredOrder', () => {
  it('pays the rider, records the COD cash and writes the invoice', async () => {
    const fake = world();
    await settleDeliveredOrder('o1', 'r1');
    await settle();
    expect(fake.on('delivery_partners_payouts', 'insert')[0].payload).toMatchObject({ partner_user_id: 'r1', customer_order_id: 'o1', amount: 37 });
    expect(fake.on('order_cod_collections', 'insert')[0].payload).toMatchObject({ customer_order_id: 'o1', rider_id: 'r1', status: 'cash_collected', amount_collected: 250 });
    expect(invoiceService.generateForOrder).toHaveBeenCalledWith('o1');
  });

  it('with no rider, only writes the invoice', async () => {
    const fake = world();
    await settleDeliveredOrder('o1', null);
    await settle();
    expect(fake.on('delivery_partners_payouts', 'insert')).toHaveLength(0);
    expect(fake.on('order_cod_collections', 'insert')).toHaveLength(0);
    expect(invoiceService.generateForOrder).toHaveBeenCalledWith('o1');
  });
});

describe('admin marks an order delivered by hand', () => {
  it('runs the same settlement as the rider: pay, cash record, invoice', async () => {
    const fake = world((c) => {
      if (c.table === 'customer_orders' && c.op === 'select' && String(c.columns).includes('assigned_driver_id') && !String(c.columns).includes('tip_amount')) {
        return ok({ id: 'o1', status: 'order_picked_up', assigned_driver_id: 'r1' });
      }
      if (c.table === 'customer_orders' && c.op === 'update') return ok({ ...COD_ORDER, status: 'order_delivered', assigned_driver_id: 'r1' });
      if (c.op === 'update' || c.table === 'order_status_history') return ok(null);
      return undefined;
    });
    const res = mockRes();
    await new OrdersController().updateOrderStatus(
      { params: { orderId: 'o1' }, body: { status: 'order_delivered' } } as unknown as Request,
      res as never
    );
    for (let i = 0; i < 5; i++) await settle();
    expect(res.statusCode).toBe(200);
    expect(fake.on('order_cod_collections', 'insert')).toHaveLength(1);
    expect(fake.on('delivery_partners_payouts', 'insert')).toHaveLength(1);
    expect(invoiceService.generateForOrder).toHaveBeenCalledWith('o1');
  });
});
