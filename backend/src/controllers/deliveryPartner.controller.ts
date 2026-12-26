import { isShutdownActive } from '../services/contingency.service.js';
import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { supabaseAdmin } from '../config/database.js';
import { notificationService, releasePushTokenElsewhere } from '../services/notification.service.js';
import { databaseService } from '../services/database.service.js';
import { dispatchReadyOrdersToDriver, broadcastToNearbyDrivers } from './shopkeeper.controller.js';
import { verifySignupTicket } from '../utils/signupTicket.js';
import { mintRiderRealtimeSession } from '../services/riderAuthBridge.service.js';
import { fileMatchesDeclaredExt } from '../utils/fileSignature.js';
import { sendError } from '../utils/httpError.js';
import { createImageUploadUrl } from '../services/imageUploadUrls.js';
import { runInBackground } from '../utils/background.js';
import { ORDER_STATUSES_AT_PICKUP, isAtPickup, isPastPickup } from '../utils/orderStages.js';
import { selectInChunks } from '../utils/selectInChunks.js';
import { fetchAllRows } from '../utils/fetchAllRows.js';
import { resolveEarningsWindow, summariseRiderEarnings, type EarningsOrder, type EarningsPayout } from '../utils/riderEarnings.js';
import { codCollectionEnabled, codQrEnabled, getCodCollection, issueCodQr, publicCodCollection, recordCodCash } from '../services/codCollection.service.js';
import { RazorpayApiError } from '../services/payment.service.js';
import {
  ALLOWED_DOC_MIME_TYPES,
  DOC_LABELS,
  DOC_TYPES,
  type DocType,
  MAX_DOC_SIZE_BYTES,
  SIGNED_URL_TTL_SECONDS,
  SUSPENSION_TRIGGER_DOC_TYPES,
  VEHICLE_TYPES,
  VERIFICATION_DOCS_BUCKET,
  docNumberErrorMessage,
  formatFileSize,
  isDocType,
  isVehicleRegistrationRequired,
  isVehicleType,
  validateDocNumber,
} from '../utils/deliveryPartnerVerificationDocuments.js';

type UploadedFile = { buffer: Buffer; mimetype: string; size: number };

/**
 * Editing or removing a verification document after the rider has already
 * been approved sends them back for full re-verification — same as a manual
 * admin revoke (is_approved false, approved_at/approved_by cleared) — since
 * the documents admin signed off on are no longer what's on file. Returns
 * whether the rider was suspended by this call (was approved, now isn't),
 * plus their name — fetched in the same round-trip since every caller needs
 * both (the name for the admin-notification message). Mirrors
 * storeOwner.controller.ts's suspendStoreIfApprovedAndGetName.
 */
export async function suspendRiderIfApprovedAndGetName(
  riderId: string,
  docType?: DocType
): Promise<{ suspended: boolean; name: string }> {
  const { data: partner } = await supabaseAdmin
    .from('delivery_partners')
    .select('name, is_approved')
    .eq('user_id', riderId)
    .maybeSingle();

  const name = partner?.name || 'A delivery partner';
  // docType is optional for callers with no single document in play (e.g. a
  // bulk/manual admin action) — those still suspend unconditionally. Callers
  // that DO know the doc type (document save/delete) only suspend for
  // identity documents, matching the store side's pattern.
  if (!partner?.is_approved || (docType && !SUSPENSION_TRIGGER_DOC_TYPES.has(docType))) {
    return { suspended: false, name };
  }

  // is_online: false too — broadcastToNearbyDrivers (shopkeeper.controller.ts)
  // only filters on is_online/status, not is_approved, so a rider suspended
  // while still marked online kept receiving order-offer pushes they were
  // already blocked from accepting (accept_driver_offer re-checks is_approved
  // atomically) — a stray, confusing notification with no way to act on it.
  // Found 2026-08-10 during a rider-app double-submit-guard audit.
  // Checked — this revokes approval when a required identity document is
  // removed. A silent failure here would leave is_approved: true in the DB
  // while every caller believes (and tells the admin/rider) the rider was
  // just suspended — they'd keep operating as approved with no trace that
  // the demotion never actually happened.
  const { error: suspendErr } = await supabaseAdmin
    .from('delivery_partners')
    .update({ is_approved: false, is_online: false, approved_at: null, approved_by: null, updated_at: new Date().toISOString() })
    .eq('user_id', riderId);
  if (suspendErr) {
    console.error('❌ Failed to suspend rider after document removal:', suspendErr, { riderId, docType });
    throw suspendErr;
  }

  return { suspended: true, name };
}

/**
 * Atomically flips delivery_partners.verification_submitted_at from NULL to
 * now() the first time all required documents (9 or 10, depending on
 * vehicle_type) are uploaded. Backed by a Postgres function
 * (mark_rider_verification_submitted_if_ready, migration 20260805000000) that
 * locks the rider row FOR UPDATE before deciding — safe to call on every save
 * with no "was this the first upload" check in Node, since only one
 * concurrent caller can ever win the row lock and see the not-yet-submitted
 * state. Mirrors storeOwner.controller.ts's markVerificationSubmittedIfReady.
 */
async function markRiderVerificationSubmittedIfReady(riderId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin.rpc('mark_rider_verification_submitted_if_ready', {
    p_partner_id: riderId,
  });
  if (error) {
    console.error('❌ markRiderVerificationSubmittedIfReady error:', error);
    return false;
  }
  return !!data;
}

/** Best-effort — a notification failure should never block the rider's request. */
/**
 * Rider name for a notification message, with no suspend side effect —
 * unlike suspendRiderIfApprovedAndGetName, which is specifically for the
 * harsher document-edit-after-approval flow. Profile/vehicle photo changes
 * are lower-stakes by design and shouldn't suspend the rider, just inform admins.
 */
async function getRiderName(riderId: string): Promise<string> {
  const { data } = await supabaseAdmin.from('app_users').select('name').eq('id', riderId).maybeSingle();
  return data?.name || 'A rider';
}

async function notifyAdminsOfRiderDocs(type: string, title: string, message: string, data: Record<string, unknown>) {
  try {
    await supabaseAdmin.from('admin_notifications').insert({ type, title, message, data });
  } catch (error) {
    console.error(`❌ notifyAdminsOfRiderDocs (${type}) error:`, error);
  }
}

/**
 * Retroactive enforcement for already-approved riders. mark_rider_verification_submitted_if_ready
 * only re-checks completeness when a document is uploaded/deleted — a rider
 * approved *before* a new required document type was introduced (e.g. the 3
 * vehicle_photo_* docs added after riders were already live) would otherwise
 * stay "active" forever with no re-check ever firing. Called from getProfile,
 * which the rider app polls constantly (verification gate, home screen), so
 * any previously-approved rider who no longer meets the full current
 * required-doc set gets caught and sent back within one poll cycle.
 *
 * Sets the exact same fields as the admin panel's own "Revoke" action
 * (DeliveryPage.tsx's toggleApproval un-approve branch: is_approved false,
 * approved_at/by cleared, status back to pending_verification, is_online
 * false) so admin and rider app never disagree about this rider's state.
 * Also resets verification_submitted_at so a later re-completion fires a
 * fresh "ready for review" admin notification instead of staying suppressed.
 *
 * Self-limiting: once demoted, is_approved is false, so subsequent calls
 * bail out on the first check with no further document-count query.
 * Returns the patch actually applied (or null if nothing changed) so the
 * caller can merge it into the response it's already building, instead of
 * re-querying the row.
 */
// Throttles demoteRiderIfDocsIncomplete's actual check to once per rider per
// window. getProfile is polled/re-fetched constantly (verification gate,
// home screen's own fetch, focus effects) and, right at the moment a rider
// taps "Start Delivering", 2-3 of those land concurrently — without this,
// each one independently re-runs the doc-count query and (if it decides to
// demote) re-issues the same DB write and admin notification redundantly.
const lastDemotionCheck = new Map<string, number>();
const DEMOTION_CHECK_THROTTLE_MS = 60 * 1000;

async function demoteRiderIfDocsIncomplete(
  riderId: string,
  isApproved: boolean | null | undefined,
  vehicleType: string | null | undefined
): Promise<Record<string, unknown> | null> {
  if (!isApproved) return null;

  // A null/undefined vehicle_type should never happen for an approved rider
  // (signupComplete requires it), but isVehicleRegistrationRequired(null)
  // resolves to "required" — if this ever fires on a transient/bad read, it
  // would incorrectly demand vehicle_registration and wrongly demote an
  // otherwise fully-documented rider. Bail out rather than guess.
  if (!vehicleType) return null;

  const last = lastDemotionCheck.get(riderId) ?? 0;
  if (Date.now() - last < DEMOTION_CHECK_THROTTLE_MS) return null;
  lastDemotionCheck.set(riderId, Date.now());

  const { data: uploadedDocs } = await supabaseAdmin
    .from('delivery_partner_verification_documents')
    .select('doc_type')
    .eq('partner_id', riderId)
    .not('storage_path', 'is', null);

  // Per-doc-type comparison (not a raw row count) — matches the admin
  // panel's own approval gate (DeliveryPage.tsx's approvalReadiness), which
  // requires each specific required doc_type to be present rather than just
  // "N rows total". A raw count can't tell "all required types present" apart
  // from "some types duplicated, others missing".
  const uploadedTypes = new Set((uploadedDocs ?? []).map((d) => d.doc_type));
  const requiredTypes = DOC_TYPES.filter(
    (t) => t !== 'vehicle_registration' || isVehicleRegistrationRequired(vehicleType)
  );
  const missingTypes = requiredTypes.filter((t) => !uploadedTypes.has(t));
  if (missingTypes.length === 0) return null;

  const patch = {
    is_approved: false,
    approved_at: null,
    approved_by: null,
    status: 'pending_verification',
    is_online: false,
    verification_submitted_at: null,
    updated_at: new Date().toISOString(),
  };
  const { error: demoteErr } = await supabaseAdmin.from('delivery_partners').update(patch).eq('user_id', riderId);
  if (demoteErr) {
    // Logged, not thrown — this runs inline in getProfile's response path
    // (see call site), so a failure here shouldn't break the profile fetch
    // itself. But it's worth flagging loudly: a silent failure leaves the
    // rider still is_approved: true with known-missing required documents.
    console.error(`[demoteRiderIfDocsIncomplete] Failed to demote rider ${riderId}:`, demoteErr);
    return null;
  }

  console.warn(`[demoteRiderIfDocsIncomplete] Demoting rider ${riderId} — missing doc types:`, missingTypes);

  await notifyAdminsOfRiderDocs(
    'rider_verification_incomplete',
    'Rider sent back for re-verification',
    'A previously-approved rider no longer meets the full document requirements (a new required document was added) and has been automatically returned to pending verification.',
    { partner_id: riderId, missing_doc_types: missingTypes }
  );

  return patch;
}

// Throttle: check for missed orders at most once a minute per driver. It was
// five minutes, and going online counted as a check even when the rider had
// no location yet (so nothing could be offered), which then blocked the real
// check on their first location post for five minutes.
const DISPATCH_CHECK_INTERVAL_MS = 60 * 1000;
const lastDispatchCheck = new Map<string, number>();
function shouldCheckDispatch(driverId: string): boolean {
  const last = lastDispatchCheck.get(driverId) ?? 0;
  if (Date.now() - last < DISPATCH_CHECK_INTERVAL_MS) return false;
  lastDispatchCheck.set(driverId, Date.now());
  return true;
}
/** Runs the check; if the rider had no fresh location, it does not count, so the next location post checks again. */
async function checkDispatchFor(driverId: string): Promise<void> {
  const hadLocation = await dispatchReadyOrdersToDriver(driverId);
  if (!hadLocation) lastDispatchCheck.delete(driverId);
}

// Extend Request to carry the authenticated rider's ID
declare module 'express' {
  interface Request {
    riderId?: string;
  }
}

/**
 * Cash the rider must collect at the door. total_amount alone was shown
 * before, which over-asks whenever part of the bill was already paid online:
 *  - cash on delivery: the total minus any add-ons the customer paid online
 *    (order_addition_requests 'paid' — apply_order_addition_request adds
 *    their subtotal to total_amount);
 *  - split cash/UPI: the cash share recorded at checkout;
 *  - fully prepaid (razorpay/wallet): nothing.
 * (2026-10-04 review follow-up)
 */
export async function cashToCollect(order: { id: string; total_amount: number | string | null; payment_method?: string | null; notes?: string | null }): Promise<number> {
  const round = (n: number) => Math.max(0, Math.round(n * 100) / 100);
  if (order.payment_method === 'cod') {
    const { data: additions, error } = await supabaseAdmin
      .from('order_addition_requests')
      .select('subtotal_amount')
      .eq('customer_order_id', order.id)
      .eq('status', 'paid');
    if (error) {
      // Fall back to the full total rather than under-collecting.
      console.error('cashToCollect: could not read paid add-ons:', error, { orderId: order.id });
      return round(Number(order.total_amount) || 0);
    }
    const prepaid = ((additions || []) as Array<{ subtotal_amount: number | string }>).reduce((sum, a) => sum + (Number(a.subtotal_amount) || 0), 0);
    return round((Number(order.total_amount) || 0) - prepaid);
  }
  if (order.notes) {
    try {
      const parsed = JSON.parse(String(order.notes));
      if (parsed && typeof parsed.split_cash_amount === 'number') return round(parsed.split_cash_amount);
    } catch { /* plain-text delivery note */ }
  }
  return 0;
}

type CodOrder = { id: string; order_code: string | null; status: string; total_amount: number | string | null; payment_method: string | null; notes: string | null };

/**
 * The rider's own order plus the trusted cash amount, for the doorstep
 * collection endpoints. QR/cash need the goods already collected — the rider
 * is at the customer's door — and something actually left to collect.
 */
async function loadRiderCodOrder(
  orderId: string,
  riderId: string,
  opts: { mustBeOutForDelivery?: boolean } = {}
): Promise<{ order: CodOrder; amountDue: number } | { status: number; error: string }> {
  const { data: order, error } = await supabaseAdmin
    .from('customer_orders')
    .select('id, order_code, status, total_amount, payment_method, notes')
    .eq('id', orderId)
    .eq('assigned_driver_id', riderId)
    .maybeSingle();
  if (error) throw error;
  if (!order) return { status: 404, error: 'Order not found or not assigned to you' };
  const o = order as CodOrder;
  // 'in_transit' is the same stage under another name (an admin can set it); it must not block the delivery.
  if (opts.mustBeOutForDelivery && o.status !== 'order_picked_up' && o.status !== 'in_transit') {
    return { status: 409, error: 'Collect payment once every store has been picked up.' };
  }
  const amountDue = await cashToCollect(o);
  if (amountDue <= 0) return { status: 409, error: 'This order is prepaid — there is nothing to collect.' };
  return { order: o, amountDue };
}

/**
 * Doorstep collection on: an order delivered without a paid UPI QR was paid
 * in cash, so the rider now holds that cash. Also how older rider-app builds
 * (no QR/cash step) get their cash recorded. Never throws — markDelivered
 * has already succeeded by the time this runs.
 */
/**
 * What a delivered order settles: the rider's pay and any doorstep cash (when a rider had the order), and the
 * tax invoice, now that every store has handed its part over (B6: it used to be attempted at payment, before any
 * store accepted). The rider's "delivered" and an admin's manual "delivered" both run it; the admin path used to
 * skip it, so a rider whose delivery an admin completed was never paid (B20, docs/bug-register-2026-12.md).
 * Never throws. A missed invoice is still written the first time anyone opens it.
 */
export async function settleDeliveredOrder(orderId: string, riderId: string | null): Promise<void> {
  try {
    if (riderId) {
      const { data: order } = await supabaseAdmin
        .from('customer_orders')
        .select('id, customer_id, order_code, tip_amount, total_amount, payment_method, notes')
        .eq('id', orderId)
        .maybeSingle();
      if (order) {
        await payRiderForDeliveredOrder(orderId, riderId, order.customer_id, order.tip_amount);
        await recordCashIfUncollected(order as any, riderId);
      }
    }
  } catch (err) {
    console.error('settleDeliveredOrder: rider pay / cash record failed:', err, { orderId, riderId });
  }
  runInBackground(`[INVOICE] generate on delivery ${orderId}`, () =>
    import('../services/invoice.service.js').then(({ invoiceService }) => invoiceService.generateForOrder(orderId))
  );
}

async function recordCashIfUncollected(order: CodOrder, riderId: string): Promise<void> {
  if (!codCollectionEnabled()) return;
  try {
    const amountDue = await cashToCollect(order);
    if (amountDue > 0) await recordCodCash({ orderId: order.id, riderId, amountDue });
  } catch (err) {
    console.error('markDelivered: could not record the doorstep cash payment:', err, { orderId: order.id, riderId });
  }
}

// ── Auth middleware ────────────────────────────────────────────────────────────

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// Location-fix quality gates for updateLocation() — see the comment there.
const MAX_ACCEPTABLE_LOCATION_ACCURACY_METERS = 100;
const MAX_LOCATION_FIX_AGE_MS = 2 * 60 * 1000; // 2 minutes

export async function requireRider(req: Request, res: Response, next: NextFunction) {
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing auth token' });
  }
  const token = auth.slice(7);

  // No try/catch previously — a thrown error (Supabase network/gateway blip)
  // became an unhandled promise rejection, fatal to the whole Node process
  // with no global handler to catch it. Found 2026-08-26 during a crash-risk
  // audit; same fix applied to every auth middleware in the app.
  try {
    const { data: partner, error } = await supabaseAdmin
      .from('delivery_partners')
      .select('user_id, session_token_issued_at')
      .eq('session_token', token)
      .maybeSingle();

    if (error || !partner) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }

    if (partner.session_token_issued_at) {
      const issuedAt = new Date(partner.session_token_issued_at).getTime();
      if (Date.now() - issuedAt > SESSION_TTL_MS) {
        await supabaseAdmin
          .from('delivery_partners')
          .update({ session_token: null, session_token_issued_at: null })
          .eq('session_token', token);
        return res.status(401).json({ error: 'Session expired — please log in again' });
      }
    }

    req.riderId = partner.user_id;
    next();
  } catch (err) {
    return sendError(res, 'DeliveryPartnerController.requireRider', 'Authentication check failed', err);
  }
}

// ── Status helpers ─────────────────────────────────────────────────────────────

const ACTIVE_DB_STATUSES = [
  'delivery_partner_assigned',
  'ready_for_pickup',
  'picking_up',
  'order_picked_up',
  'in_transit',
];

function mapDbStatusToRider(dbStatus: string): string {
  switch (dbStatus) {
    case 'delivery_partner_assigned': return 'rider_assigned';
    case 'ready_for_pickup':          return 'rider_assigned';
    case 'picking_up':                return 'picking_up';
    case 'order_picked_up':           return 'picked_up';
    case 'in_transit':                return 'picked_up';
    case 'order_delivered':           return 'completed';
    default:                          return dbStatus;
  }
}

// ── Controller ─────────────────────────────────────────────────────────────────

/**
 * `requireRider` (below) only proves "a valid, non-expired rider session" — it
 * deliberately doesn't also gate on is_approved, since unapproved
 * (pending_verification) riders still need read access to their own
 * profile/status while waiting on admin review. Order-mutating handlers that
 * don't go through acceptOrder/acceptOffer (which already check this) need to
 * check it themselves instead. Mirrors the is_approved check in acceptOrder.
 */
/**
 * Single source of truth for a rider's approval/online eligibility state —
 * `updateStatus` and `acceptOffer` used to each hand-roll their own separate
 * `delivery_partners` lookup for overlapping subsets of these same fields,
 * which could silently drift out of sync on a future edit to one but not the
 * other. Both now read through this.
 */
async function getRiderApprovalState(
  riderId: string
): Promise<{ is_approved: boolean; is_online: boolean; status: string | null }> {
  const { data: partner } = await supabaseAdmin
    .from('delivery_partners')
    .select('is_approved, is_online, status')
    .eq('user_id', riderId)
    .maybeSingle();
  const p = partner as { is_approved?: boolean; is_online?: boolean; status?: string } | null;
  return {
    is_approved: Boolean(p?.is_approved),
    is_online: Boolean(p?.is_online),
    status: p?.status ?? null,
  };
}

async function requireApprovedRider(riderId: string): Promise<boolean> {
  return (await getRiderApprovalState(riderId)).is_approved;
}

// Flat per-order rider fee, paid by the platform (not the customer — delivery_fee
// is currently a ₹0 launch promo). No commission-based payout system exists yet;
// this is the current agreed business model, not a placeholder rate.
const RIDER_FLAT_FEE = 17;

/**
 * Writes the one delivery_partners_payouts row for this order, once, when the
 * rider marks it delivered. This is the first real write path for that table —
 * previously the schema existed but nothing anywhere ever inserted into it, and
 * the rider app's "earnings" screen computed a hardcoded 15% of order_total
 * client-side with no server record backing it at all.
 *
 * Amount = flat RIDER_FLAT_FEE + 100% of any customer tip. Idempotent: skips if
 * a payout for this (rider, order) already exists, since markDelivered has no
 * guard against being called twice for the same order.
 */
export async function payRiderForDeliveredOrder(orderId: string, riderId: string, customerId: string, tipAmount: number): Promise<void> {
  try {
    const { data: existing } = await supabaseAdmin
      .from('delivery_partners_payouts')
      .select('id')
      .eq('customer_order_id', orderId)
      .eq('partner_user_id', riderId)
      .maybeSingle();
    if (existing) return;

    // delivery_partners_payouts.store_id is NOT NULL — this table's schema was
    // designed for one row per store leg, but no such per-leg system exists
    // (or is needed) today. Attach the payout to any one store on this order
    // (the first in pickup sequence) purely to satisfy the FK; the payout
    // itself is for the whole delivery job, not specific to that store.
    const { data: firstAlloc } = await supabaseAdmin
      .from('order_store_allocations')
      .select('store_id')
      .eq('order_id', orderId)
      .in('status', ['accepted', 'picked_up']) // not a store that declined
      .order('sequence_number', { ascending: true })
      .limit(1)
      .maybeSingle();
    if (!firstAlloc?.store_id) {
      console.error(`payRiderForDeliveredOrder: no store allocation found for order ${orderId}, skipping payout`);
      return;
    }

    const amount = RIDER_FLAT_FEE + Math.max(0, Number(tipAmount) || 0);
    const { error } = await supabaseAdmin.from('delivery_partners_payouts').insert({
      partner_user_id: riderId,
      customer_id: customerId,
      customer_order_id: orderId,
      store_id: firstAlloc.store_id,
      amount,
      status: 'pending',
      notes: tipAmount > 0 ? `Flat fee ₹${RIDER_FLAT_FEE} + tip ₹${tipAmount}` : `Flat fee ₹${RIDER_FLAT_FEE}`,
    });
    // 23505 = unique_violation on idx_delivery_partners_payouts_one_per_order
    // (customer_order_id, partner_user_id) — the select-then-insert check
    // above is only a cheap first-pass short-circuit, not the real guard;
    // this is what actually closes the race between this function's two
    // independent callers (rider markDelivered, admin updateOrderStatus)
    // firing for the same order at nearly the same instant. A concurrent
    // caller losing this race already got its payout recorded by the
    // winner, so this is a correct no-op, not a real failure.
    if (error && error.code !== '23505') console.error('payRiderForDeliveredOrder insert failed:', error);
  } catch (err) {
    console.error('payRiderForDeliveredOrder error:', err);
  }
}

export class DeliveryPartnerController {

  // POST /delivery-partner/signup/complete
  // Public self-service registration. Creates (or repairs) the app_users +
  // delivery_partners rows scoped to (phone, role='delivery_partner') and issues
  // a session token immediately; the account starts pending_verification until
  // an admin approves it (mirrors storeOwner.controller.ts's signupComplete).
  async signupComplete(req: Request, res: Response) {
    try {
      const body = req.body as Record<string, unknown>;
      const phone = body.phone;
      const name = body.name;
      const vehicleType = body.vehicleType ?? body.vehicle_type;

      if (!phone || !String(phone).trim() || !name || !String(name).trim()) {
        return res.status(400).json({ success: false, error: 'Phone and name are required' });
      }

      if (!verifySignupTicket(body.signupTicket, String(phone), 'delivery_partner')) {
        return res.status(403).json({
          success: false,
          error: 'Phone number was not verified via OTP, or verification expired. Please verify OTP again.'
        });
      }

      if (!isVehicleType(vehicleType)) {
        return res.status(400).json({
          success: false,
          error: `vehicle_type is required and must be one of ${VEHICLE_TYPES.join(', ')}`
        });
      }

      const str = (v: unknown) => (v != null && String(v).trim() !== '' ? String(v).trim() : undefined);
      const vehicleNumber = str(body.vehicleNumber ?? body.vehicle_number);

      const partner = await databaseService.createDeliveryPartner({
        name: String(name).trim(),
        phone: String(phone).trim(),
        email: str(body.email),
        address: str(body.address),
        vehicle_type: vehicleType,
        vehicle_number: vehicleNumber,
        status: 'pending_verification',
      });

      const token = crypto.randomUUID();
      await supabaseAdmin
        .from('delivery_partners')
        .update({ session_token: token, session_token_issued_at: new Date().toISOString() })
        .eq('user_id', partner.id);

      const { password_hash: _, ...userWithoutPassword } = partner as any;

      // Best-effort — see riderAuthBridge.service.ts. A failure here doesn't
      // block signup; the app just falls back to its status poll.
      const supabaseSession = await mintRiderRealtimeSession(partner.id);

      res.json({
        success: true,
        message: 'Registration complete — pending admin verification',
        token,
        user: userWithoutPassword,
        ...(supabaseSession ? { supabaseSession } : {}),
      });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.signupComplete', 'Could not complete the registration', err, undefined, { success: false });
    }
  }

  async getProfile(req: Request, res: Response) {
    try {
      // .maybeSingle() (not .single()) — .single() errors on anything but
      // exactly one row, and that error was previously discarded by the
      // destructure below, silently leaving `user` undefined and stripping
      // name/email/phone from the response with no trace in the logs. Found
      // 2026-07-31: production was doing exactly this for a real, correctly-
      // linked rider — delivery_partners' own query (already .maybeSingle())
      // succeeded every time, only this one failed, so app_users' name was
      // always missing from getProfile's response despite the account being
      // completely valid. Logging the error now instead of swallowing it so
      // a recurrence is actually diagnosable.
      const { data: user, error: userError } = await supabaseAdmin
        .from('app_users')
        .select('id, name, email, phone, created_at')
        .eq('id', req.riderId!)
        .maybeSingle();
      if (userError) {
        console.error('[getProfile] app_users lookup failed:', userError);
      }

      const { data: profile } = await supabaseAdmin
        .from('delivery_partners')
        .select('address, vehicle_number, vehicle_type, vehicle_image_url, is_online, status, is_approved, expo_push_token, profile_image_url, verification_submitted_at')
        .eq('user_id', req.riderId!)
        .maybeSingle();

      const demotionPatch = profile
        ? await demoteRiderIfDocsIncomplete(req.riderId!, profile.is_approved, profile.vehicle_type)
        : null;
      const effectiveProfile = demotionPatch ? { ...profile, ...demotionPatch } : profile;

      // Count completed deliveries
      const { data: storeOrders } = await supabaseAdmin
        .from('store_orders')
        .select('customer_order_id')
        .eq('delivery_partner_id', req.riderId!);

      const orderIds = (storeOrders || []).map((so: any) => so.customer_order_id);
      let completedCount = 0;
      if (orderIds.length > 0) {
        const { count } = await supabaseAdmin
          .from('customer_orders')
          .select('id', { count: 'exact', head: true })
          .in('id', orderIds)
          .eq('status', 'order_delivered');
        completedCount = count || 0;
      }

      res.json({
        success: true,
        profile: {
          ...user,
          ...effectiveProfile,
          // Explicit `user_id` alongside `id` (from the app_users spread
          // above) — the rider app's own `hasRegisteredRiderProfile()` check
          // (otp.tsx) reads `profile.user_id` specifically to confirm an
          // existing account is fully registered, but this response never
          // actually included that key (delivery_partners' own select never
          // selects it, only filters by it), so that check silently failed
          // for every real rider, 100% of the time, incorrectly telling
          // already-registered riders "not registered" on every login.
          user_id: req.riderId!,
          total_deliveries: completedCount,
        },
      });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.getProfile', 'Could not load profile', err);
    }
  }

  async updateStatus(req: Request, res: Response) {
    try {
      const { is_online } = req.body;
      if (typeof is_online !== 'boolean') {
        return res.status(400).json({ error: 'is_online must be a boolean' });
      }

      if (is_online && !(await requireApprovedRider(req.riderId!))) {
        return res.status(403).json({ error: 'Your account is not yet approved by admin.' });
      }
      // Emergency shutdown: riders stay offline until an admin presses Master Reset.
      if (is_online && (await isShutdownActive())) {
        return res.status(503).json({ error: 'Near & Now is temporarily closed, so you cannot go online right now. Please try again later.', code: 'PLATFORM_SHUTDOWN' });
      }

      const { error } = await supabaseAdmin
        .from('delivery_partners')
        .update({ is_online })
        .eq('user_id', req.riderId!);

      if (error) throw error;

      res.json({ success: true, is_online });

      // When going online, check for any ready_for_pickup orders this driver missed
      if (is_online) {
        lastDispatchCheck.set(req.riderId!, Date.now());
        runInBackground('dispatchReadyOrdersToDriver', () => checkDispatchFor(req.riderId!));
      }
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.updateStatus', 'Could not update the status', err);
    }
  }

  async updateLocation(req: Request, res: Response) {
    try {
      const { latitude, longitude, heading, speed, accuracy, timestamp } = req.body;
      if (latitude == null || longitude == null) {
        return res.status(400).json({ error: 'latitude and longitude required' });
      }

      // last_seen is a connectivity heartbeat ("is this rider's app still
      // alive"), independent of whether this particular fix is trustworthy
      // enough to show as their location — always updated, even when the
      // coordinates below get rejected. It is independent of the location
      // upsert too, so for an accepted fix both writes go out together below
      // instead of one round trip after the other.
      const writeHeartbeat = () =>
        supabaseAdmin
          .from('delivery_partners')
          .update({ last_seen: new Date().toISOString() })
          .eq('user_id', req.riderId!);

      // A too-inaccurate fix (e.g. a cold GPS lock) or a stale cached one
      // (e.g. Location.getLastKnownPositionAsync() returning an hours-old
      // fix) would otherwise get shown to a customer's live tracking map as
      // current — `driver_locations.updated_at` reflects server receipt
      // time, not when the GPS fix was actually taken, so without this check
      // a stale fix looks perfectly "fresh" downstream. Skip the upsert
      // rather than erroring the request — this is a routine best-effort
      // heartbeat, not a user-initiated action worth failing loudly.
      const accuracyNum = accuracy != null ? Number(accuracy) : null;
      const tooInaccurate = accuracyNum != null && accuracyNum > MAX_ACCEPTABLE_LOCATION_ACCURACY_METERS;
      const fixTimestamp = timestamp != null ? Number(timestamp) : null;
      const tooStale = fixTimestamp != null && Date.now() - fixTimestamp > MAX_LOCATION_FIX_AGE_MS;

      if (tooInaccurate || tooStale) {
        await writeHeartbeat();
        return res.json({ success: true, locationAccepted: false, reason: tooInaccurate ? 'inaccurate' : 'stale' });
      }

      const fields: Record<string, unknown> = {
        delivery_partner_id: req.riderId!,
        latitude: Number(latitude),
        longitude: Number(longitude),
        updated_at: new Date().toISOString(),
      };
      if (heading != null) fields.heading = Number(heading);
      if (speed != null) fields.speed = Number(speed);
      if (accuracyNum != null) fields.accuracy = accuracyNum;

      await Promise.all([
        writeHeartbeat(),
        supabaseAdmin
          .from('driver_locations')
          .upsert(fields, { onConflict: 'delivery_partner_id' }),
      ]);

      res.json({ success: true, locationAccepted: true });

      // Throttled: if this driver just came into range of a ready order they missed, offer it to them
      if (shouldCheckDispatch(req.riderId!)) {
        runInBackground('dispatchReadyOrdersToDriver', () => checkDispatchFor(req.riderId!));
      }
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.updateLocation', 'Could not update the location', err);
    }
  }

  /**
   * GET /delivery-partner/earnings/summary?today_start=<ISO>&week_start=<ISO>
   *
   * Today / last-7-days / all-time totals for the Earnings tab in one call,
   * plus the deliveries inside the 7-day window (for the Today and Last 7
   * Days lists). The app used to download the whole history through
   * getOrders — every page also reading items and stores — and add it up on
   * the phone. Rules: utils/riderEarnings.ts. The All Time list pages through
   * getOrders on demand instead.
   */
  async getEarningsSummary(req: Request, res: Response) {
    try {
      const riderId = req.riderId!;
      const window = resolveEarningsWindow(req.query as Record<string, unknown>);

      // Two light reads in parallel, each paged past PostgREST's 1000-row cap
      // (a rider with a long history would otherwise be silently truncated).
      // Completed orders use getOrders' 'completed' filter exactly, so the
      // counts here match the list.
      const [orderRows, payoutRows] = await Promise.all([
        fetchAllRows<{ id: string; order_code: string | null; placed_at: string; store_orders: Array<{ store_id: string }> | null }>((from, to) =>
          supabaseAdmin
            .from('customer_orders')
            .select('id, order_code, placed_at, store_orders!inner(store_id)')
            .eq('store_orders.delivery_partner_id', riderId)
            .neq('store_orders.status', 'order_cancelled')
            .eq('status', 'order_delivered')
            .order('placed_at', { ascending: false })
            .order('id', { ascending: false })
            .range(from, to)
        ),
        fetchAllRows<EarningsPayout>((from, to) =>
          supabaseAdmin
            .from('delivery_partners_payouts')
            .select('customer_order_id, amount, created_at')
            .eq('partner_user_id', riderId)
            .order('id', { ascending: true })
            .range(from, to)
        ),
      ]);

      // As in getOrders: with several of this rider's store rows on one
      // order, the last one picks the store shown.
      const orders: EarningsOrder[] = orderRows.map((o) => {
        const storeRows = o.store_orders || [];
        return {
          id: o.id,
          order_code: o.order_code,
          placed_at: o.placed_at,
          store_id: storeRows.length ? storeRows[storeRows.length - 1].store_id : null,
        };
      });

      const { today, week, all, recent } = summariseRiderEarnings(orders, payoutRows, window);

      // Store names for the 7-day list only.
      const storeIds = [...new Set(recent.map((r) => r.store_id).filter((id): id is string => !!id))];
      const { data: stores } = storeIds.length
        ? await selectInChunks<{ id: string; name: string }>(storeIds, (ids) =>
            supabaseAdmin.from('stores').select('id, name').in('id', ids))
        : { data: [] as { id: string; name: string }[] };
      const storeNameById = new Map((stores || []).map((s) => [s.id, s.name]));

      res.json({
        success: true,
        window: {
          today_start: new Date(window.todayStart).toISOString(),
          week_start: new Date(window.weekStart).toISOString(),
        },
        summary: { today, week, all },
        recent: recent.map((r) => {
          const storeName = r.store_id ? storeNameById.get(r.store_id) : undefined;
          return {
            id: r.id,
            order_code: r.order_code,
            placed_at: r.placed_at,
            payout_amount: r.payout_amount,
            payout_created_at: r.payout_created_at,
            stores: storeName ? { name: storeName } : null,
          };
        }),
      });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.getEarningsSummary', 'Could not load your earnings', err);
    }
  }

  async getOrders(req: Request, res: Response) {
    try {
      const statusParam = req.query.status as string;
      // Opt-in pagination only — earnings.tsx computes a lifetime "Total
      // Earnings" figure by summing every returned order client-side, so
      // defaulting to a capped page here would silently under-report it for
      // any rider with more orders than the cap. orders.tsx (which has no
      // such aggregate) passes ?limit explicitly to bound its own payload;
      // omitting it preserves the original unbounded query.
      const requestedLimit = Number(req.query.limit);
      const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(requestedLimit, 200)
        : null;
      const offset = Math.max(0, Number(req.query.offset) || 0);

      // Filter by status bucket
      let dbStatuses: string[];
      if (statusParam === 'completed') {
        dbStatuses = ['order_delivered'];
      } else {
        dbStatuses = ACTIVE_DB_STATUSES;
      }

      // This rider's orders: those with at least one of their store_orders
      // rows that is not 'order_cancelled' (a store that declined its part
      // has its row closed as 'order_cancelled' and is not a stop). The
      // database does that match through the store_orders!inner join. It
      // used to be a separate read of every store_orders row this rider ever
      // had, whose order ids then all went into this query's URL: a growing
      // list that eventually exceeds the URL limit, plus one extra round trip.
      let ordersQuery = supabaseAdmin
        .from('customer_orders')
        .select('id, order_code, status, total_amount, delivery_address, delivery_latitude, delivery_longitude, placed_at, notes, store_orders!inner(store_id)')
        .eq('store_orders.delivery_partner_id', req.riderId!)
        .neq('store_orders.status', 'order_cancelled')
        .in('status', dbStatuses)
        .order('placed_at', { ascending: false })
        // Tie-breaker: orders placed at the same instant had no defined order,
        // so separate ?offset pages could swap them — duplicating one and
        // skipping another at a page boundary. (Rider "Past" paging, 2026-10-02.)
        .order('id', { ascending: false });
      if (limit != null) ordersQuery = ordersQuery.range(offset, offset + limit - 1);
      // An order is this rider's when customer_orders.assigned_driver_id says so; that is what pickup,
      // delivery and cash collection all check. The list goes by the store rows instead, so an order
      // whose store rows missed the rider's id (a manual status change, a failed write) was assigned
      // to them yet missing from their app. Read those alongside (same round trip) and add any.
      const checkAssigned = statusParam !== 'completed' && offset === 0;
      const [{ data: matched, error: ordersError }, assignedRes] = await Promise.all([
        ordersQuery,
        checkAssigned
          ? supabaseAdmin
              .from('customer_orders')
              .select('id, order_code, status, total_amount, delivery_address, delivery_latitude, delivery_longitude, placed_at, notes, store_orders(store_id)')
              .eq('assigned_driver_id', req.riderId!)
              .in('status', dbStatuses)
              .order('placed_at', { ascending: false })
              .limit(20)
          : Promise.resolve({ data: [] as any[], error: null }),
      ]);
      // A failed read used to come back as "no orders": the rider saw an empty list while holding one.
      if (ordersError) throw ordersError;
      let rows: any[] = (matched as any[]) ?? [];
      if (checkAssigned) {
        const { data: assigned, error: assignedError } = assignedRes as { data: any[] | null; error: any };
        if (assignedError) throw assignedError;
        const have = new Set(rows.map((r) => r.id));
        const missing = ((assigned as any[]) ?? []).filter((o) => !have.has(o.id));
        if (missing.length) {
          console.warn('[getOrders] orders assigned to the rider but missing from their store rows:', missing.map((o) => o.id));
          rows = [...missing, ...rows];
        }
      }

      if (!rows?.length) {
        return res.json({ success: true, orders: [] });
      }

      // The joined store rows only pick the store shown for each order; they
      // are not part of the response. As before, when several of this
      // rider's store rows belong to one order, the last one wins.
      const storeIdMap: Record<string, string> = {};
      const orders = (rows as any[]).map(({ store_orders: riderStoreOrders, ...order }) => {
        for (const so of (riderStoreOrders || []) as Array<{ store_id: string }>) storeIdMap[order.id] = so.store_id;
        return order;
      });

      // Stores, items and (for completed orders) payouts each depend only on
      // the orders above, so they are read together rather than one after
      // another (the rider home tab polls the active bucket every 6 s).
      const uniqueStoreIds = [...new Set(orders.map((o: any) => storeIdMap[o.id]).filter(Boolean))];
      const orderIdsOnPage = orders.map((o: any) => o.id);
      const [{ data: stores }, { data: items }, { data: payouts }] = await Promise.all([
        supabaseAdmin
          .from('stores')
          .select('id, name, address, latitude, longitude, phone')
          .in('id', uniqueStoreIds),
        // Chunked: with no ?limit (earnings) the page is every order the
        // rider ever delivered, and a single .in() list that long overflows
        // the URL. Up to 100 ids it is the same single query as before.
        selectInChunks(orderIdsOnPage, (ids) =>
          supabaseAdmin
            .from('order_items')
            .select('customer_order_id, product_name, quantity, unit')
            .in('customer_order_id', ids)
            .neq('item_status', 'unavailable')), // dropped items are not picked up
        // This rider's real payout row per completed order — the earnings
        // screen used to compute 15% of total_amount client-side with nothing
        // server-side backing it. payRiderForDeliveredOrder (see markDelivered)
        // writes one row per order once delivered; orders delivered before that
        // existed have no payout row (payout_amount null).
        statusParam === 'completed'
          ? selectInChunks(orderIdsOnPage, (ids) =>
              supabaseAdmin
                .from('delivery_partners_payouts')
                .select('customer_order_id, amount, created_at')
                .eq('partner_user_id', req.riderId!)
                .in('customer_order_id', ids))
          : Promise.resolve({ data: null }),
      ]);

      const storeById: Record<string, any> = {};
      (stores || []).forEach((s: any) => { storeById[s.id] = s; });

      const itemsByOrder: Record<string, any[]> = {};
      (items || []).forEach((item: any) => {
        if (!itemsByOrder[item.customer_order_id]) itemsByOrder[item.customer_order_id] = [];
        itemsByOrder[item.customer_order_id].push({
          product_name: item.product_name,
          quantity: item.quantity,
          unit: item.unit,
        });
      });

      const payoutByOrder: Record<string, number> = {};
      const payoutCreatedAtByOrder: Record<string, string> = {};
      (payouts || []).forEach((p: any) => {
        payoutByOrder[p.customer_order_id] = Number(p.amount);
        payoutCreatedAtByOrder[p.customer_order_id] = p.created_at;
      });

      const mapped = orders.map((o: any) => {
        const storeId = storeIdMap[o.id];
        const store = storeId ? storeById[storeId] : null;
        return {
          ...o,
          status: mapDbStatusToRider(o.status),
          stores: store ? {
            name: store.name,
            address: store.address,
            latitude: store.latitude,
            longitude: store.longitude,
            phone: store.phone,
          } : null,
          order_items: itemsByOrder[o.id] || [],
          payout_amount: statusParam === 'completed' ? (payoutByOrder[o.id] ?? null) : undefined,
          // When the payout was actually recorded (i.e. delivery/settlement
          // time) — distinct from placed_at, which is when the customer
          // ordered. Used by earnings.tsx to bucket Today/This Week by the
          // day the rider was actually paid, not order-placement day.
          payout_created_at: statusParam === 'completed' ? (payoutCreatedAtByOrder[o.id] ?? null) : undefined,
        };
      });

      res.json({ success: true, orders: mapped, has_more: limit != null && mapped.length === limit });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.getOrders', 'Could not load the orders', err);
    }
  }

  async getOrderById(req: Request, res: Response) {
    try {
      const { orderId } = req.params;

      // Verify this order belongs to this rider. A multi-store order has one
      // store_orders row per store, so `.maybeSingle()` here errored on every
      // such order and the rider got a 404 for a job assigned to them. Take
      // the first fulfilling store (the full stop list is getPickupSequence).
      // (2026-10-04 audit)
      const { data: storeOrderRows } = await supabaseAdmin
        .from('store_orders')
        .select('store_id')
        .eq('customer_order_id', orderId)
        .eq('delivery_partner_id', req.riderId!)
        .neq('status', 'order_cancelled')
        .order('created_at', { ascending: true })
        .limit(1);
      const storeOrder = (storeOrderRows as Array<{ store_id: string }> | null)?.[0];

      if (!storeOrder) {
        return res.status(404).json({ error: 'Order not found' });
      }

      const { data: order } = await supabaseAdmin
        .from('customer_orders')
        .select('id, order_code, status, total_amount, delivery_address, delivery_latitude, delivery_longitude, placed_at, notes')
        .eq('id', orderId)
        .single() as { data: Record<string, any> | null };

      if (!order) {
        return res.status(404).json({ error: 'Order not found' });
      }

      const { data: store } = await supabaseAdmin
        .from('stores')
        .select('id, name, address, latitude, longitude, phone')
        .eq('id', storeOrder.store_id)
        .maybeSingle();

      const { data: items } = await supabaseAdmin
        .from('order_items')
        .select('product_name, quantity, unit')
        .eq('customer_order_id', orderId)
        .neq('item_status', 'unavailable'); // dropped items are not picked up

      res.json({
        success: true,
        order: {
          ...order,
          status: mapDbStatusToRider(order.status as string),
          stores: store || null,
          order_items: items || [],
        },
      });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.getOrderById', 'Could not load order', err);
    }
  }

  async acceptOrder(req: Request, res: Response) {
    try {
      const { orderId } = req.params;
      const riderId = req.riderId!;

      const { data: partner } = await supabaseAdmin
        .from('delivery_partners')
        .select('is_approved, is_online, status')
        .eq('user_id', riderId)
        .maybeSingle();
      if (!(partner as any)?.is_approved) {
        return res.status(403).json({ error: 'Your account is not yet approved by admin.' });
      }
      if (!(partner as any)?.is_online || (partner as any)?.status !== 'active') {
        return res.status(403).json({ error: 'Go online to accept orders.' });
      }

      // Legacy direct-claim path (the offer-based acceptOffer below is the
      // normal one). Claim the ORDER row first, atomically, and only while it
      // is genuinely up for grabs: 'ready_for_pickup' with no rider. Before
      // 2026-10-04 this let any approved rider claim any order by id — before
      // a single store had accepted, or one already assigned to someone else
      // via an offer — because the guard only excluded cancelled/delivered.
      const { data: orderClaimed, error: claimError } = await supabaseAdmin
        .from('customer_orders')
        .update({ status: 'delivery_partner_assigned', assigned_driver_id: riderId, updated_at: new Date().toISOString() })
        .eq('id', orderId)
        .eq('status', 'ready_for_pickup')
        .is('assigned_driver_id', null)
        .select('id');

      if (claimError) throw claimError;
      if (!orderClaimed || orderClaimed.length === 0) {
        return res.status(409).json({ error: 'Order is not available for pickup (not ready yet, already assigned, or no longer active).' });
      }

      // Stops only (a declined store's row is 'order_cancelled').
      const { error: storeOrdersErr } = await supabaseAdmin
        .from('store_orders')
        .update({ status: 'delivery_partner_assigned', delivery_partner_id: riderId, assigned_at: new Date().toISOString() })
        .eq('customer_order_id', orderId)
        .neq('status', 'order_cancelled');
      if (storeOrdersErr) console.error('acceptOrder: failed to assign store_orders:', storeOrdersErr, { orderId, riderId });

      // Nobody else may take it now — same as accept_driver_offer().
      await supabaseAdmin
        .from('driver_order_offers')
        .update({ status: 'expired', responded_at: new Date().toISOString() })
        .eq('order_id', orderId)
        .eq('status', 'pending')
        .neq('driver_id', riderId);
      await supabaseAdmin
        .from('driver_order_offers')
        .update({ status: 'accepted', responded_at: new Date().toISOString() })
        .eq('order_id', orderId)
        .eq('driver_id', riderId)
        .eq('status', 'pending');

      await supabaseAdmin.from('order_status_history').insert({
        customer_order_id: orderId,
        status: 'delivery_partner_assigned',
        notes: 'Rider accepted order',
      });

      runInBackground('rider_assigned notification', () => notificationService.sendOrderNotification(orderId, 'rider_assigned'));

      res.json({ success: true });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.acceptOrder', 'Could not accept order', err);
    }
  }

  async rejectOrder(req: Request, res: Response) {
    try {
      const { orderId } = req.params;
      const riderId = req.riderId!;

      if (!(await requireApprovedRider(riderId))) {
        return res.status(403).json({ error: 'Your account is not yet approved by admin.' });
      }

      // Release the order back to the pool — but only while nothing has been
      // collected yet. Without a status guard this could "un-deliver" a
      // delivered order (re-opening it for a second payout) or release an
      // order whose goods the rider already holds. Ownership-filtered: only
      // the assigned rider can release it. The order row is the atomic gate;
      // store_orders follow. (2026-10-04 audit)
      const { data: released, error } = await supabaseAdmin
        .from('customer_orders')
        .update({ status: 'ready_for_pickup', assigned_driver_id: null, updated_at: new Date().toISOString() })
        .eq('id', orderId)
        .eq('assigned_driver_id', riderId)
        .eq('status', 'delivery_partner_assigned')
        .select('id');

      if (error) throw error;
      if (!released || released.length === 0) {
        const { data: current } = await supabaseAdmin
          .from('customer_orders')
          .select('status, assigned_driver_id')
          .eq('id', orderId)
          .maybeSingle();
        if (!current || (current as any).assigned_driver_id !== riderId) {
          return res.status(403).json({ error: 'This order is not assigned to you.' });
        }
        return res.status(409).json({ error: 'This order cannot be released once pickup has started — contact support.' });
      }

      const { error: storeOrdersErr } = await supabaseAdmin
        .from('store_orders')
        .update({ delivery_partner_id: null, status: 'ready_for_pickup' })
        .eq('customer_order_id', orderId)
        .eq('delivery_partner_id', riderId)
        .neq('status', 'order_cancelled');
      if (storeOrdersErr) console.error('rejectOrder: failed to release store_orders:', storeOrdersErr, { orderId, riderId });

      // This rider said no; don't offer it to them again, and re-offer it to
      // everyone else right away (their earlier offers expired when this rider
      // won — broadcastToNearbyDrivers re-opens those).
      await supabaseAdmin
        .from('driver_order_offers')
        .update({ status: 'rejected', responded_at: new Date().toISOString() })
        .eq('order_id', orderId)
        .eq('driver_id', riderId);

      await supabaseAdmin.from('order_status_history').insert({
        customer_order_id: orderId,
        status: 'ready_for_pickup',
        notes: 'Rider released the order, awaiting reassignment',
      });

      runInBackground('rejectOrder: re-broadcast', () => broadcastToNearbyDrivers(orderId));

      res.json({ success: true });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.rejectOrder', 'Could not reject order', err);
    }
  }

  async markPickedUp(req: Request, res: Response) {
    try {
      const { orderId } = req.params;
      const riderId = req.riderId!;

      if (!(await requireApprovedRider(riderId))) {
        return res.status(403).json({ error: 'Your account is not yet approved by admin.' });
      }

      // Handover check: every store on this order must have had its pickup
      // code entered (verify-code marks that store's allocation picked_up).
      // This endpoint took no code at all, so a rider could mark an order
      // picked up without the shopkeeper handing anything over.
      const { data: stops, error: stopsError } = await supabaseAdmin
        .from('order_store_allocations')
        .select('id, status')
        .eq('order_id', orderId)
        .eq('status', 'accepted');
      if (stopsError) throw stopsError;
      // Enforced only when REQUIRE_PICKUP_CODE=true. A rider app build with no
      // code-entry screen calls this endpoint as its only way to pick up; refusing
      // it there would stop every delivery. Turn the flag on once the rider app
      // in riders' hands has the code screen.
      if (stops && stops.length > 0 && process.env.REQUIRE_PICKUP_CODE !== 'true') {
        console.warn('[markPickedUp] picked up without the pickup code (REQUIRE_PICKUP_CODE is off):', { orderId, riderId, stores: stops.length });
      } else if (stops && stops.length > 0) {
        return res.status(409).json({
          error: 'Ask the shopkeeper for the 4-digit pickup code and enter it for each store before marking the order picked up.',
          code: 'PICKUP_CODE_REQUIRED',
          stores_waiting: stops.length,
        });
      }

      // Ownership-filtered: only the rider assigned to this order can mark it
      // picked up — and only from the assigned/picking stage, so this legacy
      // endpoint can no longer resurrect a cancelled or delivered order
      // (which re-enabled markDelivered and a second payout). (2026-10-04)
      const { data: updated, error } = await supabaseAdmin
        .from('customer_orders')
        .update({ status: 'order_picked_up', updated_at: new Date().toISOString() })
        .eq('id', orderId)
        .eq('assigned_driver_id', riderId)
        .in('status', ['delivery_partner_assigned', 'picking_up'])
        .select('id');

      if (error) throw error;
      if (!updated || updated.length === 0) {
        const { data: current } = await supabaseAdmin
          .from('customer_orders')
          .select('status, assigned_driver_id')
          .eq('id', orderId)
          .maybeSingle();
        if (!current || (current as any).assigned_driver_id !== riderId) {
          return res.status(403).json({ error: 'This order is not assigned to you.' });
        }
        if ((current as any).status === 'order_picked_up') return res.json({ success: true, already_done: true });
        return res.status(409).json({ error: `Order cannot be marked picked up while it is '${(current as any).status}'.` });
      }

      // Mirror writes — customer_orders (checked above) is the source of
      // truth for the rider/customer flow; a failure here would only desync
      // store_orders' own status display, not block the delivery itself, so
      // logged rather than thrown.
      const { error: storeOrdersErr } = await supabaseAdmin
        .from('store_orders')
        .update({ status: 'order_picked_up' })
        .eq('customer_order_id', orderId)
        .eq('delivery_partner_id', riderId);
      if (storeOrdersErr) {
        console.error('markPickedUp: failed to update store_orders status:', storeOrdersErr, { orderId, riderId });
      }

      const { error: historyErr } = await supabaseAdmin.from('order_status_history').insert({
        customer_order_id: orderId,
        status: 'order_picked_up',
        notes: 'Rider picked up order from store',
      });
      if (historyErr) {
        console.error('markPickedUp: failed to record order_status_history:', historyErr, { orderId });
      }

      runInBackground('order_shipped notification', () => notificationService.sendOrderNotification(orderId, 'order_shipped'));

      res.json({ success: true });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.markPickedUp', 'Could not update pickup status', err);
    }
  }

  async markDelivered(req: Request, res: Response) {
    try {
      const { orderId } = req.params;
      const riderId = req.riderId!;

      if (!(await requireApprovedRider(riderId))) {
        return res.status(403).json({ error: 'Your account is not yet approved by admin.' });
      }

      // Require the delivery OTP to have actually been verified server-side
      // (verifyDeliveryOTP persists delivery_otp_verified_at on success) —
      // otherwise this endpoint trusted only client-side React state, and a
      // replayed/direct call could skip OTP verification and still pay out.
      const { data: otpCheck } = await supabaseAdmin
        .from('customer_orders')
        .select('delivery_otp_verified_at')
        .eq('id', orderId)
        .eq('assigned_driver_id', riderId)
        .maybeSingle();

      if (!otpCheck || !(otpCheck as any).delivery_otp_verified_at) {
        return res.status(400).json({ error: 'Delivery OTP has not been verified for this order yet.' });
      }

      // Ownership-filtered, and gated on the order actually being picked up
      // already. The `.eq('status', 'order_picked_up')` clause does double
      // duty: it's the pickup-before-delivered check, and — since a Postgres
      // UPDATE...WHERE is atomic — it also closes a double-payout race. Two
      // concurrent markDelivered calls (double-tap, client retry) previously
      // could both pass the update with no status guard and both trigger
      // payRiderForDeliveredOrder below; now only whichever request the DB
      // serializes first can match `status = 'order_picked_up'` and actually
      // flip the row — the loser sees 0 rows affected and is handled as an
      // idempotent no-op (already delivered) rather than paying out twice.
      const { data: updated, error } = await supabaseAdmin
        .from('customer_orders')
        .update({ status: 'order_delivered', updated_at: new Date().toISOString() })
        .eq('id', orderId)
        .eq('assigned_driver_id', riderId)
        // 'in_transit' too: an order an admin moved there could otherwise never be delivered.
        .in('status', ['order_picked_up', 'in_transit'])
        .select('id');

      if (error) throw error;
      if (!updated || updated.length === 0) {
        const { data: current } = await supabaseAdmin
          .from('customer_orders')
          .select('status, assigned_driver_id')
          .eq('id', orderId)
          .maybeSingle();
        if (!current || (current as any).assigned_driver_id !== riderId) {
          return res.status(403).json({ error: 'This order is not assigned to you.' });
        }
        if ((current as any).status === 'order_delivered') {
          return res.json({ success: true, already_done: true });
        }
        return res.status(400).json({ error: 'Order must be picked up before it can be marked delivered.' });
      }

      await supabaseAdmin
        .from('store_orders')
        .update({ status: 'order_delivered' })
        .eq('customer_order_id', orderId)
        .eq('delivery_partner_id', riderId);

      await supabaseAdmin.from('order_status_history').insert({
        customer_order_id: orderId,
        status: 'order_delivered',
        notes: 'Order delivered to customer',
      });

      // Notify customer (best-effort, in the background like the other status pushes: the rider's tap
      // used to wait for the push to be sent, O12).
      runInBackground('order_delivered notification', () => notificationService.sendOrderNotification(orderId, 'order_delivered'));
      await settleDeliveredOrder(orderId, riderId);

      res.json({ success: true });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.markDelivered', 'Could not update delivery status', err);
    }
  }

  // GET /delivery-partner/orders/:orderId/cod — doorstep collection state,
  // polled by the rider app every 3 s while a UPI QR is on screen, so it is
  // one round trip: the ownership check and the collection read run together
  // (the row is only returned once the order is confirmed to be this rider's).
  async getCodCollectionStatus(req: Request, res: Response) {
    try {
      if (!codCollectionEnabled()) return res.status(404).json({ error: 'Doorstep collection is not enabled' });
      const { orderId } = req.params;
      const [{ data: order, error }, collection] = await Promise.all([
        supabaseAdmin.from('customer_orders').select('id').eq('id', orderId).eq('assigned_driver_id', req.riderId!).maybeSingle(),
        getCodCollection(orderId),
      ]);
      if (error) throw error;
      if (!order) return res.status(404).json({ error: 'Order not found or not assigned to you' });
      res.json({ success: true, cod_collection: publicCodCollection(collection) });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.getCodCollectionStatus', 'Could not load the payment status', err);
    }
  }

  // POST /delivery-partner/orders/:orderId/cod/qr — show the customer a
  // Razorpay UPI QR for exactly the amount due (reused while still valid).
  async createCodQr(req: Request, res: Response) {
    try {
      if (!codCollectionEnabled()) return res.status(404).json({ error: 'Doorstep collection is not enabled' });
      // B13: no Razorpay call while QR Codes are not enabled on the account; the rider takes cash.
      if (!codQrEnabled()) {
        return res.status(409).json({ error: 'UPI QR payments are not available yet. Please collect cash.', code: 'COD_QR_UNAVAILABLE' });
      }
      const riderId = req.riderId!;
      if (!(await requireApprovedRider(riderId))) {
        return res.status(403).json({ error: 'Your account is not yet approved by admin.' });
      }
      const loaded = await loadRiderCodOrder(req.params.orderId, riderId, { mustBeOutForDelivery: true });
      if ('error' in loaded) return res.status(loaded.status).json({ error: loaded.error });

      const collection = await issueCodQr({
        orderId: loaded.order.id,
        orderCode: loaded.order.order_code || loaded.order.id,
        riderId,
        amountDue: loaded.amountDue,
      });
      res.json({ success: true, amount_to_collect: loaded.amountDue, cod_collection: publicCodCollection(collection) });
    } catch (err) {
      if (err instanceof RazorpayApiError) {
        console.error('createCodQr: Razorpay refused the QR:', err.message, { orderId: req.params.orderId });
        return res.status(502).json({ error: 'Could not create the UPI QR right now — collect cash or try again.' });
      }
      return sendError(res, 'DeliveryPartnerController.createCodQr', 'Could not create the UPI QR', err);
    }
  }

  // POST /delivery-partner/orders/:orderId/cod/cash — the rider took cash.
  // Answers 409 if the customer already paid the UPI QR (nothing to collect).
  async recordCodCashCollected(req: Request, res: Response) {
    try {
      if (!codCollectionEnabled()) return res.status(404).json({ error: 'Doorstep collection is not enabled' });
      const riderId = req.riderId!;
      if (!(await requireApprovedRider(riderId))) {
        return res.status(403).json({ error: 'Your account is not yet approved by admin.' });
      }
      const loaded = await loadRiderCodOrder(req.params.orderId, riderId, { mustBeOutForDelivery: true });
      if ('error' in loaded) return res.status(loaded.status).json({ error: loaded.error });

      const { collection, alreadyPaidByUpi } = await recordCodCash({ orderId: loaded.order.id, riderId, amountDue: loaded.amountDue });
      if (alreadyPaidByUpi) {
        return res.status(409).json({
          error: 'The customer already paid by UPI — do not take cash.',
          cod_collection: publicCodCollection(collection),
        });
      }
      res.json({ success: true, amount_to_collect: loaded.amountDue, cod_collection: publicCodCollection(collection) });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.recordCodCashCollected', 'Could not record the cash payment', err);
    }
  }

  // POST /delivery-partner/orders/:orderId/verify-delivery-otp
  // Body: { otp: "1234" }
  // Rider enters the OTP the customer reads aloud to confirm the right order is being handed over.
  async verifyDeliveryOTP(req: Request, res: Response) {
    try {
      const { orderId } = req.params;
      const { otp } = req.body as { otp?: string };

      if (!otp || !/^\d{4}$/.test(otp)) {
        return res.status(400).json({ error: 'A 4-digit OTP is required' });
      }

      const { data: order } = await supabaseAdmin
        .from('customer_orders')
        .select('id, delivery_otp, status')
        .eq('id', orderId)
        .eq('assigned_driver_id', req.riderId!)
        .maybeSingle();

      if (!order) return res.status(403).json({ error: 'Not authorized for this order' });
      if ((order as any).status === 'order_delivered') {
        return res.json({ success: true, already_done: true });
      }

      if ((order as any).delivery_otp !== otp) {
        return res.status(400).json({ success: false, error: 'Incorrect OTP. Ask customer to check their app.' });
      }

      // Persist verification so markDelivered can require it server-side,
      // instead of trusting client-side-only React state. Checked — a silent
      // failure here would tell the rider "success" for an OTP that was
      // never actually recorded, then permanently block markDelivered (which
      // requires this flag) with no way for the rider to retry the same OTP.
      const { error: verifyErr } = await supabaseAdmin
        .from('customer_orders')
        .update({ delivery_otp_verified_at: new Date().toISOString() })
        .eq('id', orderId);
      if (verifyErr) {
        console.error('verifyDeliveryOTP: failed to persist verification:', verifyErr, { orderId });
        return sendError(res, 'DeliveryPartnerController.verifyDeliveryOTP', 'Could not confirm verification', verifyErr, undefined, { success: false });
      }

      res.json({ success: true });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.verifyDeliveryOTP', 'Could not verify the OTP', err);
    }
  }

  /**
   * Get the caller's current pending profile-change request, if any — so the
   * profile screen can show a "pending review" banner across sessions
   * instead of only right after submitting.
   */
  async getProfileChangeRequest(req: Request, res: Response) {
    try {
      const { data, error } = await supabaseAdmin
        .from('rider_profile_change_requests')
        .select('*')
        .eq('rider_id', req.riderId!)
        .eq('status', 'pending')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) {
        console.error('❌ getProfileChangeRequest error:', error);
        return sendError(res, 'DeliveryPartnerController.getProfileChangeRequest', 'Could not load the profile change request', error, undefined, { success: false });
      }

      res.json({ success: true, request: data ?? null });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.getProfileChangeRequest', 'Could not load the change request', err, undefined, { success: false });
    }
  }

  /**
   * Submit (or merge into an existing pending) a rider_profile_change_requests
   * row. Shared by requestProfileChange (name/email/address) and
   * saveBillingInfo (upi_id) — both now go through this same review queue
   * instead of one of them writing to delivery_partners directly. Merges
   * into an existing pending row's `changes` rather than overwriting it
   * wholesale, so submitting a billing change while an identity change is
   * still pending (or vice versa) can't silently drop the other's pending
   * fields. Mirrors storeOwner.controller.ts's submitProfileChangeRequest.
   *
   * `ownedFields` is the full set of fields this caller manages (identity
   * vs. billing) — used to reconcile the merge correctly: a field in
   * `ownedFields` absent from `newChanges` means the caller just resubmitted
   * with that field back at its committed value, so any stale pending entry
   * for it is DROPPED, not left behind. If reconciling drops every field the
   * pending row had, the whole row is deleted (withdrawn) instead of left as
   * a zero-key pending request nothing can review — what a reverted field
   * previously left behind forever, with no cancel endpoint to remove it
   * (found 2026-08-11).
   */
  async submitProfileChangeRequestInternal(
    riderId: string,
    ownedFields: readonly string[],
    newChanges: Record<string, { old: string | null; new: string }>
  ): Promise<{ saved: Record<string, unknown> | null; cancelled: boolean }> {
    const now = new Date().toISOString();

    const { data: existing } = await supabaseAdmin
      .from('rider_profile_change_requests')
      .select('id, changes')
      .eq('rider_id', riderId)
      .eq('status', 'pending')
      .maybeSingle();

    if (existing) {
      const mergedChanges: Record<string, unknown> = { ...(existing.changes as Record<string, unknown>) };
      for (const field of ownedFields) {
        if (field in newChanges) mergedChanges[field] = newChanges[field];
        else delete mergedChanges[field];
      }

      if (Object.keys(mergedChanges).length === 0) {
        await supabaseAdmin
          .from('rider_profile_change_requests')
          .delete()
          .eq('id', existing.id)
          .eq('status', 'pending');
        return { saved: null, cancelled: true };
      }

      const { data: updated, error: updateErr } = await supabaseAdmin
        .from('rider_profile_change_requests')
        .update({ changes: mergedChanges, created_at: now })
        .eq('id', existing.id)
        .eq('status', 'pending')
        .select()
        .maybeSingle();
      if (updateErr) throw updateErr;
      if (updated) return { saved: updated, cancelled: false };
    }

    if (Object.keys(newChanges).length === 0) {
      return { saved: null, cancelled: false };
    }

    const { data: inserted, error: insertErr } = await supabaseAdmin
      .from('rider_profile_change_requests')
      .insert({ rider_id: riderId, changes: newChanges })
      .select()
      .single();

    if (!insertErr) return { saved: inserted, cancelled: false };
    if (insertErr.code !== '23505') throw insertErr;

    const { data: retried } = await supabaseAdmin
      .from('rider_profile_change_requests')
      .select('id, changes')
      .eq('rider_id', riderId)
      .eq('status', 'pending')
      .maybeSingle();
    if (!retried) throw insertErr;
    const mergedChanges = { ...(retried.changes as Record<string, unknown>), ...newChanges };
    const { data: finalRow, error: finalErr } = await supabaseAdmin
      .from('rider_profile_change_requests')
      .update({ changes: mergedChanges, created_at: now })
      .eq('id', retried.id)
      .select()
      .single();
    if (finalErr) throw finalErr;
    return { saved: finalRow, cancelled: false };
  }

  /**
   * Submit a change to name/email/address for admin review — does NOT apply
   * anything directly. name lives on app_users, email/address on
   * delivery_partners, so the diff is built against both. Resubmitting
   * while a request is still pending replaces it in place (one open request
   * per rider, enforced by a partial unique index) rather than stacking
   * duplicates.
   */
  async requestProfileChange(req: Request, res: Response) {
    try {
      const riderId = req.riderId!;
      const { data: user } = await supabaseAdmin
        .from('app_users').select('name').eq('id', riderId).maybeSingle();
      const { data: partner } = await supabaseAdmin
        .from('delivery_partners').select('email, address').eq('user_id', riderId).maybeSingle();

      if (!user || !partner) {
        return res.status(404).json({ success: false, error: 'Rider not found' });
      }

      const body = req.body as { name?: string; email?: string; address?: string };
      const current: Record<string, string> = {
        name: user.name ?? '',
        email: partner.email ?? '',
        address: partner.address ?? '',
      };
      const changes: Record<string, { old: string | null; new: string }> = {};
      for (const field of ['name', 'email', 'address'] as const) {
        const val = body[field];
        if (typeof val === 'string' && val.trim() !== '' && val.trim() !== current[field]) {
          changes[field] = { old: current[field] || null, new: val.trim() };
        }
      }

      const result = await this.submitProfileChangeRequestInternal(riderId, ['name', 'email', 'address'], changes);
      if (result.cancelled) {
        return res.json({ success: true, cancelled: true, request: null });
      }
      if (!result.saved) {
        return res.status(400).json({ success: false, error: 'No changes to submit' });
      }

      const fieldList = Object.keys(changes).join(', ');
      await notifyAdminsOfRiderDocs(
        'profile_change_request',
        'Rider Profile Change Requested',
        `${user.name || 'A rider'} requested a change to: ${fieldList}`,
        { riderId, requestId: result.saved.id, changes }
      );

      res.json({ success: true, request: result.saved });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.requestProfileChange', 'Could not submit the change request', err, undefined, { success: false });
    }
  }

  /**
   * Legacy base64-to-backend profile-photo upload. The live app has since
   * moved to a direct-to-Storage upload (lib/storage.ts -> delivery_partner_image,
   * followed by PATCH /photo-urls) for consistency with the shopkeeper build,
   * but this route is kept live (not removed) with a real bucket backing it —
   * restored 2026-07-27 after the rider-avatars bucket was confirmed created.
   */
  async updateProfileImage(req: Request, res: Response) {
    try {
      const { image_base64, mime_type } = req.body as { image_base64?: string; mime_type?: string };
      if (!image_base64) {
        return res.status(400).json({ error: 'image_base64 required' });
      }

      const contentType = mime_type || 'image/jpeg';
      const ext = contentType === 'image/png' ? 'png' : contentType === 'image/webp' ? 'webp' : 'jpg';
      const path = `${req.riderId!}.${ext}`;
      const buffer = Buffer.from(image_base64, 'base64');

      const { error: uploadError } = await supabaseAdmin.storage
        .from('rider-avatars')
        .upload(path, buffer, { contentType, upsert: true });

      if (uploadError) throw uploadError;

      const { data: { publicUrl } } = supabaseAdmin.storage.from('rider-avatars').getPublicUrl(path);

      // Bust cache with a version query param
      const profile_image_url = `${publicUrl}?v=${Date.now()}`;

      await supabaseAdmin.from('delivery_partners')
        .update({ profile_image_url })
        .eq('user_id', req.riderId!);

      const riderName = await getRiderName(req.riderId!);
      await notifyAdminsOfRiderDocs(
        'rider_profile_photo_updated',
        'Rider profile photo updated',
        `${riderName} updated their profile photo.`,
        { partner_id: req.riderId }
      );

      res.json({ success: true, profile_image_url });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.updateProfileImage', 'Could not upload profile image', err);
    }
  }

  /**
   * Sets the rider's vehicle_type, which drives whether vehicle_registration
   * is a required verification document (not required for cycle/e-bike).
   */
  async updateVehicleType(req: Request, res: Response) {
    try {
      const { vehicle_type } = req.body as { vehicle_type?: string };
      if (!isVehicleType(vehicle_type)) {
        return res.status(400).json({ success: false, error: `vehicle_type must be one of ${VEHICLE_TYPES.join(', ')}` });
      }
      await supabaseAdmin
        .from('delivery_partners')
        .update({ vehicle_type, updated_at: new Date().toISOString() })
        .eq('user_id', req.riderId!);
      res.json({ success: true, vehicle_type });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.updateVehicleType', 'Could not update the vehicle type', err, undefined, { success: false });
    }
  }

  /**
   * POST /delivery-partner/profile-photo/upload-url { content_type }
   * A one-photo upload token for a fresh path in this rider's own folder of
   * delivery_partner_image; the app uploads with uploadToSignedUrl and saves
   * the public_url through PATCH /photo-urls as before. Replaces the anon-key
   * upload the bucket had to allow (services/imageUploadUrls.ts).
   */
  async createProfilePhotoUploadUrl(req: Request, res: Response) {
    try {
      const upload = await createImageUploadUrl('delivery_partner_image', req.riderId!, req.body?.content_type, 'avatar-');
      res.json({ success: true, ...upload });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.createProfilePhotoUploadUrl', 'Could not prepare the photo upload', err, undefined, { success: false });
    }
  }

  /**
   * Persists the public URL of a photo already uploaded directly to Storage
   * by the app (anon-direct upload to delivery_partner_image/
   * delivery_partner_vehicle — see lib/storage.ts in the rider app), mirroring
   * how the shopkeeper app's patchStore({ image_url, owner_image_url }) works.
   */
  async updatePhotoUrls(req: Request, res: Response) {
    try {
      const { profile_image_url, vehicle_image_url } = req.body as {
        profile_image_url?: string;
        vehicle_image_url?: string;
      };
      const updates: Record<string, unknown> = {};
      if (profile_image_url !== undefined) updates.profile_image_url = profile_image_url;
      if (vehicle_image_url !== undefined) updates.vehicle_image_url = vehicle_image_url;

      if (Object.keys(updates).length === 0) {
        return res.status(400).json({ success: false, error: 'No valid fields to update' });
      }

      updates.updated_at = new Date().toISOString();
      await supabaseAdmin.from('delivery_partners').update(updates).eq('user_id', req.riderId!);

      const riderName = await getRiderName(req.riderId!);
      if (profile_image_url !== undefined) {
        await notifyAdminsOfRiderDocs(
          'rider_profile_photo_updated',
          'Rider profile photo updated',
          `${riderName} updated their profile photo.`,
          { partner_id: req.riderId }
        );
      }
      if (vehicle_image_url !== undefined) {
        await notifyAdminsOfRiderDocs(
          'rider_vehicle_photo_updated',
          'Rider vehicle photo updated',
          `${riderName} updated their vehicle photo.`,
          { partner_id: req.riderId }
        );
      }

      res.json({ success: true });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.updatePhotoUrls', 'Could not update the photo URLs', err, undefined, { success: false });
    }
  }

  /**
   * Get the caller's billing info — name and profile photo are read straight
   * from existing columns (app_users.name, delivery_partners.profile_image_url),
   * not duplicated into new fields; only upi_id is new.
   */
  async getBillingInfo(req: Request, res: Response) {
    try {
      const { data: user } = await supabaseAdmin
        .from('app_users')
        .select('name')
        .eq('id', req.riderId!)
        .maybeSingle();

      const { data: profile } = await supabaseAdmin
        .from('delivery_partners')
        .select('profile_image_url, upi_id')
        .eq('user_id', req.riderId!)
        .maybeSingle();

      res.json({
        success: true,
        billingInfo: {
          name: user?.name ?? null,
          profileImageUrl: profile?.profile_image_url ?? null,
          upiId: profile?.upi_id ?? null,
        },
      });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.getBillingInfo', 'Could not load the billing info', err, undefined, { success: false });
    }
  }

  /**
   * Submit a UPI ID change for admin review — does NOT apply directly to
   * delivery_partners. UPI ID determines where a rider's payouts actually
   * go, higher-stakes than the name/email/address fields that already went
   * through this same review queue — previously a rider (or a compromised
   * rider session) could silently redirect their own payout account with
   * zero admin visibility. Freely resubmittable while a request is still
   * pending — same as the identity fields, a rider can correct a typo'd UPI
   * ID before it's reviewed.
   */
  async saveBillingInfo(req: Request, res: Response) {
    try {
      const upiId = typeof req.body?.upi_id === 'string' ? req.body.upi_id.trim() : undefined;
      if (upiId !== undefined && upiId && !/^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z][a-zA-Z0-9]{1,64}$/.test(upiId)) {
        return res.status(400).json({ success: false, error: 'Invalid UPI ID — expected format e.g. name@bank' });
      }
      if (upiId === undefined) {
        return res.status(400).json({ success: false, error: 'No valid fields to update' });
      }

      const riderId = req.riderId!;
      const [{ data: user }, { data: partner }] = await Promise.all([
        supabaseAdmin.from('app_users').select('name').eq('id', riderId).maybeSingle(),
        supabaseAdmin.from('delivery_partners').select('upi_id').eq('user_id', riderId).maybeSingle(),
      ]);

      const currentUpi = partner?.upi_id ?? '';
      const changes: Record<string, { old: string | null; new: string }> =
        upiId === currentUpi ? {} : { upi_id: { old: partner?.upi_id ?? null, new: upiId } };

      const result = await this.submitProfileChangeRequestInternal(riderId, ['upi_id'], changes);
      if (result.cancelled) {
        return res.json({ success: true, cancelled: true, request: null });
      }
      if (!result.saved) {
        return res.status(400).json({ success: false, error: 'No changes to submit' });
      }

      await notifyAdminsOfRiderDocs(
        'profile_change_request',
        'Rider Billing Change Requested',
        `${user?.name || 'A rider'} requested a change to: UPI ID`,
        { riderId, requestId: result.saved.id, changes }
      );

      res.json({ success: true, request: result.saved });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.saveBillingInfo', 'Could not submit the billing change', err, undefined, { success: false });
    }
  }

  /**
   * List the required verification documents for the caller (rider), each
   * with a freshly signed URL (never a stored permanent one — the bucket is
   * private). vehicle_registration is included in the list regardless of
   * vehicle_type (the app greys it out / marks it not-required client-side
   * for cycle/e-bike), matching how the completeness check treats it as
   * simply not counted toward the required total for those riders.
   */
  async getVerificationDocuments(req: Request, res: Response) {
    try {
      const riderId = req.riderId!;

      const { data: rows, error } = await supabaseAdmin
        .from('delivery_partner_verification_documents')
        .select('*')
        .eq('partner_id', riderId);

      if (error) {
        console.error('❌ getVerificationDocuments (rider) error:', error);
        return sendError(res, 'DeliveryPartnerController.getVerificationDocuments', 'Could not load the verification documents', error, undefined, { success: false });
      }

      const byType = new Map((rows ?? []).map((r) => [r.doc_type, r]));

      const documents = await Promise.all(
        DOC_TYPES.map(async (docType) => {
          const row = byType.get(docType);
          let url: string | null = null;
          if (row?.storage_path) {
            const { data: signed } = await supabaseAdmin.storage
              .from(VERIFICATION_DOCS_BUCKET)
              .createSignedUrl(row.storage_path, SIGNED_URL_TTL_SECONDS);
            url = signed?.signedUrl ?? null;
          }
          return {
            doc_type: docType,
            number: row?.number ?? null,
            url,
            status: row?.status ?? null,
            rejection_reason: row?.rejection_reason ?? null,
            uploaded_at: row?.uploaded_at ?? null,
            reviewed_at: row?.reviewed_at ?? null,
            approved_at: row?.approved_at ?? null,
            file_size: row?.file_size ?? null,
          };
        })
      );

      res.json({ success: true, documents });
    } catch (error) {
      return sendError(res, 'DeliveryPartnerController.getVerificationDocuments', 'Could not load the verification documents', error, undefined, { success: false });
    }
  }

  /**
   * Save one verification document — proxies the file upload through this
   * server (service-role Storage write) instead of letting the app write to
   * Storage directly, same reasoning as the shopkeeper version. Always resets
   * status to 'pending' so a re-upload after a rejection goes back into review.
   */
  async saveVerificationDocument(req: Request, res: Response) {
    try {
      const riderId = req.riderId!;
      const { docType } = req.params;
      if (!isDocType(docType)) {
        return res.status(400).json({ success: false, error: 'Invalid document type' });
      }

      const number = typeof req.body?.number === 'string' ? req.body.number.trim().toUpperCase() : '';
      const file = (req as Request & { file?: UploadedFile }).file;

      if (!number && !file) {
        return res.status(400).json({ success: false, error: 'Provide a document number and/or file' });
      }

      if (number && !validateDocNumber(docType, number)) {
        return res.status(400).json({ success: false, error: docNumberErrorMessage(docType) });
      }

      const { data: existing } = await supabaseAdmin
        .from('delivery_partner_verification_documents')
        .select('number, storage_path, file_size, approved_at, approved_by')
        .eq('partner_id', riderId)
        .eq('doc_type', docType)
        .maybeSingle();

      let storagePath: string | undefined;
      if (file) {
        const ext = ALLOWED_DOC_MIME_TYPES[file.mimetype];
        if (!ext) {
          return res.status(400).json({ success: false, error: 'Unsupported file type' });
        }
        if (!fileMatchesDeclaredExt(file.buffer, ext)) {
          return res.status(400).json({ success: false, error: 'File content does not match its declared type' });
        }
        if (file.size > MAX_DOC_SIZE_BYTES) {
          return res.status(400).json({
            success: false,
            error: `File exceeds ${MAX_DOC_SIZE_BYTES / (1024 * 1024)}MB limit`,
          });
        }
        storagePath = `${riderId}/${docType}.${ext}`;
        const { error: uploadError } = await supabaseAdmin.storage
          .from(VERIFICATION_DOCS_BUCKET)
          .upload(storagePath, file.buffer, { contentType: file.mimetype, upsert: true });
        if (uploadError) {
          console.error('❌ saveVerificationDocument (rider) upload error:', uploadError);
          return sendError(res, 'DeliveryPartnerController.saveVerificationDocument', 'Could not save the verification document', uploadError, undefined, { success: false });
        }

        if (existing?.storage_path && existing.storage_path !== storagePath) {
          const { error: removeError } = await supabaseAdmin.storage
            .from(VERIFICATION_DOCS_BUCKET)
            .remove([existing.storage_path]);
          if (removeError) {
            console.error('❌ saveVerificationDocument (rider) old-file cleanup error:', removeError);
          }
        }
      }

      const { data, error } = await supabaseAdmin
        .from('delivery_partner_verification_documents')
        .upsert(
          {
            partner_id: riderId,
            doc_type: docType,
            number: number || existing?.number || null,
            storage_path: storagePath || existing?.storage_path || null,
            file_size: file ? formatFileSize(file.size) : existing?.file_size ?? null,
            status: 'pending',
            rejection_reason: null,
            reviewed_by: null,
            reviewed_at: null,
            approved_at: existing?.approved_at ?? null,
            approved_by: existing?.approved_by ?? null,
            uploaded_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'partner_id,doc_type' }
        )
        .select()
        .single();

      if (error) {
        console.error('❌ saveVerificationDocument (rider) upsert error:', error);
        return sendError(res, 'DeliveryPartnerController.saveVerificationDocument', 'Could not save the verification document', error, undefined, { success: false });
      }

      // The Vehicle Registration (RC) document's own number field IS the
      // rider's vehicle registration/plate number — mirror it onto
      // delivery_partners.vehicle_number so it shows up on the profile page
      // without a separate, duplicate input anywhere else.
      if (docType === 'vehicle_registration' && number) {
        await supabaseAdmin
          .from('delivery_partners')
          .update({ vehicle_number: number })
          .eq('user_id', riderId);
      }

      const { suspended: riderSuspended, name: riderName } = await suspendRiderIfApprovedAndGetName(riderId, docType);

      // No uniqueness constraint exists on identity-document numbers across
      // partners — a rider rejected/offboarded for a suspicious Aadhaar/PAN
      // could otherwise sign up again under a new phone/email and resubmit
      // the identical document number with nothing flagging it to admins.
      // This doesn't block the save (a false positive — e.g. a genuine typo
      // colliding with an unrelated real number — shouldn't lock a rider out
      // of onboarding); it just surfaces the collision for admin review, same
      // "flag, don't block" posture as this codebase's other soft-signal
      // notifications. Found 2026-08-11 during a rider-onboarding audit.
      if (number && (docType === 'aadhaar_front' || docType === 'pan_front')) {
        const { data: duplicates } = await supabaseAdmin
          .from('delivery_partner_verification_documents')
          .select('partner_id')
          .eq('doc_type', docType)
          .eq('number', number)
          .neq('partner_id', riderId);
        if (duplicates && duplicates.length > 0) {
          await notifyAdminsOfRiderDocs(
            'rider_document_number_duplicate',
            'Possible duplicate document number',
            `${riderName}'s ${DOC_LABELS[docType]} number matches ${duplicates.length} other rider account(s) already on file — please review before approving.`,
            { partner_id: riderId, doc_type: docType, duplicate_partner_ids: duplicates.map((d: any) => d.partner_id) }
          );
        }
      }

      const isFirstUploadForThisSlot = !!file && !existing?.storage_path;
      await notifyAdminsOfRiderDocs(
        'rider_document_uploaded',
        isFirstUploadForThisSlot ? 'Rider verification document uploaded' : 'Rider verification document updated',
        `${riderName} ${isFirstUploadForThisSlot ? 'uploaded' : 'updated'} ${DOC_LABELS[docType]}.`,
        { partner_id: riderId, doc_type: docType }
      );

      if (await markRiderVerificationSubmittedIfReady(riderId)) {
        await notifyAdminsOfRiderDocs(
          'rider_verification_submitted',
          'Rider ready for verification review',
          `${riderName} has uploaded all required documents and is ready for review.`,
          { partner_id: riderId }
        );
      }

      res.json({ success: true, document: data, riderSuspended });
    } catch (error) {
      return sendError(res, 'DeliveryPartnerController.saveVerificationDocument', 'Could not save the document', error, undefined, { success: false });
    }
  }

  /**
   * Delete one verification document — removes both the storage object and
   * the DB row so the rider can start that document over from scratch. The
   * storage removal is best-effort: if it fails, the DB row is still deleted
   * so the rider isn't stuck unable to re-upload over a stale error.
   */
  async deleteVerificationDocument(req: Request, res: Response) {
    try {
      const riderId = req.riderId!;
      const { docType } = req.params;
      if (!isDocType(docType)) {
        return res.status(400).json({ success: false, error: 'Invalid document type' });
      }

      const { data: existing } = await supabaseAdmin
        .from('delivery_partner_verification_documents')
        .select('storage_path')
        .eq('partner_id', riderId)
        .eq('doc_type', docType)
        .maybeSingle();

      if (!existing) {
        return res.status(404).json({ success: false, error: 'No document uploaded for this type' });
      }

      if (existing.storage_path) {
        const { error: removeError } = await supabaseAdmin.storage
          .from(VERIFICATION_DOCS_BUCKET)
          .remove([existing.storage_path]);
        if (removeError) {
          console.error('❌ deleteVerificationDocument (rider) storage remove error:', removeError);
        }
      }

      const { error } = await supabaseAdmin
        .from('delivery_partner_verification_documents')
        .delete()
        .eq('partner_id', riderId)
        .eq('doc_type', docType);

      if (error) {
        console.error('❌ deleteVerificationDocument (rider) error:', error);
        return sendError(res, 'DeliveryPartnerController.deleteVerificationDocument', 'Could not delete the verification document', error, undefined, { success: false });
      }

      // Removing any document ends the current "submission complete" cycle —
      // clear the flag so a later re-completion fires a fresh "ready for
      // review" notification instead of staying silently suppressed.
      const partnerUpdate: Record<string, unknown> = { verification_submitted_at: null };
      // The RC document's number is the only source of vehicle_number (see
      // saveVerificationDocument) — clear it too so the profile page doesn't
      // keep showing a number whose backing document no longer exists.
      if (docType === 'vehicle_registration') partnerUpdate.vehicle_number = null;
      const { error: partnerUpdateErr } = await supabaseAdmin
        .from('delivery_partners')
        .update(partnerUpdate)
        .eq('user_id', riderId);
      if (partnerUpdateErr) {
        // Logged, not thrown — the document itself is already deleted at
        // this point, so failing the request now would be misleading. A
        // silent failure here just means verification_submitted_at (and
        // vehicle_number, for RC removal) stays stale until the next write.
        console.error('❌ deleteVerificationDocument (rider): failed to clear partner flags:', partnerUpdateErr, { riderId, docType });
      }

      const { suspended: riderSuspended, name: riderName } = await suspendRiderIfApprovedAndGetName(riderId, docType);

      await notifyAdminsOfRiderDocs(
        'rider_document_removed',
        'Rider verification document removed',
        `${riderName} removed ${DOC_LABELS[docType]}.`,
        { partner_id: riderId, doc_type: docType }
      );

      res.json({ success: true, riderSuspended });
    } catch (error) {
      return sendError(res, 'DeliveryPartnerController.deleteVerificationDocument', 'Could not delete the document', error, undefined, { success: false });
    }
  }

  async updatePushToken(req: Request, res: Response) {
    try {
      // expo_push_token: null explicitly clears the stored token (called on
      // logout, so a shared device doesn't keep delivering this rider's order
      // offers/status pushes to whoever logs in next) — distinct from
      // omitting the field, which is still rejected as a client error.
      // Mirrors storeOwner.controller.ts's registerPushToken — this app was
      // previously the one app of the three with no clear path at all: the
      // customer and store-owner apps already had this fix, but this
      // endpoint rejected any falsy value with a 400, and no client call
      // site ever tried to clear it on logout either.
      const { expo_push_token } = req.body as { expo_push_token?: string | null };
      if (expo_push_token === undefined) {
        return res.status(400).json({ error: 'expo_push_token required' });
      }
      // .select('user_id') turns this into an UPDATE ... RETURNING so a write
      // silently filtered to 0 rows (e.g. by RLS, if this ever runs under
      // anything other than service_role) surfaces as an empty array instead
      // of a bare "success" with nothing actually persisted — this exact
      // silent failure mode is why every rider's expo_push_token was null in
      // production despite the app reporting successful registration every
      // time (see riderAuthBridge.service.ts's session-leakage fix).
      const { data: updated, error } = await supabaseAdmin
        .from('delivery_partners')
        .update({ expo_push_token })
        .eq('user_id', req.riderId!)
        .select('user_id');

      if (error) {
        console.error('updatePushToken error:', error);
        return sendError(res, 'DeliveryPartnerController.updatePushToken', 'Could not save push token', error);
      }
      if (!updated || updated.length === 0) {
        console.error(`updatePushToken: no delivery_partners row updated for user_id ${req.riderId}`);
        return sendError(res, 'DeliveryPartnerController.updatePushToken', 'Could not save push token', undefined);
      }
      // This phone now belongs to this rider only (B44).
      await releasePushTokenElsewhere('delivery_partners', 'user_id', req.riderId!, expo_push_token);

      res.json({ success: true });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.updatePushToken', 'Could not save push token', err);
    }
  }

  // Server-side source of truth for the rider app's Notification Preferences
  // screen — mirrors the shopkeeper app's own preferences endpoint shape, but
  // actually read back on load (GET) rather than relying purely on
  // AsyncStorage, and actually enforced server-side (see
  // notification.service.ts's isRiderNotificationEnabled) rather than saved
  // and silently ignored.
  async getRiderNotificationPreferences(req: Request, res: Response) {
    try {
      const { data } = await supabaseAdmin
        .from('app_users')
        .select('notification_preferences')
        .eq('id', req.riderId!)
        .maybeSingle();
      const stored = (data as { notification_preferences?: Record<string, unknown> } | null)?.notification_preferences;
      res.json({
        success: true,
        preferences: {
          newOrders: true,
          profileUpdates: true,
          ...stored,
        },
      });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.getRiderNotificationPreferences', 'Could not load notification preferences', err, undefined, { success: false });
    }
  }

  async updateRiderNotificationPreferences(req: Request, res: Response) {
    try {
      const preferences = req.body as Record<string, unknown>;
      const { error } = await supabaseAdmin
        .from('app_users')
        .update({ notification_preferences: preferences })
        .eq('id', req.riderId!)
        .eq('role', 'delivery_partner');
      if (error) throw error;
      res.json({ success: true });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.updateRiderNotificationPreferences', 'Could not update notification preferences', err, undefined, { success: false });
    }
  }

  async getNotifications(req: Request, res: Response) {
    try {
      const { unreadOnly } = req.query;
      const notifications = await databaseService.getUserNotifications('rider', req.riderId!, unreadOnly === 'true');
      res.json(notifications);
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.getNotifications', 'Could not load the notifications', err);
    }
  }

  async markNotificationRead(req: Request, res: Response) {
    try {
      const { notificationId } = req.params;
      const result = await databaseService.markNotificationAsRead(notificationId, 'rider', req.riderId!);
      res.json(result);
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.markNotificationRead', 'Could not mark notification as read', err);
    }
  }

  async markAllNotificationsRead(req: Request, res: Response) {
    try {
      const result = await databaseService.markAllNotificationsAsRead('rider', req.riderId!);
      res.json(result);
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.markAllNotificationsRead', 'Could not mark all notifications as read', err);
    }
  }

  // ── New dispatch endpoints ────────────────────────────────────────────────────

  // GET /delivery-partner/available-orders
  // Returns pending offer rows for this driver (the "new order requests" screen)
  async getAvailableOrders(req: Request, res: Response) {
    try {
      const { data: offers, error } = await supabaseAdmin
        .from('driver_order_offers')
        .select('id, order_id, status, created_at')
        .eq('driver_id', req.riderId!)
        .eq('status', 'pending')
        .order('created_at', { ascending: false });

      if (error) throw error;
      if (!offers?.length) return res.json({ success: true, offers: [] });

      const orderIds = offers.map((o: any) => o.order_id);

      const [{ data: orders }, { data: allocations }] = await Promise.all([
        supabaseAdmin.from('customer_orders')
          .select('id, order_code, status, total_amount, delivery_address, delivery_latitude, delivery_longitude, placed_at')
          .in('id', orderIds),
        supabaseAdmin.from('order_store_allocations')
          .select('order_id, store_id, sequence_number')
          .in('order_id', orderIds)
          .in('status', ['pending_acceptance', 'accepted', 'picked_up'])
          .order('sequence_number', { ascending: true }),
      ]);

      const orderMap: Record<string, any> = {};
      (orders || []).forEach((o: any) => { orderMap[o.id] = o; });

      const storeIds = [...new Set((allocations || []).map((a: any) => a.store_id))];
      const [{ data: stores }, { data: items }] = await Promise.all([
        storeIds.length
          ? supabaseAdmin.from('stores').select('id, name, address, latitude, longitude, phone').in('id', storeIds)
          : Promise.resolve({ data: [] }),
        orderIds.length
          ? supabaseAdmin.from('order_items').select('id, product_name, quantity, unit, assigned_store_id, customer_order_id').in('customer_order_id', orderIds)
          : Promise.resolve({ data: [] }),
      ]);
      const storeMap: Record<string, any> = {};
      (stores || []).forEach((s: any) => { storeMap[s.id] = s; });

      const allocsByOrder: Record<string, any[]> = {};
      (allocations || []).forEach((a: any) => {
        if (!allocsByOrder[a.order_id]) allocsByOrder[a.order_id] = [];
        allocsByOrder[a.order_id].push(a);
      });

      const itemsByOrderStore: Record<string, any[]> = {};
      (items || []).forEach((item: any) => {
        if (!item.assigned_store_id) return;
        const key = `${item.customer_order_id}:${item.assigned_store_id}`;
        if (!itemsByOrderStore[key]) itemsByOrderStore[key] = [];
        itemsByOrderStore[key].push({ product_name: item.product_name, quantity: item.quantity, unit: item.unit });
      });

      const result = offers.map((offer: any) => {
        const order = orderMap[offer.order_id] || {};
        const orderAllocs = allocsByOrder[offer.order_id] || [];
        return {
          offer_id: offer.id,
          order_id: offer.order_id,
          order_code: order.order_code,
          total_amount: order.total_amount,
          delivery_address: order.delivery_address,
          customer_lat: order.delivery_latitude,
          customer_lng: order.delivery_longitude,
          // customer_name/customer_phone deliberately NOT included here — this
          // lists orders the rider hasn't accepted yet. Any online rider could
          // previously browse every pending offer and see (and call) the
          // customer before committing to deliver, which is the whole thing
          // acceptance is supposed to gate. Customer contact info is available
          // post-accept via getOrderById/getCurrentOrder instead. Found
          // 2026-10-01 (bug_fixes doc, item 7).
          placed_at: offer.created_at,
          store_count: orderAllocs.length,
          stores: orderAllocs.map((a: any) => {
            const items = itemsByOrderStore[`${offer.order_id}:${a.store_id}`] || [];
            return {
              store_id: a.store_id,
              sequence_number: a.sequence_number,
              name: storeMap[a.store_id]?.name,
              address: storeMap[a.store_id]?.address,
              latitude: storeMap[a.store_id]?.latitude,
              longitude: storeMap[a.store_id]?.longitude,
              phone: storeMap[a.store_id]?.phone,
              item_count: items.length,
              items,
            };
          }),
        };
      });

      res.json({ success: true, offers: result });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.getAvailableOrders', 'Could not load available orders', err);
    }
  }

  // POST /delivery-partner/offers/:offerId/accept
  // Atomic via DB function — only one driver wins per order
  async acceptOffer(req: Request, res: Response) {
    try {
      const { offerId } = req.params;

      const riderState = await getRiderApprovalState(req.riderId!);
      if (!riderState.is_approved) {
        return res.status(403).json({ error: 'Your account is not yet approved by admin.' });
      }
      if (!riderState.is_online || riderState.status !== 'active') {
        return res.status(403).json({ error: 'Go online to accept orders.' });
      }

      // Final authority is the DB function (SELECT ... FOR UPDATE, re-checks eligibility
      // atomically at accept time) — the check above is just a fast, friendly failure.
      const { data: result, error } = await supabaseAdmin
        .rpc('accept_driver_offer', { p_offer_id: offerId, p_driver_id: req.riderId! });

      if (error) throw error;

      if (result === 'accepted') {
        // accept_driver_offer() already sets assigned_driver_id/status on
        // customer_orders and delivery_partner_id/status/assigned_at on every
        // store_orders row for this order, inside the same row-locked
        // transaction that decided this driver won — no follow-up writes
        // needed here. (An earlier version of this code duplicated those
        // writes here as two separate, unguarded statements, which really was
        // a race — a crash between them could leave customer_orders and
        // store_orders disagreeing about who's assigned. That's now
        // impossible: both tables are written atomically inside the RPC.)
        const { data: offer } = await supabaseAdmin
          .from('driver_order_offers').select('order_id').eq('id', offerId).single();
        const orderId = offer?.order_id;

        if (orderId) {
          // accept_driver_offer() writes no order_status_history row, so the
          // customer's timeline was missing "rider assigned" on the main path.
          runInBackground('acceptOffer: history insert', async () => {
            const { error: historyErr } = await supabaseAdmin
              .from('order_status_history')
              .insert({ customer_order_id: orderId, status: 'delivery_partner_assigned', notes: 'Delivery partner assigned' });
            if (historyErr) console.error('acceptOffer: history insert failed:', historyErr, { orderId });
          });
          runInBackground('rider_assigned notification', () => notificationService.sendOrderNotification(orderId, 'rider_assigned'));
        }

        return res.json({ success: true, result: 'accepted', order_id: orderId });
      }
      if (result === 'already_taken') {
        return res.status(409).json({ success: false, result: 'already_taken', error: 'Another driver accepted first' });
      }
      if (result === 'driver_not_eligible') {
        return res.status(403).json({ success: false, result, error: 'Go online to accept orders.' });
      }
      if (result === 'order_not_available') {
        // The order left the dispatchable set (cancelled, etc.) after this
        // offer was broadcast. cancelOrder() now bulk-expires this order's
        // driver_order_offers rows, so this is mostly a narrow timing
        // window rather than the permanent gap it used to be — but it's
        // still reachable (e.g. a rider who already had this screen open
        // before the expiry ran). Distinct message + result code so the
        // client can clear the dead offer instead of showing a generic
        // "try again".
        return res.status(410).json({ success: false, result, error: 'This order is no longer available — it may have been cancelled.' });
      }
      if (result === 'offer_not_found') {
        return res.status(404).json({ success: false, result, error: 'This offer is no longer available.' });
      }
      return res.status(400).json({ success: false, result, error: result });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.acceptOffer', 'Could not accept the offer', err);
    }
  }

  // GET /delivery-partner/orders/:orderId/pickup-sequence
  // Full multi-store route with items per stop — shown on driver's active order screen
  async getPickupSequence(req: Request, res: Response) {
    try {
      const { orderId } = req.params;

      // The allocation read needs only orderId, so it runs alongside the
      // assigned-rider check instead of one round trip after it (this screen
      // polls every 10 s). Its rows, pickup codes included, are only used
      // once that check has found the order assigned to this rider.
      const [{ data: order }, { data: allocations }] = await Promise.all([
        supabaseAdmin
          .from('customer_orders')
          .select('id, order_code, status, total_amount, payment_method, notes, delivery_address, delivery_latitude, delivery_longitude, assigned_driver_id, receiver_name, receiver_phone, receiver_address, delivery_otp_verified_at')
          .eq('id', orderId)
          .eq('assigned_driver_id', req.riderId!)
          .maybeSingle(),
        // Excludes 'rejected'/'cancelled' — those rows are left behind
        // permanently once a store rejects and reallocateMissingItems creates a
        // fresh allocation for the reassigned store. Without this filter they'd
        // show up as a phantom stop in the driver's route (with a store name/
        // address but no pickup code) and would keep `all_picked_up` below from
        // ever becoming true, since it can never be marked picked_up. Same root
        // cause as verifyPickupCode's `remaining` query above.
        supabaseAdmin
          .from('order_store_allocations')
          .select('id, store_id, sequence_number, status, pickup_code, accepted_item_ids, accepted_at, picked_up_at')
          .eq('order_id', orderId)
          .not('status', 'in', '(rejected,cancelled)')
          .order('sequence_number', { ascending: true }),
      ]);

      if (!order) return res.status(404).json({ error: 'Order not found or not assigned to you' });

      // Stores, items, the cash-to-collect lookup and (when doorstep
      // collection is on and the order can owe cash) its collection record
      // only depend on the two reads above, so they run together.
      const storeIds = (allocations || []).map((a: any) => a.store_id);
      const mayOweCash = (order as any).payment_method === 'cod' || String((order as any).notes || '').includes('split_cash_amount');
      const withCodCollection = codCollectionEnabled() && mayOweCash;
      const [{ data: stores }, { data: items }, amount_to_collect, codCollection] = await Promise.all([
        storeIds.length
          ? supabaseAdmin.from('stores').select('id, name, address, latitude, longitude, phone').in('id', storeIds)
          : Promise.resolve({ data: [] }),
        supabaseAdmin.from('order_items')
          .select('id, product_name, quantity, unit, unit_price, assigned_store_id, item_status')
          .eq('customer_order_id', orderId),
        cashToCollect(order as any),
        withCodCollection ? getCodCollection(orderId).catch((err) => {
          // The screen still works without it — the rider just sees the old "Collect ₹X".
          console.error('getPickupSequence: could not read COD collection:', err, { orderId });
          return undefined;
        }) : Promise.resolve(undefined),
      ]);

      const storeMap: Record<string, any> = {};
      (stores || []).forEach((s: any) => { storeMap[s.id] = s; });

      const itemsByStore: Record<string, any[]> = {};
      (items || []).forEach((item: any) => {
        const sid = item.assigned_store_id;
        if (!sid) return;
        if (!itemsByStore[sid]) itemsByStore[sid] = [];
        itemsByStore[sid].push(item);
      });

      const o = order as any;
      // An order an admin moved past pickup by hand is past pickup for the rider too, even where a
      // store's allocation still says 'accepted' (B23): otherwise the app stays on the code screen and
      // never reaches the delivery OTP.
      const handedOver = isPastPickup(o.status);
      const stops = (allocations || []).map((a: any) => ({
        allocation_id: a.id,
        sequence_number: a.sequence_number,
        status: handedOver && a.status === 'accepted' ? 'picked_up' : a.status,
        picked_up: a.status === 'picked_up' || handedOver,
        pickup_code_required: a.status === 'accepted' && !handedOver,
        picked_up_at: a.picked_up_at,
        store: {
          id: a.store_id,
          name: storeMap[a.store_id]?.name,
          address: storeMap[a.store_id]?.address,
          latitude: storeMap[a.store_id]?.latitude,
          longitude: storeMap[a.store_id]?.longitude,
          phone: storeMap[a.store_id]?.phone,
        },
        items: (itemsByStore[a.store_id] || []).filter((i: any) =>
          !a.accepted_item_ids?.length || a.accepted_item_ids.includes(i.id)
        ),
      }));

      const all_picked_up = stops.every((s: any) => s.picked_up);

      res.json({
        success: true,
        order: {
          id: o.id, order_code: o.order_code, status: o.status, total_amount: o.total_amount,
          amount_to_collect,
          customer_address: o.delivery_address,
          customer_lat: o.delivery_latitude, customer_lng: o.delivery_longitude,
          total_stores: stops.length, all_picked_up,
          receiver_name: o.receiver_name || null,
          receiver_phone: o.receiver_phone || null,
          receiver_address: o.receiver_address || null,
          delivery_otp_verified: !!o.delivery_otp_verified_at,
          // Present only while doorstep collection is on; the rider app shows
          // its QR / cash step when it sees this field.
          ...(withCodCollection && amount_to_collect > 0 && codCollection !== undefined
            ? { cod_collection: publicCodCollection(codCollection) }
            : {}),
        },
        stops,
      });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.getPickupSequence', 'Could not load pickup sequence', err);
    }
  }

  // POST /delivery-partner/orders/:orderId/stores/:allocationId/verify-code
  // Body: { code: "1234" }
  async verifyPickupCode(req: Request, res: Response) {
    try {
      const { orderId, allocationId } = req.params;
      const { code } = req.body as { code?: string };

      if (!code || !/^\d{4}$/.test(code)) {
        return res.status(400).json({ error: 'A 4-digit code is required' });
      }

      const { data: orderRow } = await supabaseAdmin
        .from('customer_orders').select('id, status').eq('id', orderId).eq('assigned_driver_id', req.riderId!).maybeSingle();
      if (!orderRow) return res.status(403).json({ error: 'Not authorized for this order' });

      const { data: alloc } = await supabaseAdmin
        .from('order_store_allocations')
        .select('id, pickup_code, status')
        .eq('id', allocationId).eq('order_id', orderId).maybeSingle();

      if (!alloc) return res.status(404).json({ error: 'Allocation not found' });
      if ((alloc as any).status === 'picked_up') return res.json({ success: true, already_done: true });
      // Only while the rider is collecting. A code typed after an admin moved the order on by hand used
      // to drag a delivered order back to "picked up" (B24).
      const orderStatus = String((orderRow as any).status ?? '');
      if (isPastPickup(orderStatus)) return res.json({ success: true, already_done: true, all_stores_done: true });
      if (!isAtPickup(orderStatus)) {
        return res.status(409).json({ error: orderStatus === 'order_cancelled' ? 'This order was cancelled.' : `Cannot verify — the order is ${orderStatus}` });
      }
      if ((alloc as any).status !== 'accepted') {
        return res.status(409).json({ error: `Cannot verify — status is ${(alloc as any).status}` });
      }

      if ((alloc as any).pickup_code !== code) {
        return res.status(400).json({ success: false, error: 'Incorrect code. Try again.' });
      }

      // Checked — a silent failure here would leave this allocation's status
      // stuck at 'accepted' while the rider is told success. The "remaining"
      // query right below filters on this same status, so it would keep
      // counting this stop as not-yet-picked-up forever, permanently
      // stalling the order at "picking_up" even after every other stop
      // completes.
      const { error: pickupErr } = await supabaseAdmin.from('order_store_allocations').update({
        status: 'picked_up', picked_up_at: new Date().toISOString(),
      }).eq('id', allocationId);
      if (pickupErr) {
        console.error('verifyPickupCode: failed to persist pickup status:', pickupErr, { orderId, allocationId });
        return sendError(res, 'DeliveryPartnerController.verifyPickupCode', 'Could not confirm pickup', pickupErr, undefined, { success: false });
      }

      // Check remaining (not yet picked up) allocations, ordered by sequence so we know what's next.
      // Must exclude 'rejected'/'cancelled', not just 'picked_up' — a store that
      // rejected its allocation (or was auto-expired) leaves that row behind
      // forever once reallocateMissingItems creates a fresh allocation for the
      // reassigned store; `!= picked_up` alone kept counting that dead row as
      // still outstanding, so `remaining` could never reach 0 and the order got
      // permanently stuck on the "partial pickup" branch below — order_picked_up
      // (and therefore markDelivered, which requires it) became unreachable for
      // any order that ever had a single rejected/reallocated store.
      const { data: remaining } = await supabaseAdmin
        .from('order_store_allocations')
        .select('id, store_id, sequence_number')
        .eq('order_id', orderId)
        .not('status', 'in', '(picked_up,rejected,cancelled)')
        .order('sequence_number', { ascending: true });

      if (!remaining?.length) {
        // All stores done — driver heading to customer. Both writes are guarded (B24): the order only
        // moves on from the pickup stage, and a store that declined keeps its closed row (it used to be
        // stamped "picked up" and never reached "delivered", a phantom order in that shop's history).
        await Promise.all([
          supabaseAdmin.from('customer_orders').update({ status: 'order_picked_up' }).eq('id', orderId).in('status', [...ORDER_STATUSES_AT_PICKUP]),
          supabaseAdmin.from('store_orders').update({ status: 'order_picked_up', picked_up_at: new Date().toISOString() }).eq('customer_order_id', orderId).neq('status', 'order_cancelled'),
          supabaseAdmin.from('order_status_history').insert({ customer_order_id: orderId, status: 'order_picked_up', notes: 'All stores picked up — driver en route to customer' }),
        ]);
        runInBackground('order_shipped notification', () => notificationService.sendOrderNotification(orderId, 'order_shipped'));
      } else {
        // Partial pickup — driver has more stops to visit
        const nextStoreId = (remaining[0] as any).store_id;
        const [{ data: nextStore }, { data: allAllocs }] = await Promise.all([
          supabaseAdmin.from('stores').select('name').eq('id', nextStoreId).maybeSingle(),
          supabaseAdmin.from('order_store_allocations').select('id').eq('order_id', orderId).not('status', 'in', '(rejected,cancelled)'),
        ]);
        const totalStores = allAllocs?.length ?? 0;
        const doneCount = totalStores - remaining.length;
        const nextStoreName = (nextStore as any)?.name || 'next stop';
        await Promise.all([
          supabaseAdmin.from('customer_orders').update({ status: 'picking_up' }).eq('id', orderId).in('status', [...ORDER_STATUSES_AT_PICKUP]),
          supabaseAdmin.from('order_status_history').insert({
            customer_order_id: orderId,
            status: 'picking_up',
            notes: `Picked up from stop ${doneCount} of ${totalStores} · heading to ${nextStoreName}`,
          }),
        ]);
      }

      res.json({ success: true, all_stores_done: !remaining?.length });
    } catch (err) {
      return sendError(res, 'DeliveryPartnerController.verifyPickupCode', 'Could not verify the code', err);
    }
  }
}
