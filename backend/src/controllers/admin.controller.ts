import { checkTwoFactorAtLogin } from './adminTwoFactor.controller.js';
import { Request, Response } from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { supabaseAdmin } from '../config/database.js';
import { sendError } from '../utils/httpError.js';
import { ADMIN_ROLES } from '../utils/adminPermissions.js';
import { markFieldLocationStopped } from './fieldPartners.controller.js';

/**
 * Same strength rules already defined (but only ever enforced client-side,
 * as a bare length check) in admin/src/schemas/admin.schema.ts. The backend
 * is the real authority — client-side validation can be bypassed entirely —
 * so this needs its own copy rather than trusting the frontend to have run it.
 */
function passwordStrengthError(password: string): string | null {
  if (password.length < 8) return 'Password must be at least 8 characters';
  if (password.length > 100) return 'Password is too long';
  if (!/[A-Z]/.test(password)) return 'Password must contain at least one uppercase letter';
  if (!/[a-z]/.test(password)) return 'Password must contain at least one lowercase letter';
  if (!/[0-9]/.test(password)) return 'Password must contain at least one number';
  if (!/[^A-Za-z0-9]/.test(password)) return 'Password must contain at least one special character';
  return null;
}

/** The session token of the current request — same header precedence as requireAdmin. */
function currentAdminToken(req: Request): string | undefined {
  return (
    (req.headers['x-admin-token'] as string | undefined)?.trim() ||
    (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : undefined)
  );
}

/**
 * The check before one super admin deletes or changes another super admin's
 * account: the password of THAT account must be given and be right. Returns
 * null when the action may go ahead (the target is not a super admin, or the
 * password matched), else the refusal to send. A wrong password is written to
 * the security log.
 */
async function superAdminGuard(
  req: Request,
  targetId: string,
  accountPassword: unknown,
  action: 'delete' | 'change'
): Promise<{ status: number; error: string } | null> {
  const { data: target, error } = await supabaseAdmin
    .from('admins')
    .select('email, role, password_hash')
    .eq('id', targetId)
    .maybeSingle();
  if (error) return { status: 500, error: 'Could not check that admin account.' };
  if (!target) return { status: 404, error: 'That admin account no longer exists.' };
  if ((target as any).role !== 'super_admin') return null;

  const verb = action === 'delete' ? 'delete' : 'change';
  if (typeof accountPassword !== 'string' || accountPassword === '') {
    return { status: 403, error: `This is a super admin account. To ${verb} it, enter that account's own password.` };
  }
  const ok = await bcrypt.compare(accountPassword, (target as any).password_hash);
  if (ok) return null;

  try {
    await supabaseAdmin.from('security_events').insert({
      event_type: 'SUPER_ADMIN_GUARD_FAILED',
      severity: 'high',
      description: `Wrong account password given to ${verb} super admin ${(target as any).email}`,
      admin_id: req.adminId,
      user_agent: (req.headers['user-agent'] as string | undefined) ?? null,
    });
  } catch (err) {
    console.error('superAdminGuard: failed to record security event (non-blocking)', err);
  }
  return { status: 403, error: "That is not this account's password." };
}

export class AdminController {
  // POST /api/admin/login
  // Body: { email, password }
  // Verifies the password server-side and issues the same opaque session
  // token/admin_sessions row the admin panel already expects — password_hash
  // never leaves this process. See adminAuthService.ts (frontend) for the
  // now-retired direct-Supabase version this replaces.
  async login(req: Request, res: Response) {
    try {
      const { email, password } = req.body as { email?: string; password?: string };
      if (!email || !password) {
        return res.status(400).json({ error: 'Email and password are required' });
      }
      const normalizedEmail = email.toLowerCase().trim();
      const ipAddress = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || null;
      const userAgent = (req.headers['user-agent'] as string) || null;

      // is_account_locked()/failed_login_attempts already existed (migration
      // 20260515000000) but were only ever written to and checked from the
      // frontend's anon-key client — which has never actually been able to
      // write to failed_login_attempts (service_role-only grant since
      // 20260718000002_fix_missing_table_grants.sql), so this brute-force
      // lockout has been silently non-functional since that migration.
      // Found 2026-08-13 via a live click-test of the new Security Log page
      // showing zero rows even after a deliberately-wrong-password attempt.
      // Moved fully server-side (supabaseAdmin, always has the grant) rather
      // than re-granting anon INSERT on a table that gates account lockout —
      // letting an untrusted client freely write rows into a table an RPC
      // uses to decide whether to lock an account out is its own footgun.
      const { data: locked } = await supabaseAdmin.rpc('is_account_locked', { p_email: normalizedEmail });
      if (locked === true) {
        await this.recordFailedLogin(normalizedEmail, ipAddress, userAgent, 'Account locked — too many recent failed attempts');
        return res.status(429).json({ error: 'Too many failed attempts. Please wait 15 minutes and try again.' });
      }

      const { data: admin, error } = await supabaseAdmin
        .from('admins')
        .select('*')
        .eq('email', normalizedEmail)
        .eq('status', 'active')
        .maybeSingle();

      if (error || !admin) {
        await this.recordFailedLogin(normalizedEmail, ipAddress, userAgent, `Admin login failed for ${normalizedEmail}`);
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      const isValidPassword = await bcrypt.compare(password, (admin as any).password_hash);
      if (!isValidPassword) {
        await this.recordFailedLogin(normalizedEmail, ipAddress, userAgent, `Admin login failed for ${normalizedEmail}`);
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      // Two-step sign-in, for admins who turned it on (adminTwoFactor.controller.ts).
      // Asked for only after the password is right, so it never reveals which
      // emails have it on to someone guessing.
      const { totp_code } = req.body as { totp_code?: unknown };
      const twoFactor = await checkTwoFactorAtLogin((admin as any).id, totp_code);
      if (twoFactor === 'required') {
        return res.status(401).json({ error: 'Enter the 6-digit code from your authenticator app.', two_factor_required: true });
      }
      if (twoFactor === 'invalid') {
        await this.recordFailedLogin(normalizedEmail, ipAddress, userAgent, `Admin login failed for ${normalizedEmail}: wrong two-step code`);
        return res.status(401).json({ error: 'That code is not right, or it has already been used. Wait for the next code and try again.', two_factor_required: true });
      }

      // Field partners work in KeepCheck only. The admin panel says it is the
      // panel, and is refused before any session exists: it used to sign them
      // in and straight out again, and that sign-out stopped their location
      // sharing, closing KeepCheck's store screens on their phone (B35).
      if ((req.body as { client?: unknown }).client === 'panel' && (admin as any).role === 'field_partner') {
        return res.status(403).json({ error: 'Field partner accounts work in the KeepCheck app only. Sign in there.', code: 'field_partner_panel' });
      }

      const token = crypto.randomUUID();
      const expiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();

      const { error: sessionError } = await supabaseAdmin.from('admin_sessions').insert({
        admin_id: (admin as any).id,
        session_token: token,
        user_agent: req.headers['user-agent'] || 'unknown',
        expires_at: expiresAt,
      });
      if (sessionError) {
        console.error('admin login: failed to create session row', sessionError);
        return sendError(res, 'AdminController.login', 'Could not create session', sessionError);
      }

      // Non-blocking: a failed last_login_at write is a display/audit detail,
      // not a reason to fail a login whose real session row already exists —
      // but it was previously discarded with no logging at all, silently.
      const { error: lastLoginError } = await supabaseAdmin
        .from('admins')
        .update({ last_login_at: new Date().toISOString() })
        .eq('id', (admin as any).id);
      if (lastLoginError) {
        console.error('admin login: failed to update last_login_at (non-blocking)', lastLoginError);
      }

      const { error: auditError } = await supabaseAdmin.from('audit_logs').insert({
        admin_id: (admin as any).id,
        action: 'LOGIN',
        resource_type: 'admin_session',
        status: 'success',
        new_values: { email: normalizedEmail, role: (admin as any).role },
        ip_address: ipAddress,
        user_agent: userAgent,
      });
      if (auditError) {
        console.error('admin login: failed to write audit log (non-blocking)', auditError);
      }

      const { password_hash, ...adminData } = admin as any;
      res.json({ admin: adminData, token, expiresAt });
    } catch (err) {
      return sendError(res, 'AdminController.login', 'Login failed', err);
    }
  }

  private async recordFailedLogin(
    email: string,
    ipAddress: string | null,
    userAgent: string | null,
    description: string
  ) {
    try {
      await supabaseAdmin.from('failed_login_attempts').insert({
        email,
        ip_address: ipAddress,
        user_agent: userAgent,
      });
      await supabaseAdmin.from('security_events').insert({
        event_type: 'FAILED_LOGIN',
        severity: 'medium',
        description,
        user_agent: userAgent,
      });
    } catch (err) {
      console.error('admin login: failed to record failed-login audit trail (non-blocking)', err);
    }
  }

  // POST /api/admin/logout — requireAdmin-gated
  // Previously logout only ever did a direct anon-key delete of the session
  // row (secureAdminAuth.ts's secureAdminLogout, still correct — RLS allows
  // it via the x-admin-token header) plus a client-side logSecurityEvent
  // call that always silently failed for the same missing-grant reason as
  // the login-side logging above. This gives logout the same real,
  // service-role-backed audit trail; secureAdminLogout still does its own
  // session-row delete + local-storage clear regardless of this call's
  // success, so a failure here never blocks logging out.
  async logout(req: Request, res: Response) {
    try {
      // End this session on the server. The panel also deletes the row itself,
      // but KeepCheck only calls this route, and its token used to stay valid
      // until it expired.
      const token = currentAdminToken(req);
      if (token) {
        await supabaseAdmin.from('admin_sessions')
          .update({ logged_out_at: new Date().toISOString() })
          .eq('session_token', token).is('logged_out_at', null);
      }
      // A field partner who signs out is no longer sharing their location: the map must not show them as live.
      if (req.adminRole === 'field_partner') await markFieldLocationStopped(req.adminId);
      const { data: admin } = await supabaseAdmin.from('admins').select('email').eq('id', req.adminId).maybeSingle();
      await supabaseAdmin.from('audit_logs').insert({
        admin_id: req.adminId,
        action: 'LOGOUT',
        resource_type: 'admin_session',
        status: 'success',
      });
      await supabaseAdmin.from('security_events').insert({
        event_type: 'ADMIN_LOGOUT',
        severity: 'low',
        description: admin ? `Admin logged out: ${(admin as any).email}` : 'Admin logged out',
      });
      res.json({ success: true });
    } catch (err) {
      console.error('admin logout audit-log error (non-blocking):', err);
      res.json({ success: true });
    }
  }

  // POST /api/admin/create — requireAdmin-gated
  // Creating an admin used to be a direct Supabase insert from the browser
  // (adminAuthService.ts's old createAdmin) with nothing checking the
  // *calling* admin's own role — any authenticated admin, including a
  // low-privilege 'viewer', could insert a row with role: 'super_admin' and
  // grant themselves full access. This endpoint re-checks the caller's real
  // role server-side (RLS only proved "some valid admin session," not which
  // one) and hashes the new admin's password server-side too, rather than
  // trusting a client-computed bcrypt hash.
  async createAdmin(req: Request, res: Response) {
    try {
      const { data: caller, error: callerError } = await supabaseAdmin
        .from('admins')
        .select('role')
        .eq('id', req.adminId)
        .maybeSingle();

      if (callerError || !caller) {
        return res.status(401).json({ error: 'Invalid admin session' });
      }
      if ((caller as any).role !== 'super_admin') {
        return res.status(403).json({ error: 'Only super admins can create new admin accounts' });
      }

      const { email, password, full_name, role, permissions } = req.body as {
        email?: string;
        password?: string;
        full_name?: string;
        role?: string;
        permissions?: string[];
      };

      if (!email || !password || !full_name || !role || !(ADMIN_ROLES as string[]).includes(role)) {
        return res.status(400).json({ error: 'email, password, full_name, and a valid role are required' });
      }
      const strengthError = passwordStrengthError(password);
      if (strengthError) {
        return res.status(400).json({ error: strengthError });
      }

      const passwordHash = await bcrypt.hash(password, 10);

      const { data, error } = await supabaseAdmin
        .from('admins')
        .insert({
          email: email.toLowerCase().trim(),
          password_hash: passwordHash,
          full_name,
          role,
          permissions: permissions || [],
          created_by: req.adminId,
          status: 'active'
        })
        .select('id, email, full_name, role, permissions, created_by, status, last_login_at, created_at, updated_at')
        .single();

      if (error) {
        const code = (error as any).code === '23505' ? 409 : 500;
        return res.status(code).json({ error: code === 409 ? 'An admin with this email already exists' : error.message });
      }

      res.status(201).json({ admin: data });
    } catch (err) {
      return sendError(res, 'AdminController.createAdmin', 'Could not create admin', err);
    }
  }

  // PATCH /api/admin/:id
  // Previously a direct Supabase write from the admin panel with zero role
  // check — any logged-in admin (including 'viewer') could edit any other
  // admin's role/permissions/status, the same class of privilege-escalation
  // gap already closed on createAdmin. Allowed cases: (1) an admin changing
  // their own password and/or notification_preferences/display_preferences
  // (self-service, any role — these are per-admin settings, not privileges),
  // or (2) a super_admin editing anything, for themself or anyone else.
  async updateAdmin(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const {
        email, password, oldPassword, full_name, role, permissions, status,
        notification_preferences, display_preferences, account_password
      } = req.body as {
        account_password?: string;
        email?: string;
        password?: string;
        oldPassword?: string;
        full_name?: string;
        role?: string;
        permissions?: string[];
        status?: string;
        notification_preferences?: Record<string, unknown>;
        display_preferences?: Record<string, unknown>;
      };

      const { data: caller, error: callerError } = await supabaseAdmin
        .from('admins')
        .select('role')
        .eq('id', req.adminId)
        .maybeSingle();
      if (callerError || !caller) {
        return res.status(401).json({ error: 'Invalid admin session' });
      }

      const onlyChangingOwnSelfServiceFields =
        id === req.adminId &&
        email === undefined && full_name === undefined && role === undefined &&
        permissions === undefined && status === undefined &&
        (password !== undefined || notification_preferences !== undefined || display_preferences !== undefined);

      if (!onlyChangingOwnSelfServiceFields && (caller as any).role !== 'super_admin') {
        return res.status(403).json({ error: 'Only super admins can edit other admin accounts, or change role/permissions/status.' });
      }

      if (role !== undefined && !(ADMIN_ROLES as string[]).includes(role)) {
        return res.status(400).json({ error: 'That role does not exist.' });
      }

      // Another super admin's account: changing its role, password or email
      // needs that account's own password. Without this the delete rule below
      // could be walked around (demote, then delete; or reset the password,
      // then use it). Only real changes count: the panel sends the current
      // role and email back on every save.
      //
      // Suspending or reactivating does NOT need it (B32): if a super admin's
      // password leaks, the thief can change it, and the other super admins
      // must still be able to lock that account at once. Suspending ends the
      // account's sessions (below); it can be undone by any super admin.
      if (id !== req.adminId) {
        const { data: target, error: targetError } = await supabaseAdmin
          .from('admins')
          .select('role, email')
          .eq('id', id)
          .maybeSingle();
        if (targetError) return sendError(res, 'AdminController.updateAdmin', 'Could not check that admin account.', targetError);
        if (!target) return res.status(404).json({ error: 'That admin account no longer exists.' });
        const current = target as { role: string; email: string | null };
        const roleChanges = role !== undefined && role !== current.role;
        const emailChanges = email !== undefined && email.toLowerCase().trim() !== String(current.email ?? '').toLowerCase().trim();
        if (roleChanges || emailChanges || password !== undefined) {
          const refusal = await superAdminGuard(req, id, account_password, 'change');
          if (refusal) return res.status(refusal.status).json({ error: refusal.error, account_password_required: true });
        }
      }

      // deleteAdmin already blocks self-delete; this closes the equivalent
      // self-demote/self-deactivate path, which had no recovery route (no
      // other super_admin needed to exist, so a lone super_admin could lock
      // themselves out entirely).
      if (id === req.adminId) {
        if (role !== undefined && role !== 'super_admin') {
          return res.status(400).json({ error: 'You cannot change your own role away from super_admin.' });
        }
        if (status !== undefined && status !== 'active') {
          return res.status(400).json({ error: 'You cannot deactivate your own admin account.' });
        }
      }

      const updateData: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (email !== undefined) updateData.email = email.toLowerCase().trim();
      if (full_name !== undefined) updateData.full_name = full_name;
      if (role !== undefined) updateData.role = role;
      if (permissions !== undefined) updateData.permissions = permissions;
      if (status !== undefined) updateData.status = status;
      if (notification_preferences !== undefined) updateData.notification_preferences = notification_preferences;
      if (display_preferences !== undefined) updateData.display_preferences = display_preferences;
      if (password !== undefined) {
        // Self-service change (id === req.adminId) must prove knowledge of the
        // current password — the admin panel's "Current Password" field was
        // previously collected client-side and required non-empty, but never
        // actually sent or checked anywhere, so any admin with a valid session
        // could silently set a new password with no verification at all. A
        // super_admin resetting a DIFFERENT admin's password (id !== req.adminId,
        // already gated to super_admin above) is a deliberate reset flow and
        // has no old password to prove — skip the check in that case.
        if (id === req.adminId) {
          if (!oldPassword) {
            return res.status(400).json({ error: 'Current password is required.' });
          }
          const { data: target, error: targetError } = await supabaseAdmin
            .from('admins')
            .select('password_hash')
            .eq('id', id)
            .maybeSingle();
          if (targetError || !target) {
            return res.status(401).json({ error: 'Invalid admin session' });
          }
          const oldPasswordValid = await bcrypt.compare(oldPassword, (target as any).password_hash);
          if (!oldPasswordValid) {
            return res.status(400).json({ error: 'Current password is incorrect.' });
          }
        }
        const strengthError = passwordStrengthError(password);
        if (strengthError) {
          return res.status(400).json({ error: strengthError });
        }
        updateData.password_hash = await bcrypt.hash(password, 10);
      }

      const { data, error } = await supabaseAdmin
        .from('admins')
        .update(updateData)
        .eq('id', id)
        .select('id, email, full_name, role, permissions, created_by, status, last_login_at, created_at, updated_at, notification_preferences, display_preferences')
        .single();

      if (error) {
        const code = (error as any).code === '23505' ? 409 : 500;
        return res.status(code).json({ error: code === 409 ? 'An admin with this email already exists' : error.message });
      }

      // A self-service password change ends every OTHER session of this admin
      // (the one making the change stays signed in). Previously other devices
      // kept their tokens for the full session TTL, so changing a password
      // after a suspected leak did nothing to the leaked session. Non-fatal:
      // the password is already changed above, and requireAdmin already
      // honours logged_out_at.
      if (password !== undefined && id === req.adminId) {
        const currentToken = currentAdminToken(req);
        let revoke = supabaseAdmin
          .from('admin_sessions')
          .update({ logged_out_at: new Date().toISOString() })
          .eq('admin_id', id)
          .is('logged_out_at', null);
        if (currentToken) revoke = revoke.neq('session_token', currentToken);
        const { error: revokeError } = await revoke;
        if (revokeError) console.error('Failed to end other admin sessions after password change:', revokeError);
      }

      // Another admin suspended or deactivated, or their password reset by a
      // super admin: end every session they have (B37). requireAdmin already
      // refuses an inactive account, but a password reset after a leak left
      // the leaked session working until it expired (up to 12 hours).
      if (id !== req.adminId && ((status !== undefined && status !== 'active') || password !== undefined)) {
        const { error: endError } = await supabaseAdmin
          .from('admin_sessions')
          .update({ logged_out_at: new Date().toISOString() })
          .eq('admin_id', id)
          .is('logged_out_at', null);
        if (endError) console.error('Failed to end the sessions of a suspended or reset admin:', endError, { id });
      }

      res.json({ admin: data });
    } catch (err) {
      return sendError(res, 'AdminController.updateAdmin', 'Could not update admin', err);
    }
  }

  // DELETE /api/admin/:id
  // Same gap as updateAdmin — was a direct Supabase delete with no role check.
  async deleteAdmin(req: Request, res: Response) {
    try {
      const { id } = req.params;

      const { data: caller, error: callerError } = await supabaseAdmin
        .from('admins')
        .select('role')
        .eq('id', req.adminId)
        .maybeSingle();
      if (callerError || !caller) {
        return res.status(401).json({ error: 'Invalid admin session' });
      }
      if ((caller as any).role !== 'super_admin') {
        return res.status(403).json({ error: 'Only super admins can delete admin accounts' });
      }
      if (id === req.adminId) {
        return res.status(400).json({ error: 'You cannot delete your own admin account.' });
      }

      // A super admin cannot delete another super admin on their own say-so:
      // it takes the password of the account being deleted.
      const refusal = await superAdminGuard(req, id, (req.body as { account_password?: string } | undefined)?.account_password, 'delete');
      if (refusal) return res.status(refusal.status).json({ error: refusal.error, account_password_required: true });

      const { error } = await supabaseAdmin.from('admins').delete().eq('id', id);
      if (error) throw error;

      res.json({ success: true });
    } catch (err) {
      return sendError(res, 'AdminController.deleteAdmin', 'Could not delete admin', err);
    }
  }
}
