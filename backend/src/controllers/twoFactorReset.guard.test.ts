/**
 * B32 follow-up (2026-12-10): resetting another super admin's two-step
 * sign-in needs that account's own password, like deleting or changing it.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { supabaseAdmin } from '../config/database.js';
import { resetTwoFactorFor } from './adminTwoFactor.controller.js';
import { installFakeSupabase, hasFilter, mockRes, type Result } from '../test/fakeSupabase.js';

const ok = (data: unknown): Result => ({ data, error: null });
afterEach(() => vi.restoreAllMocks());
const req = (over: object) =>
  ({ params: { id: 'other' }, body: {}, query: {}, headers: {}, adminId: 'me', adminRole: 'super_admin', ...over }) as unknown as Request;

const hash = bcrypt.hashSync('Right-Pass-1', 4);
const world = (target: { role: string } | null) =>
  installFakeSupabase(supabaseAdmin, (c) => {
    if (c.table === 'admins' && c.op === 'select') return ok(target ? { email: 'other@x', role: target.role, password_hash: hash } : null);
    return ok(null);
  });
type Fake = ReturnType<typeof world>;
type Body = { error?: string; account_password_required?: boolean };
type GuardEvent = { event_type?: string; description?: string; admin_id?: string };
const run = async (r: Request) => {
  const res = mockRes();
  await resetTwoFactorFor(r, res as unknown as Response);
  return { status: res.statusCode, body: res.body as Body };
};
const reset = (fake: Fake) => fake.calls.some((c) => c.table === 'admin_two_factor' && c.op === 'delete');
const guardEvents = (fake: Fake) =>
  fake.calls.filter((c) => c.table === 'security_events' && c.op === 'insert' && (c.payload as GuardEvent | undefined)?.event_type === 'SUPER_ADMIN_GUARD_FAILED');

describe("resetting another admin's two-step sign-in", () => {
  it("refuses another super admin without that account's password, and says so", async () => {
    const fake = world({ role: 'super_admin' });
    const res = await run(req({}));
    expect(res.status).toBe(403);
    expect(res.body.account_password_required).toBe(true);
    expect(res.body.error).toMatch(/reset its two-step sign-in/);
    expect(reset(fake)).toBe(false);
  });

  it('refuses a wrong password and logs it as a guard failure', async () => {
    const fake = world({ role: 'super_admin' });
    const res = await run(req({ body: { account_password: 'guess' } }));
    expect(res.status).toBe(403);
    expect(reset(fake)).toBe(false);
    const ev = guardEvents(fake);
    expect(ev).toHaveLength(1);
    expect((ev[0].payload as GuardEvent).description).toBe('Wrong account password given to reset two-step sign-in for super admin other@x');
    expect((ev[0].payload as GuardEvent).admin_id).toBe('me');
  });

  it('resets with the right password, for that account only', async () => {
    const fake = world({ role: 'super_admin' });
    const res = await run(req({ body: { account_password: 'Right-Pass-1' } }));
    expect(res.status).toBe(200);
    const del = fake.calls.find((c) => c.table === 'admin_two_factor' && c.op === 'delete')!;
    expect(hasFilter(del, 'eq', 'admin_id', 'other')).toBe(true);
    expect(guardEvents(fake)).toHaveLength(0);
  });

  it('needs no password for an account that is not a super admin', async () => {
    const fake = world({ role: 'manager' });
    const res = await run(req({}));
    expect(res.status).toBe(200);
    expect(reset(fake)).toBe(true);
  });

  it('404s an account that does not exist, without deleting anything', async () => {
    const fake = world(null);
    const res = await run(req({}));
    expect(res.status).toBe(404);
    expect(reset(fake)).toBe(false);
  });

  it('is still refused to anyone below super admin, before any lookup', async () => {
    const fake = world({ role: 'manager' });
    const res = await run(req({ adminRole: 'admin' }));
    expect(res.status).toBe(403);
    expect(fake.calls).toHaveLength(0);
  });
});
