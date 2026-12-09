/**
 * Fixes from the 9 Dec push review (docs/bug-register-2026-12.md):
 *   B30 a store approval through the backend tells every admin;
 *   B31 field partners see no store business figures and cannot move a store's pincode;
 *   B32 a super admin can be suspended without their password, and real changes still need it;
 *   B35 the panel's sign-in refuses field partners before making a session;
 *   B37 suspending an admin, or resetting their password, ends their sessions.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Request } from 'express';
import bcrypt from 'bcryptjs';
import { supabaseAdmin } from '../config/database.js';
import { notificationService } from '../services/notification.service.js';
import { AdminController } from './admin.controller.js';
import { setStoreApproval } from './adminStores.controller.js';
import { getStoreDetail } from './adminEntityDetail.controller.js';
import { adminSetStorePincode } from './loosePrices.controller.js';
import { installFakeSupabase, hasFilter, mockRes, type Result } from '../test/fakeSupabase.js';

const ok = (data: unknown): Result => ({ data, error: null });
const flush = () => new Promise((r) => setTimeout(r, 0));
afterEach(() => vi.restoreAllMocks());
const req = (over: object) =>
  ({ params: {}, body: {}, query: {}, headers: {}, adminId: 'me', adminRole: 'super_admin', ...over }) as unknown as Request;

const STORE = '11111111-1111-4111-8111-111111111111';

describe('B30: approving a store through the backend tells every admin', () => {
  const world = () =>
    installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'stores' && c.op === 'select') return ok({ id: STORE, name: 'Fresh Mart', is_approved: false });
      if (c.table === 'store_verification_documents') {
        return ok(['aadhaar_front', 'aadhaar_back', 'pan_front', 'pan_back'].map((doc_type) => ({ doc_type, status: 'approved' })));
      }
      if (c.table === 'stores' && c.op === 'update') return ok([{ id: STORE }]);
      return ok(null);
    });

  it('a field partner approving posts to the admin bell, naming the store', async () => {
    world();
    const notify = vi.spyOn(notificationService, 'notifyAdminsOfReviewAction').mockResolvedValue(undefined);
    vi.spyOn(notificationService, 'notifyStoreApproved').mockResolvedValue(undefined);
    const res = mockRes();
    await setStoreApproval(req({ adminId: 'fp1', adminRole: 'field_partner', params: { id: STORE }, body: { approved: true } }), res as any);
    await flush();
    expect(res.statusCode).toBe(200);
    expect(notify).toHaveBeenCalledWith({ actorAdminId: 'fp1', category: 'store', action: 'approved', entityLabel: 'Fresh Mart' });
  });

  it('an admin taking approval back is announced as well', async () => {
    installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'stores' && c.op === 'select') return ok({ id: STORE, name: 'Fresh Mart', is_approved: true });
      if (c.table === 'stores' && c.op === 'update') return ok([{ id: STORE }]);
      return ok(null);
    });
    const notify = vi.spyOn(notificationService, 'notifyAdminsOfReviewAction').mockResolvedValue(undefined);
    const res = mockRes();
    await setStoreApproval(req({ adminRole: 'admin', params: { id: STORE }, body: { approved: false } }), res as any);
    await flush();
    expect(res.statusCode).toBe(200);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ category: 'store', action: 'revoked' }));
  });

  it('nothing is announced when nothing changed', async () => {
    installFakeSupabase(supabaseAdmin, (c) => (c.table === 'stores' ? ok({ id: STORE, name: 'Fresh Mart', is_approved: true }) : ok(null)));
    const notify = vi.spyOn(notificationService, 'notifyAdminsOfReviewAction').mockResolvedValue(undefined);
    const res = mockRes();
    await setStoreApproval(req({ params: { id: STORE }, body: { approved: true } }), res as any);
    await flush();
    expect((res.body as any).changed).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('B31: what a field partner reaches', () => {
  const storeWorld = () =>
    installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'stores') return ok({ id: STORE, name: 'Fresh Mart', owner_id: 'o1', is_active: true, is_approved: true, deleted_at: null });
      if (c.table === 'store_payouts') return ok([{ net_amount: 500, status: 'paid' }]);
      if (c.table === 'store_orders') return ok([]);
      return ok(c.terminal === 'maybeSingle' ? null : []);
    });

  it('the live store page leaves out orders, payouts and price editing for a field partner', async () => {
    const fake = storeWorld();
    const res = mockRes();
    await getStoreDetail(req({ adminRole: 'field_partner', params: { id: STORE } }), res as any);
    const body = res.body as any;
    expect(res.statusCode).toBe(200);
    expect(body.restricted).toBe(true);
    expect(body.payouts).toEqual({ pending: 0, paid: 0 });
    expect(body.recent).toEqual([]);
    expect(body.price_editing).toBeNull();
    expect(body.store.name).toBe('Fresh Mart');
    expect(fake.on('store_orders')).toHaveLength(0);
    expect(fake.on('store_payouts')).toHaveLength(0);
  });

  it('admins still get the full page', async () => {
    const fake = storeWorld();
    const res = mockRes();
    await getStoreDetail(req({ adminRole: 'admin', params: { id: STORE } }), res as any);
    expect((res.body as any).restricted).toBe(false);
    expect((res.body as any).payouts.paid).toBe(500);
    expect(fake.on('store_orders').length).toBeGreaterThan(0);
  });

  const pinWorld = (current: string | null) =>
    installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'stores' && c.op === 'select') return ok({ pincode: current });
      if (c.table === 'stores' && c.op === 'update') return ok({ id: STORE, pincode: (c.payload as any)?.pincode ?? null });
      return ok(null);
    });

  it('a field partner cannot move a store that already has a pincode', async () => {
    const fake = pinWorld('700084');
    const res = mockRes();
    await adminSetStorePincode(req({ adminRole: 'field_partner', params: { storeId: STORE }, body: { pincode: '700094' } }), res as any);
    expect(res.statusCode).toBe(403);
    expect(fake.on('stores', 'update')).toHaveLength(0);
  });

  it('a field partner may fill in a missing pincode, and admins may change one', async () => {
    let fake = pinWorld(null);
    let res = mockRes();
    await adminSetStorePincode(req({ adminRole: 'field_partner', params: { storeId: STORE }, body: { pincode: '700094' } }), res as any);
    expect(res.statusCode).toBe(200);
    expect(fake.on('stores', 'update')).toHaveLength(1);

    fake = pinWorld('700084');
    res = mockRes();
    await adminSetStorePincode(req({ adminRole: 'admin', params: { storeId: STORE }, body: { pincode: '700094' } }), res as any);
    expect(res.statusCode).toBe(200);
    expect(fake.on('stores', 'select')).toHaveLength(0);
  });
});

describe('B32 + B37: changing another admin', () => {
  const ctrl = new AdminController();
  const hash = bcrypt.hashSync('Right-Pass-1', 4);
  const world = (target: { role: string; email: string }) =>
    installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'admins' && c.op === 'select') {
        if (hasFilter(c, 'eq', 'id', 'me')) return ok({ role: 'super_admin' });
        return ok({ ...target, password_hash: hash });
      }
      if (c.table === 'admins' && c.op === 'update') return ok({ id: 'other', ...target, ...(c.payload as object) });
      return ok(null);
    });
  const endedSessions = (fake: ReturnType<typeof world>) =>
    fake.on('admin_sessions', 'update').filter((c) => hasFilter(c, 'eq', 'admin_id', 'other') && 'logged_out_at' in (c.payload as object));

  it('suspends another super admin without their password and ends their sessions', async () => {
    const fake = world({ role: 'super_admin', email: 'boss@x' });
    const res = mockRes();
    // The panel sends the current role and email back with every save.
    await ctrl.updateAdmin(req({ params: { id: 'other' }, body: { email: 'boss@x', full_name: 'Boss', role: 'super_admin', status: 'suspended' } }), res as any);
    expect(res.statusCode).toBe(200);
    expect(fake.on('admins', 'update')[0]?.payload).toMatchObject({ status: 'suspended' });
    expect(endedSessions(fake)).toHaveLength(1);
  });

  it('still needs the password for a real role, email or password change', async () => {
    for (const body of [{ role: 'viewer' }, { email: 'new@x' }, { password: 'New-Strong-Pass-9!' }]) {
      const fake = world({ role: 'super_admin', email: 'boss@x' });
      const res = mockRes();
      await ctrl.updateAdmin(req({ params: { id: 'other' }, body }), res as any);
      expect(res.statusCode, JSON.stringify(body)).toBe(403);
      expect((res.body as any).account_password_required).toBe(true);
      expect(fake.on('admins', 'update')).toHaveLength(0);
    }
  });

  it('an unchanged role and email (only the name edited) needs no password', async () => {
    const fake = world({ role: 'super_admin', email: 'boss@x' });
    const res = mockRes();
    await ctrl.updateAdmin(req({ params: { id: 'other' }, body: { email: 'Boss@X ', full_name: 'New Name', role: 'super_admin', status: 'active' } }), res as any);
    expect(res.statusCode).toBe(200);
    expect(endedSessions(fake)).toHaveLength(0);
  });

  it('resetting another admin\'s password ends the sessions they had', async () => {
    const fake = world({ role: 'manager', email: 'm@x' });
    const res = mockRes();
    await ctrl.updateAdmin(req({ params: { id: 'other' }, body: { password: 'New-Strong-Pass-9!' } }), res as any);
    expect(res.statusCode).toBe(200);
    expect(endedSessions(fake)).toHaveLength(1);
  });
});

describe('B35: the panel cannot sign a field partner in', () => {
  const ctrl = new AdminController();
  const hash = bcrypt.hashSync('Right-Pass-1', 4);
  const world = (role: string) =>
    installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'rpc:is_account_locked') return ok(false);
      if (c.table === 'admins' && c.op === 'select') return ok({ id: 'fp1', email: 'fp@x', role, status: 'active', password_hash: hash });
      return ok(null);
    });

  it('refuses before any session exists, so KeepCheck keeps working', async () => {
    const fake = world('field_partner');
    const res = mockRes();
    await ctrl.login(req({ adminId: undefined, body: { email: 'fp@x', password: 'Right-Pass-1', client: 'panel' } }), res as any);
    expect(res.statusCode).toBe(403);
    expect((res.body as any).code).toBe('field_partner_panel');
    expect(fake.on('admin_sessions', 'insert')).toHaveLength(0);
  });

  it('KeepCheck (no client field) still signs a field partner in', async () => {
    const fake = world('field_partner');
    const res = mockRes();
    await ctrl.login(req({ adminId: undefined, body: { email: 'fp@x', password: 'Right-Pass-1' } }), res as any);
    expect(res.statusCode).toBe(200);
    expect(fake.on('admin_sessions', 'insert')).toHaveLength(1);
  });

  it('other roles still sign in to the panel', async () => {
    const fake = world('admin');
    const res = mockRes();
    await ctrl.login(req({ adminId: undefined, body: { email: 'fp@x', password: 'Right-Pass-1', client: 'panel' } }), res as any);
    expect(res.statusCode).toBe(200);
    expect(fake.on('admin_sessions', 'insert')).toHaveLength(1);
  });
});
