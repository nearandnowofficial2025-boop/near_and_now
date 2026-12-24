/**
 * Removing a product from a store also turns it off. Customer app builds up to
 * 13 filter on is_active only, so a removed row left active stayed on sale and
 * failed at checkout (25 Dec 2026).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Request } from 'express';
import { supabaseAdmin } from '../config/database.js';
import { removeStoreProduct } from './adminStoreProducts.controller.js';
import { installFakeSupabase, hasFilter, mockRes } from '../test/fakeSupabase.js';

afterEach(() => vi.restoreAllMocks());

describe('removeStoreProduct', () => {
  it('sets deleted_at and is_active: false on that store row only', async () => {
    const db = installFakeSupabase(supabaseAdmin, (c) =>
      c.table === 'products' ? { data: { id: 'p1', product_name: 'Rice' }, error: null } : { data: null, error: null }
    );
    const res = mockRes();
    await removeStoreProduct({ params: { storeId: 's1', productId: 'p1' }, adminId: 'a1' } as unknown as Request, res as any);

    expect(res.statusCode).toBe(200);
    const [update] = db.on('products', 'update');
    expect(update.payload).toEqual({ deleted_at: expect.any(String), is_active: false });
    expect(hasFilter(update, 'eq', 'id', 'p1')).toBe(true);
    expect(hasFilter(update, 'eq', 'store_id', 's1')).toBe(true);
  });
});
