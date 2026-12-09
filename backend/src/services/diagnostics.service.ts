import { supabaseAdmin } from '../config/database.js';
import { razorpayKeys, razorpayMode } from '../config/razorpay.js';
import * as contingency from './contingency.service.js';

/**
 * System diagnosis for the KeepCheck app and the admin panel: a set of
 * read-only checks, grouped so an admin can run everything or one area.
 * Nothing here changes data, places an order, moves money or sends a
 * message. Each check has its own time limit and cannot fail the run: a
 * check that cannot run reports that as its result.
 *
 * Statuses:
 *   ok    working as expected
 *   warn  worth a look, nothing is broken for customers right now
 *   fail  broken, or something that costs money or orders while it stays
 *   info  a number for context, no judgement
 */

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'info';
export type Category = 'infrastructure' | 'payments' | 'orders' | 'stores' | 'riders' | 'security';

export const CATEGORIES: Array<{ id: Category; label: string; description: string }> = [
  { id: 'infrastructure', label: 'Infrastructure', description: 'Database, file storage, configuration, database migrations' },
  { id: 'payments', label: 'Payments', description: 'Razorpay connection, refunds owed, store payouts' },
  { id: 'orders', label: 'Orders', description: 'Orders that are stuck or waiting too long' },
  { id: 'stores', label: 'Stores', description: 'Stores online, approvals, documents and photos waiting' },
  { id: 'riders', label: 'Riders', description: 'Riders online, stale locations, verification waiting' },
  { id: 'security', label: 'Security', description: 'Admin accounts, failed sign-ins, emergency shutdown' },
];

export type CheckResult = {
  id: string;
  category: Category;
  title: string;
  status: CheckStatus;
  detail: string;
  /** What to do about it, when there is something to do. */
  action?: string;
  ms: number;
};

type Outcome = { status: CheckStatus; detail: string; action?: string };
type Check = { id: string; category: Category; title: string; run: () => Promise<Outcome> };

const CHECK_TIMEOUT_MS = 8_000;
const OPEN_ORDERS = '("order_delivered","order_cancelled")';
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A count(*) with filters. Throws the database's own error so the check reports why it could not run. */
async function count(table: string, filter: (q: any) => any = (q) => q): Promise<number> {
  const { count: n, error } = await filter(supabaseAdmin.from(table).select('*', { count: 'exact', head: true }));
  if (error) throw new Error(error.message || String(error));
  return n ?? 0;
}

const CHECKS: Check[] = [
  // ---------------------------------------------------------- infrastructure
  {
    id: 'database',
    category: 'infrastructure',
    title: 'Database',
    run: async () => {
      const started = Date.now();
      const { error } = await supabaseAdmin.from('admins').select('id', { head: true, count: 'exact' }).limit(1);
      const ms = Date.now() - started;
      if (error) return { status: 'fail', detail: `The database did not answer: ${error.message}`, action: 'Check the Supabase project status page.' };
      if (ms > 1500) return { status: 'warn', detail: `Answered in ${ms} ms, which is slow.`, action: 'Check database load in Supabase.' };
      return { status: 'ok', detail: `Answered in ${ms} ms.` };
    },
  },
  {
    id: 'storage',
    category: 'infrastructure',
    title: 'File storage',
    run: async () => {
      const { data, error } = await supabaseAdmin.storage.listBuckets();
      if (error) return { status: 'fail', detail: `Storage did not answer: ${error.message}` };
      const have = new Set((data ?? []).map((b) => b.name));
      const missing = ['store-documents', 'store-images', 'store-owner-images'].filter((b) => !have.has(b));
      if (missing.length) return { status: 'fail', detail: `Missing ${plural(missing.length, 'bucket')}: ${missing.join(', ')}.`, action: 'Document and photo uploads to these will fail until they exist.' };
      return { status: 'ok', detail: `${have.size} buckets reachable, including documents and store photos.` };
    },
  },
  {
    id: 'configuration',
    category: 'infrastructure',
    title: 'Server configuration',
    run: async () => {
      // Names only: a value is never read into the result.
      const required: Array<[string, string[]]> = [
        ['Supabase', ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']],
        ['Scheduler secret', ['INTERNAL_CRON_SECRET']],
        ['OTP sign-in (Twilio)', ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_SERVICE_SID']],
        ['Maps', ['GOOGLE_MAPS_SERVER_API_KEY']],
        ['Allowed web origins', ['ALLOWED_ORIGINS']],
      ];
      const optional: Array<[string, string[]]> = [
        ['Error reporting (Sentry)', ['SENTRY_DSN']],
        ['Email (Resend)', ['RESEND_API_KEY']],
        ['GST lookup', ['APPYFLOW_KEY_SECRET']],
      ];
      const unset = (names: string[]) => names.filter((n) => !String(process.env[n] ?? '').trim());
      const missing = required.filter(([, names]) => unset(names).length).map(([label, names]) => `${label} (${unset(names).join(', ')})`);
      const missingOptional = optional.filter(([, names]) => unset(names).length).map(([label]) => label);
      const where = process.env.VERCEL_ENV ? `Vercel ${process.env.VERCEL_ENV}` : 'not on Vercel';
      const build = process.env.VERCEL_GIT_COMMIT_SHA ? `, build ${process.env.VERCEL_GIT_COMMIT_SHA.slice(0, 7)}` : '';
      if (missing.length) return { status: 'fail', detail: `Not set: ${missing.join('; ')}.`, action: 'Set these in the backend environment and redeploy.' };
      if (missingOptional.length) return { status: 'warn', detail: `Running on ${where}${build}. Optional and not set: ${missingOptional.join(', ')}.` };
      return { status: 'ok', detail: `Running on ${where}${build}. Everything required is set.` };
    },
  },
  {
    id: 'migrations',
    category: 'infrastructure',
    title: 'Database migrations',
    run: async () => {
      const probes: Array<[string, () => PromiseLike<{ error: { code?: string; message?: string } | null }>]> = [
        ['store entry (20261127000000)', () => supabaseAdmin.from('store_detail_entries').select('id', { head: true, count: 'exact' }).limit(1)],
        ['emergency shutdown (20261201020000)', () => supabaseAdmin.rpc('contingency_is_active')],
        ['two-step sign-in (20261201030000)', () => supabaseAdmin.from('admin_two_factor').select('admin_id', { head: true, count: 'exact' }).limit(1)],
        ['app minimum versions (20261117110000)', () => supabaseAdmin.from('app_min_versions').select('app', { head: true, count: 'exact' }).limit(1)],
      ];
      const missing: string[] = [];
      for (const [label, probe] of probes) {
        const { error } = await probe();
        if (error) missing.push(label);
      }
      if (missing.length) return { status: 'warn', detail: `Not applied: ${missing.join(', ')}.`, action: 'Run these migration files in the Supabase SQL editor. The features they add stay off until then.' };
      return { status: 'ok', detail: 'The recent migrations this build depends on are applied.' };
    },
  },

  // ---------------------------------------------------------------- payments
  {
    id: 'razorpay',
    category: 'payments',
    title: 'Razorpay connection',
    run: async () => {
      const { keyId, keySecret } = razorpayKeys() as { keyId?: string; keySecret?: string };
      const mode = razorpayMode();
      if (!keyId || !keySecret) return { status: 'fail', detail: `No Razorpay keys for ${mode} mode.`, action: 'Customers cannot pay online until the keys are set.' };
      if (keyId.startsWith('rzp_test_') !== (mode === 'test')) {
        return { status: 'fail', detail: `RAZORPAY_MODE is "${mode}" but the key in use is a ${keyId.startsWith('rzp_test_') ? 'test' : 'live'} key.`, action: 'Make the mode and the keys agree.' };
      }
      const started = Date.now();
      const res = await fetch('https://api.razorpay.com/v1/payments?count=1', {
        headers: { Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}` },
        signal: AbortSignal.timeout(6_000),
      });
      const ms = Date.now() - started;
      if (res.status === 401) return { status: 'fail', detail: 'Razorpay refused the keys.', action: 'The key id or secret is wrong or was rotated.' };
      if (!res.ok) return { status: 'warn', detail: `Razorpay answered ${res.status}.` };
      return mode === 'test'
        ? { status: 'warn', detail: `Connected in ${ms} ms, in TEST mode: no real money is collected.`, action: 'Switch RAZORPAY_MODE to live when you take real payments.' }
        : { status: 'ok', detail: `Connected in ${ms} ms, live mode.` };
    },
  },
  {
    id: 'refunds_owed',
    category: 'payments',
    title: 'Cancelled orders still holding money',
    run: async () => {
      const n = await count('customer_orders', (q) => q.eq('status', 'order_cancelled').eq('payment_status', 'paid'));
      if (n > 0) return { status: 'fail', detail: `${plural(n, 'cancelled order')} still marked paid: the customer has not been refunded.`, action: 'Open Orders, filter cancelled, and refund these.' };
      return { status: 'ok', detail: 'Every cancelled order that was paid has been refunded.' };
    },
  },
  {
    id: 'payouts',
    category: 'payments',
    title: 'Store payouts',
    run: async () => {
      const enabled = String(process.env.STORE_PAYOUTS_ENABLED ?? '').toLowerCase() === 'true';
      const failed = await count('store_payout_batches', (q) => q.eq('status', 'failed').gte('created_at', ago(7 * 24 * HOUR)));
      const stuck = await count('store_payout_batches', (q) => q.eq('status', 'processing').lt('created_at', ago(24 * HOUR)));
      if (failed > 0) return { status: 'fail', detail: `${plural(failed, 'payout')} failed in the last 7 days.`, action: 'Open Store payouts to see why and retry.' };
      if (stuck > 0) return { status: 'warn', detail: `${plural(stuck, 'payout')} has been processing for over a day.`, action: 'Check them in Store payouts and in RazorpayX.' };
      return { status: enabled ? 'ok' : 'info', detail: enabled ? 'Automatic payouts are on. None failed or stuck this week.' : 'Automatic payouts are off (STORE_PAYOUTS_ENABLED). None failed or stuck this week.' };
    },
  },

  // ------------------------------------------------------------------ orders
  {
    id: 'orders_waiting_store',
    category: 'orders',
    title: 'Orders waiting for a store',
    run: async () => {
      const n = await count('customer_orders', (q) => q.eq('status', 'pending_at_store').lt('created_at', ago(15 * MIN)));
      if (n > 0) return { status: 'warn', detail: `${plural(n, 'order')} has waited over 15 minutes for a store to accept.`, action: 'Call the store or cancel the order from Orders.' };
      return { status: 'ok', detail: 'No order has been waiting on a store for more than 15 minutes.' };
    },
  },
  {
    id: 'orders_stuck',
    category: 'orders',
    title: 'Orders open too long',
    run: async () => {
      const n = await count('customer_orders', (q) => q.not('status', 'in', OPEN_ORDERS).lt('created_at', ago(3 * HOUR)));
      if (n > 0) return { status: 'fail', detail: `${plural(n, 'order')} placed over 3 hours ago is still not delivered or cancelled.`, action: 'Open Orders and close these out: deliver, or cancel and refund.' };
      return { status: 'ok', detail: 'No order older than 3 hours is still open.' };
    },
  },
  {
    id: 'orders_no_rider',
    category: 'orders',
    title: 'Orders ready with no rider',
    run: async () => {
      const n = await count('customer_orders', (q) => q.eq('status', 'ready_for_pickup').lt('updated_at', ago(15 * MIN)));
      if (n > 0) return { status: 'warn', detail: `${plural(n, 'order')} has been ready for pickup for over 15 minutes with no rider.`, action: 'Check that riders are online near those stores.' };
      return { status: 'ok', detail: 'No packed order has been waiting for a rider for more than 15 minutes.' };
    },
  },
  {
    id: 'orders_today',
    category: 'orders',
    title: 'Last 24 hours',
    run: async () => {
      const since = ago(24 * HOUR);
      const [total, cancelled, open] = await Promise.all([
        count('customer_orders', (q) => q.gte('created_at', since)),
        count('customer_orders', (q) => q.gte('created_at', since).eq('status', 'order_cancelled')),
        count('customer_orders', (q) => q.not('status', 'in', OPEN_ORDERS)),
      ]);
      const rate = total > 0 ? Math.round((cancelled / total) * 100) : 0;
      const detail = `${plural(total, 'order')} placed, ${cancelled} cancelled (${rate}%). ${open} open right now.`;
      if (total >= 10 && rate >= 40) return { status: 'warn', detail, action: 'An unusually high share is being cancelled. Look at why in Orders.' };
      return { status: 'info', detail };
    },
  },

  // ------------------------------------------------------------------ stores
  {
    id: 'stores_online',
    category: 'stores',
    title: 'Stores online',
    run: async () => {
      const [online, approved] = await Promise.all([
        count('stores', (q) => q.eq('is_active', true).eq('is_approved', true).is('deleted_at', null)),
        count('stores', (q) => q.eq('is_approved', true).is('deleted_at', null)),
      ]);
      if (approved > 0 && online === 0) return { status: 'warn', detail: `None of the ${approved} approved stores is online, so customers see no stores.`, action: 'Expected at night or during a shutdown. Otherwise ask stores to go online.' };
      return { status: 'ok', detail: `${online} of ${approved} approved stores are online.` };
    },
  },
  {
    id: 'stores_online_unapproved',
    category: 'stores',
    title: 'Online without approval',
    run: async () => {
      const n = await count('stores', (q) => q.eq('is_active', true).eq('is_approved', false).is('deleted_at', null));
      if (n > 0) return { status: 'fail', detail: `${plural(n, 'store')} is online but not approved.`, action: 'Set them offline from Stores. This should not be possible; tell engineering.' };
      return { status: 'ok', detail: 'No unapproved store is online.' };
    },
  },
  {
    id: 'stores_no_payout_details',
    category: 'stores',
    title: 'Approved stores that cannot be paid',
    run: async () => {
      const { data, error } = await supabaseAdmin.from('stores').select('*').eq('is_approved', true).is('deleted_at', null).limit(2000);
      if (error) throw new Error(error.message);
      const unpayable = (data ?? []).filter((s: Record<string, unknown>) => {
        const bank = String(s.bank_account_number ?? '').trim() && String(s.bank_ifsc_code ?? '').trim();
        const upi = String(s.payout_upi_id ?? '').trim();
        return !bank && !upi;
      });
      if (unpayable.length) {
        const names = unpayable.slice(0, 5).map((s: Record<string, unknown>) => String(s.name ?? 'Unnamed')).join(', ');
        return { status: 'warn', detail: `${plural(unpayable.length, 'approved store')} has no bank account or UPI ID: ${names}${unpayable.length > 5 ? '…' : ''}.`, action: 'Add payout details from the store\'s Bank and payout papers.' };
      }
      return { status: 'ok', detail: 'Every approved store has a bank account or a UPI ID.' };
    },
  },
  {
    id: 'stores_review_queue',
    category: 'stores',
    title: 'Waiting for review',
    run: async () => {
      const [docs, photos, changes] = await Promise.all([
        count('store_verification_documents', (q) => q.eq('status', 'pending')),
        count('store_images', (q) => q.eq('status', 'pending')),
        count('store_profile_change_requests', (q) => q.eq('status', 'pending')),
      ]);
      const old = await count('store_verification_documents', (q) => q.eq('status', 'pending').lt('uploaded_at', ago(48 * HOUR)));
      const detail = `${plural(docs, 'document')}, ${plural(photos, 'store photo')} and ${plural(changes, 'profile change')} waiting.`;
      if (old > 0) return { status: 'warn', detail: `${detail} ${plural(old, 'document')} has waited over 2 days.`, action: 'Review them from each store\'s Documents screen.' };
      return { status: docs + photos + changes > 0 ? 'info' : 'ok', detail };
    },
  },

  // ------------------------------------------------------------------ riders
  {
    id: 'riders_online',
    category: 'riders',
    title: 'Riders online',
    run: async () => {
      const [online, active] = await Promise.all([
        // Reporting in the last 10 minutes: a closed app can leave is_online on for days (B27).
        count('delivery_partners', (q) => q.eq('is_online', true).eq('status', 'active').gte('last_seen', ago(10 * MIN))),
        count('delivery_partners', (q) => q.eq('status', 'active')),
      ]);
      const open = await count('customer_orders', (q) => q.not('status', 'in', OPEN_ORDERS));
      if (online === 0 && open > 0) return { status: 'fail', detail: `No rider is online and ${plural(open, 'order')} is open.`, action: 'Call riders to go online, or cancel the open orders.' };
      if (online === 0) return { status: 'warn', detail: `None of the ${active} active riders is online.` };
      return { status: 'ok', detail: `${online} of ${active} active riders are online.` };
    },
  },
  {
    id: 'riders_stale',
    category: 'riders',
    title: 'Online riders not reporting',
    run: async () => {
      const n = await count('delivery_partners', (q) => q.eq('is_online', true).or(`last_seen.lt.${ago(10 * MIN)},last_seen.is.null`));
      if (n > 0) return { status: 'warn', detail: `${plural(n, 'rider')} shows as online but has not been heard from in 10 minutes. They will not be offered orders.`, action: 'Their app is probably closed. Nothing to fix unless it is many riders.' };
      return { status: 'ok', detail: 'Every online rider has reported in within 10 minutes.' };
    },
  },
  {
    id: 'riders_review_queue',
    category: 'riders',
    title: 'Riders waiting for verification',
    run: async () => {
      const n = await count('delivery_partners', (q) => q.eq('status', 'pending_verification'));
      return { status: n > 0 ? 'info' : 'ok', detail: n > 0 ? `${plural(n, 'rider')} is waiting to be verified.` : 'No rider is waiting to be verified.' };
    },
  },

  // ---------------------------------------------------------------- security
  {
    id: 'admin_accounts',
    category: 'security',
    title: 'Admin accounts',
    run: async () => {
      const { data, error } = await supabaseAdmin.from('admins').select('id, role, status');
      if (error) throw new Error(error.message);
      const active = (data ?? []).filter((a: { status: string }) => a.status === 'active');
      const supers = active.filter((a: { role: string }) => a.role === 'super_admin').length;
      const canArm = active.filter((a: { role: string }) => a.role === 'super_admin' || a.role === 'admin').length;
      let twoStep = 0;
      const { count: enabled, error: twoFactorError } = await supabaseAdmin.from('admin_two_factor').select('*', { count: 'exact', head: true }).eq('enabled', true);
      if (!twoFactorError) twoStep = enabled ?? 0;
      const detail = `${active.length} active (${plural(supers, 'super admin')}). ${twoStep} of ${active.length} use two-step sign-in.`;
      if (supers === 0) return { status: 'fail', detail, action: 'There is no active super admin. Nobody can manage admin accounts.' };
      if (canArm < 3) return { status: 'warn', detail: `${detail} Only ${canArm} can arm the emergency shutdown, which needs 3.`, action: 'Add admins, or the shutdown can never be triggered.' };
      if (twoStep < active.length) return { status: 'warn', detail, action: 'Ask every admin to turn on two-step sign-in (System, Security).' };
      return { status: 'ok', detail };
    },
  },
  {
    id: 'failed_logins',
    category: 'security',
    title: 'Failed admin sign-ins',
    run: async () => {
      const n = await count('failed_login_attempts', (q) => q.gte('attempted_at', ago(24 * HOUR)));
      if (n >= 20) return { status: 'warn', detail: `${n} failed sign-ins in the last 24 hours.`, action: 'See who and from where in the panel\'s Security log.' };
      return { status: 'ok', detail: `${plural(n, 'failed sign-in')} in the last 24 hours.` };
    },
  },
  {
    id: 'sessions',
    category: 'security',
    title: 'Signed-in admins',
    run: async () => {
      const n = await count('admin_sessions', (q) => q.gt('expires_at', new Date().toISOString()));
      return { status: 'info', detail: `${plural(n, 'admin session')} is live right now.` };
    },
  },
  {
    id: 'shutdown',
    category: 'security',
    title: 'Emergency shutdown',
    run: async () => {
      const state = await contingency.getState();
      if (state.installed === false) return { status: 'warn', detail: 'Not set up: the shutdown cannot be triggered.', action: 'Apply migration 20261201020000_contingency_shutdown.sql.' };
      if (state.status === 'executing' || state.status === 'active') return { status: 'fail', detail: 'A shutdown is ON. No orders can be placed.', action: 'Use Master Reset when it is safe to reopen.' };
      if (state.status === 'countdown') return { status: 'fail', detail: 'A shutdown is counting down now.', action: 'Abort it from the Emergency screen if it is not meant.' };
      if (state.status === 'arming') return { status: 'warn', detail: `Being armed: ${Array.isArray(state.votes) ? state.votes.length : 0} of 3 admins.` };
      return { status: 'ok', detail: 'Ready, and not armed.' };
    },
  },
];

async function runOne(check: Check): Promise<CheckResult> {
  const started = Date.now();
  let outcome: Outcome;
  try {
    outcome = await Promise.race([
      check.run(),
      new Promise<Outcome>((_, reject) => setTimeout(() => reject(new Error(`no answer in ${CHECK_TIMEOUT_MS / 1000} seconds`)), CHECK_TIMEOUT_MS)),
    ]);
  } catch (err) {
    // A check that cannot run is itself worth knowing about, but it is not proof that the thing is broken.
    outcome = { status: 'warn', detail: `This check could not run: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { id: check.id, category: check.category, title: check.title, ...outcome, ms: Date.now() - started };
}

/** Runs every check in the given categories (all of them when none are given), side by side. */
export async function runDiagnostics(categories?: string[]) {
  const wanted = new Set((categories ?? []).filter((c) => CATEGORIES.some((k) => k.id === c)));
  const selected = wanted.size ? CHECKS.filter((c) => wanted.has(c.category)) : CHECKS;
  const started = Date.now();
  const checks = await Promise.all(selected.map(runOne));
  const tally = (s: CheckStatus) => checks.filter((c) => c.status === s).length;
  return {
    ran_at: new Date(started).toISOString(),
    duration_ms: Date.now() - started,
    categories: CATEGORIES,
    summary: { ok: tally('ok'), warn: tally('warn'), fail: tally('fail'), info: tally('info'), total: checks.length },
    checks,
  };
}
