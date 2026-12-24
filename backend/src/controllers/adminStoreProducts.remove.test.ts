/**
 * Regression, 25 Dec 2026: deleted products stayed on sale.
 *
 * Removing a product from a store set only deleted_at. Customer app builds up
 * to 13 list products by is_active alone, so 49 removed rows were still
 * offered and checkout failed with "not available from any store near you".
 *
 * The real handlers run against a small in-memory products table, which is
 * then read the way each customer build reads it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Request } from 'express';
import { supabaseAdmin } from '../config/database.js';
import { addStoreProduct, removeStoreProduct, updateStoreProductActive } from './adminStoreProducts.controller.js';
import { updateProductActiveState } from './storeOwner.controller.js';
import { installFakeSupabase, mockRes, type Call } from '../test/fakeSupabase.js';

type Row = { id: string; store_id: string; master_product_id: string; product_name: string; is_active: boolean; deleted_at: string | null };
let rows: Row[];

const matches = (r: Row, c: Call) =>
  c.filters.every(([method, col, value]) => {
    const cell = r[col as keyof Row];
    if (method === 'eq' || method === 'is') return cell === value;
    if (method === 'in') return (value as unknown[]).includes(cell);
    return true;
  });

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const row = (id: string, store_id: string): Row => ({
    id, store_id, master_product_id: `m-${id}`, product_name: id, is_active: true, deleted_at: null,
  });
  rows = [row('rice', 's1'), row('oil', 's1'), row('soap', 's2')];
  installFakeSupabase(supabaseAdmin, (c) => {
    if (c.table === 'app_users') return { data: { id: 'owner1', session_token_issued_at: null }, error: null };
    if (c.table === 'stores') return { data: [{ id: 's1' }], error: null };
    if (c.table !== 'products') return undefined;
    const hit = rows.filter((r) => matches(r, c));
    if (c.op === 'update') hit.forEach((r) => Object.assign(r, c.payload));
    return { data: hit.map((r) => ({ ...r })), error: null };
  });
});
afterEach(() => vi.restoreAllMocks());

/** Customer builds up to 13: is_active only. */
const onSaleOldBuild = () => rows.filter((r) => r.is_active).map((r) => r.id);
/** Customer builds from 14, and checkout. */
const onSaleNewBuild = () => rows.filter((r) => r.is_active && r.deleted_at === null).map((r) => r.id);

type Handler = (req: Request, res: any) => Promise<unknown>;
async function call(handler: Handler, params: object, body: object = {}) {
  const res = mockRes();
  await handler({ params, body, adminId: 'a1', headers: { authorization: 'Bearer tok' } } as unknown as Request, res);
  return res.statusCode;
}

describe('a product removed from a store', () => {
  it('goes off sale in every customer build, and nothing else does', async () => {
    expect(await call(removeStoreProduct, { storeId: 's1', productId: 'rice' })).toBe(200);
    expect(onSaleOldBuild()).toEqual(['oil', 'soap']);
    expect(onSaleNewBuild()).toEqual(['oil', 'soap']);
  });

  it("cannot be removed through another store's page", async () => {
    expect(await call(removeStoreProduct, { storeId: 's1', productId: 'soap' })).toBe(404);
    expect(onSaleOldBuild()).toEqual(['rice', 'oil', 'soap']);
  });

  it('is back on sale, as the same row, when it is added again', async () => {
    await call(removeStoreProduct, { storeId: 's1', productId: 'rice' });
    expect(await call(addStoreProduct, { storeId: 's1' }, { master_product_id: 'm-rice' })).toBe(200);
    expect(onSaleOldBuild()).toEqual(['rice', 'oil', 'soap']);
    expect(onSaleNewBuild()).toEqual(['rice', 'oil', 'soap']);
    expect(rows).toHaveLength(3);
  });

  it('cannot be switched on again from an admin page loaded before the removal', async () => {
    await call(removeStoreProduct, { storeId: 's1', productId: 'rice' });
    expect(await call(updateStoreProductActive, { storeId: 's1', productId: 'rice' }, { is_active: true })).toBe(404);
    expect(onSaleOldBuild()).toEqual(['oil', 'soap']);
  });

  it('cannot be switched on again from a shop phone with an old list', async () => {
    await call(removeStoreProduct, { storeId: 's1', productId: 'rice' });
    expect(await call(updateProductActiveState, { productId: 'rice' }, { is_active: true })).toBe(404);
    expect(onSaleOldBuild()).toEqual(['oil', 'soap']);
  });
});

describe('a product still in the store', () => {
  it.each([
    ['the admin panel', updateStoreProductActive as Handler],
    ['the shop app', updateProductActiveState as Handler],
  ])('can be switched off and on from %s', async (_name, handler) => {
    const params = { storeId: 's1', productId: 'rice' };
    expect(await call(handler, params, { is_active: false })).toBe(200);
    expect(onSaleOldBuild()).toEqual(['oil', 'soap']);
    expect(await call(handler, params, { is_active: true })).toBe(200);
    expect(onSaleOldBuild()).toEqual(['rice', 'oil', 'soap']);
  });
});
