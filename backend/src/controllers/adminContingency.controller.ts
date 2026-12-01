import { Request, Response } from 'express';
import { supabaseAdmin } from '../config/database.js';
import { hasPermission } from '../utils/adminPermissions.js';
import { sendError } from '../utils/httpError.js';
import * as contingency from '../services/contingency.service.js';
import { reportServerError, routeOf } from '../utils/monitoring.js';

/**
 * Emergency shutdown endpoints for the admin panel and the KeepCheck app.
 * See services/contingency.service.ts and migration 20261201020000.
 */

const NOTIFICATION_TITLE: Record<string, string> = {
  CONTINGENCY_ARMED: 'Emergency shutdown armed',
  CONTINGENCY_DISARMED: 'Emergency shutdown arming withdrawn',
  CONTINGENCY_COUNTDOWN_STARTED: 'Emergency shutdown starts in 30 seconds',
  CONTINGENCY_ABORTED: 'Emergency shutdown aborted',
  CONTINGENCY_RESET: 'Emergency shutdown ended',
};

const NOT_INSTALLED_MESSAGE =
  'The emergency shutdown is not set up on this database yet. Apply migration 20261201020000_contingency_shutdown.sql.';

/** What every response carries: the state, plus what this admin may do and whether they have armed. */
function forAdmin(req: Request, state: contingency.ContingencyState) {
  const votes = Array.isArray(state.votes) ? (state.votes as Array<{ admin_id?: string }>) : [];
  const allowed = hasPermission(req.adminRole ?? '', 'contingency.trigger');
  return {
    success: true,
    contingency: {
      ...state,
      you_voted: votes.some((v) => v.admin_id === req.adminId),
      can_trigger: allowed,
      can_reset: allowed,
    },
  };
}

async function audit(req: Request, action: string, severity: 'high' | 'critical', description: string, details: Record<string, unknown> = {}) {
  try {
    const { data: admin } = await supabaseAdmin.from('admins').select('full_name, email').eq('id', req.adminId).maybeSingle();
    const who = (admin as { full_name?: string; email?: string } | null)?.full_name || (admin as { email?: string } | null)?.email || 'An admin';
    await supabaseAdmin.from('audit_logs').insert({
      admin_id: req.adminId,
      action,
      resource_type: 'contingency',
      status: 'success',
      new_values: details,
      user_agent: req.headers['user-agent'] ?? null,
    });
    await supabaseAdmin.from('security_events').insert({
      event_type: action,
      severity,
      description: `${who} ${description}`,
      user_agent: req.headers['user-agent'] ?? null,
    });
    // Every admin's bell in the panel (AdminHeader polls admin_notifications).
    await supabaseAdmin.from('admin_notifications').insert({
      type: 'contingency',
      title: NOTIFICATION_TITLE[action] ?? 'Emergency shutdown',
      message: `${who} ${description}`,
      data: { action, ...details },
      actor_id: req.adminId,
      actor_role: req.adminRole ?? null,
    });
  } catch (err) {
    console.error('contingency audit write failed (non-blocking):', err);
  }
}

function refuse(res: Response, where: string, error: unknown, fallback: string) {
  const message = String((error as { message?: string } | null)?.message ?? '');
  if (contingency.contingencyNotInstalled(error as { code?: string; message?: string })) {
    return res.status(503).json({ success: false, error: NOT_INSTALLED_MESSAGE });
  }
  if (message.includes('NOT_ALLOWED')) {
    return res.status(403).json({ success: false, error: 'Only an admin or super admin can do this.' });
  }
  if (message.includes('TOO_LATE')) {
    return res.status(409).json({ success: false, error: 'The shutdown has already run. Use Master Reset to end it.' });
  }
  return sendError(res, where, fallback, error, undefined, { success: false });
}

/**
 * GET /api/admin/contingency — any signed-in admin. Also moves a due
 * shutdown forward, so the people watching the countdown are the ones who
 * make it run on time.
 */
export async function getContingency(req: Request, res: Response) {
  try {
    let state = await contingency.getState();
    const due =
      state.status === 'executing' ||
      (state.status === 'countdown' && typeof state.executes_at === 'string' && Date.parse(state.executes_at) <= Date.now());
    if (due) {
      // A failure to run the shutdown must not take the status read down with
      // it (2026-12-01: it did, so no admin could see the stuck countdown or
      // abort it). The state is still returned, with the problem named.
      let runError: string | null = null;
      try {
        await contingency.advance();
      } catch (err) {
        runError = err instanceof Error ? err.message : String((err as { message?: string })?.message ?? err);
        console.error('[contingency] advance failed:', err);
        void reportServerError(err, { where: 'adminContingency.advance', status: 500, requestId: req.requestId, method: req.method, route: routeOf(req) });
      }
      state = await contingency.getState();
      if (runError) state = { ...state, run_error: `The shutdown could not run: ${runError}` };
    }
    res.json(forAdmin(req, state));
  } catch (error) {
    return refuse(res, 'adminContingency.getContingency', error, 'Could not load the emergency shutdown state');
  }
}

/** POST /api/admin/contingency/arm — this admin arms the shutdown. The third within 10 minutes starts the countdown. */
export async function armContingency(req: Request, res: Response) {
  try {
    if (req.body?.confirm !== 'SHUTDOWN') {
      return res.status(400).json({ success: false, error: 'Send {"confirm":"SHUTDOWN"} to arm the emergency shutdown.' });
    }
    const before = await contingency.getState();
    if (before.installed === false) return res.status(503).json({ success: false, error: NOT_INSTALLED_MESSAGE });
    const state = await contingency.vote(req.adminId!);
    const votes = Array.isArray(state.votes) ? state.votes.length : 0;
    if (state.status === 'countdown' && before.status !== 'countdown') {
      await audit(req, 'CONTINGENCY_COUNTDOWN_STARTED', 'critical', 'gave the third arming: the emergency shutdown runs in 30 seconds unless aborted.', { event_id: state.event_id });
    } else if (state.status === 'arming') {
      await audit(req, 'CONTINGENCY_ARMED', 'high', `armed the emergency shutdown (${votes} of 3).`, { event_id: state.event_id, votes });
    }
    res.json(forAdmin(req, state));
  } catch (error) {
    return refuse(res, 'adminContingency.armContingency', error, 'Could not arm the emergency shutdown');
  }
}

/** POST /api/admin/contingency/withdraw — take this admin's arming back, or abort a running countdown. */
export async function withdrawContingency(req: Request, res: Response) {
  try {
    const before = await contingency.getState();
    const state = await contingency.withdraw(req.adminId!);
    if (before.status === 'countdown' && state.status !== 'countdown') {
      await audit(req, 'CONTINGENCY_ABORTED', 'high', 'aborted the emergency shutdown countdown.', { event_id: before.event_id });
    } else if (before.status === 'arming') {
      await audit(req, 'CONTINGENCY_DISARMED', 'high', 'withdrew their arming of the emergency shutdown.', { event_id: before.event_id });
    }
    res.json(forAdmin(req, state));
  } catch (error) {
    return refuse(res, 'adminContingency.withdrawContingency', error, 'Could not withdraw from the emergency shutdown');
  }
}

/** POST /api/admin/contingency/reset — Master Reset: ends the shutdown and puts the stores that were online back online. */
export async function resetContingency(req: Request, res: Response) {
  try {
    if (req.body?.confirm !== 'RESET') {
      return res.status(400).json({ success: false, error: 'Send {"confirm":"RESET"} to end the emergency shutdown.' });
    }
    const before = await contingency.getState();
    const state = await contingency.reset(req.adminId!);
    if (before.status === 'executing' || before.status === 'active') {
      await audit(req, 'CONTINGENCY_RESET', 'critical', `pressed Master Reset: the emergency shutdown is over (${state.stores_restored ?? 0} stores back online).`, {
        event_id: before.event_id,
        stores_restored: state.stores_restored ?? 0,
        stats: before.stats ?? null,
      });
    }
    res.json(forAdmin(req, state));
  } catch (error) {
    return refuse(res, 'adminContingency.resetContingency', error, 'Could not reset the emergency shutdown');
  }
}
