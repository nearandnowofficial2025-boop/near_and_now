import { Request, Response } from 'express';
import { supabaseAdmin } from '../config/database.js';
import { sendError } from '../utils/httpError.js';
import { generateTotpSecret, totpUri, verifyTotp } from '../utils/totp.js';
import { superAdminGuard } from '../utils/superAdminGuard.js';

/**
 * Two-step sign-in (TOTP) for admins. Optional per admin; see migration
 * 20261201030000_admin_two_factor.sql. The sign-in check itself is in
 * admin.controller.ts (login) through checkTwoFactorAtLogin below.
 */

type Row = { admin_id: string; secret: string; enabled: boolean; last_step: number | null };

const MISSING_TABLE = new Set(['42P01', 'PGRST205']);
const NOT_SET_UP = 'Two-step sign-in is not set up on this database yet. Apply migration 20261201030000_admin_two_factor.sql.';

async function readRow(adminId: string): Promise<{ row: Row | null; installed: boolean }> {
  const { data, error } = await supabaseAdmin.from('admin_two_factor').select('admin_id, secret, enabled, last_step').eq('admin_id', adminId).maybeSingle();
  if (error) {
    if (MISSING_TABLE.has(String((error as { code?: string }).code))) return { row: null, installed: false };
    throw error;
  }
  return { row: (data as Row | null) ?? null, installed: true };
}

/** Accepts a code once: a matching code whose step is not newer than the last one used is a replay. */
async function acceptCode(row: Row, code: string): Promise<boolean> {
  const step = verifyTotp(row.secret, code);
  if (step === null) return false;
  if (row.last_step !== null && step <= Number(row.last_step)) return false;
  const { error } = await supabaseAdmin.from('admin_two_factor').update({ last_step: step }).eq('admin_id', row.admin_id);
  return !error;
}

/**
 * Called by login after the password is correct.
 *  - 'ok'        this admin has not turned two-step sign-in on, or the code is right
 *  - 'required'  it is on and no code was sent
 *  - 'invalid'   it is on and the code is wrong, expired or already used
 * A missing table (migration not applied) is 'ok': sign-in stays as it was.
 */
export async function checkTwoFactorAtLogin(adminId: string, code: unknown): Promise<'ok' | 'required' | 'invalid'> {
  const { row } = await readRow(adminId);
  if (!row || !row.enabled) return 'ok';
  const typed = typeof code === 'string' ? code.trim() : '';
  if (!typed) return 'required';
  return (await acceptCode(row, typed)) ? 'ok' : 'invalid';
}

async function audit(req: Request, action: string, description: string, targetAdminId?: string) {
  try {
    await supabaseAdmin.from('audit_logs').insert({
      admin_id: req.adminId,
      action,
      resource_type: 'admin_two_factor',
      resource_id: targetAdminId ?? req.adminId,
      status: 'success',
      user_agent: req.headers['user-agent'] ?? null,
    });
    await supabaseAdmin.from('security_events').insert({ event_type: action, severity: 'medium', description, user_agent: req.headers['user-agent'] ?? null });
  } catch (err) {
    console.error('two-factor audit write failed (non-blocking):', err);
  }
}

/** GET /api/admin/2fa — whether the signed-in admin has it on. */
export async function getTwoFactor(req: Request, res: Response) {
  try {
    const { row, installed } = await readRow(req.adminId!);
    res.json({ success: true, enabled: Boolean(row?.enabled), installed });
  } catch (error) {
    return sendError(res, 'adminTwoFactor.getTwoFactor', 'Could not read the two-step sign-in setting', error, undefined, { success: false });
  }
}

/**
 * POST /api/admin/2fa/setup — starts turning it on: makes a new secret and
 * returns it once, for the authenticator app. Nothing changes at sign-in
 * until /enable confirms a code from that app.
 */
export async function setupTwoFactor(req: Request, res: Response) {
  try {
    const { row, installed } = await readRow(req.adminId!);
    if (!installed) return res.status(503).json({ success: false, error: NOT_SET_UP });
    if (row?.enabled) return res.status(409).json({ success: false, error: 'Two-step sign-in is already on. Turn it off first to set it up again.' });

    const secret = generateTotpSecret();
    const { error } = await supabaseAdmin
      .from('admin_two_factor')
      .upsert({ admin_id: req.adminId, secret, enabled: false, enabled_at: null, last_step: null }, { onConflict: 'admin_id' });
    if (error) return sendError(res, 'adminTwoFactor.setupTwoFactor', 'Could not start two-step sign-in setup', error, undefined, { success: false });

    const { data: admin } = await supabaseAdmin.from('admins').select('email').eq('id', req.adminId).maybeSingle();
    const account = (admin as { email?: string } | null)?.email ?? 'admin';
    res.json({ success: true, secret, uri: totpUri(secret, account), account });
  } catch (error) {
    return sendError(res, 'adminTwoFactor.setupTwoFactor', 'Could not start two-step sign-in setup', error, undefined, { success: false });
  }
}

/** POST /api/admin/2fa/enable { code } — turns it on once a code from the app proves the secret was saved. */
export async function enableTwoFactor(req: Request, res: Response) {
  try {
    const { row, installed } = await readRow(req.adminId!);
    if (!installed) return res.status(503).json({ success: false, error: NOT_SET_UP });
    if (!row) return res.status(400).json({ success: false, error: 'Start the setup first.' });
    if (row.enabled) return res.json({ success: true, enabled: true });
    if (!(await acceptCode(row, String(req.body?.code ?? '')))) {
      return res.status(400).json({ success: false, error: 'That code is not right. Check the time on your phone and try the next code.' });
    }
    const { error } = await supabaseAdmin
      .from('admin_two_factor')
      .update({ enabled: true, enabled_at: new Date().toISOString() })
      .eq('admin_id', req.adminId);
    if (error) return sendError(res, 'adminTwoFactor.enableTwoFactor', 'Could not turn on two-step sign-in', error, undefined, { success: false });
    await audit(req, 'ADMIN_2FA_ENABLED', 'An admin turned on two-step sign-in.');
    res.json({ success: true, enabled: true });
  } catch (error) {
    return sendError(res, 'adminTwoFactor.enableTwoFactor', 'Could not turn on two-step sign-in', error, undefined, { success: false });
  }
}

/** POST /api/admin/2fa/disable { code } — turns it off; needs a current code, so a borrowed session cannot. */
export async function disableTwoFactor(req: Request, res: Response) {
  try {
    const { row } = await readRow(req.adminId!);
    if (!row || !row.enabled) return res.json({ success: true, enabled: false });
    if (!(await acceptCode(row, String(req.body?.code ?? '')))) {
      return res.status(400).json({ success: false, error: 'That code is not right.' });
    }
    const { error } = await supabaseAdmin.from('admin_two_factor').delete().eq('admin_id', req.adminId);
    if (error) return sendError(res, 'adminTwoFactor.disableTwoFactor', 'Could not turn off two-step sign-in', error, undefined, { success: false });
    await audit(req, 'ADMIN_2FA_DISABLED', 'An admin turned off two-step sign-in.');
    res.json({ success: true, enabled: false });
  } catch (error) {
    return sendError(res, 'adminTwoFactor.disableTwoFactor', 'Could not turn off two-step sign-in', error, undefined, { success: false });
  }
}

/**
 * POST /api/admin/:id/2fa/reset — a super admin clears another admin's
 * two-step sign-in (lost phone). That admin signs in with the password alone
 * and can set it up again.
 */
export async function resetTwoFactorFor(req: Request, res: Response) {
  try {
    if (req.adminRole !== 'super_admin') return res.status(403).json({ success: false, error: 'Only a super admin can reset two-step sign-in for someone else.' });
    const targetId = req.params.id;
    // Another super admin's two-step sign-in is reset only with that account's
    // own password, as for changing its role, email or password (B32): with a
    // hijacked super admin session alone, it could otherwise strip a second
    // factor from every other super admin.
    const refusal = await superAdminGuard(req, targetId, (req.body as { account_password?: unknown } | undefined)?.account_password, 'reset_2fa');
    if (refusal) return res.status(refusal.status).json({ success: false, error: refusal.error, account_password_required: true });
    const { error } = await supabaseAdmin.from('admin_two_factor').delete().eq('admin_id', targetId);
    if (error) return sendError(res, 'adminTwoFactor.resetTwoFactorFor', 'Could not reset two-step sign-in', error, undefined, { success: false });
    await audit(req, 'ADMIN_2FA_RESET', 'A super admin reset two-step sign-in for another admin.', targetId);
    res.json({ success: true });
  } catch (error) {
    return sendError(res, 'adminTwoFactor.resetTwoFactorFor', 'Could not reset two-step sign-in', error, undefined, { success: false });
  }
}
