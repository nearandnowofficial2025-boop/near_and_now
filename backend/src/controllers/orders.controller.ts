import { claimKeyFor, claimOrderPlacement, claimStatus, completeOrderPlacement, releaseOrderPlacement } from '../utils/orderPlacementGuard.js';
import { isShutdownActive, SHUTDOWN_CUSTOMER_MESSAGE } from '../services/contingency.service.js';
import { Request, Response } from 'express';
import { randomInt } from 'crypto';
import {
  databaseService,
  CHECKOUT_PRICE_MISMATCH_MESSAGE,
  CHECKOUT_UPDATE_APP_MESSAGE,
} from '../services/database.service.js';
import { supabaseAdmin } from '../config/database.js';
import { notificationService } from '../services/notification.service.js';
import { settleDeliveredOrder } from './deliveryPartner.controller.js';
import { broadcastToNearbyDrivers } from './shopkeeper.controller.js';
import { resolveOrderLine, type OrderLineMaster } from '../utils/quantity.js';
import { AppError, sendError } from '../utils/httpError.js';
import { runInBackground } from '../utils/background.js';
import { gstinRejectionMessage, verifyGstin } from '../services/gstVerification.service.js';
import { haversineKm } from '../utils/geo.js';
import { isPastPickup } from '../utils/orderStages.js';
import { PLACEMENT_RADIUS_KM } from '../services/storeAllocation.service.js';

// Normal forward order-of-progress, excluding order_cancelled (which is a
// valid transition from any non-terminal status, not a sequence position).
// Used by updateOrderStatus to reject a backward move.
const ORDER_STATUS_SEQUENCE = [
  'pending_at_store',
  'store_accepted',
  'preparing_order',
  'ready_for_pickup',
  'delivery_partner_assigned',
  'picking_up',
  'order_picked_up',
  'in_transit',
  'order_delivered',
] as const;

/** Maps an order status to the customer-facing push notification type, if any. */
function mapOrderStatusToNotificationType(status: string): string | null {
  switch (status) {
    case 'store_accepted':
    case 'preparing_order':
      return 'order_confirmed';
    case 'delivery_partner_assigned':
    case 'order_picked_up':
    case 'in_transit':
      return 'order_shipped';
    case 'order_delivered':
      return 'order_delivered';
    case 'order_cancelled':
      return 'order_cancelled';
    default:
      return null;
  }
}

// A second attempt at a checkout waits this long for the first to finish: 20 x 600 ms.
const HELD_CLAIM_POLLS = 20;
const HELD_CLAIM_POLL_MS = 600;

export class OrdersController {
  /** Checkout flow from web app — uses service role on server (RLS-safe). */
  async placeCheckout(req: Request, res: Response) {
    try {
      // Emergency shutdown (services/contingency.service.ts): no new orders until Master Reset.
      if (await isShutdownActive()) {
        return res.status(503).json({ error: SHUTDOWN_CUSTOMER_MESSAGE, code: 'PLATFORM_SHUTDOWN' });
      }
      // Never trust the client-sent user_id — the order must belong to whoever
      // actually authenticated (requireCustomer), not whoever the body claims.
      const body = { ...req.body, user_id: req.customerId };

      // Live GSTIN check (2026-10-02). The route already enforced format +
      // check character; this asks the GST registry. A cancelled/suspended/
      // unknown GSTIN is refused (it would go on a tax invoice), and an Active
      // one gets the registry's legal name instead of whatever was typed. If
      // the check can't run (no key, provider down, out of credits) the order
      // goes through unchanged — checkout is never blocked on the provider.
      if (body.gstin) {
        const v = await verifyGstin(body.gstin);
        const rejection = gstinRejectionMessage(v);
        if (rejection) return res.status(400).json({ error: rejection, field: 'gstin' });
        if (v.result === 'active' && v.legalName) body.gstin_business_name = v.legalName;
        if (v.result === 'unavailable') console.warn('[placeCheckout] GSTIN not verified (accepted)', { gstin: v.gstin, reason: v.reason });
      }

      // Customer app builds from 2026-11-17 on send their build number; the
      // checkout uses it to tell an outdated app to update (loose area prices).
      const appBuild = Number(req.headers?.['x-app-build']);
      const client = { appBuild: Number.isInteger(appBuild) && appBuild > 0 ? appBuild : null };

      // One checkout, one order: a second attempt at the same cart while the
      // first is still running waits for it and gets the first one's order.
      const customerId = req.customerId as string;
      const claimKey = claimKeyFor(body, req.headers?.['idempotency-key']);
      let claim = await claimOrderPlacement(customerId, claimKey);
      if (claim.state === 'held') {
        let orderId = claim.orderId;
        for (let i = 0; !orderId && i < HELD_CLAIM_POLLS; i++) {
          await new Promise((resolve) => setTimeout(resolve, HELD_CLAIM_POLL_MS));
          const status = await claimStatus(customerId, claimKey);
          if (status.state === 'placed') orderId = status.orderId;
          if (status.state === 'gone') {
            // The first attempt failed and gave the claim back: this request
            // takes it and places the order now instead of waiting out the loop.
            claim = await claimOrderPlacement(customerId, claimKey);
            if (claim.state === 'held') orderId = claim.orderId;
            else break;
          }
        }
        if (claim.state === 'held' && !orderId) {
          return res.status(409).json({
            error: 'Your order is already being placed. Check My Orders in a moment before trying again.',
            code: 'ORDER_IN_PROGRESS',
          });
        }
        if (claim.state === 'held' && orderId) {
          const order = await databaseService.placeCheckoutOrder(body, { ...client, knownDuplicateOrderId: orderId });
          // That order had been cancelled, so this placed a new one: the claim now stands for it.
          if (order.id !== orderId) await completeOrderPlacement(customerId, claimKey, order.id);
          return res.status(201).json(order);
        }
      }

      let order;
      try {
        order = await databaseService.placeCheckoutOrder(body, client);
      } catch (placeError) {
        if (claim.state === 'claimed') await releaseOrderPlacement(customerId, claimKey);
        throw placeError;
      }
      if (claim.state === 'claimed') await completeOrderPlacement(customerId, claimKey, order.id);
      res.status(201).json(order);
    } catch (error: unknown) {
      console.error('Error placing checkout order:', error);
      const msg = error instanceof Error ? error.message : 'Failed to place order';
      // Prices moved under the cart: a 4xx, so every app shows the message
      // (apps replace any 5xx with a generic "something went wrong").
      if (msg === CHECKOUT_PRICE_MISMATCH_MESSAGE || msg === CHECKOUT_UPDATE_APP_MESSAGE) {
        return res.status(409).json({ error: msg, code: 'PRICE_CHANGED' });
      }
      // A refusal that carries its own 4xx (coupon refusals, B19) keeps it: apps replace any 5xx with generic text.
      const status = error instanceof AppError && error.status < 500 ? error.status :
        msg.includes('not available') ||
        msg.includes('No store') ||
        msg.includes('verify delivery') ||
        msg.includes('No valid products') ||
        msg.includes('No items') ||
        msg.includes('verify your email') ||
        msg.includes('Invalid quantity') ||
        msg.includes('Quantity for') ||
        msg.includes('Split payment amounts')
          ? 400
          : 500;
      res.status(status).json({ error: msg });
    }
  }

  async createOrder(req: Request, res: Response) {
    try {
      if (await isShutdownActive()) {
        return res.status(503).json({ error: SHUTDOWN_CUSTOMER_MESSAGE, code: 'PLATFORM_SHUTDOWN' });
      }
      const {
        delivery_address,
        delivery_latitude,
        delivery_longitude,
        payment_method,
        notes,
        coupon_id,
        cart_items
      } = req.body;
      // Never trust the client-sent customer_id — the order must belong to
      // whoever actually authenticated (requireCustomer), not whoever the body claims.
      const customer_id = req.customerId;

      if (!customer_id || !delivery_address || !delivery_latitude || !delivery_longitude) {
        return res.status(400).json({ error: 'Missing required fields' });
      }

      // SECURITY-010: never trust cart_items[].unit_price from the request body —
      // a client can set an arbitrary/near-zero price per line item. Overwrite with
      // the real catalog price (admin-controlled, on master_products), looked up via
      // each item's store-scoped products row. Same pricing as placeCheckoutOrder:
      // catalogUnitPrice() — discounted_price as stored, which already includes GST.
      const productIds = [...new Set(cart_items.map((it: any) => it.product_id))];
      // Require the parent store to be online (is_active) and admin-approved
      // (is_approved) — same gate the customer-facing display paths enforce
      // (frontend/src/services/supabase.ts::fetchProductRows), so an order
      // can't be created for a store that's offline or was never approved.
      const { data: productRows, error: productsError } = await supabaseAdmin
        .from('products')
        .select('id, store_id, master_product_id, stores!inner(is_active, is_approved, deleted_at, latitude, longitude)')
        .in('id', productIds)
        .eq('is_active', true)
        .is('deleted_at', null)
        .eq('stores.is_active', true)
        .eq('stores.is_approved', true)
        .is('stores.deleted_at', null);
      if (productsError) {
        throw new Error('Failed to verify product prices');
      }
      const productById = new Map((productRows || []).map((row: any) => [row.id, row]));

      // This path trusts the client's store choice (unlike /place, which plans
      // the split server-side), so it must at least enforce the same service
      // radius: every chosen store has to be within PLACEMENT_RADIUS_KM of the
      // delivery point. Without this a client could order from any store in
      // the country. (2026-10-04 audit)
      for (const row of (productRows || []) as any[]) {
        const st = row.stores;
        const km = st?.latitude != null && st?.longitude != null
          ? haversineKm(Number(delivery_latitude), Number(delivery_longitude), Number(st.latitude), Number(st.longitude))
          : Infinity;
        if (!(km <= PLACEMENT_RADIUS_KM)) {
          return res.status(400).json({ error: 'One of the selected stores does not deliver to this address.' });
        }
      }

      const masterProductIds = [...new Set((productRows || []).map((row: any) => row.master_product_id))];
      const { data: masterPriceRows, error: masterPriceError } = await supabaseAdmin
        .from('master_products')
        .select('id, discounted_price, gst_rate, is_loose, min_quantity, max_quantity, piece_weight_g')
        .in('id', masterProductIds);
      if (masterPriceError) {
        throw new Error('Failed to verify product prices');
      }
      const masterById = new Map<string, OrderLineMaster>();
      for (const row of masterPriceRows || []) masterById.set(row.id, row as OrderLineMaster);

      const trustedCartItems = cart_items.map((item: any) => {
        const product = productById.get(item.product_id);
        if (!product || product.store_id !== item.store_id) {
          throw new Error(`Product "${item.product_name}" is not available at this store.`);
        }
        const master = masterById.get(product.master_product_id);
        if (!master) {
          throw new Error(`Product "${item.product_name}" is not available.`);
        }
        // By-weight, by-unit or (loose items) by-piece: price, quantity and a
        // piece line's "pc (~180 g)" unit all come from the catalogue row.
        const line = resolveOrderLine(master, item, item.product_name);
        return { ...item, unit_price: line.unitPrice, quantity: line.quantity, ...(line.unit ? { unit: line.unit } : {}) };
      });

      const storeOrdersMap = new Map();

      for (const item of trustedCartItems) {
        if (!storeOrdersMap.has(item.store_id)) {
          storeOrdersMap.set(item.store_id, []);
        }
        storeOrdersMap.get(item.store_id).push(item);
      }

      // Delivery fee is a launch-goodwill promo: ₹0 for now, matching placeCheckoutOrder
      // (the real production checkout path). Revisit when the promo ends.
      const PER_STORE_DELIVERY_FEE = 0;

      // Totals computed directly from trustedCartItems up front — previously
      // this endpoint created customer_orders with zeros, wrote every store's
      // orders, THEN back-filled the real totals via a separate UPDATE. Now
      // totals (and the coupon discount, which needs them) are known before
      // any write happens, so the whole order — customer_orders with its
      // real totals, every store's rows, and the status-history entry — can
      // be written in a single atomic call below instead of a create-then-
      // update-then-per-store-insert sequence.
      const totalSubtotal = trustedCartItems.reduce((sum: number, item: any) => sum + item.unit_price * item.quantity, 0);
      const totalDeliveryFee = storeOrdersMap.size * PER_STORE_DELIVERY_FEE;

      // Coupon: validate + compute the actual discount server-side, mirroring
      // placeCheckoutOrder's pattern exactly. Previously this endpoint hardcoded
      // discount_amount: 0 and never called validateCoupon at all — no expiry
      // check, no usage-limit check, no min-order-value check — yet still called
      // recordCouponUsage unconditionally below, silently burning a customer's
      // coupon redemption for zero actual discount. If the coupon is invalid,
      // fail the whole order rather than silently dropping the discount, same
      // reasoning placeCheckoutOrder already documents for the same decision.
      let discountAmount = 0;
      let validatedCouponId: string | null = null;
      if (coupon_id && customer_id) {
        const { data: couponRow } = await supabaseAdmin
          .from('coupons')
          .select('code')
          .eq('id', coupon_id)
          .maybeSingle();
        if (couponRow?.code) {
          const coupon = await databaseService.validateCoupon(couponRow.code, customer_id, totalSubtotal);
          discountAmount = databaseService.computeCouponDiscount(coupon, totalSubtotal);
          validatedCouponId = coupon.id;
        }
      }

      const totalAmount = totalSubtotal + totalDeliveryFee - discountAmount;
      const orderCode = await databaseService.generateNextOrderNumber();

      const storeChunks = Array.from(storeOrdersMap.entries()).map(([storeId, items]: [string, any[]]) => ({
        store_id: storeId,
        subtotal: items.reduce((sum: number, item: any) => sum + item.unit_price * item.quantity, 0),
        delivery_fee: PER_STORE_DELIVERY_FEE,
        items: items.map((item: any) => ({
          product_id: item.product_id,
          product_name: item.product_name,
          unit: item.unit,
          image_url: item.image_url,
          unit_price: item.unit_price,
          quantity: item.quantity,
        })),
      }));

      // Every write below — customer_orders, every store's store_orders/
      // order_items/order_store_allocations, and order_status_history — now
      // happens inside one Postgres function call (place_multi_store_order,
      // migration 20260930400000), the same atomic write path placeCheckoutOrder
      // uses. A Postgres function body is implicitly one transaction: if any
      // store's write fails partway through, everything the function did
      // rolls back automatically — including customer_orders and any earlier
      // store(s) that had already succeeded. Previously this ran each store's
      // writes concurrently via Promise.all with no transaction wrapping any
      // of it, so a mid-request failure on one store could leave others
      // fully committed and visible to those shopkeepers while the customer
      // saw a failure. See bug_fixes_2026-07-23.md for the full writeup.
      // Same mapping /place applies — the raw client string was cast straight
      // into the payment_method enum, so anything but an exact enum value
      // (e.g. "online") failed the whole order with a database error.
      const pmRaw = String(payment_method || '').toLowerCase();
      const paymentMethodEnum =
        pmRaw.includes('wallet') ? 'wallet' :
        pmRaw.includes('split') || pmRaw.includes('online') || pmRaw.includes('upi') || pmRaw.includes('razorpay') || pmRaw.includes('card') ? 'razorpay' : 'cod';

      const { data: rpcResult, error: rpcError } = await supabaseAdmin.rpc('place_multi_store_order', {
        p_customer_order: {
          customer_id,
          order_code: orderCode,
          status: 'pending_at_store',
          payment_status: 'pending',
          payment_method: paymentMethodEnum,
          subtotal_amount: totalSubtotal,
          delivery_fee: totalDeliveryFee,
          discount_amount: discountAmount,
          total_amount: totalAmount,
          delivery_address,
          delivery_latitude,
          delivery_longitude,
          notes: notes || null,
          gstin: null,
          gstin_business_name: null,
          receiver_name: null,
          receiver_phone: null,
          receiver_address: null,
          tip_amount: 0,
          delivery_otp: String(randomInt(1000, 10000)),
        },
        p_store_chunks: storeChunks,
      });

      if (rpcError || !rpcResult) {
        throw new Error(rpcError?.message || 'Failed to create order');
      }
      const orderId: string = rpcResult.id;
      const placedAt: string | undefined = rpcResult.placed_at;
      const rpcStoreOrders: Array<{ id: string; store_id: string; subtotal_amount: string; delivery_fee: string }> = rpcResult.store_orders || [];

      for (const chunk of storeChunks) {
        // Notify the shopkeeper that a new order is waiting for acceptance.
        runInBackground('[createOrder] shopkeeper push notification', () =>
          notificationService.notifyShopkeeperNewOrder(chunk.store_id, orderId, orderCode)
        );
      }

      if (validatedCouponId && customer_id) {
        runInBackground(`[COUPON] recordCouponUsage ${coupon_id} on ${orderId}`, () =>
          databaseService.recordCouponUsage(validatedCouponId, customer_id, orderId)
        );
      }

      res.status(201).json({
        customer_order: {
          id: orderId,
          customer_id,
          order_code: orderCode,
          status: 'pending_at_store',
          payment_status: 'pending',
          payment_method,
          subtotal_amount: totalSubtotal,
          delivery_fee: totalDeliveryFee,
          discount_amount: discountAmount,
          total_amount: totalAmount,
          delivery_address,
          delivery_latitude,
          delivery_longitude,
          notes: notes || null,
          placed_at: placedAt,
        },
        store_orders: storeChunks.map((chunk) => {
          const so = rpcStoreOrders.find((r) => r.store_id === chunk.store_id);
          return { id: so?.id, customer_order_id: orderId, store_id: chunk.store_id, subtotal_amount: chunk.subtotal, delivery_fee: chunk.delivery_fee, items: chunk.items };
        })
      });
    } catch (error: unknown) {
      console.error('Error creating order:', error);
      const msg = error instanceof Error ? error.message : 'Failed to create order';
      const status =
        msg.includes('verify your email') ||
        msg.includes('is not available') ||
        msg.includes('Invalid quantity') ||
        msg.includes('Quantity for')
          ? 400
          : 500;
      res.status(status).json({ error: msg });
    }
  }

  async getCustomerOrders(req: Request, res: Response) {
    try {
      const { customerId } = req.params;
      if (customerId !== req.customerId) {
        return res.status(403).json({ error: 'Not authorized to view these orders' });
      }
      // ?active=true: only orders that are not delivered/cancelled (same row shape).
      const activeOnly = req.query.active === 'true';
      const orders = await databaseService.getCustomerOrders(customerId, { activeOnly });
      res.json(orders);
    } catch (error) {
      return sendError(res, 'OrdersController.getCustomerOrders', 'Could not load the orders', error);
    }
  }

  async getOrderById(req: Request, res: Response) {
    try {
      const { orderId } = req.params;
      const order = await databaseService.getOrderById(orderId);
      if (!order) {
        return res.status(404).json({ error: 'Order not found' });
      }
      if (order.customer_id !== req.customerId) {
        return res.status(403).json({ error: 'Not authorized to view this order' });
      }
      res.json(order);
    } catch (error) {
      return sendError(res, 'OrdersController.getOrderById', 'Could not load order', error);
    }
  }

  async updateOrderStatus(req: Request, res: Response) {
    try {
      const { orderId } = req.params;
      const { status, notes } = req.body;

      const validStatuses = [
        'pending_at_store',
        'store_accepted',
        'preparing_order',
        'ready_for_pickup',
        'delivery_partner_assigned',
        'picking_up',
        'order_picked_up',
        'in_transit',
        'order_delivered',
        'order_cancelled',
      ] as const;

      if (!status || !validStatuses.includes(status)) {
        return res.status(400).json({ error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` });
      }

      const { data: existing, error: fetchErr } = await supabaseAdmin
        .from('customer_orders')
        .select('id, status, assigned_driver_id')
        .eq('id', orderId)
        .maybeSingle();

      if (fetchErr || !existing) {
        return res.status(404).json({ error: 'Order not found' });
      }

      // A status that says a rider has the order, on an order no rider has,
      // leaves it stuck: nobody is offered it and no rider's app shows it.
      const NEEDS_RIDER = ['delivery_partner_assigned', 'picking_up', 'order_picked_up', 'in_transit'];
      if (NEEDS_RIDER.includes(status) && !(existing as any).assigned_driver_id) {
        return res.status(409).json({
          error: 'No rider has this order yet. Assign a rider first (Assign a rider), or set it to "ready for pickup" to offer it to nearby riders.',
          code: 'NO_RIDER_ASSIGNED',
        });
      }

      // Terminal states can't be moved out of once reached — otherwise an admin
      // could move a delivered/cancelled order back to an earlier stage,
      // re-triggering customer notifications ("order confirmed", "shipped", etc.)
      // for something that already finished.
      if (existing.status === 'order_delivered' || existing.status === 'order_cancelled') {
        return res.status(409).json({
          error: `Order is already ${existing.status === 'order_delivered' ? 'delivered' : 'cancelled'} and its status cannot be changed.`,
        });
      }

      // Beyond the terminal-state guard above, there was previously no check
      // that a transition actually moved the order forward — an admin could
      // move e.g. in_transit back to pending_at_store, or any non-terminal
      // status directly to order_cancelled (a real, intentional escape hatch,
      // left unrestricted below). Each transition unconditionally re-fires a
      // customer push notification and, for order_delivered specifically,
      // triggers a rider payout — a backward move re-sends a stale
      // notification for a stage the order already passed. Found 2026-08-10
      // during an admin-panel order-management audit. Skip-ahead (e.g.
      // pending_at_store straight to preparing_order) is deliberately still
      // allowed — admins need that flexibility for real data-entry
      // corrections, and the frontend already gates the two genuinely
      // consequential destinations (delivered/cancelled) behind a confirm().
      if (status !== 'order_cancelled') {
        const currentIdx = ORDER_STATUS_SEQUENCE.indexOf(existing.status as typeof ORDER_STATUS_SEQUENCE[number]);
        const newIdx = ORDER_STATUS_SEQUENCE.indexOf(status as typeof ORDER_STATUS_SEQUENCE[number]);
        if (currentIdx !== -1 && newIdx !== -1 && newIdx < currentIdx) {
          return res.status(409).json({
            error: `Cannot move order backward from "${existing.status}" to "${status}".`,
          });
        }
      }

      // Cancelling is not a status write: it has to expire offers, close every
      // allocation, refund, release the coupon and tell the stores — exactly
      // what cancel_customer_order + databaseService.cancelOrder do. The
      // blanket status write below used to leave allocations live (a store
      // could still accept and prepare the order) and refunded nothing.
      // (2026-10-04 audit)
      if (status === 'order_cancelled') {
        // allowDriverAssigned: this is the admin escape hatch — it must work
        // even once a rider has the order (the customer path refuses that).
        const cancelled = await databaseService.cancelOrder(orderId, {
          reason: notes ? `Cancelled by admin: ${notes}` : 'Cancelled by admin',
          allowDriverAssigned: true,
        });
        return res.json({ success: true, order: cancelled });
      }

      const { data, error } = await supabaseAdmin
        .from('customer_orders')
        .update({ status, updated_at: new Date().toISOString() })
        .eq('id', orderId)
        .select()
        .single();

      if (error) throw error;

      // A store that declined its part has its row closed as 'order_cancelled';
      // the blanket write must not march it through the later statuses.
      await supabaseAdmin.from('store_orders').update({ status }).eq('customer_order_id', orderId).neq('status', 'order_cancelled');

      // Moved past pickup by hand: the shops' stops are handed over too. Left at 'accepted', the shop's
      // Active tab kept the finished order (pickup code and all) for a week and the rider app stayed on the
      // pickup-code screen, with no way to reach the delivery OTP (B23).
      if (isPastPickup(status)) {
        const { error: allocErr } = await supabaseAdmin
          .from('order_store_allocations')
          .update({ status: 'picked_up', picked_up_at: new Date().toISOString() })
          .eq('order_id', orderId)
          .eq('status', 'accepted');
        if (allocErr) console.error('[updateOrderStatus] could not close the stores\' pickups:', allocErr, { orderId, status });
      }

      // Forcing 'ready_for_pickup' used to skip the dispatch that
      // finalize_order_if_ready triggers, so no rider was ever offered the
      // order. Broadcast the same way (needs at least one accepted store).
      if (status === 'ready_for_pickup') {
        runInBackground('[updateOrderStatus] broadcast', () => broadcastToNearbyDrivers(orderId));
      }

      await supabaseAdmin.from('order_status_history').insert({
        customer_order_id: orderId,
        status,
        notes: notes ?? `Status manually set to ${status} by admin`,
      });

      // Delivered by hand (e.g. the rider's app failed): the same settlement as the rider's own "delivered":
      // the rider's pay (idempotent, skipped when a payout exists), the doorstep cash for a COD order (this path
      // used to skip it, so the rider's cash ledger missed it) and the invoice (B20).
      if (status === 'order_delivered') {
        runInBackground('[updateOrderStatus] settle delivered order', () =>
          settleDeliveredOrder(orderId, (existing as { assigned_driver_id?: string | null }).assigned_driver_id ?? null)
        );
      }

      const notificationType = mapOrderStatusToNotificationType(status);
      if (notificationType) {
        runInBackground('[updateOrderStatus] customer push notification', () =>
          notificationService.sendOrderNotification(orderId, notificationType)
        );
      }


      res.json({ success: true, order: data });
    } catch (error) {
      return sendError(res, 'OrdersController.updateOrderStatus', 'Could not update order status', error);
    }
  }

  async cancelOrder(req: Request, res: Response) {
    try {
      const { orderId } = req.params;
      const existing = await databaseService.getOrderById(orderId);
      if (!existing) {
        return res.status(404).json({ error: 'Order not found' });
      }
      if (existing.customer_id !== req.customerId) {
        return res.status(403).json({ error: 'Not authorized to cancel this order' });
      }
      // The rule: a customer can cancel until a rider is assigned. The database
      // function checks the store rows for a rider; an order can also carry its
      // rider only on the order row, or already be on its way, so check those too.
      const RIDER_STAGES = ['delivery_partner_assigned', 'picking_up', 'order_picked_up', 'in_transit'];
      if ((existing as any).assigned_driver_id || RIDER_STAGES.includes((existing as any).status)) {
        return res.status(400).json({
          error: 'Cannot cancel order - delivery partner already assigned. Contact support and we will help.',
          code: 'DRIVER_ASSIGNED',
        });
      }
      const order = await databaseService.cancelOrder(orderId);
      res.json({
        success: true,
        message: 'Order cancelled successfully',
        order
      });
    } catch (error: any) {
      console.error('Error cancelling order:', error);
      if (error.message?.includes('delivery partner') || error.message?.includes('already')) {
        return res.status(400).json({ error: error.message });
      }
      return sendError(res, 'OrdersController.cancelOrder', 'Could not cancel order', error);
    }
  }
}
