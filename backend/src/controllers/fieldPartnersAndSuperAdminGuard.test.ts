/**
 * Field partners (role, live location) and the rule that one super admin
 * cannot delete or change another without that account's password.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Request } from 'express';
import bcrypt from 'bcryptjs';
import { supabaseAdmin } from '../config/database.js';
import { hasPermission, ROLE_PERMISSIONS } from '../utils/adminPermissions.js';
import { AdminController } from './admin.controller.js';
import { coordinate, fixTime, getFieldLocations, reportFieldLocation, stopFieldLocation } from './fieldPartners.controller.js';
import { getStoreStatus, setStoreApproval } from './adminStores.controller.js';
import { requireAnyPermission, requirePermission } from '../middleware/adminAuth.middleware.js';
import { installFakeSupabase, mockRes, type Result } from '../test/fakeSupabase.js';

const ok = (data: unknown): Result => ({ data, error: null });
afterEach(() => vi.restoreAllMocks());
const req = (over: object) => ({ params: {}, body: {}, query: {}, headers: {}, adminId: 'me', adminRole: 'super_admin', ...over }) as unknown as Request;

describe('field_partner permissions', () => {
  it('may onboard stores and report location, and nothing else', () => {
    for (const p of ['store_entry.edit', 'field_location.report', 'store_verification.view', 'store_verification.edit', 'store_billing.edit']) {
      expect(hasPermission('field_partner', p), p).toBe(true);
    }
    const own = ['store_entry', 'field_location', 'store_verification', 'store_billing'];
    const everyOther = new Set(Object.values(ROLE_PERMISSIONS).flat().filter((p) => p !== '*' && !own.some((o) => p.startsWith(`${o}.`))));
    expect(everyOther.size).toBeGreaterThan(10);
    for (const p of everyOther) {
      for (const concrete of [p.replace('.*', '.edit'), p.replace('.*', '.view')]) {
        expect(hasPermission('field_partner', concrete), concrete).toBe(false);
      }
    }
    expect(hasPermission('field_partner', 'profile_change_requests.edit')).toBe(false);
    expect(hasPermission('field_partner', 'contingency.arm')).toBe(false);
  });

  it('no other role below super admin reports location', () => {
    for (const role of ['admin', 'manager', 'viewer']) expect(hasPermission(role, 'field_location.report')).toBe(false);
  });
});

describe('deleting an admin', () => {
  const ctrl = new AdminController();
  const hash = bcrypt.hashSync('Right-Pass-1', 4);
  const world = (targetRole: string) => installFakeSupabase(supabaseAdmin, (c) => {
    if (c.table === 'admins' && c.op === 'select') {
      // The caller's role is read first, then the target.
      return ok(JSON.stringify(c).includes('password_hash') ? { email: 'other@x', role: targetRole, password_hash: hash } : { role: 'super_admin' });
    }
    return ok(null);
  });
  const deleted = (fake: { calls: { table: string; op: string }[] }) => fake.calls.some((c) => c.table === 'admins' && c.op === 'delete');

  it('refuses another super admin without that account\'s password', async () => {
    const fake = world('super_admin');
    const res = mockRes();
    await ctrl.deleteAdmin(req({ params: { id: 'other' } }), res as any);
    expect(res.statusCode).toBe(403);
    expect((res.body as any).account_password_required).toBe(true);
    expect(deleted(fake)).toBe(false);
  });

  it('refuses a wrong password and logs it', async () => {
    const fake = world('super_admin');
    const res = mockRes();
    await ctrl.deleteAdmin(req({ params: { id: 'other' }, body: { account_password: 'guess' } }), res as any);
    expect(res.statusCode).toBe(403);
    expect(deleted(fake)).toBe(false);
    expect(fake.calls.some((c) => c.table === 'security_events' && c.op === 'insert')).toBe(true);
  });

  it('deletes with the right password', async () => {
    const fake = world('super_admin');
    const res = mockRes();
    await ctrl.deleteAdmin(req({ params: { id: 'other' }, body: { account_password: 'Right-Pass-1' } }), res as any);
    expect(res.statusCode).toBe(200);
    expect(deleted(fake)).toBe(true);
  });

  it('needs no password for an account that is not a super admin', async () => {
    const fake = world('field_partner');
    const res = mockRes();
    await ctrl.deleteAdmin(req({ params: { id: 'other' } }), res as any);
    expect(res.statusCode).toBe(200);
    expect(deleted(fake)).toBe(true);
  });

  it('cannot demote another super admin without the password either', async () => {
    const fake = world('super_admin');
    const res = mockRes();
    await ctrl.updateAdmin(req({ params: { id: 'other' }, body: { role: 'viewer' } }), res as any);
    expect(res.statusCode).toBe(403);
    expect(fake.calls.some((c) => c.table === 'admins' && c.op === 'update')).toBe(false);
  });

  it('refuses a role that does not exist', async () => {
    world('admin');
    const res = mockRes();
    await ctrl.updateAdmin(req({ params: { id: 'other' }, body: { role: 'owner' } }), res as any);
    expect(res.statusCode).toBe(400);
  });
});

describe('live location', () => {
  it('reads coordinates strictly', () => {
    expect(coordinate('22.5', -90, 90)).toBe(22.5);
    expect(coordinate(91, -90, 90)).toBeNull();
    expect(coordinate('', -90, 90)).toBeNull();
    expect(coordinate(true, -90, 90)).toBeNull();
    expect(coordinate('abc', -180, 180)).toBeNull();
  });

  it('keeps a sane phone time and replaces a wrong one', () => {
    const now = new Date('2026-12-08T10:00:00Z');
    expect(fixTime('2026-12-08T09:59:30Z', now)).toBe('2026-12-08T09:59:30.000Z');
    expect(fixTime('2026-12-09T10:00:00Z', now)).toBe(now.toISOString());
    expect(fixTime('2026-12-01T10:00:00Z', now)).toBe(now.toISOString());
    expect(fixTime(undefined, now)).toBe(now.toISOString());
  });

  it('saves one row per field partner', async () => {
    const fake = installFakeSupabase(supabaseAdmin, () => ok(null));
    const res = mockRes();
    await reportFieldLocation(req({ adminId: 'fp1', adminRole: 'field_partner', body: { latitude: 22.5, longitude: 88.3, accuracy: 12 } }), res as any);
    expect(res.statusCode).toBe(200);
    const call = fake.calls.find((c) => c.table === 'admin_live_locations');
    expect(call?.op).toBe('upsert');
  });

  it('refuses a report without coordinates', async () => {
    installFakeSupabase(supabaseAdmin, () => ok(null));
    const res = mockRes();
    await reportFieldLocation(req({ adminId: 'fp1', body: { latitude: 'x' } }), res as any);
    expect(res.statusCode).toBe(400);
  });

  it('shows the map to super admins only', async () => {
    installFakeSupabase(supabaseAdmin, () => ok([]));
    const res = mockRes();
    await getFieldLocations(req({ adminRole: 'admin' }), res as any);
    expect(res.statusCode).toBe(403);
  });

  it('marks a partner live only inside the window', async () => {
    const recent = new Date(Date.now() - 60_000).toISOString();
    const old = new Date(Date.now() - 20 * 60_000).toISOString();
    installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'admins') return ok([
        { id: 'a', full_name: 'Asha', email: 'a@x', status: 'active', last_login_at: null },
        { id: 'b', full_name: 'Bimal', email: 'b@x', status: 'active', last_login_at: null },
        { id: 'c', full_name: 'Chitra', email: 'c@x', status: 'active', last_login_at: null },
      ]);
      return ok([
        { admin_id: 'a', latitude: '22.5', longitude: '88.3', accuracy_m: '10', recorded_at: recent, received_at: recent },
        { admin_id: 'b', latitude: '22.6', longitude: '88.4', accuracy_m: null, recorded_at: old, received_at: old },
      ]);
    });
    const res = mockRes();
    await getFieldLocations(req({}), res as any);
    const partners = (res.body as any).partners;
    expect(partners.map((p: any) => p.live)).toEqual([true, false, false]);
    expect(partners[0].latitude).toBe(22.5);
    expect(partners[2].latitude).toBeNull();
  });
});

describe('a field partner needs a live location for everything but reporting it', () => {
  const run = async (permissions: string[], role: string, location: Result) => {
    const fake = installFakeSupabase(supabaseAdmin, (c) => (c.table === 'admin_live_locations' ? location : ok(null)));
    const res = mockRes();
    let reached = false;
    const guard = permissions.length === 1 ? requirePermission(permissions[0]) : requireAnyPermission(...permissions);
    await guard(req({ adminId: 'fp1', adminRole: role }), res as any, () => { reached = true; });
    return { res, reached, locationReads: fake.on('admin_live_locations').length };
  };
  const at = (minutesAgo: number) => ok({ received_at: new Date(Date.now() - minutesAgo * 60_000).toISOString() });

  it('lets them through with a fresh location', async () => {
    expect((await run(['store_verification.edit'], 'field_partner', at(2))).reached).toBe(true);
  });

  it('refuses with no location or a stale one, and says why', async () => {
    for (const location of [ok(null), at(16)]) {
      const r = await run(['store_verification.edit'], 'field_partner', location);
      expect(r.reached).toBe(false);
      expect(r.res.statusCode).toBe(403);
      expect((r.res.body as any).code).toBe('location_required');
    }
  });

  it('lets them report a location without having one', async () => {
    const r = await run(['field_location.report'], 'field_partner', ok(null));
    expect(r.reached).toBe(true);
    expect(r.locationReads).toBe(0);
  });

  it('still refuses what the role does not have, before looking at the location', async () => {
    const r = await run(['orders.view'], 'field_partner', at(1));
    expect(r.reached).toBe(false);
    expect(r.res.body).toEqual({ error: 'Missing permission: orders.view' });
    expect(r.locationReads).toBe(0);
  });

  it('saves payout details through the second permission of the billing route', async () => {
    expect((await run(['profile_change_requests.edit', 'store_billing.edit'], 'field_partner', at(1))).reached).toBe(true);
    expect((await run(['profile_change_requests.edit', 'store_billing.edit'], 'viewer', at(1))).res.body).toEqual({ error: 'Missing permission: profile_change_requests.edit' });
  });

  it('never asks other roles for a location', async () => {
    const r = await run(['store_verification.edit'], 'admin', ok(null));
    expect(r.reached).toBe(true);
    expect(r.locationReads).toBe(0);
  });
});

describe('approving a store through the backend', () => {
  const REQUIRED = ['aadhaar_front', 'aadhaar_back', 'pan_front', 'pan_back'];
  const world = (store: object | null, approvedDocs: string[]) => installFakeSupabase(supabaseAdmin, (c) => {
    if (c.table === 'stores' && c.op === 'select') return ok(store);
    if (c.table === 'stores' && c.op === 'update') return ok([{ id: 's1' }]);
    if (c.table === 'store_verification_documents') return ok(REQUIRED.map((d) => ({ doc_type: d, status: approvedDocs.includes(d) ? 'approved' : 'pending' })));
    return ok(null);
  });
  const updates = (fake: { calls: { table: string; op: string; payload?: unknown }[] }) => fake.calls.filter((c) => c.table === 'stores' && c.op === 'update');
  const fp = (body: object) => req({ params: { id: 's1' }, body, adminId: 'fp1', adminRole: 'field_partner' });

  it('a field partner approves a store whose Aadhaar and PAN are approved', async () => {
    const fake = world({ id: 's1', is_approved: false }, REQUIRED);
    const res = mockRes();
    await setStoreApproval(fp({ approved: true }), res as any);
    expect(res.statusCode).toBe(200);
    expect(updates(fake)).toHaveLength(1);
    expect(updates(fake)[0].payload).toMatchObject({ is_approved: true, approved_by: 'fp1' });
    expect(fake.calls.some((c) => c.table === 'audit_logs' && c.op === 'insert')).toBe(true);
  });

  it('refuses while a required document is not approved', async () => {
    const fake = world({ id: 's1', is_approved: false }, ['aadhaar_front', 'aadhaar_back', 'pan_front']);
    const res = mockRes();
    await setStoreApproval(fp({ approved: true }), res as any);
    expect(res.statusCode).toBe(409);
    expect((res.body as any).missing).toEqual(['pan_back']);
    expect(updates(fake)).toHaveLength(0);
  });

  it('a field partner cannot take an approval back; an admin can', async () => {
    let fake = world({ id: 's1', is_approved: true }, REQUIRED);
    let res = mockRes();
    await setStoreApproval(fp({ approved: false }), res as any);
    expect(res.statusCode).toBe(403);
    expect(updates(fake)).toHaveLength(0);

    fake = world({ id: 's1', is_approved: true }, REQUIRED);
    res = mockRes();
    await setStoreApproval(req({ params: { id: 's1' }, body: { approved: false }, adminRole: 'admin' }), res as any);
    expect(res.statusCode).toBe(200);
    expect(updates(fake)[0].payload).toEqual({ is_approved: false, approved_at: null, approved_by: null });
  });

  it('does nothing when the store is already in that state, and 404s a missing or deleted store', async () => {
    let fake = world({ id: 's1', is_approved: true }, []);
    let res = mockRes();
    await setStoreApproval(fp({ approved: true }), res as any);
    expect(res.body).toMatchObject({ success: true, changed: false });
    expect(updates(fake)).toHaveLength(0);

    fake = world(null, REQUIRED);
    res = mockRes();
    await setStoreApproval(fp({ approved: true }), res as any);
    expect(res.statusCode).toBe(404);
    res = mockRes();
    await getStoreStatus(fp({}), res as any);
    expect(res.statusCode).toBe(404);
  });

  it('rejects a body without a boolean', async () => {
    world({ id: 's1', is_approved: false }, REQUIRED);
    const res = mockRes();
    await setStoreApproval(fp({ approved: 'yes' }), res as any);
    expect(res.statusCode).toBe(400);
  });
});

describe('a field partner stops being live when sharing stops', () => {
  const PARTNER = [{ id: 'a', full_name: 'Asha', email: 'a@x', status: 'active', last_login_at: null }];
  const liveOf = async (row: object) => {
    installFakeSupabase(supabaseAdmin, (c) => (c.table === 'admins' ? ok(PARTNER) : ok([{ admin_id: 'a', latitude: '22.5', longitude: '88.3', accuracy_m: null, ...row }])));
    const res = mockRes();
    await getFieldLocations(req({}), res as any);
    return (res.body as any).partners[0];
  };
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

  it('phone offline or app killed: not live once three minutes pass without a position', async () => {
    expect((await liveOf({ recorded_at: ago(2), received_at: ago(2) })).live).toBe(true);
    expect((await liveOf({ recorded_at: ago(4), received_at: ago(4) })).live).toBe(false);
  });

  it('signed out or location switched off: not live at once, last position kept', async () => {
    const p = await liveOf({ recorded_at: ago(0.5), received_at: ago(0.5), stopped_at: ago(0.1) });
    expect(p.live).toBe(false);
    expect(p.latitude).toBe(22.5);
    expect(p.stopped_at).not.toBeNull();
  });

  it('the stop route and signing out mark the location stopped', async () => {
    let fake = installFakeSupabase(supabaseAdmin, () => ok(null));
    let res = mockRes();
    await stopFieldLocation(req({ adminId: 'fp1', adminRole: 'field_partner' }), res as any);
    expect(res.statusCode).toBe(200);
    const stop = fake.calls.find((c) => c.table === 'admin_live_locations' && c.op === 'update');
    expect((stop?.payload as any).stopped_at).toBeTruthy();

    fake = installFakeSupabase(supabaseAdmin, () => ok(null));
    res = mockRes();
    await new AdminController().logout(req({ adminId: 'fp1', adminRole: 'field_partner', headers: { 'x-admin-token': 't' } }), res as any);
    expect(fake.calls.some((c) => c.table === 'admin_live_locations' && c.op === 'update')).toBe(true);

    fake = installFakeSupabase(supabaseAdmin, () => ok(null));
    await new AdminController().logout(req({ adminRole: 'admin', headers: { 'x-admin-token': 't' } }), mockRes() as any);
    expect(fake.on('admin_live_locations')).toHaveLength(0);
  });

  it('a new position clears the stop, and still saves before the stopped_at column exists', async () => {
    let fake = installFakeSupabase(supabaseAdmin, () => ok(null));
    await reportFieldLocation(req({ adminId: 'fp1', body: { latitude: 22.5, longitude: 88.3 } }), mockRes() as any);
    expect((fake.on('admin_live_locations')[0].payload as any).stopped_at).toBeNull();

    let n = 0;
    fake = installFakeSupabase(supabaseAdmin, () => (n++ === 0 ? { data: null, error: { code: 'PGRST204', message: "Could not find the 'stopped_at' column" } } : ok(null)));
    const res = mockRes();
    await reportFieldLocation(req({ adminId: 'fp1', body: { latitude: 22.5, longitude: 88.3 } }), res as any);
    expect(res.statusCode).toBe(200);
    expect(fake.on('admin_live_locations')).toHaveLength(2);
    expect('stopped_at' in (fake.on('admin_live_locations')[1].payload as object)).toBe(false);
  });

  it('a stopped location does not count as fresh for their work', async () => {
    installFakeSupabase(supabaseAdmin, (c) => (c.table === 'admin_live_locations' ? ok({ received_at: ago(1), stopped_at: ago(0.5) }) : ok(null)));
    const res = mockRes();
    let reached = false;
    await requirePermission('store_verification.edit')(req({ adminId: 'fp1', adminRole: 'field_partner' }), res as any, () => { reached = true; });
    expect(reached).toBe(false);
    expect((res.body as any).code).toBe('location_required');
  });
});
