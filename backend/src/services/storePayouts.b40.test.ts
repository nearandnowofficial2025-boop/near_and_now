/**
 * Store payouts review (2026-12-10):
 *  B40 a payout batch of a store no longer on the approved list keeps its
 *      name, says the store's state and where the money goes;
 *  B41 a RazorpayX payout for an already-cancelled batch alerts an admin.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { supabaseAdmin } from '../config/database.js';
import { applyPayoutUpdate, bankFingerprint, listForAdmin } from './storePayouts.service.js';
import { installFakeSupabase, hasFilter, type Result } from '../test/fakeSupabase.js';

const ok = (data: unknown): Result => ({ data, error: null });
afterEach(() => vi.restoreAllMocks());
const ENV_KEYS = ['STORE_PAYOUTS_ENABLED', 'RAZORPAYX_ACCOUNT_NUMBER', 'RAZORPAYX_KEY_ID', 'RAZORPAYX_KEY_SECRET'] as const;
let savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.STORE_PAYOUTS_ENABLED = 'true';
  process.env.RAZORPAYX_ACCOUNT_NUMBER = '7878780080316316';
  process.env.RAZORPAYX_KEY_ID = 'rzp_test_x';
  process.env.RAZORPAYX_KEY_SECRET = 'xsecret';
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const batch = (over: Record<string, unknown> = {}) => ({
  id: 'batch-1', store_id: 's1', amount: 135, gross_amount: 150, commission_amount: 15, commission_percent: 10, line_count: 1, status: 'draft',
  razorpayx_fund_account_id: null, razorpayx_payout_id: null, razorpayx_status: null, mode: null, utr: null, failure_reason: null, send_attempts: 0,
  created_at: 'x', approved_at: null, processed_at: null, ...over,
});

describe('B40: payouts page names every batch and says where the money goes', () => {
  const APPROVED = { id: 's1', name: 'Maa Tara', bank_account_number: '123456789012', bank_ifsc_code: 'SBIN0001234', bank_account_holder_name: 'Ramesh Das' };
  const account = (storeId: string) => ({
    store_id: storeId, razorpayx_contact_id: 'c', razorpayx_fund_account_id: `fa_${storeId}`, method: 'bank_account', vpa: null,
    bank_fingerprint: bankFingerprint('123456789012', 'SBIN0001234', 'Ramesh Das'), account_last4: '9012', ifsc: 'SBIN0001234',
    holder_name: 'Ramesh Das', validation_id: 'fav', validation_status: 'verified', validated_name: null, validated_at: null, failure_reason: null, name_accepted_by: null,
  });
  const world = () =>
    installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'stores' && c.op === 'select') {
        // The approved list, then the lookup of the other stores with batches.
        if (c.filters.some(([m]) => m === 'in')) {
          return ok([
            { id: 's2', name: 'Revoked Stores', is_approved: false, deleted_at: null },
            { id: 's3', name: 'Gone Stores', is_approved: false, deleted_at: '2026-12-01T00:00:00Z' },
          ]);
        }
        return ok([APPROVED]);
      }
      if (c.table === 'store_payout_accounts') return ok([account('s1'), account('s2')]);
      if (c.table === 'store_payout_batches') {
        return ok([batch({ id: 'b1', store_id: 's1' }), batch({ id: 'b2', store_id: 's2' }), batch({ id: 'b3', store_id: 's3' })]);
      }
      return ok(null);
    });

  it('a store whose approval was taken back, or that was removed, keeps its name and shows its state', async () => {
    const fake = world();
    const page = await listForAdmin();
    const byId = Object.fromEntries(page.batches.map((b) => [b.id, b]));
    expect(byId.b1).toMatchObject({ store_name: 'Maa Tara', store_state: 'approved' });
    expect(byId.b2).toMatchObject({ store_name: 'Revoked Stores', store_state: 'not_approved' });
    expect(byId.b3).toMatchObject({ store_name: 'Gone Stores', store_state: 'removed' });
    // Only the stores missing from the approved list are looked up again.
    const lookup = fake.calls.find((c) => c.table === 'stores' && c.filters.some(([m]) => m === 'in'))!;
    expect(hasFilter(lookup, 'in', 'id', ['s2', 's3'])).toBe(true);
    // The approved readiness list itself is unchanged.
    expect(page.stores.map((s) => s.store_id)).toEqual(['s1']);
  });

  it('each batch carries the masked account a send would go to', async () => {
    world();
    const page = await listForAdmin();
    const byId = Object.fromEntries(page.batches.map((b) => [b.id, b]));
    expect(byId.b2.payout_to).toEqual({ method: 'bank_account', account_last4: '9012', ifsc: 'SBIN0001234', upi_id: null, status: 'verified' });
    expect(byId.b3.payout_to).toBeNull();
    expect(JSON.stringify(page.batches)).not.toContain('123456789012');
  });

  it('makes no extra read when every batch belongs to an approved store', async () => {
    const fake = installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'stores') return ok([APPROVED]);
      if (c.table === 'store_payout_accounts') return ok([account('s1')]);
      if (c.table === 'store_payout_batches') return ok([batch({ id: 'b1', store_id: 's1' })]);
      return ok(null);
    });
    await listForAdmin();
    expect(fake.calls.filter((c) => c.table === 'stores')).toHaveLength(1);
  });
});

describe('B41: a payout for a cancelled batch is flagged', () => {
  function world(row: Record<string, unknown>) {
    let current = { ...row };
    return installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'store_payout_batches' && c.op === 'select') return ok(current);
      if (c.table === 'store_payout_batches' && c.op === 'update') {
        current = { ...current, ...(c.payload as object) };
        return ok([current]);
      }
      return undefined;
    });
  }
  const alerts = (fake: ReturnType<typeof world>) =>
    fake.on('admin_notifications', 'insert').filter((c) => (c.payload as { title?: string } | undefined)?.title === 'Payout sent for a cancelled batch');

  it('tells an admin once, and leaves the batch cancelled with its lines untouched', async () => {
    const fake = world(batch({ status: 'cancelled', send_attempts: 1 }));
    const first = await applyPayoutUpdate({ id: 'pout_9', status: 'processed', reference_id: 'batch-1' });
    expect(first).toMatchObject({ status: 'cancelled', razorpayx_payout_id: 'pout_9' });
    expect(alerts(fake)).toHaveLength(1);
    expect((alerts(fake)[0].payload as { data?: unknown }).data).toMatchObject({ batch_id: 'batch-1', store_id: 's1', payout_id: 'pout_9' });
    expect(fake.on('store_payouts', 'update')).toHaveLength(0);
    expect(fake.on('store_payouts', 'delete')).toHaveLength(0);

    // The same payout's later webhooks do not repeat it.
    await applyPayoutUpdate({ id: 'pout_9', status: 'processed', reference_id: 'batch-1' });
    expect(alerts(fake)).toHaveLength(1);
  });

  it('a failed payout for a cancelled batch moved no money and raises nothing', async () => {
    const fake = world(batch({ status: 'cancelled', send_attempts: 1 }));
    await applyPayoutUpdate({ id: 'pout_9', status: 'failed', reference_id: 'batch-1' });
    expect(alerts(fake)).toHaveLength(0);
  });

  it('a normal processing batch raises nothing new', async () => {
    const fake = world(batch({ status: 'processing', razorpayx_payout_id: 'pout_1' }));
    await applyPayoutUpdate({ id: 'pout_1', status: 'processed', reference_id: 'batch-1' });
    expect(alerts(fake)).toHaveLength(0);
  });
});
