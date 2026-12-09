import { Request, Response } from 'express';
import { customPriceSummary } from './customPrices.controller.js';
import { supabaseAdmin } from '../config/database.js';
import { sendError } from '../utils/httpError.js';
import { DOC_TYPES as STORE_DOC_TYPES, ONBOARDING_REQUIRED_DOC_TYPES } from '../utils/verificationDocuments.js';
import { DOC_TYPES as RIDER_DOC_TYPES, VERIFICATION_DOCS_BUCKET as RIDER_DOCS_BUCKET, SIGNED_URL_TTL_SECONDS } from '../utils/deliveryPartnerVerificationDocuments.js';

/**
 * Everything about one store, and everything about one rider, for the
 * KeepCheck detail pages opened from the live map. Read-only: the online
 * switch on the store page uses the same write the Stores page makes.
 */

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const IST_OFFSET_MS = 5.5 * HOUR;
const PAGE = 1000;
const MAX_ROWS = 10000;

/** The India-time calendar day ("2026-12-01") of an instant. */
function istDay(ms: number): string {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** One order as the stats see it, whichever table it came from. */
export interface StatRow {
  /** What counts as one order: a store order for a store, a customer order for a rider. */
  key: string;
  created_at: string;
  status: string | null;
  amount: number;
  started_at?: string | null;
  finished_at?: string | null;
  delivered_at?: string | null;
  cancelled_at?: string | null;
}

interface Bucket { orders: number; delivered: number; cancelled: number; amount: number }
const emptyBucket = (): Bucket => ({ orders: 0, delivered: 0, cancelled: 0, amount: 0 });

const isDelivered = (r: StatRow) => r.delivered_at != null || (r.status ?? '').includes('delivered');
const isCancelled = (r: StatRow) => !isDelivered(r) && (r.cancelled_at != null || (r.status ?? '').includes('cancel'));

/**
 * Today, the last 7 and 30 India-time days, and all time; the last 7 days
 * one by one for the chart; how long the middle step takes on average
 * (packing for a store, pickup-to-door for a rider). Money counts only for
 * delivered orders. Rows sharing a key are one order.
 */
export function summarise(rows: StatRow[], nowMs: number) {
  const seen = new Map<string, StatRow>();
  for (const r of rows) {
    const prior = seen.get(r.key);
    if (!prior) {
      seen.set(r.key, { ...r });
    } else {
      // Several store orders of one customer order: one delivery, the amounts add up.
      prior.amount += r.amount;
      if (r.created_at < prior.created_at) prior.created_at = r.created_at;
      prior.delivered_at = prior.delivered_at ?? r.delivered_at;
      prior.cancelled_at = prior.cancelled_at ?? r.cancelled_at;
      prior.started_at = prior.started_at ?? r.started_at;
      prior.finished_at = r.finished_at && (!prior.finished_at || r.finished_at > prior.finished_at) ? r.finished_at : prior.finished_at;
      if ((r.status ?? '').includes('delivered')) prior.status = r.status;
    }
  }

  const today = istDay(nowMs);
  const todayStart = Date.parse(`${today}T00:00:00.000Z`) - IST_OFFSET_MS;
  const weekStart = todayStart - 6 * DAY;
  const monthStart = todayStart - 29 * DAY;

  const totals = { today: emptyBucket(), week: emptyBucket(), month: emptyBucket(), lifetime: emptyBucket() };
  const days = new Map<string, Bucket & { date: string }>();
  for (let i = 0; i < 7; i++) {
    const date = istDay(weekStart + i * DAY);
    days.set(date, { date, ...emptyBucket() });
  }

  let open = 0;
  let last: string | null = null;
  let stepTotal = 0;
  let stepCount = 0;

  for (const r of seen.values()) {
    const at = Date.parse(r.created_at);
    if (Number.isNaN(at)) continue;
    const delivered = isDelivered(r);
    const cancelled = isCancelled(r);
    if (!delivered && !cancelled) open += 1;
    if (!last || r.created_at > last) last = r.created_at;

    const add = (b: Bucket) => {
      b.orders += 1;
      if (delivered) { b.delivered += 1; b.amount += r.amount; }
      if (cancelled) b.cancelled += 1;
    };
    add(totals.lifetime);
    if (at >= monthStart) add(totals.month);
    if (at >= weekStart) add(totals.week);
    if (at >= todayStart) add(totals.today);
    const day = days.get(istDay(at));
    if (day) add(day);

    if (r.started_at && r.finished_at) {
      const minutes = (Date.parse(r.finished_at) - Date.parse(r.started_at)) / 60000;
      // A step of over six hours is a forgotten order, not a working time.
      if (minutes > 0 && minutes < 360) { stepTotal += minutes; stepCount += 1; }
    }
  }

  const round = (b: Bucket) => ({ ...b, amount: Math.round(b.amount) });
  const settled = totals.lifetime.delivered + totals.lifetime.cancelled;
  return {
    today: round(totals.today),
    week: round(totals.week),
    month: round(totals.month),
    lifetime: round(totals.lifetime),
    days: [...days.values()].map((d) => ({ ...d, amount: Math.round(d.amount) })),
    open_now: open,
    last_order_at: last,
    // Of the orders that ended, the share that ended delivered. Null until one has ended.
    completion_rate: settled > 0 ? Math.round((totals.lifetime.delivered / settled) * 100) : null,
    avg_step_minutes: stepCount > 0 ? Math.round(stepTotal / stepCount) : null,
  };
}

/** Reads a whole result a page at a time: one read returns at most 1000 rows. */
async function readAll(page: (from: number, to: number) => PromiseLike<{ data: any[] | null; error: any }>) {
  const rows: any[] = [];
  for (let from = 0; from < MAX_ROWS; from += PAGE) {
    const { data, error } = await page(from, from + PAGE - 1);
    if (error) throw error;
    rows.push(...(data ?? []));
    if ((data ?? []).length < PAGE) return { rows, capped: false };
  }
  return { rows, capped: true };
}

/** The newest few orders with their order codes, for the "Recent orders" list. */
async function recentOrders(rows: { customer_order_id: string; status: string | null; amount: number; created_at: string }[]) {
  const newest = [...rows].sort((a, b) => (a.created_at < b.created_at ? 1 : -1)).slice(0, 6);
  if (!newest.length) return [];
  const { data } = await supabaseAdmin.from('customer_orders').select('id, order_code').in('id', [...new Set(newest.map((r) => r.customer_order_id))]);
  const codes = new Map((data ?? []).map((o: any) => [o.id, o.order_code]));
  return newest.map((r) => ({ code: codes.get(r.customer_order_id) ?? null, status: r.status, amount: Math.round(r.amount), at: r.created_at }));
}

const sum = (rows: any[] | null, key: string, status: string) =>
  Math.round((rows ?? []).filter((r) => r.status === status).reduce((t, r) => t + (Number(r[key]) || 0), 0));

/** GET /api/admin/live/stores/:id — the store page. */
export async function getStoreDetail(req: Request, res: Response) {
  try {
    const { id } = req.params;
    const { data: store, error } = await supabaseAdmin.from('stores').select('*').eq('id', id).maybeSingle();
    if (error) return sendError(res, 'adminEntityDetail.getStoreDetail', 'Could not load the store', error, undefined, { success: false });
    if (!store || store.deleted_at) return res.status(404).json({ success: false, error: 'That store no longer exists.' });

    // Field partners onboard stores; the store's orders, sales and payouts are
    // not theirs to see (B31). Same shape, so a screen built for admins still
    // renders, with the business figures left empty and `restricted: true`.
    const restricted = req.adminRole === 'field_partner';
    const none = Promise.resolve({ data: [] as any[] });

    const [owner, images, docs, productsActive, productsAll, payouts, orders] = await Promise.all([
      supabaseAdmin.from('app_users').select('name, phone, email, created_at').eq('id', store.owner_id).maybeSingle(),
      supabaseAdmin.from('store_images').select('*').eq('store_id', id).order('sort_order', { ascending: true }),
      supabaseAdmin.from('store_verification_documents').select('doc_type, status, storage_path, number').eq('store_id', id),
      supabaseAdmin.from('products').select('id', { count: 'exact', head: true }).eq('store_id', id).eq('is_active', true).is('deleted_at', null),
      supabaseAdmin.from('products').select('id', { count: 'exact', head: true }).eq('store_id', id).is('deleted_at', null),
      restricted ? none : supabaseAdmin.from('store_payouts').select('net_amount, status').eq('store_id', id).limit(PAGE * 5),
      restricted
        ? Promise.resolve({ rows: [] as any[], capped: false })
        : readAll((from, to) =>
            supabaseAdmin
              .from('store_orders')
              .select('id, customer_order_id, status, subtotal_amount, created_at, accepted_at, ready_at, delivered_at, cancelled_at')
              .eq('store_id', id)
              .order('created_at', { ascending: false })
              .range(from, to),
          ),
    ]);

    const docByType = new Map((docs.data ?? []).map((d: any) => [d.doc_type, d]));
    const documents = STORE_DOC_TYPES.map((type) => {
      const row: any = docByType.get(type);
      return { doc_type: type, required: ONBOARDING_REQUIRED_DOC_TYPES.has(type), status: row?.status ?? null, on_file: !!(row?.storage_path || row?.number) };
    });
    const identityApproved = documents.filter((d) => d.required).every((d) => d.status === 'approved');

    // The gallery; a store with only the old single cover picture still shows it.
    const gallery = (images.data ?? []).map((i: any) => ({ id: i.id, url: i.url, status: i.status ?? 'approved' }));
    if (!gallery.length && store.image_url) gallery.push({ id: 'cover', url: store.image_url, status: 'approved' });

    const rows: StatRow[] = orders.rows.map((o: any) => ({
      key: o.id,
      created_at: o.created_at,
      status: o.status,
      amount: Number(o.subtotal_amount) || 0,
      started_at: o.accepted_at,
      finished_at: o.ready_at,
      delivered_at: o.delivered_at,
      cancelled_at: o.cancelled_at,
    }));

    res.json({
      success: true,
      as_of: new Date().toISOString(),
      store: {
        id: store.id,
        name: store.name,
        phone: store.phone ?? null,
        address: store.address ?? null,
        pincode: store.pincode ?? null,
        lat: store.latitude != null ? Number(store.latitude) : null,
        lng: store.longitude != null ? Number(store.longitude) : null,
        online: store.is_active === true,
        approved: store.is_approved === true,
        approved_at: store.approved_at ?? null,
        created_at: store.created_at ?? null,
        verification_submitted_at: store.verification_submitted_at ?? null,
        owner_image_url: store.owner_image_url ?? null,
      },
      // Certified: approved by an admin, with the identity documents that approval rests on still approved.
      certified: store.is_approved === true && identityApproved,
      owner: owner.data ? { name: owner.data.name ?? null, phone: owner.data.phone ?? null, email: owner.data.email ?? null, joined_at: owner.data.created_at ?? null } : null,
      images: gallery,
      documents,
      products: { active: productsActive.count ?? 0, total: productsAll.count ?? 0 },
      // Whether this shop may change the price of its own custom items, and what it changed lately.
      price_editing: restricted ? null : await customPriceSummary(String(id)).catch(() => null),
      restricted,
      payouts: { pending: sum(payouts.data, 'net_amount', 'pending'), paid: sum(payouts.data, 'net_amount', 'paid') },
      stats: { ...summarise(rows, Date.now()), capped: orders.capped },
      recent: await recentOrders(orders.rows.map((o: any) => ({ customer_order_id: o.customer_order_id, status: o.status, amount: Number(o.subtotal_amount) || 0, created_at: o.created_at }))),
    });
  } catch (error) {
    return sendError(res, 'adminEntityDetail.getStoreDetail', 'Could not load the store', error, undefined, { success: false });
  }
}

/** GET /api/admin/live/riders/:id — the rider page. */
export async function getRiderDetail(req: Request, res: Response) {
  try {
    const { id } = req.params;
    const { data: rider, error } = await supabaseAdmin.from('delivery_partners').select('*').eq('user_id', id).maybeSingle();
    if (error) return sendError(res, 'adminEntityDetail.getRiderDetail', 'Could not load the rider', error, undefined, { success: false });
    if (!rider || rider.deleted_at) return res.status(404).json({ success: false, error: 'That rider no longer exists.' });

    const [location, docs, payouts, orders] = await Promise.all([
      supabaseAdmin.from('driver_locations').select('latitude, longitude, updated_at, speed').eq('delivery_partner_id', id).maybeSingle(),
      supabaseAdmin.from('delivery_partner_verification_documents').select('doc_type, status, storage_path').eq('partner_id', id),
      readAll((from, to) =>
        supabaseAdmin.from('delivery_partners_payouts').select('amount, status, created_at').eq('partner_user_id', id).order('created_at', { ascending: false }).range(from, to),
      ),
      readAll((from, to) =>
        supabaseAdmin
          .from('store_orders')
          .select('customer_order_id, status, delivery_fee, created_at, assigned_at, picked_up_at, delivered_at, cancelled_at')
          .eq('delivery_partner_id', id)
          .order('created_at', { ascending: false })
          .range(from, to),
      ),
    ]);

    // A cycle or e-bike needs no registration certificate.
    const needsRegistration = rider.vehicle_type === 'bike' || rider.vehicle_type === 'scooty';
    const docByType = new Map((docs.data ?? []).map((d: any) => [d.doc_type, d]));
    const documents = RIDER_DOC_TYPES.map((type) => {
      const row: any = docByType.get(type);
      return { doc_type: type, required: type !== 'vehicle_registration' || needsRegistration, status: row?.status ?? null, on_file: !!row?.storage_path };
    });

    const rows: StatRow[] = orders.rows.map((o: any) => ({
      key: o.customer_order_id,
      // A delivery belongs to the day the rider took it, not the day the customer ordered.
      created_at: o.assigned_at ?? o.created_at,
      status: o.status,
      amount: Number(o.delivery_fee) || 0,
      started_at: o.picked_up_at,
      finished_at: o.delivered_at,
      delivered_at: o.delivered_at,
      cancelled_at: o.cancelled_at,
    }));

    const todayStart = Date.parse(`${istDay(Date.now())}T00:00:00.000Z`) - IST_OFFSET_MS;
    const earned = (since: number) =>
      Math.round(payouts.rows.filter((p: any) => p.status !== 'cancelled' && Date.parse(p.created_at) >= since).reduce((t: number, p: any) => t + (Number(p.amount) || 0), 0));

    // Pictures of the rider and the vehicle. The vehicle photos sit in the private bucket, so each gets a
    // short-lived link; identity documents are deliberately not in this list.
    const VEHICLE_SHOTS: Record<string, string> = { vehicle_photo_front: 'Vehicle, front', vehicle_photo_side: 'Vehicle, side', vehicle_photo_rear: 'Vehicle, rear' };
    const shots = await Promise.all(
      Object.entries(VEHICLE_SHOTS).map(async ([type, label]) => {
        const path = (docByType.get(type) as any)?.storage_path;
        if (!path) return null;
        const { data: signed } = await supabaseAdmin.storage.from(RIDER_DOCS_BUCKET).createSignedUrl(path, SIGNED_URL_TTL_SECONDS);
        return signed?.signedUrl ? { id: type, url: signed.signedUrl, label } : null;
      }),
    );
    const images = [
      rider.profile_image_url ? { id: 'profile', url: rider.profile_image_url, label: 'Profile photo' } : null,
      rider.vehicle_image_url ? { id: 'vehicle', url: rider.vehicle_image_url, label: 'Vehicle' } : null,
      ...shots,
    ].filter(Boolean);

    res.json({
      success: true,
      as_of: new Date().toISOString(),
      rider: {
        id: rider.user_id,
        name: rider.name,
        phone: rider.phone ?? null,
        email: rider.email ?? null,
        address: rider.address ?? null,
        vehicle_type: rider.vehicle_type ?? null,
        vehicle_number: rider.vehicle_number ?? null,
        online: rider.is_online === true,
        status: rider.status ?? null,
        approved: rider.is_approved === true,
        approved_at: rider.approved_at ?? null,
        created_at: rider.created_at ?? null,
        last_seen: rider.last_seen ?? null,
        upi_on_file: !!rider.upi_id,
      },
      certified: rider.is_approved === true && rider.status === 'active',
      location: location.data
        ? { lat: Number(location.data.latitude), lng: Number(location.data.longitude), seen_at: location.data.updated_at, speed: location.data.speed != null ? Number(location.data.speed) : null }
        : null,
      images,
      documents,
      earnings: {
        today: earned(todayStart),
        week: earned(todayStart - 6 * DAY),
        lifetime: earned(0),
        pending: sum(payouts.rows, 'amount', 'pending'),
        paid: sum(payouts.rows, 'amount', 'paid'),
      },
      stats: { ...summarise(rows, Date.now()), capped: orders.capped || payouts.capped },
      recent: await recentOrders(orders.rows.map((o: any) => ({ customer_order_id: o.customer_order_id, status: o.status, amount: Number(o.delivery_fee) || 0, created_at: o.assigned_at ?? o.created_at }))),
    });
  } catch (error) {
    return sendError(res, 'adminEntityDetail.getRiderDetail', 'Could not load the rider', error, undefined, { success: false });
  }
}
