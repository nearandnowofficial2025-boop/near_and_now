/**
 * Shops changing the price of their own custom items: input checks, the
 * refusals from set_custom_product_price, the item list and the admin switch.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Request } from 'express';
import { supabaseAdmin } from '../config/database.js';
import {
  checkPrices, lockedReason, getShopCustomProducts, setShopCustomProductPrice, adminSetCustomPriceEditing, customPriceSummary,
} from './customPrices.controller.js';
import { installFakeSupabase, mockRes, type Result } from '../test/fakeSupabase.js';

const ok = (data: unknown): Result => ({ data, error: null });
const fail = (message: string, code = 'P0001'): Result => ({ data: null, error: { message, code } as any });
afterEach(() => vi.restoreAllMocks());

const STORE = '00000000-0000-0000-0000-000000000001';
const ITEM = '00000000-0000-0000-0000-000000000011';
const shopReq = (params: object, body: object = {}) =>
  ({ params, body, query: {}, shopkeeperId: 'u1', shopkeeperStoreId: STORE, shopkeeperApprovedStoreIds: [STORE] }) as unknown as Request;

describe('checkPrices', () => {
  it('rounds to paise and accepts selling up to the MRP', () => {
    expect(checkPrices('120', 110.004)).toEqual({ base: 120, selling: 110 });
    expect(checkPrices(50, 50)).toEqual({ base: 50, selling: 50 });
  });
  it('refuses a missing, zero, above-MRP or too-large price', () => {
    for (const [b, s] of [[undefined, 10], [10, ''], [10, 0], [10, 11], ['abc', 5], [100001, 10], [null, 10]] as const) {
      expect(() => checkPrices(b, s)).toThrow();
    }
  });
});

describe('lockedReason', () => {
  it('opens only an active, packed item no other shop sells', () => {
    expect(lockedReason({ is_active: true, is_loose: false, fees_waived: false }, false)).toBeNull();
    expect(lockedReason({ is_active: true, is_loose: true }, false)).toMatch(/loose/i);
    expect(lockedReason({ is_active: true }, true)).toMatch(/other shops/i);
    expect(lockedReason({ is_active: false }, false)).toMatch(/switched off/i);
    expect(lockedReason({ is_active: true, fees_waived: true }, false)).not.toBeNull();
  });
});

describe('setShopCustomProductPrice', () => {
  it('sends the rounded prices for the shop in the session and returns what was saved', async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c) =>
      c.table === 'rpc:set_custom_product_price' ? ok([{ out_base_price: 120, out_discounted_price: 99.5, out_changed: true }]) : ok(null));
    const res = mockRes();
    await setShopCustomProductPrice(shopReq({ masterProductId: ITEM }, { base_price: 120, discounted_price: '99.499' }), res as any);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({ success: true, base_price: 120, discounted_price: 99.5, changed: true });
    const call: any = fake.calls.find((c) => c.table === 'rpc:set_custom_product_price');
    expect(JSON.stringify(call)).toContain(STORE);
    expect(JSON.stringify(call)).toContain('99.5');
  });

  it('never reaches the database with a bad price or for a store that is not theirs', async () => {
    const fake = installFakeSupabase(supabaseAdmin, () => ok(null));
    const bad = mockRes();
    await setShopCustomProductPrice(shopReq({ masterProductId: ITEM }, { base_price: 50, discounted_price: 60 }), bad as any);
    expect(bad.statusCode).toBe(400);
    const other = mockRes();
    await setShopCustomProductPrice(shopReq({ masterProductId: ITEM }, { base_price: 50, discounted_price: 40, store_id: '00000000-0000-0000-0000-000000000099' }), other as any);
    expect(other.statusCode).toBe(404);
    expect(fake.calls.length).toBe(0);
  });

  it.each([
    ['PRICE_EDIT_NOT_ALLOWED', 403], ['NOT_CUSTOM_ITEM', 403], ['SHARED_ITEM', 409], ['PRICE_LOCKED', 409], ['ITEM_NOT_FOUND', 404], ['INVALID_PRICE', 400],
  ])('turns %s into %i with its code', async (code, status) => {
    installFakeSupabase(supabaseAdmin, () => fail(code));
    const res = mockRes();
    await setShopCustomProductPrice(shopReq({ masterProductId: ITEM }, { base_price: 50, discounted_price: 40 }), res as any);
    expect(res.statusCode).toBe(status);
    expect((res.body as any).code).toBe(code);
  });

  it('answers "not turned on" when the database function is not there yet', async () => {
    installFakeSupabase(supabaseAdmin, () => fail('Could not find the function public.set_custom_product_price', 'PGRST202'));
    const res = mockRes();
    await setShopCustomProductPrice(shopReq({ masterProductId: ITEM }, { base_price: 50, discounted_price: 40 }), res as any);
    expect(res.statusCode).toBe(403);
  });
});

describe('getShopCustomProducts', () => {
  const master = (over: object = {}) => ({ name: 'Pickle', unit: 'jar', base_price: 100, discounted_price: 90, is_loose: false, is_active: true, fees_waived: false, ...over });
  const rows = [
    { id: 'p1', master_product_id: 'm1', is_active: true, master_products: master() },
    { id: 'p2', master_product_id: 'm2', is_active: true, master_products: master({ name: 'Dal', is_loose: true }) },
    { id: 'p3', master_product_id: 'm3', is_active: false, master_products: master({ name: 'Shared' }) },
  ];
  const responder = (flag: boolean | 'missing') => (c: any): Result => {
    if (c.table === 'stores') return flag === 'missing' ? fail('column stores.can_edit_custom_prices does not exist', '42703') : ok({ can_edit_custom_prices: flag });
    if (c.table === 'product_submissions') return ok([{ master_product_id: 'm1' }, { master_product_id: 'm2' }, { master_product_id: 'm3' }]);
    if (c.table === 'products') return c.filters.some((f: any) => JSON.stringify(f).includes('neq')) ? ok([{ master_product_id: 'm3' }]) : ok(rows);
    return ok(null);
  };

  it('marks only the open items editable when the switch is on', async () => {
    installFakeSupabase(supabaseAdmin, responder(true));
    const res = mockRes();
    await getShopCustomProducts(shopReq({}), res as any);
    expect((res.body as any).can_edit_prices).toBe(true);
    const by = Object.fromEntries((res.body as any).items.map((i: any) => [i.name, i]));
    expect(by.Pickle.editable).toBe(true);
    expect(by.Dal.editable).toBe(false);
    expect(by.Shared.editable).toBe(false);
    expect(by.Shared.locked_reason).toMatch(/other shops/i);
  });

  it.each([[false], ['missing' as const]])('marks nothing editable when the switch is %s', async (flag) => {
    installFakeSupabase(supabaseAdmin, responder(flag));
    const res = mockRes();
    await getShopCustomProducts(shopReq({}), res as any);
    expect(res.statusCode).toBe(200);
    expect((res.body as any).can_edit_prices).toBe(false);
    expect((res.body as any).items.every((i: any) => i.editable === false)).toBe(true);
  });

  it('gives the admin summary an empty change list before the migration', async () => {
    installFakeSupabase(supabaseAdmin, (c) => (c.table === 'custom_price_changes' ? fail('relation does not exist', '42P01') : responder('missing')(c)));
    const summary = await customPriceSummary(STORE);
    expect(summary).toMatchObject({ enabled: false, custom_items: 3, open_items: 1, recent_changes: [] });
  });
});

describe('adminSetCustomPriceEditing', () => {
  const adminReq = (body: object) => ({ params: { storeId: STORE }, body, adminId: 'admin1' }) as unknown as Request;

  it('sets the switch and writes the audit log', async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c) => (c.table === 'stores' ? ok([{ id: STORE, name: 'Shop A' }]) : ok(null)));
    const res = mockRes();
    await adminSetCustomPriceEditing(adminReq({ enabled: true }), res as any);
    expect(res.body).toEqual({ success: true, enabled: true });
    expect(fake.calls.some((c) => c.table === 'stores' && c.op === 'update')).toBe(true);
    expect(fake.calls.some((c) => c.table === 'audit_logs' && c.op === 'insert')).toBe(true);
  });

  it('refuses anything but true or false, and a store that does not exist', async () => {
    const fake = installFakeSupabase(supabaseAdmin, () => ok([]));
    const bad = mockRes();
    await adminSetCustomPriceEditing(adminReq({ enabled: 'yes' }), bad as any);
    expect(bad.statusCode).toBe(400);
    expect(fake.calls.length).toBe(0);
    const gone = mockRes();
    await adminSetCustomPriceEditing(adminReq({ enabled: false }), gone as any);
    expect(gone.statusCode).toBe(404);
  });
});
