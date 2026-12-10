import type { Request } from 'express';
import bcrypt from 'bcryptjs';
import { supabaseAdmin } from '../config/database.js';

export type SuperAdminAction = 'delete' | 'change' | 'reset_2fa';

const WHAT: Record<SuperAdminAction, string> = {
  delete: 'delete it',
  change: 'change it',
  reset_2fa: 'reset its two-step sign-in',
};

/**
 * The check before one super admin deletes, changes or resets the two-step
 * sign-in of another super admin's account: the password of THAT account must
 * be given and be right. Returns null when the action may go ahead (the target
 * is not a super admin, or the password matched), else the refusal to send. A
 * wrong password is written to the security log.
 *
 * Shared by admin.controller.ts (update, delete) and
 * adminTwoFactor.controller.ts (reset, B32 follow-up 2026-12-10).
 */
export async function superAdminGuard(
  req: Request,
  targetId: string,
  accountPassword: unknown,
  action: SuperAdminAction
): Promise<{ status: number; error: string } | null> {
  const { data: target, error } = await supabaseAdmin
    .from('admins')
    .select('email, role, password_hash')
    .eq('id', targetId)
    .maybeSingle();
  if (error) return { status: 500, error: 'Could not check that admin account.' };
  if (!target) return { status: 404, error: 'That admin account no longer exists.' };
  const account = target as { email: string | null; role: string; password_hash: string };
  if (account.role !== 'super_admin') return null;

  if (typeof accountPassword !== 'string' || accountPassword === '') {
    return { status: 403, error: `This is a super admin account. To ${WHAT[action]}, enter that account's own password.` };
  }
  const ok = await bcrypt.compare(accountPassword, account.password_hash);
  if (ok) return null;

  try {
    await supabaseAdmin.from('security_events').insert({
      event_type: 'SUPER_ADMIN_GUARD_FAILED',
      severity: 'high',
      description: `Wrong account password given to ${action === 'reset_2fa' ? 'reset two-step sign-in for' : action} super admin ${account.email}`,
      admin_id: req.adminId,
      user_agent: (req.headers['user-agent'] as string | undefined) ?? null,
    });
  } catch (err) {
    console.error('superAdminGuard: failed to record security event (non-blocking)', err);
  }
  return { status: 403, error: "That is not this account's password." };
}
