import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Per-request database metrics and a per-rider request-rate alert
 * (monitoring, 2026-10-05). Logging only: nothing here changes a response.
 *
 * - `requestContext` runs each request inside `requestDbStats`, and the
 *   Supabase clients (config/database.ts) send every PostgREST/RPC/storage
 *   call through `instrumentedFetch`, so the request's log line can report
 *   how many database calls it made and how long they took in total.
 * - `runInBackground` work is started outside the request's context
 *   (`outsideRequest`), so background jobs (the order sweep, notifications)
 *   are not counted against the request that happened to start them.
 * - `recordRiderRequest` counts requests per rider per minute on this
 *   instance and logs one `rider_request_rate` warning (then at most one
 *   every 5 minutes per rider) when a rider goes over the threshold — the
 *   pattern a client-side polling loop produces. Serverless instances do not
 *   share memory, so this is a per-instance, lower-bound signal.
 */
export interface DbStats {
  calls: number;
  ms: number;
}

const requestDbStats = new AsyncLocalStorage<DbStats>();

export function runWithDbStats<T>(stats: DbStats, fn: () => T): T {
  return requestDbStats.run(stats, fn);
}

export function outsideRequest<T>(fn: () => T): T {
  return requestDbStats.exit(fn);
}

/**
 * Every call to Supabase gets a deadline. Without one, a connection that
 * stalls (a resumed instance holding a dead socket) hangs the request until
 * the app gives up 30 seconds later; with one, the call fails fast and the
 * caller's own error handling answers the app.
 */
export const DB_CALL_TIMEOUT_MS = 20_000;

/**
 * Reads made while placing an order. One stalled read used to hold the order
 * for the full 20 seconds and then fail it; normally they take well under a
 * second. The first try is cut at 4 s and asked once more. Only GET/HEAD: a
 * write (or an rpc, which is a POST) is never repeated here, because a call
 * with no answer may still have been carried out.
 */
export const CHECKOUT_READ_TIMEOUTS_MS = [4_000, 6_000];

const checkoutReads = new AsyncLocalStorage<boolean>();

/** Runs `fn` with the checkout read deadlines above. */
export function withCheckoutReads<T>(fn: () => T): T {
  return checkoutReads.run(true, fn);
}

function withDeadline(init: RequestInit | undefined, timeoutMs: number = DB_CALL_TIMEOUT_MS): RequestInit {
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
  return { ...init, signal };
}

function isRead(input: Parameters<typeof fetch>[0], init: RequestInit | undefined): boolean {
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  return method === 'GET' || method === 'HEAD';
}

/**
 * supabase-js repeats a failed GET up to 3 more times unless the error is an
 * AbortError. AbortSignal.timeout raises a TimeoutError, so a read that hit
 * the 20 s deadline was silently asked again: 4 x 20 s plus the pauses, about
 * 87 s for one stalled read, while the customer watched "Placing order". A
 * deadline is final: hand it over as the AbortError the client respects.
 */
function finalError(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err);
  return Object.assign(new Error(message, { cause: err }), { name: 'AbortError' });
}

const isDeadline = (err: unknown) => (err as { name?: string } | null)?.name === 'TimeoutError';

async function fetchDb(input: Parameters<typeof fetch>[0], init: RequestInit | undefined): Promise<Response> {
  if (!checkoutReads.getStore() || !isRead(input, init)) {
    try {
      return await fetch(input, withDeadline(init));
    } catch (err) {
      throw isDeadline(err) ? finalError(err) : err;
    }
  }
  try {
    return await fetch(input, withDeadline(init, CHECKOUT_READ_TIMEOUTS_MS[0]));
  } catch (err) {
    if (init?.signal?.aborted) throw err; // the caller gave up, not the deadline
    console.warn('[checkout] database read got no answer, asking again:', err instanceof Error ? err.message : err);
    try {
      return await fetch(input, withDeadline(init, CHECKOUT_READ_TIMEOUTS_MS[1]));
    } catch (again) {
      throw finalError(again);
    }
  }
}

export const instrumentedFetch: typeof fetch = async (input, init) => {
  const stats = requestDbStats.getStore();
  if (!stats) return fetchDb(input, init);
  const started = performance.now();
  try {
    return await fetchDb(input, init);
  } finally {
    stats.calls += 1;
    stats.ms += performance.now() - started;
  }
};

/** A rider app normally makes ~25 requests a minute; a polling loop makes hundreds. */
export const RIDER_RATE_ALERT_PER_MINUTE = 60;
const RIDER_RATE_WINDOW_MS = 60_000;
const RIDER_ALERT_COOLDOWN_MS = 5 * 60_000;

const riderWindows = new Map<string, { windowStart: number; count: number; lastAlertAt: number }>();

export function recordRiderRequest(riderId: string, now: number = Date.now()): void {
  let w = riderWindows.get(riderId);
  if (!w) {
    w = { windowStart: now, count: 0, lastAlertAt: 0 };
    riderWindows.set(riderId, w);
  }
  if (now - w.windowStart >= RIDER_RATE_WINDOW_MS) {
    w.windowStart = now;
    w.count = 0;
  }
  w.count += 1;
  if (w.count > RIDER_RATE_ALERT_PER_MINUTE && now - w.lastAlertAt >= RIDER_ALERT_COOLDOWN_MS) {
    w.lastAlertAt = now;
    console.warn(JSON.stringify({
      level: 'warn',
      alert: 'rider_request_rate',
      riderId,
      requestsLastMinute: w.count,
      threshold: RIDER_RATE_ALERT_PER_MINUTE,
    }));
  }
  // Bound memory on a long-lived instance: drop riders idle for a window.
  if (riderWindows.size > 5000) {
    for (const [id, win] of riderWindows) if (now - win.windowStart >= RIDER_RATE_WINDOW_MS) riderWindows.delete(id);
  }
}

/** Test hook. */
export function resetRiderRateWindows(): void {
  riderWindows.clear();
}
