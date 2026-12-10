/**
 * Push notifications review (2026-12-10):
 *  B44 saving a phone's push token takes it off every other account of the
 *      same app, so a phone stops receiving the previous account's alerts;
 *  B45 notices that are not orders go out on the phone's standard channel,
 *      not the order-alert channel (order chime, full importance).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Request, Response } from 'express';
import { supabaseAdmin } from '../config/database.js';
import { notificationService, releasePushTokenElsewhere } from './notification.service.js';
import { databaseService } from './database.service.js';
import { DeliveryPartnerController } from '../controllers/deliveryPartner.controller.js';
import { registerPushToken } from '../controllers/storeOwner.controller.js';
import { installFakeSupabase, hasFilter, mockRes, type Call, type Result } from '../test/fakeSupabase.js';

const ok = (data: unknown): Result => ({ data, error: null });
const TOKEN = 'ExponentPushToken[abc123]';
type Fake = ReturnType<typeof installFakeSupabase>;
/** The update that takes the token off other accounts. */
const releases = (fake: Fake, table: string) =>
  fake.on(table, 'update').filter((c: Call) => (c.payload as { expo_push_token?: unknown }).expo_push_token === null && hasFilter(c, 'eq', 'expo_push_token', TOKEN));

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('B44: a phone belongs to the account that signed in on it last', () => {
  it('customer: the token is saved and taken off every other customer', async () => {
    const fake = installFakeSupabase(supabaseAdmin, () => ok(null));
    await databaseService.updateCustomerPushToken('c2', TOKEN);
    const saves = fake.on('app_users', 'update');
    expect(saves[0].payload).toEqual({ expo_push_token: TOKEN });
    expect(hasFilter(saves[0], 'eq', 'id', 'c2')).toBe(true);
    const rel = releases(fake, 'app_users');
    expect(rel).toHaveLength(1);
    expect(hasFilter(rel[0], 'neq', 'id', 'c2')).toBe(true);
  });

  it('customer: signing out (token null) clears only their own row', async () => {
    const fake = installFakeSupabase(supabaseAdmin, () => ok(null));
    await databaseService.updateCustomerPushToken('c2', null);
    expect(fake.on('app_users', 'update')).toHaveLength(1);
  });

  it('rider: saved, then taken off every other rider', async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c) => (c.table === 'delivery_partners' ? ok([{ user_id: 'r2' }]) : ok(null)));
    const res = mockRes();
    await new DeliveryPartnerController().updatePushToken({ riderId: 'r2', body: { expo_push_token: TOKEN } } as unknown as Request, res as unknown as Response);
    expect(res.statusCode).toBe(200);
    const rel = releases(fake, 'delivery_partners');
    expect(rel).toHaveLength(1);
    expect(hasFilter(rel[0], 'neq', 'user_id', 'r2')).toBe(true);
  });

  it("shopkeeper: saved on all the owner's stores, then taken off other owners' stores", async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'app_users' && c.op === 'select') return ok({ id: 'owner-2', session_token_issued_at: new Date().toISOString() });
      if (c.table === 'stores' && c.op === 'update' && (c.payload as { expo_push_token?: unknown }).expo_push_token === TOKEN) return ok([{ id: 's2' }]);
      return ok(null);
    });
    const res = mockRes();
    await registerPushToken({ headers: { authorization: 'Bearer sess' }, body: { pushToken: TOKEN } } as unknown as Request, res as unknown as Response);
    expect(res.statusCode).toBe(200);
    const rel = releases(fake, 'stores');
    expect(rel).toHaveLength(1);
    expect(hasFilter(rel[0], 'neq', 'owner_id', 'owner-2')).toBe(true);
  });

  it('a failed save releases nothing; a failed release does not fail the save', async () => {
    let fake = installFakeSupabase(supabaseAdmin, (c) => (c.table === 'delivery_partners' ? ok([]) : ok(null)));
    let res = mockRes();
    await new DeliveryPartnerController().updatePushToken({ riderId: 'r2', body: { expo_push_token: TOKEN } } as unknown as Request, res as unknown as Response);
    expect(res.statusCode).toBe(500);
    expect(releases(fake, 'delivery_partners')).toHaveLength(0);

    fake = installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'delivery_partners' && hasFilter(c, 'neq', 'user_id', 'r2')) return { data: null, error: { message: 'boom' } };
      return c.table === 'delivery_partners' ? ok([{ user_id: 'r2' }]) : ok(null);
    });
    res = mockRes();
    await new DeliveryPartnerController().updatePushToken({ riderId: 'r2', body: { expo_push_token: TOKEN } } as unknown as Request, res as unknown as Response);
    expect(res.statusCode).toBe(200);
  });

  it('ignores anything that is not an Expo token', async () => {
    const fake = installFakeSupabase(supabaseAdmin, () => ok(null));
    for (const t of [null, '', 'not-a-token', 42, { $ne: null }]) await releasePushTokenElsewhere('app_users', 'id', 'c2', t);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('B45: notices that are not orders do not ring like an order', () => {
  let sent: Array<Record<string, unknown>>;
  const stubExpo = () => {
    sent = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ data: { status: 'ok' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
  };
  const world = () =>
    installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'stores' && c.op === 'select') return c.terminal === 'maybeSingle' || c.terminal === 'single' ? ok({ name: 'Maa Tara', expo_push_token: TOKEN, owner_id: 'o1' }) : ok([]);
      if (c.table === 'delivery_partners' && c.op === 'select') return ok({ expo_push_token: TOKEN });
      if (c.table === 'app_users' && c.op === 'select') return ok({ notification_preferences: null });
      return ok(null);
    });

  it('store approved, profile change and product reviews, support replies, rider notices: standard channel', async () => {
    world();
    stubExpo();
    await notificationService.notifyStoreApproved('s1');
    await notificationService.notifyProfileChangeReviewed('s1', true);
    await notificationService.notifyProductSubmissionReviewed('s1', false, 'Basmati', 'Blurry photo');
    await notificationService.notifyShopkeeperSupportReply('s1', 'We fixed it');
    await notificationService.notifyRiderApproved('r1');
    await notificationService.notifyRiderDocumentRejected('r1', 'Licence', 'Expired');
    await notificationService.notifyRiderProfileChangeReviewed('r1', true);
    expect(sent.map((m) => m.data && (m.data as { type?: string }).type)).toEqual([
      'store_approved', 'profile_change_reviewed', 'product_submission_reviewed', 'support_reply', 'rider_approved', 'document_rejected', 'profile_change_reviewed',
    ]);
    for (const m of sent) expect(m, String((m.data as { type?: string }).type)).not.toHaveProperty('channelId');
  });

  it('orders still ring: new order, cancellation, rider offer', async () => {
    world();
    stubExpo();
    await notificationService.notifyShopkeeperNewOrder('s1', 'o1', 'NN-1');
    await notificationService.notifyShopkeeperOrderCancelled('s1', 'o1', 'NN-1');
    await notificationService.notifyRiderOrderOffer('r1', ['o1']);
    expect(sent).toHaveLength(3);
    for (const m of sent) expect(m.channelId).toBe('orders_v2');
    expect(sent[0].sound).toBe('order_chime.wav');
  });
});
