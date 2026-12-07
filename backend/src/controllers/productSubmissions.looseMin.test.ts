/**
 * B4 (docs/bug-register-2026-12.md): a loose item submitted by a shop kept
 * min_quantity = 1 (the shopkeeper app sends 1 when the field is blank), while
 * the customer app sells loose items from one 50 g step. Checkout then refused
 * every amount under 1 kg ("Quantity for … must be between 1 and 100").
 * Pins: a loose submission always stores min 0.05; a packed one keeps what was sent.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Request } from 'express';
import { supabaseAdmin } from '../config/database.js';
import { notificationService } from '../services/notification.service.js';
import { submitProductSubmission } from './productSubmissions.controller.js';
import { installFakeSupabase, mockRes, type Result } from '../test/fakeSupabase.js';
import { LOOSE_STEP } from '../utils/quantity.js';

const ok = (data: unknown): Result => ({ data, error: null });

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(notificationService, 'notifyAdminsOfReviewAction').mockResolvedValue(undefined as never);
});
afterEach(() => vi.restoreAllMocks());

const req = (body: Record<string, unknown>) =>
  ({ shopkeeperId: 'u1', shopkeeperStoreId: 's1', shopkeeperApprovedStoreIds: ['s1'], body }) as unknown as Request;

const BASE = {
  name: 'Protidin Special Miniket',
  category: 'Rice, Atta, Dal and Maida',
  image_url: 'https://cdn.example.com/rice.jpg',
  base_price: 70,
  discounted_price: 65,
};

async function submitted(body: Record<string, unknown>) {
  const fake = installFakeSupabase(supabaseAdmin, (c) => (c.op === 'insert' ? ok({ id: 'sub-1' }) : undefined));
  const res = mockRes();
  await submitProductSubmission(req(body), res as never);
  expect(res.statusCode).toBe(200);
  return fake.on('product_submissions', 'insert')[0].payload as { min_quantity: number; max_quantity: number; unit: string };
}

describe('loose submissions start at one 50 g step', () => {
  it('stores min 0.05 when the app sends the blank-field default of 1', async () => {
    const row = await submitted({ ...BASE, unit: '1kg', is_loose: true, min_quantity: 1, max_quantity: 100 });
    expect(row.min_quantity).toBe(LOOSE_STEP);
    expect(row.max_quantity).toBe(100);
    expect(row.unit).toBe('kg');
  });

  it('stores min 0.05 when no minimum is sent at all', async () => {
    const row = await submitted({ ...BASE, unit: 'kg', is_loose: true });
    expect(row.min_quantity).toBe(LOOSE_STEP);
  });

  it('keeps the minimum a shop sets on a packed item', async () => {
    const row = await submitted({ ...BASE, unit: '5kg', is_loose: false, min_quantity: 2, max_quantity: 10 });
    expect(row.min_quantity).toBe(2);
    expect(row.max_quantity).toBe(10);
  });
});
