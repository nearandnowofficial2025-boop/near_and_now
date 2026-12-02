import { supabaseAdmin } from '../config/database.js';
import { databaseService } from './database.service.js';

/**
 * Emergency shutdown ("contingency"). The state machine lives in Postgres
 * (migration 20261201020000_contingency_shutdown.sql): three different admins
 * arm it within 10 minutes of each other, a 30-second countdown follows, then
 * every store and rider is set offline, new orders are refused, and every
 * open order is cancelled. This file is the part Postgres cannot do: cancel
 * the orders through databaseService.cancelOrder, so each one gets its
 * refund, coupon release and notifications exactly as an admin cancel does.
 *
 * Nothing here runs on a timer of its own. `advance()` is called by whoever
 * looks at the state (admin panel and KeepCheck poll it every few seconds
 * while a countdown or shutdown is on) and by the one-minute scheduler tick
 * (internalTick), so a shutdown runs within a minute even if every admin
 * closes the app.
 */

export const SHUTDOWN_CUSTOMER_MESSAGE = 'Near & Now is temporarily closed. Please try again later.';
export const SHUTDOWN_CANCEL_REASON = 'Emergency platform shutdown';

const OPEN_STATUSES_FILTER = '("order_delivered","order_cancelled")';
/** How long one call may spend cancelling before it hands back (well inside the serverless limit). */
const ADVANCE_BUDGET_MS = 8_000;
const BATCH_SIZE = 40;
const CONCURRENCY = 5;

export type ContingencyState = {
  status: 'idle' | 'arming' | 'countdown' | 'executing' | 'active';
  [key: string]: unknown;
};

/** Function or table missing: the migration has not been applied, so the feature is simply off. */
function notInstalled(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const code = String(error.code ?? '');
  return code === 'PGRST202' || code === '42883' || code === '42P01' || /could not find the function/i.test(String(error.message ?? ''));
}

const IDLE: ContingencyState = { status: 'idle', votes: [], votes_needed: 3, window_seconds: 600, countdown_seconds: 30, installed: false };

export async function getState(): Promise<ContingencyState> {
  const { data, error } = await supabaseAdmin.rpc('contingency_state');
  if (error) {
    if (notInstalled(error)) return { ...IDLE, server_time: new Date().toISOString() };
    throw error;
  }
  return { ...(data as ContingencyState), installed: true };
}

// A cached answer for the hot paths (placing an order, going online). The
// database triggers are the real block; this only makes the refusal a clean
// message instead of a failed insert, so a few seconds of staleness is fine.
let cachedActive: { value: boolean; at: number } | null = null;
const ACTIVE_CACHE_MS = 20_000;

/** True while a shutdown is on. Never throws: on any error it answers false and the database trigger decides. */
export async function isShutdownActive(): Promise<boolean> {
  const now = Date.now();
  if (cachedActive && now - cachedActive.at < ACTIVE_CACHE_MS) return cachedActive.value;
  try {
    const { data, error } = await supabaseAdmin.rpc('contingency_is_active');
    const value = !error && data === true;
    cachedActive = { value, at: now };
    return value;
  } catch {
    return false;
  }
}

/** True for the error the database block raises (contingency_block_while_active). */
export function isShutdownError(error: unknown): boolean {
  const message = String((error as { message?: string } | null)?.message ?? '');
  return message.includes('PLATFORM_SHUTDOWN');
}

async function mapLimit<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next++];
        await work(item);
      }
    })
  );
}

/**
 * Moves a due shutdown forward: starts it when the countdown is over, then
 * cancels open orders for up to ADVANCE_BUDGET_MS. Safe to call from several
 * places at once: the start is one locked transaction, and a second cancel
 * of the same order is refused by cancel_customer_order before any refund.
 * Returns what it did, or null when there was nothing to do.
 */
export async function advance(): Promise<{ eventId: string; cancelled: number; failed: number; done: boolean } | null> {
  const { data: eventId, error } = await supabaseAdmin.rpc('contingency_begin_execute');
  if (error) {
    if (notInstalled(error)) return null;
    throw error;
  }
  if (!eventId) return null;
  cachedActive = { value: true, at: Date.now() };

  const deadline = Date.now() + ADVANCE_BUDGET_MS;
  let cancelled = 0;
  // Orders that would not cancel on this pass (a refund provider error, say). Kept
  // out of the next read so one stuck order cannot stall the rest.
  const failedIds = new Set<string>();
  let done = false;

  while (Date.now() < deadline) {
    let query = supabaseAdmin
      .from('customer_orders')
      .select('id')
      .not('status', 'in', OPEN_STATUSES_FILTER)
      .order('created_at', { ascending: true })
      .limit(BATCH_SIZE);
    if (failedIds.size > 0) query = query.not('id', 'in', `(${[...failedIds].join(',')})`);
    const { data: rows, error: readError } = await query;
    if (readError) throw readError;
    const ids = (rows ?? []).map((r) => (r as { id: string }).id);
    if (ids.length === 0) {
      done = failedIds.size === 0;
      break;
    }

    await mapLimit(ids, CONCURRENCY, async (orderId) => {
      if (Date.now() >= deadline) return;
      try {
        await databaseService.cancelOrder(orderId, { reason: SHUTDOWN_CANCEL_REASON, allowDriverAssigned: true });
        cancelled += 1;
      } catch (err) {
        const status = (err as { status?: number }).status;
        // 409: delivered or cancelled in the meantime (another pass, the customer). 404: gone. Not failures.
        if (status === 409 || status === 404) return;
        failedIds.add(orderId);
        console.error('[contingency] could not cancel order', orderId, err);
      }
    });
  }

  // Stuck orders do not hold the shutdown in "executing" for ever: once only
  // failures are left it is reported as complete with the failures counted.
  if (!done && failedIds.size > 0 && Date.now() < deadline) done = true;

  const { error: progressError } = await supabaseAdmin.rpc('contingency_record_progress', {
    p_event_id: eventId,
    p_cancelled: cancelled,
    p_failed: failedIds.size,
    p_done: done,
  });
  if (progressError) console.error('[contingency] could not record progress', progressError);

  return { eventId: eventId as string, cancelled, failed: failedIds.size, done };
}

export async function vote(adminId: string): Promise<ContingencyState> {
  const { data, error } = await supabaseAdmin.rpc('contingency_vote', { p_admin_id: adminId });
  if (error) throw error;
  return { ...(data as ContingencyState), installed: true };
}

export async function withdraw(adminId: string): Promise<ContingencyState> {
  const { data, error } = await supabaseAdmin.rpc('contingency_withdraw', { p_admin_id: adminId });
  if (error) throw error;
  return { ...(data as ContingencyState), installed: true };
}

export async function reset(adminId: string): Promise<ContingencyState> {
  const { data, error } = await supabaseAdmin.rpc('contingency_reset', { p_admin_id: adminId });
  if (error) throw error;
  cachedActive = { value: false, at: Date.now() };
  return { ...(data as ContingencyState), installed: true };
}

export { notInstalled as contingencyNotInstalled };
