import crypto from 'crypto';
import { supabaseAdmin } from '../config/database.js';
import { fetchJsonWithTimeout, UPSTREAM_TIMEOUTS_MS } from '../utils/fetchWithTimeout.js';
import { RazorpayApiError } from './payment.service.js';
import { razorpayEnv, razorpayEnvName, razorpayKeys } from '../config/razorpay.js';

/**
 * Store payouts through RazorpayX (2026-10-28), to the store's bank account
 * or — since 2026-11-23 — its UPI ID (20261123000000_store_payout_upi.sql).
 * See supabase/migrations/20261028020000_store_payouts_razorpayx.sql for the
 * tables and the overall flow. Nothing here runs unless
 * STORE_PAYOUTS_ENABLED=true and RAZORPAYX_ACCOUNT_NUMBER is set, and no
 * money moves without an admin explicitly sending a prepared batch.
 *
 * Env:
 *   STORE_PAYOUTS_ENABLED      'true' to switch on
 *   RAZORPAYX_ACCOUNT_NUMBER   the RazorpayX account payouts are sent from
 *   RAZORPAYX_KEY_ID/SECRET    optional; default to RAZORPAY_KEY_ID/SECRET
 *   RAZORPAYX_WEBHOOK_SECRET   optional; when RazorpayX webhooks use their own secret
 *   STORE_COMMISSION_PERCENT   platform commission taken off store earnings (default 0)
 *   STORE_PAYOUT_HOLD_HOURS    only orders delivered at least this long ago (default 24)
 *   STORE_PAYOUT_MODE          IMPS (default) | NEFT | RTGS — bank accounts only;
 *                              a UPI ID is always paid by UPI
 *
 * With RAZORPAY_MODE=live (config/razorpay.ts) the RazorpayX variables are
 * read from their _LIVE_ names instead (RAZORPAYX_LIVE_ACCOUNT_NUMBER,
 * RAZORPAYX_LIVE_KEY_ID/SECRET, RAZORPAYX_LIVE_WEBHOOK_SECRET), and the key
 * fallback is RAZORPAY_LIVE_KEY_ID/SECRET.
 */

const BASE_URL = 'https://api.razorpay.com/v1';
const VALIDATION_AMOUNT_PAISE = 100; // penny drop (bank accounts; a UPI ID is validated by lookup)
const PAYOUT_MODES = new Set(['IMPS', 'NEFT', 'RTGS']);
// RazorpayX's per-payout UPI limit; a bigger payout has to go to a bank account.
const UPI_PAYOUT_LIMIT_RUPEES = 100_000;

export function storePayoutsConfig() {
  const commission = Number(process.env.STORE_COMMISSION_PERCENT);
  const hold = Number(process.env.STORE_PAYOUT_HOLD_HOURS);
  const mode = String(process.env.STORE_PAYOUT_MODE || 'IMPS').toUpperCase();
  return {
    enabled: process.env.STORE_PAYOUTS_ENABLED === 'true',
    accountNumber: razorpayEnv('RAZORPAYX_ACCOUNT_NUMBER', 'RAZORPAYX_LIVE_ACCOUNT_NUMBER'),
    keyId: razorpayEnv('RAZORPAYX_KEY_ID', 'RAZORPAYX_LIVE_KEY_ID') || razorpayKeys().keyId,
    keySecret: razorpayEnv('RAZORPAYX_KEY_SECRET', 'RAZORPAYX_LIVE_KEY_SECRET') || razorpayKeys().keySecret,
    commissionPercent: Number.isFinite(commission) && commission >= 0 && commission < 100 ? commission : 0,
    holdHours: Number.isFinite(hold) && hold >= 0 ? hold : 24,
    mode: PAYOUT_MODES.has(mode) ? mode : 'IMPS',
  };
}

/** Why payouts can't run right now, or null when they can. */
export function payoutsBlockedReason(): string | null {
  const cfg = storePayoutsConfig();
  if (!cfg.enabled) return 'Store payouts are not enabled (STORE_PAYOUTS_ENABLED).';
  if (!cfg.accountNumber) return `${razorpayEnvName('RAZORPAYX_ACCOUNT_NUMBER', 'RAZORPAYX_LIVE_ACCOUNT_NUMBER')} is not set.`;
  if (!cfg.keyId || !cfg.keySecret) return 'RazorpayX API keys are not set.';
  return null;
}

/** An error the admin can act on; the controller answers it with `status`. */
export class PayoutError extends Error {
  constructor(message: string, readonly status = 409) {
    super(message);
    this.name = 'PayoutError';
  }
}

function assertReady() {
  const reason = payoutsBlockedReason();
  if (reason) throw new PayoutError(reason, 503);
}

function razorpayX(method: string, path: string, body?: object, idempotencyKey?: string) {
  const cfg = storePayoutsConfig();
  const headers: Record<string, string> = {
    Authorization: `Basic ${Buffer.from(`${cfg.keyId}:${cfg.keySecret}`).toString('base64')}`,
    'Content-Type': 'application/json',
  };
  if (idempotencyKey) headers['X-Payout-Idempotency'] = idempotencyKey;
  return fetchJsonWithTimeout<any>('RazorpayX', `${BASE_URL}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  }, UPSTREAM_TIMEOUTS_MS.razorpay).then(({ response, json }) => {
    if (!response.ok) throw new RazorpayApiError(json?.error?.description || 'RazorpayX API error');
    return json;
  });
}

// ── Payout account registration + validation ───────────────────────────────

/** Where a store's payouts go: its bank account, or its UPI ID ('vpa' in RazorpayX). */
export type PayoutMethod = 'bank_account' | 'vpa';

export type PayoutAccount = {
  store_id: string;
  razorpayx_contact_id: string;
  razorpayx_fund_account_id: string;
  /** Absent on rows read before migration 20261123000000 — those are bank accounts. */
  method?: PayoutMethod;
  vpa?: string | null;
  bank_fingerprint: string;
  account_last4: string | null;
  ifsc: string | null;
  holder_name: string;
  validation_id: string | null;
  validation_status: 'pending' | 'verified' | 'name_mismatch' | 'failed';
  validated_name: string | null;
  validated_at: string | null;
  failure_reason: string | null;
  name_accepted_by: string | null;
};

type StoreBank = {
  id: string;
  name: string | null;
  phone: string | null;
  owner_id: string | null;
  bank_account_number: string | null;
  bank_ifsc_code: string | null;
  bank_account_holder_name: string | null;
  payout_upi_id?: string | null;
};

type StorePayoutDetails = Pick<StoreBank, 'bank_account_number' | 'bank_ifsc_code' | 'bank_account_holder_name' | 'payout_upi_id'>;

export function bankFingerprint(accountNumber: string, ifsc: string, holderName: string): string {
  return crypto.createHash('sha256').update(`${accountNumber.trim()}|${ifsc.trim().toUpperCase()}|${holderName.trim().toUpperCase()}`).digest('hex');
}

export function upiFingerprint(upiId: string, holderName: string): string {
  return crypto.createHash('sha256').update(`vpa|${upiId.trim().toLowerCase()}|${holderName.trim().toUpperCase()}`).digest('hex');
}

/** The registered method of an account (rows from before UPI support are bank accounts). */
export function methodOf(account: Pick<PayoutAccount, 'method'>): PayoutMethod {
  return account.method === 'vpa' ? 'vpa' : 'bank_account';
}

/** The approved bank fields still missing before a store's bank account can be registered. */
export function missingBankFields(store: Pick<StoreBank, 'bank_account_number' | 'bank_ifsc_code' | 'bank_account_holder_name'>): string[] {
  const missing: string[] = [];
  if (!store.bank_account_holder_name) missing.push('account holder name');
  if (!store.bank_account_number) missing.push('account number');
  if (!store.bank_ifsc_code) missing.push('IFSC');
  return missing;
}

/** The payout methods a store's approved details allow. The holder name is needed for both. */
export function availablePayoutMethods(store: StorePayoutDetails): PayoutMethod[] {
  if (!store.bank_account_holder_name) return [];
  const methods: PayoutMethod[] = [];
  if (store.bank_account_number && store.bank_ifsc_code) methods.push('bank_account');
  if (store.payout_upi_id) methods.push('vpa');
  return methods;
}

/** What a store still has to give before any payout method can be registered. */
export function missingPayoutFields(store: StorePayoutDetails): string[] {
  const missing: string[] = [];
  if (!store.bank_account_holder_name) missing.push('account holder name');
  if (!(store.bank_account_number && store.bank_ifsc_code) && !store.payout_upi_id) {
    if (store.bank_account_number) missing.push('IFSC (or a UPI ID)');
    else if (store.bank_ifsc_code) missing.push('account number (or a UPI ID)');
    else missing.push('bank account or UPI ID');
  }
  return missing;
}

/** Fingerprint of the store's current approved details for `method`; null when they are incomplete. */
export function currentFingerprint(store: StorePayoutDetails, method: PayoutMethod): string | null {
  const holder = store.bank_account_holder_name;
  if (!holder) return null;
  if (method === 'vpa') return store.payout_upi_id ? upiFingerprint(store.payout_upi_id, holder) : null;
  return store.bank_account_number && store.bank_ifsc_code ? bankFingerprint(store.bank_account_number, store.bank_ifsc_code, holder) : null;
}

/** "ramesh.das@okhdfcbank" → "ra•••@okhdfcbank" for screens that only need to recognise it. */
export function maskUpiId(upiId: string | null | undefined): string | null {
  if (!upiId) return null;
  const at = upiId.lastIndexOf('@');
  if (at <= 0) return '•••';
  return `${upiId.slice(0, Math.min(2, at))}•••${upiId.slice(at)}`;
}

const NAME_TITLES = new Set(['MR', 'MRS', 'MS', 'MISS', 'DR', 'SHRI', 'SRI', 'SMT', 'KUMARI', 'M', 'S']);
const nameTokens = (name: string) =>
  name.toUpperCase().replace(/[^A-Z]+/g, ' ').trim().split(' ').filter((t) => t && !NAME_TITLES.has(t));

/**
 * Whether the name the bank returned is the holder name the store gave, allowing
 * for missing middle names and initials ("R K DAS" ≈ "Ramesh Kumar Das").
 * Every word of the shorter name must match a different word of the longer one.
 */
export function namesMatch(a: string, b: string): boolean {
  const ta = nameTokens(a);
  const tb = nameTokens(b);
  if (!ta.length || !tb.length) return false;
  const [short, long] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
  const used = new Set<number>();
  return short.every((t) => {
    const i = long.findIndex((u, idx) =>
      !used.has(idx) && (u === t || (t.length === 1 && u.startsWith(t)) || (u.length === 1 && t.startsWith(u)))
    );
    if (i < 0) return false;
    used.add(i);
    return true;
  });
}

const MISSING_COLUMN_CODES = new Set(['42703', 'PGRST204']);

/**
 * Runs a `stores` read with payout_upi_id, retrying without it while migration
 * 20261123000000 isn't applied yet (the column doesn't exist and the read
 * would fail, taking the admin Store payouts page down). Without the column
 * every store simply has no UPI ID. Safe to deploy before or after it.
 */
async function withUpiColumn(read: (upiColumn: string) => PromiseLike<{ data: unknown; error: unknown }>): Promise<{ data: unknown; error: unknown }> {
  const first = await read(', payout_upi_id');
  if (!first.error || !MISSING_COLUMN_CODES.has(String((first.error as { code?: string }).code))) return first;
  console.warn('[PAYOUTS] stores.payout_upi_id is missing — apply migration 20261123000000');
  return read('');
}

async function loadStoreBank(storeId: string): Promise<StoreBank> {
  const { data, error } = await withUpiColumn((upi) =>
    supabaseAdmin
      .from('stores')
      .select(`id, name, phone, owner_id, bank_account_number, bank_ifsc_code, bank_account_holder_name${upi}`)
      .eq('id', storeId)
      .maybeSingle()
  );
  if (error) throw error;
  if (!data) throw new PayoutError('Store not found', 404);
  return data as StoreBank;
}

export async function getPayoutAccount(storeId: string): Promise<PayoutAccount | null> {
  const { data, error } = await supabaseAdmin.from('store_payout_accounts').select('*').eq('store_id', storeId).maybeSingle();
  if (error) throw error;
  return (data as PayoutAccount | null) ?? null;
}

/**
 * Registers the store's approved bank account or UPI ID with RazorpayX
 * (contact + fund account) and starts its validation: a ₹1 penny drop for a
 * bank account, a lookup for a UPI ID (no money moves). Both return the name
 * the bank has, which is compared with the holder name.
 *
 * `requested` picks the method; without it the store keeps its registered
 * method while that is still available, else the bank account, else UPI.
 * Re-registering (details changed, or a different method) creates a new fund
 * account and retires the old one.
 */
export async function registerStorePayoutAccount(
  storeId: string,
  adminId: string | undefined,
  requested?: PayoutMethod
): Promise<PayoutAccount> {
  assertReady();
  const store = await loadStoreBank(storeId);
  const available = availablePayoutMethods(store);
  if (!available.length) {
    throw new PayoutError(`The store's approved payout details are missing: ${missingPayoutFields(store).join(', ')}.`, 400);
  }
  if (requested && !available.includes(requested)) {
    throw new PayoutError(
      requested === 'vpa'
        ? 'The store has no approved UPI ID.'
        : `The store's approved bank details are missing: ${missingBankFields(store).join(', ')}.`,
      400
    );
  }

  const existing = await getPayoutAccount(storeId);
  const method: PayoutMethod =
    requested ?? (existing && available.includes(methodOf(existing)) ? methodOf(existing) : available[0]);
  const holder = store.bank_account_holder_name!.trim();
  const fingerprint = currentFingerprint(store, method)!;
  if (existing && methodOf(existing) === method && existing.bank_fingerprint === fingerprint && existing.validation_status !== 'failed') {
    return existing; // already registered with these exact details
  }

  let contactId = existing?.razorpayx_contact_id;
  if (!contactId) {
    const { data: owner } = store.owner_id
      ? await supabaseAdmin.from('app_users').select('email').eq('id', store.owner_id).maybeSingle()
      : { data: null };
    const contact = await razorpayX('POST', '/contacts', {
      name: (store.name || holder).slice(0, 50),
      type: 'vendor',
      reference_id: storeId,
      ...(owner?.email ? { email: owner.email } : {}),
      ...(store.phone ? { contact: store.phone } : {}),
      notes: { store_id: storeId },
    });
    contactId = String(contact.id);
  }

  const account = method === 'bank_account' ? store.bank_account_number!.trim() : null;
  const ifsc = method === 'bank_account' ? store.bank_ifsc_code!.trim().toUpperCase() : null;
  const upiId = method === 'vpa' ? store.payout_upi_id!.trim().toLowerCase() : null;

  const fundAccount = await razorpayX('POST', '/fund_accounts', method === 'vpa'
    ? { contact_id: contactId, account_type: 'vpa', vpa: { address: upiId } }
    : { contact_id: contactId, account_type: 'bank_account', bank_account: { name: holder, ifsc, account_number: account } });
  const fundAccountId = String(fundAccount.id);
  if (existing?.razorpayx_fund_account_id && existing.razorpayx_fund_account_id !== fundAccountId) {
    try {
      await razorpayX('PATCH', `/fund_accounts/${existing.razorpayx_fund_account_id}`, { active: false });
    } catch (err) {
      console.warn('[PAYOUTS] could not deactivate the old fund account (ignored)', { storeId, error: (err as Error).message });
    }
  }

  const validation = await razorpayX('POST', '/fund_accounts/validations', {
    account_number: storePayoutsConfig().accountNumber,
    fund_account: { id: fundAccountId },
    // The penny drop is for bank accounts; a UPI ID validation takes no amount.
    ...(method === 'bank_account' ? { amount: VALIDATION_AMOUNT_PAISE, currency: 'INR' } : {}),
    notes: { store_id: storeId },
  });

  const now = new Date().toISOString();
  const row = {
    store_id: storeId,
    razorpayx_contact_id: contactId,
    razorpayx_fund_account_id: fundAccountId,
    method,
    vpa: upiId,
    bank_fingerprint: fingerprint,
    account_last4: account ? account.slice(-4) : null,
    ifsc,
    holder_name: holder,
    validation_id: String(validation.id),
    validation_status: 'pending' as const,
    validated_name: null,
    validated_at: null,
    failure_reason: null,
    name_accepted_by: null,
    registered_by: adminId ?? null,
    updated_at: now,
  };
  const { data: saved, error } = await supabaseAdmin.from('store_payout_accounts').upsert(row, { onConflict: 'store_id' }).select('*').single();
  if (error) throw error;

  // Small validations often complete synchronously.
  if (validation.status && validation.status !== 'created') {
    return (await applyValidationResult(validation)) ?? (saved as PayoutAccount);
  }
  return saved as PayoutAccount;
}

/** Books a fund-account validation result (webhook or refresh). */
export async function applyValidationResult(validation: any): Promise<PayoutAccount | null> {
  const validationId = String(validation?.id || '');
  if (!validationId) return null;
  const { data: account, error } = await supabaseAdmin
    .from('store_payout_accounts')
    .select('*')
    .eq('validation_id', validationId)
    .maybeSingle();
  if (error) throw error;
  if (!account) {
    console.warn('[PAYOUTS] validation result for an unknown/replaced registration', { validationId });
    return null;
  }
  const acct = account as PayoutAccount;
  const status = String(validation.status || '');
  if (status !== 'completed' && status !== 'failed') return acct; // still running

  const registeredName: string | null = validation.results?.registered_name ?? null;
  const accountActive = status === 'completed' && validation.results?.account_status === 'active';
  let next: PayoutAccount['validation_status'];
  let reason: string | null = null;
  if (!accountActive) {
    next = 'failed';
    reason = status === 'failed' ? 'The bank could not validate this account.' : `Account status: ${validation.results?.account_status ?? 'unknown'}`;
  } else if (registeredName && !namesMatch(registeredName, acct.holder_name)) {
    next = 'name_mismatch';
    reason = `The bank has "${registeredName}" on this account.`;
  } else {
    next = 'verified';
  }

  const { data: updated, error: updateErr } = await supabaseAdmin
    .from('store_payout_accounts')
    .update({
      validation_status: next,
      validated_name: registeredName,
      validated_at: new Date().toISOString(),
      failure_reason: reason,
      updated_at: new Date().toISOString(),
    })
    .eq('store_id', acct.store_id)
    .eq('validation_id', validationId)
    .eq('validation_status', 'pending')
    .select('*');
  if (updateErr) throw updateErr;
  return (updated?.[0] as PayoutAccount | undefined) ?? (await getPayoutAccount(acct.store_id));
}

export async function refreshValidation(storeId: string): Promise<PayoutAccount> {
  assertReady();
  const account = await getPayoutAccount(storeId);
  if (!account?.validation_id) throw new PayoutError('This store has not been registered yet.', 404);
  if (account.validation_status !== 'pending') return account;
  const validation = await razorpayX('GET', `/fund_accounts/validations/${account.validation_id}`);
  return (await applyValidationResult(validation)) ?? account;
}

/** An admin checked the passbook and accepts the bank's spelling of the name. */
export async function acceptValidatedName(storeId: string, adminId: string | undefined): Promise<PayoutAccount> {
  const { data, error } = await supabaseAdmin
    .from('store_payout_accounts')
    .update({ validation_status: 'verified', name_accepted_by: adminId ?? null, failure_reason: null, updated_at: new Date().toISOString() })
    .eq('store_id', storeId)
    .eq('validation_status', 'name_mismatch')
    .select('*');
  if (error) throw error;
  if (!data?.length) throw new PayoutError('There is no name mismatch to accept for this store.');
  return data[0] as PayoutAccount;
}

// ── Batches ─────────────────────────────────────────────────────────────────

export type PayoutBatch = {
  id: string;
  store_id: string;
  amount: number | string;
  gross_amount: number | string;
  commission_amount: number | string;
  commission_percent: number | string;
  line_count: number;
  status: 'draft' | 'processing' | 'processed' | 'failed' | 'reversed' | 'cancelled';
  razorpayx_fund_account_id: string | null;
  razorpayx_payout_id: string | null;
  razorpayx_status: string | null;
  mode: string | null;
  utr: string | null;
  failure_reason: string | null;
  send_attempts: number;
  created_at: string;
  approved_at: string | null;
  processed_at: string | null;
};

export async function getBatch(batchId: string): Promise<PayoutBatch> {
  const { data, error } = await supabaseAdmin.from('store_payout_batches').select('*').eq('id', batchId).maybeSingle();
  if (error) throw error;
  if (!data) throw new PayoutError('Payout batch not found', 404);
  return data as PayoutBatch;
}

/**
 * Drafts one batch per verified store with everything delivered (and past
 * the hold period) that hasn't been paid yet. Moves no money.
 */
export async function prepareBatches(storeIds: string[] | undefined, adminId: string | undefined) {
  assertReady();
  const cfg = storePayoutsConfig();
  let query = supabaseAdmin.from('store_payout_accounts').select('store_id').eq('validation_status', 'verified');
  if (storeIds?.length) query = query.in('store_id', storeIds);
  const { data: accounts, error } = await query;
  if (error) throw error;

  const deliveredBefore = new Date(Date.now() - cfg.holdHours * 3600_000).toISOString();
  // Stores are independent (the function locks per store), so they run together.
  const results = await Promise.all(((accounts || []) as Array<{ store_id: string }>).map(async ({ store_id }) => {
    const { data: batch, error: rpcErr } = await supabaseAdmin.rpc('prepare_store_payout_batch', {
      p_store_id: store_id,
      p_delivered_before: deliveredBefore,
      p_commission_percent: cfg.commissionPercent,
      p_created_by: adminId ?? null,
    });
    if (rpcErr) {
      if (String((rpcErr as { message?: string }).message || '').includes('BATCH_ALREADY_OPEN')) {
        return { store_id, skipped: 'A payout for this store is already prepared or in progress.' };
      }
      throw rpcErr;
    }
    // A plpgsql function returning a NULL composite comes back as all-null fields.
    if (batch && (batch as PayoutBatch).id) return { store_id, batch: batch as PayoutBatch };
    return { store_id, skipped: 'Nothing delivered and unpaid yet.' };
  }));
  const created = results.flatMap((r) => ('batch' in r && r.batch ? [r.batch] : []));
  const skipped = results.flatMap((r) => ('skipped' in r && r.skipped ? [{ store_id: r.store_id, reason: r.skipped }] : []));
  return { created, skipped, delivered_before: deliveredBefore };
}

const LIVE_PAYOUT_STATUSES = new Set(['queued', 'pending', 'scheduled', 'processing', 'processed']);

/** A payout an earlier, interrupted send may already have created. */
async function findExistingPayout(batchId: string): Promise<any | null> {
  const list = await razorpayX('GET', `/payouts?account_number=${encodeURIComponent(storePayoutsConfig().accountNumber)}&reference_id=${encodeURIComponent(batchId)}`);
  const items: any[] = Array.isArray(list?.items) ? list.items : [];
  return items.find((p) => p?.reference_id === batchId && LIVE_PAYOUT_STATUSES.has(String(p.status))) ?? null;
}

async function releaseLines(batchId: string) {
  // Back to the pool: the next prepared batch picks these orders up again.
  const { error } = await supabaseAdmin.from('store_payouts').delete().eq('payout_batch_id', batchId);
  if (error) throw error;
}

/**
 * Approves and sends a draft batch as one RazorpayX payout. The batch id is
 * both the idempotency key and the payout's reference_id; a batch that was
 * sent before (attempt interrupted) first adopts any payout already created
 * for it, so a retry can never pay twice.
 */
export async function sendBatch(batchId: string, adminId: string | undefined): Promise<PayoutBatch> {
  assertReady();
  const cfg = storePayoutsConfig();
  const batch = await getBatch(batchId);
  if (batch.status !== 'draft') throw new PayoutError(`This payout is already ${batch.status}.`);

  const [account, store] = await Promise.all([getPayoutAccount(batch.store_id), loadStoreBank(batch.store_id)]);
  if (!account || account.validation_status !== 'verified') {
    throw new PayoutError("The store's payout account is not verified yet.");
  }
  const method = methodOf(account);
  if (currentFingerprint(store, method) !== account.bank_fingerprint) {
    throw new PayoutError(`The store's ${method === 'vpa' ? 'UPI ID' : 'bank details'} changed since they were verified — register them again first.`);
  }
  if (method === 'vpa' && Number(batch.amount) > UPI_PAYOUT_LIMIT_RUPEES) {
    throw new PayoutError(
      `UPI payouts are limited to ₹${UPI_PAYOUT_LIMIT_RUPEES.toLocaleString('en-IN')} each and this one is ₹${Number(batch.amount).toLocaleString('en-IN')}. Register the store's bank account instead.`
    );
  }
  const mode = method === 'vpa' ? 'UPI' : cfg.mode;

  // Claim the draft (two admins clicking Send at once: exactly one wins).
  const { data: claimed, error: claimErr } = await supabaseAdmin
    .from('store_payout_batches')
    .update({
      status: 'processing',
      approved_by: adminId ?? null,
      approved_at: new Date().toISOString(),
      razorpayx_fund_account_id: account.razorpayx_fund_account_id,
      mode,
      send_attempts: batch.send_attempts + 1,
      failure_reason: null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', batchId)
    .eq('status', 'draft')
    .eq('send_attempts', batch.send_attempts)
    .select('*');
  if (claimErr) throw claimErr;
  if (!claimed?.length) throw new PayoutError('This payout was just sent by someone else.');

  try {
    const earlier = batch.send_attempts > 0 ? await findExistingPayout(batchId) : null;
    const payout = earlier ?? await razorpayX('POST', '/payouts', {
      account_number: cfg.accountNumber,
      fund_account_id: account.razorpayx_fund_account_id,
      amount: Math.round(Number(batch.amount) * 100),
      currency: 'INR',
      mode,
      purpose: 'payout',
      queue_if_low_balance: true,
      reference_id: batchId,
      narration: 'Near and Now payout',
      notes: { store_id: batch.store_id, batch_id: batchId },
    }, batchId);
    return (await applyPayoutUpdate(payout)) ?? (await getBatch(batchId));
  } catch (err) {
    // Back to draft so it can be retried — safely, see findExistingPayout.
    await supabaseAdmin
      .from('store_payout_batches')
      .update({ status: 'draft', failure_reason: (err as Error).message?.slice(0, 500) || 'Send failed', updated_at: new Date().toISOString() })
      .eq('id', batchId)
      .eq('status', 'processing')
      .is('razorpayx_payout_id', null);
    throw err;
  }
}

/** Cancels a draft that was never sent (or whose sends never reached RazorpayX). */
export async function cancelBatch(batchId: string): Promise<PayoutBatch> {
  const batch = await getBatch(batchId);
  if (batch.status !== 'draft') throw new PayoutError(`Only a prepared payout can be cancelled; this one is ${batch.status}.`);
  if (batch.send_attempts > 0) {
    assertReady();
    const earlier = await findExistingPayout(batchId);
    if (earlier) {
      await applyPayoutUpdate(earlier);
      throw new PayoutError('RazorpayX already has this payout — it cannot be cancelled here.');
    }
  }
  const { data, error } = await supabaseAdmin
    .from('store_payout_batches')
    .update({ status: 'cancelled', updated_at: new Date().toISOString() })
    .eq('id', batchId)
    .eq('status', 'draft')
    .select('*');
  if (error) throw error;
  if (!data?.length) throw new PayoutError('This payout changed meanwhile — refresh and try again.');
  await releaseLines(batchId);
  return data[0] as PayoutBatch;
}

/** Re-reads the payout from RazorpayX (when webhooks are late or not set up). */
export async function refreshBatch(batchId: string): Promise<PayoutBatch> {
  assertReady();
  const batch = await getBatch(batchId);
  if (batch.razorpayx_payout_id) {
    const payout = await razorpayX('GET', `/payouts/${batch.razorpayx_payout_id}`);
    return (await applyPayoutUpdate(payout)) ?? batch;
  }
  if (batch.send_attempts > 0) {
    const earlier = await findExistingPayout(batchId);
    if (earlier) return (await applyPayoutUpdate(earlier)) ?? batch;
  }
  return batch;
}

function mapPayoutStatus(status: string): PayoutBatch['status'] | null {
  if (status === 'processed') return 'processed';
  if (status === 'reversed') return 'reversed';
  if (status === 'failed' || status === 'rejected' || status === 'cancelled') return 'failed';
  if (LIVE_PAYOUT_STATUSES.has(status)) return 'processing';
  return null;
}

// Which batch states a payout update may move a batch out of.
const ALLOWED_FROM: Record<PayoutBatch['status'], ReadonlyArray<PayoutBatch['status']>> = {
  processing: ['draft', 'processing'],
  processed: ['draft', 'processing'],
  failed: ['draft', 'processing'],
  reversed: ['draft', 'processing', 'processed'],
  draft: [],
  cancelled: [],
};

/**
 * Books a RazorpayX payout's state onto its batch (webhook, send, refresh).
 * The batch comes from the payout's reference_id, which only sendBatch sets.
 */
export async function applyPayoutUpdate(payout: any): Promise<PayoutBatch | null> {
  const batchId: string = payout?.reference_id || payout?.notes?.batch_id || '';
  const status = String(payout?.status || '');
  if (!batchId || !payout?.id) return null;

  const { data: row, error } = await supabaseAdmin.from('store_payout_batches').select('*').eq('id', batchId).maybeSingle();
  if (error) throw error;
  if (!row) {
    console.warn('[PAYOUTS] payout update for an unknown batch', { batchId, payoutId: payout.id, status });
    return null;
  }
  const batch = row as PayoutBatch;
  if (batch.razorpayx_payout_id && batch.razorpayx_payout_id !== payout.id) {
    console.error('CRITICAL [PAYOUTS] a second RazorpayX payout exists for one batch', { batchId, known: batch.razorpayx_payout_id, other: payout.id });
    await supabaseAdmin.from('admin_notifications').insert({
      type: 'store_payout_review',
      title: 'Duplicate store payout',
      message: `Payout batch ${batchId} has a second RazorpayX payout (${payout.id}) besides ${batch.razorpayx_payout_id}. Check RazorpayX.`,
      data: { batch_id: batchId, payout_id: payout.id, known_payout_id: batch.razorpayx_payout_id },
    });
    return batch;
  }

  const next = mapPayoutStatus(status);
  const now = new Date().toISOString();
  const patch: Record<string, unknown> = { razorpayx_payout_id: payout.id, razorpayx_status: status, updated_at: now };
  if (payout.utr) patch.utr = payout.utr;
  const reason = payout.failure_reason || payout.status_details?.description;
  if (next && next !== batch.status && ALLOWED_FROM[next].includes(batch.status)) {
    patch.status = next;
    if (next === 'processed') patch.processed_at = now;
    if (next === 'failed' || next === 'reversed') patch.failure_reason = String(reason || status).slice(0, 500);
  }

  const { data: updated, error: updateErr } = await supabaseAdmin
    .from('store_payout_batches')
    .update(patch)
    .eq('id', batchId)
    .eq('status', batch.status)
    .select('*');
  if (updateErr) throw updateErr;
  if (!updated?.length) return getBatch(batchId); // moved on concurrently; the later update wins

  // A payout for a batch that was already cancelled (B41): an interrupted send
  // reached RazorpayX after all, but too late for cancelBatch to find it. The
  // batch's orders went back to the pool on cancel and may be paid again in a
  // later batch, so an admin has to look. Told once: the first update that
  // finds the batch without a payout id (later ones match it).
  if (batch.status === 'cancelled' && !batch.razorpayx_payout_id && LIVE_PAYOUT_STATUSES.has(status)) {
    console.error('CRITICAL [PAYOUTS] RazorpayX has a payout for a cancelled batch', { batchId, payoutId: payout.id, status });
    await supabaseAdmin.from('admin_notifications').insert({
      type: 'store_payout_review',
      title: 'Payout sent for a cancelled batch',
      message: `RazorpayX has payout ${payout.id} (${status}, ₹${Number(batch.amount).toFixed(2)}) for store ${batch.store_id}, but its batch ${batchId} was cancelled and its orders returned to the pool. Check they are not paid twice before sending that store's next payout.`,
      data: { batch_id: batchId, store_id: batch.store_id, payout_id: payout.id, status },
    });
  }

  const moved = patch.status as PayoutBatch['status'] | undefined;
  if (moved === 'processed') {
    const { error: linesErr } = await supabaseAdmin
      .from('store_payouts')
      .update({ status: 'paid', paid_at: now, updated_at: now })
      .eq('payout_batch_id', batchId);
    if (linesErr) throw linesErr;
  } else if (moved === 'failed' || moved === 'reversed') {
    await releaseLines(batchId);
    await supabaseAdmin.from('admin_notifications').insert({
      type: 'store_payout_review',
      title: moved === 'reversed' ? 'Store payout reversed' : 'Store payout failed',
      message: `₹${Number(batch.amount).toFixed(2)} to store ${batch.store_id} ${moved}: ${patch.failure_reason}. Its orders are back in the next payout.`,
      data: { batch_id: batchId, store_id: batch.store_id, payout_id: payout.id, status },
    });
  }
  return updated[0] as PayoutBatch;
}

/** RazorpayX webhooks (payout.* and fund_account.validation.*), from processWebhookEvent. */
export async function handleRazorpayXWebhook(event: any, eventId: string): Promise<void> {
  const type = String(event?.event || '');
  if (type.startsWith('payout.')) {
    const payout = event?.payload?.payout?.entity;
    const batch = await applyPayoutUpdate(payout);
    console.log('[PAYOUTS] webhook', { eventId, type, payoutId: payout?.id, batchId: batch?.id ?? null, batchStatus: batch?.status ?? null });
    return;
  }
  if (type.startsWith('fund_account.validation.')) {
    const payload = event?.payload || {};
    const validation =
      payload['fund_account.validation']?.entity ??
      Object.values(payload).map((v: any) => v?.entity).find((e: any) => String(e?.id || '').startsWith('fav_'));
    const account = await applyValidationResult(validation);
    console.log('[PAYOUTS] validation webhook', { eventId, type, storeId: account?.store_id ?? null, status: account?.validation_status ?? null });
  }
}

// ── Read models ─────────────────────────────────────────────────────────────

/** Admin page: every approved store's payout readiness, plus recent batches. */
export async function listForAdmin() {
  const cfg = storePayoutsConfig();
  const [{ data: stores, error: storesErr }, { data: accounts, error: accErr }, { data: batches, error: batchErr }] = await Promise.all([
    withUpiColumn((upi) =>
      supabaseAdmin
        .from('stores')
        .select(`id, name, bank_account_number, bank_ifsc_code, bank_account_holder_name${upi}`)
        .eq('is_approved', true)
        .is('deleted_at', null)
        .order('name', { ascending: true })
    ),
    supabaseAdmin.from('store_payout_accounts').select('*'),
    supabaseAdmin.from('store_payout_batches')
      .select('id, store_id, amount, gross_amount, commission_amount, line_count, status, razorpayx_status, mode, utr, failure_reason, send_attempts, created_at, approved_at, processed_at')
      .order('created_at', { ascending: false })
      .limit(200),
  ]);
  if (storesErr) throw storesErr;
  if (accErr) throw accErr;
  if (batchErr) throw batchErr;

  const accountByStore = new Map(((accounts || []) as PayoutAccount[]).map((a) => [a.store_id, a]));
  const nameByStore = new Map(((stores || []) as StoreBank[]).map((s) => [s.id, s.name]));
  // A store whose approval was taken back, or that was removed, drops out of
  // the list above but can still be owed money and have a batch (B40). Its
  // name and state are read separately, so the batch never shows as "—" and
  // the Send dialog says who and where the money goes.
  const stateByStore = new Map<string, 'approved' | 'not_approved' | 'removed'>(
    [...nameByStore.keys()].map((id) => [id, 'approved'])
  );
  const otherIds = [...new Set(((batches || []) as PayoutBatch[]).map((b) => b.store_id))].filter((id) => !nameByStore.has(id));
  if (otherIds.length) {
    const { data: others, error: othersErr } = await supabaseAdmin
      .from('stores')
      .select('id, name, is_approved, deleted_at')
      .in('id', otherIds);
    if (othersErr) throw othersErr;
    for (const s of (others || []) as Array<{ id: string; name: string | null; is_approved: boolean; deleted_at: string | null }>) {
      nameByStore.set(s.id, s.name);
      stateByStore.set(s.id, s.deleted_at ? 'removed' : s.is_approved ? 'approved' : 'not_approved');
    }
  }
  const payoutTo = (storeId: string) => {
    const a = accountByStore.get(storeId);
    return a
      ? { method: methodOf(a), account_last4: a.account_last4, ifsc: a.ifsc, upi_id: maskUpiId(a.vpa), status: a.validation_status }
      : null;
  };
  return {
    enabled: cfg.enabled,
    blocked_reason: payoutsBlockedReason(),
    config: { commission_percent: cfg.commissionPercent, hold_hours: cfg.holdHours, mode: cfg.mode },
    stores: ((stores || []) as StoreBank[]).map((s) => {
      const a = accountByStore.get(s.id);
      return {
        store_id: s.id,
        store_name: s.name,
        // Approved methods the admin can register; empty → missing_payout_fields says why.
        available_methods: availablePayoutMethods(s),
        missing_payout_fields: missingPayoutFields(s),
        upi_id: maskUpiId(s.payout_upi_id),
        account: a
          ? {
              status: a.validation_status,
              method: methodOf(a),
              account_last4: a.account_last4,
              ifsc: a.ifsc,
              upi_id: maskUpiId(a.vpa),
              holder_name: a.holder_name,
              validated_name: a.validated_name,
              failure_reason: a.failure_reason,
              name_accepted: !!a.name_accepted_by,
              // The approved details for the registered method changed (or were removed) since registering.
              details_changed: currentFingerprint(s, methodOf(a)) !== a.bank_fingerprint,
            }
          : null,
      };
    }),
    batches: ((batches || []) as PayoutBatch[]).map((b) => ({
      ...b,
      store_name: nameByStore.get(b.store_id) ?? null,
      store_state: stateByStore.get(b.store_id) ?? null,
      // Where a send would go: the store's registered account, masked.
      payout_to: payoutTo(b.store_id),
    })),
  };
}

/** Shopkeeper app: this store's payout history. */
export async function listForStore(storeId: string) {
  const [{ data: account }, { data: batches, error }] = await Promise.all([
    supabaseAdmin.from('store_payout_accounts').select('*').eq('store_id', storeId).maybeSingle(),
    supabaseAdmin.from('store_payout_batches')
      .select('id, amount, line_count, status, utr, created_at, processed_at')
      .eq('store_id', storeId)
      .neq('status', 'cancelled')
      .order('created_at', { ascending: false })
      .limit(50),
  ]);
  if (error) throw error;
  return {
    enabled: storePayoutsConfig().enabled,
    account: account
      ? {
          status: (account as PayoutAccount).validation_status,
          method: methodOf(account as PayoutAccount),
          account_last4: (account as PayoutAccount).account_last4,
          upi_id: maskUpiId((account as PayoutAccount).vpa),
        }
      : null,
    payouts: (batches || []).map((b: any) => ({
      id: b.id,
      amount: Number(b.amount),
      orders: b.line_count,
      // Shopkeepers see paid / on its way / not paid — not internal states.
      status: b.status === 'processed' ? 'paid' : b.status === 'draft' || b.status === 'processing' ? 'in_progress' : 'failed',
      utr: b.utr,
      created_at: b.created_at,
      paid_at: b.processed_at,
    })),
  };
}
