import { Request, Response } from 'express';
import { supabaseAdmin } from '../config/database.js';
import { sendError } from '../utils/httpError.js';

/**
 * Live data for the KeepCheck home screen: where stores and riders are, the
 * last week in numbers, and what just happened. All read-only.
 */

const HOUR = 60 * 60 * 1000;
const IST_OFFSET_MS = 5.5 * HOUR;

/** The IST calendar day ("2026-12-01") and hour (0-23) of an instant. The business runs on India time. */
function istParts(iso: string): { day: string; hour: number } {
  const d = new Date(new Date(iso).getTime() + IST_OFFSET_MS);
  return { day: d.toISOString().slice(0, 10), hour: d.getUTCHours() };
}

/** GET /api/admin/live/map — every approved store with a location, and every rider who has reported one. */
export async function getLiveMap(_req: Request, res: Response) {
  try {
    const [{ data: stores, error: storesError }, { data: riders }, { data: locations }] = await Promise.all([
      supabaseAdmin.from('stores').select('id, name, phone, latitude, longitude, is_active, is_approved').is('deleted_at', null).eq('is_approved', true).limit(2000),
      supabaseAdmin.from('delivery_partners').select('user_id, name, phone, is_online, status, last_seen').eq('status', 'active').limit(2000),
      supabaseAdmin.from('driver_locations').select('delivery_partner_id, latitude, longitude, updated_at').limit(2000),
    ]);
    if (storesError) return sendError(res, 'adminLive.getLiveMap', 'Could not load the map', storesError, undefined, { success: false });

    const where = new Map((locations ?? []).map((l: any) => [l.delivery_partner_id, l]));
    res.json({
      success: true,
      as_of: new Date().toISOString(),
      stores: (stores ?? [])
        .filter((s: any) => s.latitude != null && s.longitude != null)
        .map((s: any) => ({ id: s.id, name: s.name, phone: s.phone ?? null, lat: Number(s.latitude), lng: Number(s.longitude), online: s.is_active === true })),
      riders: (riders ?? [])
        .map((r: any) => ({ r, at: where.get(r.user_id) as any }))
        .filter(({ at }) => at && at.latitude != null && at.longitude != null)
        .map(({ r, at }) => ({
          id: r.user_id,
          name: r.name,
          phone: r.phone,
          online: r.is_online === true,
          lat: Number(at.latitude),
          lng: Number(at.longitude),
          // When the position was reported: a rider last heard from an hour ago is not "here".
          seen_at: at.updated_at,
        })),
    });
  } catch (error) {
    return sendError(res, 'adminLive.getLiveMap', 'Could not load the map', error, undefined, { success: false });
  }
}

/**
 * GET /api/admin/live/analytics — the last 7 India-time days, day by day;
 * today hour by hour; today's busiest stores. Summed here from the orders
 * themselves, so the numbers match the Orders page.
 */
export async function getLiveAnalytics(_req: Request, res: Response) {
  try {
    const todayIst = istParts(new Date().toISOString()).day;
    const startMs = Date.parse(`${todayIst}T00:00:00.000Z`) - IST_OFFSET_MS - 6 * 24 * HOUR;
    const todayStartIso = new Date(Date.parse(`${todayIst}T00:00:00.000Z`) - IST_OFFSET_MS).toISOString();

    const LIMIT = 20000;
    const { data: orders, error } = await supabaseAdmin
      .from('customer_orders')
      .select('created_at, status, total_amount')
      .gte('created_at', new Date(startMs).toISOString())
      .order('created_at', { ascending: true })
      .limit(LIMIT);
    if (error) return sendError(res, 'adminLive.getLiveAnalytics', 'Could not load the analytics', error, undefined, { success: false });

    const days = new Map<string, { date: string; orders: number; delivered: number; cancelled: number; sales: number }>();
    for (let i = 0; i < 7; i++) {
      const date = new Date(startMs + IST_OFFSET_MS + i * 24 * HOUR).toISOString().slice(0, 10);
      days.set(date, { date, orders: 0, delivered: 0, cancelled: 0, sales: 0 });
    }
    const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, orders: 0 }));
    for (const o of orders ?? []) {
      const { day, hour } = istParts((o as any).created_at);
      const bucket = days.get(day);
      if (!bucket) continue;
      bucket.orders += 1;
      if ((o as any).status === 'order_delivered') {
        bucket.delivered += 1;
        bucket.sales += Number((o as any).total_amount) || 0;
      } else if ((o as any).status === 'order_cancelled') {
        bucket.cancelled += 1;
      }
      if (day === todayIst) hours[hour].orders += 1;
    }

    // Today's busiest stores, by the number of orders that went to them.
    const { data: storeOrders } = await supabaseAdmin.from('store_orders').select('store_id').gte('created_at', todayStartIso).limit(LIMIT);
    const perStore = new Map<string, number>();
    for (const so of storeOrders ?? []) perStore.set((so as any).store_id, (perStore.get((so as any).store_id) ?? 0) + 1);
    const top = [...perStore.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
    const names = new Map<string, string>();
    if (top.length) {
      const { data: rows } = await supabaseAdmin.from('stores').select('id, name').in('id', top.map(([id]) => id));
      (rows ?? []).forEach((s: any) => names.set(s.id, s.name));
    }

    res.json({
      success: true,
      as_of: new Date().toISOString(),
      // True when a week had more orders than one read returns: the totals are then a floor, and the app says so.
      capped: (orders ?? []).length >= LIMIT,
      days: [...days.values()].map((d) => ({ ...d, sales: Math.round(d.sales) })),
      hours,
      top_stores: top.map(([id, count]) => ({ name: names.get(id) ?? 'Store', orders: count })),
    });
  } catch (error) {
    return sendError(res, 'adminLive.getLiveAnalytics', 'Could not load the analytics', error, undefined, { success: false });
  }
}

const ORDER_EVENT: Record<string, string> = {
  pending_at_store: 'placed',
  store_accepted: 'accepted by the store',
  preparing_order: 'being packed',
  ready_for_pickup: 'ready for pickup',
  delivery_partner_assigned: 'given to a rider',
  picking_up: 'rider is picking up',
  order_picked_up: 'picked up',
  in_transit: 'out for delivery',
  order_delivered: 'delivered',
  order_cancelled: 'cancelled',
};

const ADMIN_EVENT: Record<string, string> = {
  LOGIN: 'signed in',
  LOGOUT: 'signed out',
  STORE_DOCUMENT_UPLOADED: 'added a store document',
  STORE_DOCUMENT_UPLOADED_AND_APPROVED: 'added and approved a store document',
  STORE_PAYOUT_DETAILS_SET: 'changed a store’s payout details',
  STORE_PHOTO_ADDED: 'added a store photo',
  STORE_PHOTO_REMOVED: 'removed a store photo',
  ADMIN_2FA_ENABLED: 'turned on two-step sign-in',
  ADMIN_2FA_DISABLED: 'turned off two-step sign-in',
  ADMIN_PASSWORD_CHANGED: 'changed their password',
  ADMIN_SESSIONS_REVOKED: 'signed out their other devices',
  CONTINGENCY_ARMED: 'armed the emergency shutdown',
  CONTINGENCY_DISARMED: 'withdrew their arming',
  CONTINGENCY_COUNTDOWN_STARTED: 'started the shutdown countdown',
  CONTINGENCY_ABORTED: 'aborted the shutdown',
  CONTINGENCY_RESET: 'pressed Master Reset',
};

/** GET /api/admin/live/feed — the latest order movements and admin actions, newest first. */
export async function getLiveFeed(_req: Request, res: Response) {
  try {
    const [{ data: history }, { data: audits }] = await Promise.all([
      supabaseAdmin.from('order_status_history').select('customer_order_id, status, created_at').order('created_at', { ascending: false }).limit(25),
      supabaseAdmin.from('audit_logs').select('admin_id, action, created_at').not('admin_id', 'is', null).order('created_at', { ascending: false }).limit(15),
    ]);

    const orderIds = [...new Set((history ?? []).map((h: any) => h.customer_order_id).filter(Boolean))];
    const adminIds = [...new Set((audits ?? []).map((a: any) => a.admin_id).filter(Boolean))];
    const [{ data: orderRows }, { data: adminRows }] = await Promise.all([
      orderIds.length ? supabaseAdmin.from('customer_orders').select('id, order_code').in('id', orderIds) : Promise.resolve({ data: [] as any[] }),
      adminIds.length ? supabaseAdmin.from('admins').select('id, full_name').in('id', adminIds) : Promise.resolve({ data: [] as any[] }),
    ]);
    const codes = new Map((orderRows ?? []).map((o: any) => [o.id, o.order_code]));
    const admins = new Map((adminRows ?? []).map((a: any) => [a.id, a.full_name]));

    const events = [
      ...(history ?? []).map((h: any) => ({
        kind: h.status === 'order_cancelled' ? 'bad' : h.status === 'order_delivered' ? 'good' : 'order',
        text: `Order ${codes.get(h.customer_order_id) ?? ''} ${ORDER_EVENT[h.status] ?? h.status}`.replace(/\s+/g, ' ').trim(),
        at: h.created_at,
      })),
      ...(audits ?? []).map((a: any) => ({
        kind: String(a.action).startsWith('CONTINGENCY') ? 'bad' : 'admin',
        text: `${admins.get(a.admin_id) ?? 'An admin'} ${ADMIN_EVENT[a.action] ?? String(a.action).toLowerCase().replace(/_/g, ' ')}`,
        at: a.created_at,
      })),
    ]
      .filter((e) => e.at)
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
      .slice(0, 30);

    res.json({ success: true, as_of: new Date().toISOString(), events });
  } catch (error) {
    return sendError(res, 'adminLive.getLiveFeed', 'Could not load the activity', error, undefined, { success: false });
  }
}
