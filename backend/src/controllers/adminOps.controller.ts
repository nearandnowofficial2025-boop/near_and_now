import { Request, Response } from 'express';
import { supabaseAdmin } from '../config/database.js';
import { databaseService } from '../services/database.service.js';
import { sendError } from '../utils/httpError.js';
import { DOC_TYPES as RIDER_DOC_TYPES } from '../utils/deliveryPartnerVerificationDocuments.js';

/**
 * Day-to-day admin work for the KeepCheck app, so it does not need the web
 * panel: one order in full, the orders still owed a refund and the refund
 * itself, the rider list and the rider controls, and one search box.
 */

const TERMINAL = ['order_delivered', 'order_cancelled'];
const ORDER_ROW = 'id, order_code, status, total_amount, refunded_amount, payment_method, payment_status, created_at, customer_id, delivery_address';

async function customersOf(orders: any[]) {
  const ids = [...new Set(orders.map((o) => o.customer_id).filter(Boolean))] as string[];
  const map = new Map<string, { name: string | null; phone: string | null }>();
  if (ids.length) {
    const { data } = await supabaseAdmin.from('app_users').select('id, name, phone').in('id', ids);
    (data ?? []).forEach((u: any) => map.set(u.id, { name: u.name, phone: u.phone }));
  }
  return map;
}

function orderRow(o: any, customers: Map<string, { name: string | null; phone: string | null }>) {
  return {
    id: o.id,
    order_code: o.order_code,
    status: o.status,
    total_amount: Number(o.total_amount) || 0,
    refunded_amount: Number(o.refunded_amount) || 0,
    payment_method: o.payment_method,
    payment_status: o.payment_status,
    created_at: o.created_at,
    delivery_address: o.delivery_address,
    customer_name: customers.get(o.customer_id)?.name ?? null,
    customer_phone: customers.get(o.customer_id)?.phone ?? null,
  };
}

/** A cancelled order whose customer has not had all their money back. */
export function owesRefund(o: { status: string; payment_status: string | null; total_amount: unknown; refunded_amount: unknown }) {
  if (o.status !== 'order_cancelled') return false;
  if (o.payment_status !== 'paid' && o.payment_status !== 'partially_refunded') return false;
  return (Number(o.total_amount) || 0) - (Number(o.refunded_amount) || 0) > 0.01;
}

/** Best-effort row in audit_logs (the panel's Security log and the app's activity feed). */
async function audit(req: Request, action: string, resourceType: string, resourceId: string, details: Record<string, unknown>) {
  try {
    const { error } = await supabaseAdmin.from('audit_logs').insert({
      admin_id: req.adminId,
      action,
      resource_type: resourceType,
      resource_id: resourceId,
      status: 'success',
      new_values: details,
    });
    if (error) console.error('audit log write failed (non-blocking):', error);
  } catch (err) {
    console.error('audit log write failed (non-blocking):', err);
  }
}

/**
 * GET /api/admin/orders/list?scope=refunds|recent
 * refunds: cancelled orders still holding the customer's money, oldest first.
 * recent: the last 60 orders whatever their state, newest first.
 */
export async function listOrders(req: Request, res: Response) {
  try {
    const scope = req.query.scope === 'refunds' ? 'refunds' : 'recent';
    let query = supabaseAdmin.from('customer_orders').select(ORDER_ROW);
    query =
      scope === 'refunds'
        ? query.eq('status', 'order_cancelled').in('payment_status', ['paid', 'partially_refunded']).order('created_at', { ascending: true }).limit(200)
        : query.order('created_at', { ascending: false }).limit(60);
    const { data, error } = await query;
    if (error) return sendError(res, 'adminOps.listOrders', 'Could not load the orders', error, undefined, { success: false });
    const rows = scope === 'refunds' ? (data ?? []).filter(owesRefund) : (data ?? []);
    const customers = await customersOf(rows);
    res.json({ success: true, scope, orders: rows.map((o) => orderRow(o, customers)) });
  } catch (error) {
    return sendError(res, 'adminOps.listOrders', 'Could not load the orders', error, undefined, { success: false });
  }
}

/**
 * GET /api/admin/live/orders/:id — one order in full: what was ordered and
 * from which store, who it is for, who is carrying it and where they are,
 * what was paid and refunded, and everything that has happened to it.
 */
export async function getOrderDetail(req: Request, res: Response) {
  try {
    const { id } = req.params;
    const { data: order, error } = await supabaseAdmin.from('customer_orders').select('*').eq('id', id).maybeSingle();
    if (error) return sendError(res, 'adminOps.getOrderDetail', 'Could not load the order', error, undefined, { success: false });
    if (!order) return res.status(404).json({ success: false, error: 'That order no longer exists.' });

    const [customer, storeOrders, history] = await Promise.all([
      order.customer_id ? supabaseAdmin.from('app_users').select('name, phone, email').eq('id', order.customer_id).maybeSingle() : Promise.resolve({ data: null }),
      supabaseAdmin
        .from('store_orders')
        .select('id, store_id, status, subtotal_amount, delivery_fee, delivery_partner_id, accepted_at, ready_at, picked_up_at, delivered_at, cancelled_at')
        .eq('customer_order_id', id),
      supabaseAdmin.from('order_status_history').select('status, notes, created_at').eq('customer_order_id', id).order('created_at', { ascending: true }).limit(100),
    ]);

    const storeOrderRows = storeOrders.data ?? [];
    const storeIds = [...new Set(storeOrderRows.map((s: any) => s.store_id))];
    const riderId: string | null = order.assigned_driver_id ?? storeOrderRows.find((s: any) => s.delivery_partner_id)?.delivery_partner_id ?? null;

    const [stores, items, rider, riderAt] = await Promise.all([
      storeIds.length ? supabaseAdmin.from('stores').select('id, name, phone, address, latitude, longitude').in('id', storeIds) : Promise.resolve({ data: [] as any[] }),
      // By order, not by store: a line has no store until a shop accepts it, nor after it is dropped (B54).
      supabaseAdmin
        .from('order_items')
        .select('id, store_order_id, product_name, unit, unit_price, quantity, item_status')
        .eq('customer_order_id', id),
      riderId ? supabaseAdmin.from('delivery_partners').select('user_id, name, phone, vehicle_type, vehicle_number, is_online').eq('user_id', riderId).maybeSingle() : Promise.resolve({ data: null }),
      riderId ? supabaseAdmin.from('driver_locations').select('latitude, longitude, updated_at').eq('delivery_partner_id', riderId).maybeSingle() : Promise.resolve({ data: null }),
    ]);

    const storeById = new Map((stores.data ?? []).map((s: any) => [s.id, s]));
    const total = Number(order.total_amount) || 0;
    const refunded = Number(order.refunded_amount) || 0;
    const toItem = (i: any) => ({ name: i.product_name, unit: i.unit ?? null, price: Number(i.unit_price) || 0, quantity: Number(i.quantity) || 0, status: i.item_status ?? null });

    res.json({
      success: true,
      as_of: new Date().toISOString(),
      order: {
        id: order.id,
        code: order.order_code,
        status: order.status,
        created_at: order.created_at,
        delivered_at: order.delivered_at ?? null,
        cancelled_at: order.cancelled_at ?? null,
        // The customer's delivery note. A split cash/UPI order keeps its split here as JSON, which is not a note.
        note: typeof order.notes === 'string' && !order.notes.trim().startsWith('{') ? order.notes : null,
        open: !TERMINAL.includes(order.status),
      },
      money: {
        subtotal: Number(order.subtotal_amount) || 0,
        delivery_fee: Number(order.delivery_fee) || 0,
        discount: Number(order.discount_amount) || 0,
        tip: Number(order.tip_amount) || 0,
        total,
        refunded,
        method: order.payment_method ?? null,
        status: order.payment_status ?? null,
        refund_owed: owesRefund(order) ? Math.round((total - refunded) * 100) / 100 : 0,
      },
      customer: {
        name: order.receiver_name || customer.data?.name || null,
        phone: order.receiver_phone || customer.data?.phone || null,
        email: customer.data?.email ?? null,
        address: order.receiver_address || order.delivery_address || null,
        lat: order.delivery_latitude != null ? Number(order.delivery_latitude) : null,
        lng: order.delivery_longitude != null ? Number(order.delivery_longitude) : null,
      },
      stores: storeOrderRows.map((so: any) => {
        const s: any = storeById.get(so.store_id);
        return {
          store_id: so.store_id,
          name: s?.name ?? 'Store',
          phone: s?.phone ?? null,
          address: s?.address ?? null,
          lat: s?.latitude != null ? Number(s.latitude) : null,
          lng: s?.longitude != null ? Number(s.longitude) : null,
          status: so.status,
          subtotal: Number(so.subtotal_amount) || 0,
          items: (items.data ?? []).filter((i: any) => i.store_order_id === so.id).map(toItem),
        };
      }),
      unassigned_items: (items.data ?? []).filter((i: any) => !i.store_order_id).map(toItem),
      rider: rider.data
        ? {
            id: rider.data.user_id,
            name: rider.data.name,
            phone: rider.data.phone ?? null,
            vehicle: [rider.data.vehicle_type, rider.data.vehicle_number].filter(Boolean).join(' · ') || null,
            online: rider.data.is_online === true,
            lat: riderAt.data ? Number(riderAt.data.latitude) : null,
            lng: riderAt.data ? Number(riderAt.data.longitude) : null,
            seen_at: riderAt.data?.updated_at ?? null,
          }
        : null,
      history: (history.data ?? []).map((h: any) => ({ status: h.status, notes: h.notes ?? null, at: h.created_at })),
    });
  } catch (error) {
    return sendError(res, 'adminOps.getOrderDetail', 'Could not load the order', error, undefined, { success: false });
  }
}

/**
 * POST /api/admin/orders/:id/refund — sends back what a cancelled order still
 * owes its customer (the refund that should have gone with the cancellation).
 */
export async function refundOrder(req: Request, res: Response) {
  try {
    const { id } = req.params;
    const result = await databaseService.refundCancelledOrder(id, 'Refund issued by admin');
    const owed = Math.max(0, Math.round((result.total_amount - result.refunded_amount) * 100) / 100);
    if (result.refunded > 0) await audit(req, 'ORDER_REFUNDED', 'order', id, { refunded: result.refunded, still_owed: owed });
    if (result.refunded <= 0 && owed > 0.01) {
      return res.status(502).json({
        success: false,
        error: 'The refund did not go through. The payment provider refused it; check the payment in the Razorpay dashboard.',
        still_owed: owed,
      });
    }
    res.json({ success: true, refunded: Math.round(result.refunded * 100) / 100, still_owed: owed, payment_status: result.payment_status });
  } catch (error) {
    return sendError(res, 'adminOps.refundOrder', 'Could not refund the order', error, undefined, { success: false });
  }
}

/** Which documents a rider must have approved before they can be approved: all of them, except the registration for a cycle or e-bike. */
export function requiredRiderDocs(vehicleType: string | null | undefined): string[] {
  const needsRegistration = vehicleType !== 'cycle' && vehicleType !== 'e-bike';
  return RIDER_DOC_TYPES.filter((t) => t !== 'vehicle_registration' || needsRegistration);
}

/** GET /api/admin/riders — every rider that has not been removed, with what the list needs. */
export async function listRiders(_req: Request, res: Response) {
  try {
    const [{ data: riders, error }, { data: docs }, { data: locations }] = await Promise.all([
      supabaseAdmin
        .from('delivery_partners')
        .select('user_id, name, phone, vehicle_type, vehicle_number, is_online, status, is_approved, verification_submitted_at, last_seen, created_at, profile_image_url, deleted_at')
        .is('deleted_at', null)
        .order('created_at', { ascending: false })
        .limit(2000),
      supabaseAdmin.from('delivery_partner_verification_documents').select('partner_id, doc_type, status').limit(20000),
      supabaseAdmin.from('driver_locations').select('delivery_partner_id, updated_at').limit(2000),
    ]);
    if (error) return sendError(res, 'adminOps.listRiders', 'Could not load the riders', error, undefined, { success: false });

    const docsOf = new Map<string, any[]>();
    for (const d of docs ?? []) docsOf.set((d as any).partner_id, [...(docsOf.get((d as any).partner_id) ?? []), d]);
    const seen = new Map((locations ?? []).map((l: any) => [l.delivery_partner_id, l.updated_at]));

    res.json({
      success: true,
      riders: (riders ?? []).map((r: any) => {
        const mine = docsOf.get(r.user_id) ?? [];
        const required = requiredRiderDocs(r.vehicle_type);
        const approved = required.filter((t) => mine.some((d) => d.doc_type === t && d.status === 'approved')).length;
        return {
          id: r.user_id,
          name: r.name,
          phone: r.phone ?? null,
          vehicle: [r.vehicle_type, r.vehicle_number].filter(Boolean).join(' · ') || null,
          online: r.is_online === true,
          status: r.status,
          approved: r.is_approved === true,
          docs_required: required.length,
          docs_approved: approved,
          docs_to_review: mine.filter((d) => d.status === 'pending').length,
          // Sent everything in and waiting on an admin.
          ready_to_approve: r.is_approved !== true && approved === required.length,
          photo_url: r.profile_image_url ?? null,
          seen_at: seen.get(r.user_id) ?? r.last_seen ?? null,
          created_at: r.created_at,
        };
      }),
    });
  } catch (error) {
    return sendError(res, 'adminOps.listRiders', 'Could not load the riders', error, undefined, { success: false });
  }
}

const RIDER_ACTIONS = ['approve', 'revoke', 'suspend', 'force_offline'] as const;
type RiderAction = (typeof RIDER_ACTIONS)[number];

/**
 * POST /api/admin/riders/:id/action  { action }
 * approve: allowed only when every required document is approved; also lifts a suspension.
 * revoke: back to waiting for verification. suspend: blocked from working until approved again.
 * force_offline: stops new orders reaching the rider; they can go online again themselves.
 */
export async function riderAction(req: Request, res: Response) {
  try {
    const { id } = req.params;
    const action = req.body?.action as RiderAction;
    if (!RIDER_ACTIONS.includes(action)) return res.status(400).json({ success: false, error: 'Unknown action.' });

    const { data: rider, error } = await supabaseAdmin
      .from('delivery_partners')
      .select('user_id, name, vehicle_type, status, is_approved, is_online, deleted_at')
      .eq('user_id', id)
      .maybeSingle();
    if (error) return sendError(res, 'adminOps.riderAction', 'Could not load the rider', error, undefined, { success: false });
    if (!rider || rider.deleted_at) return res.status(404).json({ success: false, error: 'That rider no longer exists.' });

    let patch: Record<string, unknown>;
    if (action === 'approve') {
      const { data: docs } = await supabaseAdmin.from('delivery_partner_verification_documents').select('doc_type, status').eq('partner_id', id);
      const missing = requiredRiderDocs(rider.vehicle_type).filter((t) => !(docs ?? []).some((d: any) => d.doc_type === t && d.status === 'approved'));
      if (missing.length) {
        return res.status(409).json({
          success: false,
          error: `Approve the rider's documents first. Still not approved: ${missing.map((m) => m.replace(/_/g, ' ')).join(', ')}.`,
          missing,
        });
      }
      patch = { is_approved: true, approved_at: new Date().toISOString(), approved_by: req.adminId, status: 'active' };
    } else if (action === 'revoke') {
      patch = { is_approved: false, approved_at: null, approved_by: null, status: 'pending_verification', is_online: false };
    } else if (action === 'suspend') {
      patch = { is_approved: false, status: 'suspended', is_online: false };
    } else {
      patch = { is_online: false };
    }

    const { error: updateError } = await supabaseAdmin.from('delivery_partners').update(patch).eq('user_id', id);
    if (updateError) return sendError(res, 'adminOps.riderAction', 'Could not change the rider', updateError, undefined, { success: false });

    await audit(req, `RIDER_${action.toUpperCase()}`, 'delivery_partner', id, { name: rider.name, from_status: rider.status });

    if (action === 'approve') {
      // Tells the rider's phone. The approval itself is already saved.
      try {
        const { notificationService } = await import('../services/notification.service.js');
        await notificationService.notifyRiderApproved(id);
      } catch (notifyErr) {
        console.error('riderAction: approval push failed (non-blocking):', notifyErr);
      }
    }
    res.json({ success: true, action });
  } catch (error) {
    return sendError(res, 'adminOps.riderAction', 'Could not change the rider', error, undefined, { success: false });
  }
}

/** Keeps a search term from being read as filter syntax: letters, digits, spaces and a few safe marks only. */
export function cleanTerm(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[^\p{L}\p{N} @.+\-_#]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
}

/**
 * GET /api/admin/search?q= — orders by code, and stores, riders and customers
 * by name or phone. Up to 8 of each.
 */
export async function search(req: Request, res: Response) {
  try {
    const q = cleanTerm(req.query.q);
    if (q.length < 2) return res.json({ success: true, q, orders: [], stores: [], riders: [], customers: [] });
    const like = `%${q}%`;
    const digits = q.replace(/\D/g, '');
    // A phone is stored with or without +91; match on the digits when the term is mostly a number.
    const phoneLike = digits.length >= 4 ? `%${digits.slice(-10)}%` : like;
    const byNameOrPhone = `name.ilike.${like},phone.ilike.${phoneLike}`;

    const [orders, stores, riders, customers] = await Promise.all([
      supabaseAdmin.from('customer_orders').select(ORDER_ROW).ilike('order_code', like).order('created_at', { ascending: false }).limit(8),
      supabaseAdmin.from('stores').select('id, name, phone, address, is_active, is_approved').is('deleted_at', null).or(byNameOrPhone).limit(8),
      supabaseAdmin.from('delivery_partners').select('user_id, name, phone, status, is_online, is_approved').is('deleted_at', null).or(byNameOrPhone).limit(8),
      supabaseAdmin.from('app_users').select('id, name, phone, email').eq('role', 'customer').or(byNameOrPhone).limit(8),
    ]);

    // A customer is useful as their latest orders.
    const customerRows = customers.data ?? [];
    const lastOrders = new Map<string, any>();
    if (customerRows.length) {
      const { data } = await supabaseAdmin
        .from('customer_orders')
        .select('id, order_code, status, customer_id, created_at')
        .in('customer_id', customerRows.map((c: any) => c.id))
        .order('created_at', { ascending: false })
        .limit(200);
      for (const o of data ?? []) if (!lastOrders.has((o as any).customer_id)) lastOrders.set((o as any).customer_id, o);
    }

    const orderCustomers = await customersOf(orders.data ?? []);
    res.json({
      success: true,
      q,
      orders: (orders.data ?? []).map((o) => orderRow(o, orderCustomers)),
      stores: (stores.data ?? []).map((s: any) => ({ id: s.id, name: s.name, phone: s.phone ?? null, address: s.address ?? null, online: s.is_active === true, approved: s.is_approved === true })),
      riders: (riders.data ?? []).map((r: any) => ({ id: r.user_id, name: r.name, phone: r.phone ?? null, status: r.status, online: r.is_online === true, approved: r.is_approved === true })),
      customers: customerRows.map((c: any) => {
        const last = lastOrders.get(c.id);
        return { id: c.id, name: c.name, phone: c.phone ?? null, email: c.email ?? null, last_order_id: last?.id ?? null, last_order_code: last?.order_code ?? null, last_order_status: last?.status ?? null };
      }),
    });
  } catch (error) {
    return sendError(res, 'adminOps.search', 'Could not search', error, undefined, { success: false });
  }
}
