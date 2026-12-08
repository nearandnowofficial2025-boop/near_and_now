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
import { coordinate, fixTime, getFieldLocations, reportFieldLocation } from './fieldPartners.controller.js';
import { installFakeSupabase, mockRes, type Result } from '../test/fakeSupabase.js';

const ok = (data: unknown): Result => ({ data, error: null });
afterEach(() => vi.restoreAllMocks());
const req = (over: object) => ({ params: {}, body: {}, query: {}, headers: {}, adminId: 'me', adminRole: 'super_admin', ...over }) as unknown as Request;

describe('field_partner permissions', () => {
  it('may enter store details and report location, and nothing else', () => {
    expect(hasPermission('field_partner', 'store_entry.edit')).toBe(true);
    expect(hasPermission('field_partner', 'field_location.report')).toBe(true);
    const everyOther = new Set(Object.values(ROLE_PERMISSIONS).flat().filter((p) => p !== '*' && !p.startsWith('store_entry') && !p.startsWith('field_location')));
    for (const p of everyOther) {
      const concrete = p.replace('.*', '.edit');
      expect(hasPermission('field_partner', concrete), concrete).toBe(false);
    }
    expect(hasPermission('field_partner', 'store_verification.edit')).toBe(false);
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
