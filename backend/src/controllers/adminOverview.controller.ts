import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { supabaseAdmin } from '../config/database.js';
import { loadAdminProfile } from './adminProfiles.controller.js';
import { sendError } from '../utils/httpError.js';
import * as contingency from '../services/contingency.service.js';

/**
 * What the KeepCheck app opens on and its profile screen: the state of the
 * platform in a few numbers, the open orders, and the signed-in admin's own
 * account (details, sessions, password).
 */

const OPEN_ORDERS = '("order_delivered","order_cancelled")';
const HOUR = 60 * 60 * 1000;
/** A rider counts as online only if their app reported in this recently (same 10 minutes as Diagnostics). */
const RIDER_REPORTING_MS = 10 * 60 * 1000;

async function count(table: string, filter: (q: any) => any = (q) => q): Promise<number> {
  const { count: n, error } = await filter(supabaseAdmin.from(table).select('*', { count: 'exact', head: true }));
  if (error) throw new Error(error.message || String(error));
  return n ?? 0;
}

/** A number that could not be read is null, never a made-up zero, and does not fail the page. */
async function safe(work: () => Promise<number>): Promise<number | null> {
  try {
    return await work();
  } catch (err) {
    console.error('[overview] a count failed:', err);
    return null;
  }
}

/** Start of today in India, as an ISO instant. The business runs on IST; "today" means the IST day. */
function startOfTodayIst(): string {
  const istNow = new Date(Date.now() + 5.5 * HOUR);
  const startUtcMs = Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate()) - 5.5 * HOUR;
  return new Date(startUtcMs).toISOString();
}

/** GET /api/admin/overview — the home screen's numbers and the work waiting for an admin. */
export async function getOverview(_req: Request, res: Response) {
  try {
    const today = startOfTodayIst();
    const [
      openOrders, ordersToday, deliveredToday, cancelledToday, waitingStore, stuck,
      storesOnline, storesApproved, storesAwaiting,
      ridersOnline, ridersActive, ridersPending,
      docs, photos, changes, refundsOwed,
    ] = await Promise.all([
      safe(() => count('customer_orders', (q) => q.not('status', 'in', OPEN_ORDERS))),
      safe(() => count('customer_orders', (q) => q.gte('created_at', today))),
      safe(() => count('customer_orders', (q) => q.gte('created_at', today).eq('status', 'order_delivered'))),
      safe(() => count('customer_orders', (q) => q.gte('created_at', today).eq('status', 'order_cancelled'))),
      safe(() => count('customer_orders', (q) => q.eq('status', 'pending_at_store').lt('created_at', new Date(Date.now() - 15 * 60 * 1000).toISOString()))),
      safe(() => count('customer_orders', (q) => q.not('status', 'in', OPEN_ORDERS).lt('created_at', new Date(Date.now() - 3 * HOUR).toISOString()))),
      safe(() => count('stores', (q) => q.eq('is_active', true).eq('is_approved', true).is('deleted_at', null))),
      safe(() => count('stores', (q) => q.eq('is_approved', true).is('deleted_at', null))),
      safe(() => count('stores', (q) => q.eq('is_approved', false).is('deleted_at', null).not('verification_submitted_at', 'is', null))),
      // Online AND heard from in the last 10 minutes: a rider whose app was closed without going offline
      // keeps is_online for good and used to be counted here (B27). Dispatch applies the same idea.
      safe(() => count('delivery_partners', (q) => q.eq('is_online', true).eq('status', 'active').gte('last_seen', new Date(Date.now() - RIDER_REPORTING_MS).toISOString()))),
      safe(() => count('delivery_partners', (q) => q.eq('status', 'active'))),
      safe(() => count('delivery_partners', (q) => q.eq('status', 'pending_verification'))),
      safe(() => count('store_verification_documents', (q) => q.eq('status', 'pending'))),
      safe(() => count('store_images', (q) => q.eq('status', 'pending'))),
      safe(() => count('store_profile_change_requests', (q) => q.eq('status', 'pending'))),
      safe(() => count('customer_orders', (q) => q.eq('status', 'order_cancelled').eq('payment_status', 'paid'))),
    ]);

    // Today's delivered value. Summed here from at most 5,000 rows; a day past that is flagged, not silently short.
    let salesToday: number | null = null;
    let salesCapped = false;
    {
      const { data, error } = await supabaseAdmin
        .from('customer_orders')
        .select('total_amount')
        .gte('created_at', today)
        .eq('status', 'order_delivered')
        .limit(5000);
      if (!error) {
        salesToday = (data ?? []).reduce((sum: number, row: { total_amount: number | string | null }) => sum + (Number(row.total_amount) || 0), 0);
        salesCapped = (data ?? []).length >= 5000;
      }
    }

    let shutdown: string = 'idle';
    try {
      shutdown = (await contingency.getState()).status;
    } catch {
      // The banner has its own read; this is only a label here.
    }

    res.json({
      success: true,
      overview: {
        as_of: new Date().toISOString(),
        orders: { open: openOrders, today: ordersToday, delivered_today: deliveredToday, cancelled_today: cancelledToday, waiting_store: waitingStore, stuck },
        sales_today: salesToday,
        sales_capped: salesCapped,
        stores: { online: storesOnline, approved: storesApproved, awaiting_approval: storesAwaiting },
        riders: { online: ridersOnline, active: ridersActive, pending: ridersPending },
        queue: { documents: docs, photos, profile_changes: changes, refunds_owed: refundsOwed },
        shutdown,
      },
    });
  } catch (error) {
    return sendError(res, 'adminOverview.getOverview', 'Could not load the overview', error, undefined, { success: false });
  }
}

/** GET /api/admin/orders/open — every order that is not delivered or cancelled, oldest first (the ones to worry about). */
export async function getOpenOrders(_req: Request, res: Response) {
  try {
    const { data: orders, error } = await supabaseAdmin
      .from('customer_orders')
      .select('id, order_code, status, total_amount, payment_method, payment_status, created_at, customer_id, delivery_address')
      .not('status', 'in', OPEN_ORDERS)
      .order('created_at', { ascending: true })
      .limit(200);
    if (error) return sendError(res, 'adminOverview.getOpenOrders', 'Could not load the open orders', error, undefined, { success: false });

    const customerIds = [...new Set((orders ?? []).map((o: { customer_id: string | null }) => o.customer_id).filter(Boolean))] as string[];
    const customers = new Map<string, { name: string | null; phone: string | null }>();
    if (customerIds.length) {
      const { data: users } = await supabaseAdmin.from('app_users').select('id, name, phone').in('id', customerIds);
      (users ?? []).forEach((u: { id: string; name: string | null; phone: string | null }) => customers.set(u.id, { name: u.name, phone: u.phone }));
    }

    res.json({
      success: true,
      orders: (orders ?? []).map((o: any) => ({
        id: o.id,
        order_code: o.order_code,
        status: o.status,
        total_amount: Number(o.total_amount) || 0,
        payment_method: o.payment_method,
        payment_status: o.payment_status,
        created_at: o.created_at,
        delivery_address: o.delivery_address,
        customer_name: customers.get(o.customer_id)?.name ?? null,
        customer_phone: customers.get(o.customer_id)?.phone ?? null,
      })),
    });
  } catch (error) {
    return sendError(res, 'adminOverview.getOpenOrders', 'Could not load the open orders', error, undefined, { success: false });
  }
}

function currentToken(req: Request): string {
  return (
    (req.headers['x-admin-token'] as string | undefined)?.trim() ||
    (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : '') ||
    ''
  );
}

/** GET /api/admin/me — the signed-in admin's own account and where they are signed in. Never returns a token. */
export async function getMe(req: Request, res: Response) {
  try {
    const { data: admin, error } = await supabaseAdmin
      .from('admins')
      .select('id, email, full_name, role, status, last_login_at, created_at')
      .eq('id', req.adminId)
      .maybeSingle();
    if (error || !admin) return sendError(res, 'adminOverview.getMe', 'Could not load your account', error, undefined, { success: false });

    const { data: sessions } = await supabaseAdmin
      .from('admin_sessions')
      .select('id, session_token, user_agent, created_at, expires_at')
      .eq('admin_id', req.adminId)
      .gt('expires_at', new Date().toISOString())
      .is('logged_out_at', null)
      .order('created_at', { ascending: false });

    let twoStep = false;
    const { data: twoFactor, error: twoFactorError } = await supabaseAdmin.from('admin_two_factor').select('enabled').eq('admin_id', req.adminId).maybeSingle();
    if (!twoFactorError) twoStep = Boolean((twoFactor as { enabled?: boolean } | null)?.enabled);

    // Personal details and ID card (read-only here and in KeepCheck; a super admin enters them on the website).
    const personal = await loadAdminProfile(req.adminId);

    const token = currentToken(req);
    res.json({
      success: true,
      admin,
      profile: personal.profile,
      id_card: personal.id_card,
      two_step: twoStep,
      sessions: (sessions ?? []).map((s: any) => ({
        id: s.id,
        device: s.user_agent || 'Unknown device',
        signed_in_at: s.created_at,
        expires_at: s.expires_at,
        current: s.session_token === token,
      })),
    });
  } catch (error) {
    return sendError(res, 'adminOverview.getMe', 'Could not load your account', error, undefined, { success: false });
  }
}

async function auditOwn(req: Request, action: string, description: string) {
  try {
    await supabaseAdmin.from('audit_logs').insert({ admin_id: req.adminId, action, resource_type: 'admin', resource_id: req.adminId, status: 'success', user_agent: req.headers['user-agent'] ?? null });
    await supabaseAdmin.from('security_events').insert({ event_type: action, severity: 'medium', description, user_agent: req.headers['user-agent'] ?? null });
  } catch (err) {
    console.error('profile audit write failed (non-blocking):', err);
  }
}

/** POST /api/admin/me/sessions/revoke-others — signs this admin out everywhere except the device asking. */
export async function revokeOtherSessions(req: Request, res: Response) {
  try {
    const token = currentToken(req);
    const { data, error } = await supabaseAdmin
      .from('admin_sessions')
      .delete()
      .eq('admin_id', req.adminId)
      .neq('session_token', token)
      .select('id');
    if (error) return sendError(res, 'adminOverview.revokeOtherSessions', 'Could not sign out the other devices', error, undefined, { success: false });
    await auditOwn(req, 'ADMIN_SESSIONS_REVOKED', 'An admin signed out their other devices.');
    res.json({ success: true, revoked: (data ?? []).length });
  } catch (error) {
    return sendError(res, 'adminOverview.revokeOtherSessions', 'Could not sign out the other devices', error, undefined, { success: false });
  }
}

/**
 * POST /api/admin/me/password { current_password, new_password } — the admin
 * changes their own password. Needs the current one, and signs out every
 * other device: whoever else was signed in with the old password is out.
 */
export async function changeOwnPassword(req: Request, res: Response) {
  try {
    const current = typeof req.body?.current_password === 'string' ? req.body.current_password : '';
    const next = typeof req.body?.new_password === 'string' ? req.body.new_password : '';
    if (!current || !next) return res.status(400).json({ success: false, error: 'Enter your current password and a new one.' });
    if (next.length < 10) return res.status(400).json({ success: false, error: 'The new password must be at least 10 characters.' });
    if (!/[A-Za-z]/.test(next) || !/[0-9]/.test(next)) return res.status(400).json({ success: false, error: 'The new password needs at least one letter and one number.' });
    if (next === current) return res.status(400).json({ success: false, error: 'The new password must be different from the current one.' });

    const { data: admin } = await supabaseAdmin.from('admins').select('password_hash').eq('id', req.adminId).maybeSingle();
    const hash = (admin as { password_hash?: string } | null)?.password_hash;
    if (!hash || !(await bcrypt.compare(current, hash))) {
      return res.status(400).json({ success: false, error: 'Your current password is not right.' });
    }

    const { error } = await supabaseAdmin
      .from('admins')
      .update({ password_hash: await bcrypt.hash(next, 12), updated_at: new Date().toISOString() })
      .eq('id', req.adminId);
    if (error) return sendError(res, 'adminOverview.changeOwnPassword', 'Could not change your password', error, undefined, { success: false });

    await supabaseAdmin.from('admin_sessions').delete().eq('admin_id', req.adminId).neq('session_token', currentToken(req));
    await auditOwn(req, 'ADMIN_PASSWORD_CHANGED', 'An admin changed their own password. Their other devices were signed out.');
    res.json({ success: true });
  } catch (error) {
    return sendError(res, 'adminOverview.changeOwnPassword', 'Could not change your password', error, undefined, { success: false });
  }
}
