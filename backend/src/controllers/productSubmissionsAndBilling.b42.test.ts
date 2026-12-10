/**
 * Product submissions and store payout details review (2026-12-10):
 *  B42 a submission whose category differs from an existing one only in case
 *      or punctuation is filed under the existing one, so approving it no
 *      longer fails on the unique categories.slug;
 *  B43 changing a live store's payout details from the admin route tells
 *      every admin.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';
import { supabaseAdmin } from '../config/database.js';
import { notificationService } from '../services/notification.service.js';
import { categorySlug, submitProductSubmission, editProductSubmission, reviewProductSubmission } from './productSubmissions.controller.js';
import { adminSaveStoreBillingInfo } from './adminStores.controller.js';
import { installFakeSupabase, hasFilter, mockRes, type Call, type Result } from '../test/fakeSupabase.js';

const ok = (data: unknown): Result => ({ data, error: null });
const flush = () => new Promise((r) => setTimeout(r, 0));
const run = async (handler: (req: Request, res: Response) => unknown, req: object) => {
  const res = mockRes();
  await handler(req as Request, res as unknown as Response);
  return res;
};

let notify: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(notificationService, 'notifyProductSubmissionReviewed').mockResolvedValue(undefined as never);
  notify = vi.spyOn(notificationService, 'notifyAdminsOfReviewAction').mockResolvedValue(undefined as never);
});

/** Existing categories, looked up by slug as the database generates it. */
const CATEGORIES = ['Grocery', 'Rice, Atta, Dal and Maida'];
const categoryBySlug = (c: Call) => {
  const slug = c.filters.find(([m, col]) => m === 'eq' && col === 'slug')?.[2];
  const name = CATEGORIES.find((n) => categorySlug(n) === slug);
  return ok(name ? { name } : null);
};

describe('categorySlug', () => {
  it('matches the slug the database generates', () => {
    expect(categorySlug('Rice, Atta, Dal and Maida')).toBe('rice-atta-dal-and-maida');
    expect(categorySlug('  grocery ')).toBe('grocery');
    expect(categorySlug('Fruits & Vegetables!')).toBe('fruits-vegetables');
    expect(categorySlug('&&')).toBe('');
  });
});

describe('B42: a submission is filed under the existing category its name means', () => {
  const FIELDS = { name: 'Basmati 1kg', unit: '1kg', base_price: 120, discounted_price: 100, image_url: 'https://cdn.example.com/p.jpg' };
  const world = () =>
    installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'categories') return categoryBySlug(c);
      if (c.table === 'product_submissions' && c.op === 'insert') return ok({ id: 'sub-1' });
      if (c.table === 'product_submissions' && c.op === 'update') return ok({ id: 'sub-1', status: 'pending', stores: { name: 'Maa Tara' } });
      return undefined;
    });
  const submit = (category: string) =>
    ({ shopkeeperId: 'u1', shopkeeperStoreId: 's1', shopkeeperApprovedStoreIds: ['s1'], body: { ...FIELDS, category } });

  it('on submit: a case or punctuation variant becomes the existing name', async () => {
    let fake = world();
    expect((await run(submitProductSubmission, submit('grocery'))).statusCode).toBe(200);
    expect(fake.on('product_submissions', 'insert')[0].payload).toMatchObject({ category: 'Grocery' });

    fake = world();
    await run(submitProductSubmission, submit('rice atta dal and maida'));
    expect(fake.on('product_submissions', 'insert')[0].payload).toMatchObject({ category: 'Rice, Atta, Dal and Maida' });
  });

  it('on submit: a new category is kept as typed', async () => {
    const fake = world();
    await run(submitProductSubmission, submit('Cigarette'));
    expect(fake.on('product_submissions', 'insert')[0].payload).toMatchObject({ category: 'Cigarette' });
  });

  it('refuses a category with no letters or numbers', async () => {
    const fake = world();
    const res = await run(submitProductSubmission, submit('&&'));
    expect(res.statusCode).toBe(400);
    expect(fake.on('product_submissions', 'insert')).toHaveLength(0);
  });

  it("on an admin's edit as well", async () => {
    const fake = world();
    const res = await run(editProductSubmission, { params: { id: 'sub-1' }, body: { ...FIELDS, category: 'GROCERY' } });
    expect(res.statusCode).toBe(200);
    expect(fake.on('product_submissions', 'update')[0].payload).toMatchObject({ category: 'Grocery' });
  });

  it('on approval, a pending row with a variant is corrected before the database copies it', async () => {
    const order: string[] = [];
    const fake = installFakeSupabase(supabaseAdmin, (c) => {
      order.push(`${c.table}:${c.op}`);
      if (c.table === 'categories') return categoryBySlug(c);
      if (c.table === 'product_submissions' && c.op === 'select') return ok({ image_url: 'https://cdn.example.com/p.jpg', category: 'grocery ' });
      if (c.table === 'rpc:review_product_submission') return ok({ id: 'sub-1', store_id: 's1', name: 'Basmati 1kg' });
      return undefined;
    });
    const res = await run(reviewProductSubmission, { params: { id: 'sub-1' }, adminId: 'a1', body: { status: 'approved', hsn_code: '1006', gst_rate: 5 } });
    expect(res.statusCode).toBe(200);
    const update = fake.on('product_submissions', 'update')[0];
    expect(update.payload).toEqual({ category: 'Grocery' });
    expect(hasFilter(update, 'eq', 'status', 'pending')).toBe(true);
    expect(order.indexOf('product_submissions:update')).toBeLessThan(order.indexOf('rpc:review_product_submission:select'));
  });

  it('on approval, an exact or new category writes nothing extra', async () => {
    for (const category of ['Grocery', 'Cigarette']) {
      const fake = installFakeSupabase(supabaseAdmin, (c) => {
        if (c.table === 'categories') return categoryBySlug(c);
        if (c.table === 'product_submissions' && c.op === 'select') return ok({ image_url: 'https://cdn.example.com/p.jpg', category });
        if (c.table === 'rpc:review_product_submission') return ok({ id: 'sub-1', store_id: 's1', name: 'x' });
        return undefined;
      });
      await run(reviewProductSubmission, { params: { id: 'sub-1' }, adminId: 'a1', body: { status: 'approved', hsn_code: '1006', gst_rate: 5 } });
      expect(fake.on('product_submissions', 'update'), category).toHaveLength(0);
    }
  });
});

describe('B43: changing a live store’s payout details tells every admin', () => {
  const STORE = { name: 'Maa Tara', bank_account_number: '123456789012', bank_ifsc_code: 'SBIN0001234', bank_branch_name: 'Garia', bank_passbook_storage_path: null, bank_account_holder_name: 'Ramesh Das', payout_upi_id: null };
  const world = (isApproved: boolean) =>
    installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'stores' && c.op === 'select') return ok({ ...STORE, is_approved: isApproved });
      return ok(null);
    });
  const save = (body: object) => ({ params: { id: 's1' }, body, headers: {}, adminId: 'fp1', adminRole: 'field_partner' });

  it('names who changed which payout fields, never the values', async () => {
    const fake = world(true);
    const res = await run(adminSaveStoreBillingInfo, save({ bank_account_number: '999988887777', payout_upi_id: 'ramesh@okhdfcbank' }));
    await flush();
    expect(res.statusCode).toBe(200);
    expect(fake.on('stores', 'update')[0].payload).toMatchObject({ bank_account_number: '999988887777', payout_upi_id: 'ramesh@okhdfcbank' });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toEqual({
      actorAdminId: 'fp1',
      category: 'store_payout_details',
      action: 'changed',
      entityLabel: 'Maa Tara: account number, UPI ID',
    });
    expect(JSON.stringify(notify.mock.calls[0][0])).not.toContain('9999');
  });

  it('stays quiet while the store is still being onboarded', async () => {
    world(false);
    await run(adminSaveStoreBillingInfo, save({ bank_account_number: '999988887777' }));
    await flush();
    expect(notify).not.toHaveBeenCalled();
  });

  it('stays quiet for a branch name alone, which does not change where money goes', async () => {
    world(true);
    const res = await run(adminSaveStoreBillingInfo, save({ bank_branch_name: 'Patuli' }));
    await flush();
    expect(res.statusCode).toBe(200);
    expect(notify).not.toHaveBeenCalled();
  });
});
