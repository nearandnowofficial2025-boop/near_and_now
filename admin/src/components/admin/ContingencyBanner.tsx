/**
 * Emergency shutdown banner. Rendered once by AdminLayout, above every page.
 *
 * Hidden while nothing is going on. It appears when:
 *   - admins are arming the shutdown (amber: who has armed, how many of 3)
 *   - the 30-second countdown is running (red, with Abort)
 *   - the shutdown has run (red, with Master Reset)
 * Master Reset exists only while a shutdown is on; there is no way to reach
 * it otherwise. Arming is done from the KeepCheck app.
 *
 * State comes from GET /api/admin/contingency (backend
 * controllers/adminContingency.controller.ts), which also runs a shutdown
 * whose countdown is over, so an open panel helps it run on time.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Power, RotateCcw, ShieldAlert } from 'lucide-react';
import { Button, Modal } from '../ui';
import { adminAuthHeaders } from '../../services/adminService';
import { apiUrl } from '../../utils/apiBase';
import { useToast } from '../../context/ToastContext';

type Vote = { admin_id: string; name: string; voted_at: string; expires_at: string };
type Stats = { stores_offline?: number; riders_offline?: number; orders_cancelled?: number; orders_failed?: number };
type State = {
  status: 'idle' | 'arming' | 'countdown' | 'executing' | 'active';
  votes?: Vote[];
  votes_needed?: number;
  executes_at?: string | null;
  executed_at?: string | null;
  server_time?: string;
  stats?: Stats;
  can_reset?: boolean;
  can_trigger?: boolean;
  /** Set when the shutdown was due but could not run. */
  run_error?: string;
};

/**
 * Every 2 s while a shutdown is being armed, counting down or running, so an Abort is never late; every 10 s
 * otherwise. It was 2 s always, which made this the busiest API route (30 calls a minute per open admin tab,
 * each a function run plus ~4 DB calls) for a banner that is almost always hidden (O1,
 * docs/bug-register-2026-12.md). The countdown starts only on the third arming, by which time the fast
 * cadence is on; at worst an all-at-once arming shows 10 s late, leaving 20 s of the 30 s countdown.
 * Paused while the tab is hidden.
 */
const POLL_ACTIVE_MS = 2_000;
const POLL_IDLE_MS = 10_000;
const pollDelay = (status: State['status']) =>
  status === 'arming' || status === 'countdown' || status === 'executing' ? POLL_ACTIVE_MS : POLL_IDLE_MS;

async function call(path: string, method: 'GET' | 'POST', body?: unknown): Promise<State> {
  const res = await fetch(apiUrl(`/api/admin/contingency${path}`), {
    method,
    headers: { ...adminAuthHeaders(), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.contingency) throw new Error(json?.error || `Request failed (${res.status})`);
  return json.contingency as State;
}

const ContingencyBanner = () => {
  const { showToast } = useToast();
  const [state, setState] = useState<State>({ status: 'idle' });
  // Server clock minus this browser's clock, so the countdown is right on a machine whose clock is off.
  const [skewMs, setSkewMs] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [resetOpen, setResetOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  const apply = useCallback((next: State) => {
    setState(next);
    if (next.server_time) setSkewMs(Date.parse(next.server_time) - Date.now());
  }, []);

  // Poll. A failed poll keeps the last known state: a network blip must not hide a live shutdown.
  useEffect(() => {
    let stopped = false;
    let lastStatus: State['status'] = 'idle';
    const tick = async () => {
      if (!document.hidden) {
        try {
          const next = await call('', 'GET');
          if (stopped) return;
          lastStatus = next.status;
          apply(next);
        } catch {
          // Keep what is on screen.
        }
      }
      if (!stopped) timer.current = window.setTimeout(tick, pollDelay(lastStatus));
    };
    void tick();
    return () => {
      stopped = true;
      window.clearTimeout(timer.current);
    };
  }, [apply]);

  // One-second clock, only while a countdown is on screen.
  useEffect(() => {
    if (state.status !== 'countdown') return;
    const id = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(id);
  }, [state.status]);

  const abort = async () => {
    setBusy(true);
    try {
      apply(await call('/withdraw', 'POST'));
      showToast('Shutdown aborted', 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not abort', 'error', 6000);
    } finally {
      setBusy(false);
    }
  };

  const reset = async () => {
    setBusy(true);
    try {
      const next = await call('/reset', 'POST', { confirm: 'RESET' });
      apply(next);
      setResetOpen(false);
      setTyped('');
      const restored = (next as State & { stores_restored?: number }).stores_restored ?? 0;
      showToast(`Shutdown ended. ${restored} ${restored === 1 ? 'store is' : 'stores are'} back online.`, 'success', 8000);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not reset', 'error', 6000);
    } finally {
      setBusy(false);
    }
  };

  if (state.status === 'idle') return null;

  const votes = state.votes ?? [];
  const needed = state.votes_needed ?? 3;
  const stats = state.stats ?? {};

  if (state.status === 'arming') {
    return (
      <div role="status" className="flex items-center gap-3 border-b border-amber-300 bg-amber-50 px-6 py-2.5 text-sm text-amber-900">
        <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
        <p className="min-w-0 flex-1">
          <span className="font-semibold">
            Emergency shutdown armed by {votes.length} of {needed} admins.
          </span>{' '}
          {votes.map((v) => v.name).join(', ')}. It starts when {needed} admins have armed it within 10 minutes of each other.
        </p>
      </div>
    );
  }

  if (state.status === 'countdown') {
    const left = state.executes_at ? Math.max(0, Math.ceil((Date.parse(state.executes_at) - (now + skewMs)) / 1000)) : 0;
    return (
      <div role="alert" className="flex items-center gap-4 border-b border-red-700 bg-red-600 px-6 py-3 text-white">
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white font-mono text-lg font-bold tabular-nums text-red-700">
          {left}
        </span>
        <p className="min-w-0 flex-1 text-sm">
          <span className="block text-base font-semibold">Emergency shutdown in {left} {left === 1 ? 'second' : 'seconds'}</span>
          {state.run_error ?? 'Every store and rider will go offline and every open order will be cancelled.'}
        </p>
        {state.can_trigger ? (
          <Button variant="secondary" onClick={abort} loading={busy}>
            Abort
          </Button>
        ) : null}
      </div>
    );
  }

  // executing | active
  const running = state.status === 'executing';
  return (
    <>
      <div role="alert" className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-red-800 bg-red-700 px-6 py-3 text-white">
        <Power className="h-5 w-5 shrink-0" aria-hidden="true" />
        <p className="min-w-0 flex-1 text-sm">
          <span className="block text-base font-semibold">
            {running ? 'Emergency shutdown in progress' : 'Emergency shutdown is on'}
          </span>
          {stats.stores_offline ?? 0} stores and {stats.riders_offline ?? 0} riders set offline · {stats.orders_cancelled ?? 0} orders cancelled
          {running ? ' so far' : ''}
          {stats.orders_failed ? ` · ${stats.orders_failed} could not be cancelled, check Orders` : ''}. No new orders can be placed.
        </p>
        {state.can_reset ? (
          <button
            type="button"
            onClick={() => setResetOpen(true)}
            className="inline-flex items-center gap-2 rounded-md bg-white px-4 py-2 text-sm font-semibold text-red-700 shadow-sm transition-colors hover:bg-red-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-red-700"
          >
            <RotateCcw className="h-4 w-4" aria-hidden="true" />
            Master Reset
          </button>
        ) : (
          <span className="text-xs text-red-100">An admin or super admin can end it with Master Reset.</span>
        )}
      </div>

      <Modal
        open={resetOpen}
        onClose={() => (busy ? undefined : setResetOpen(false))}
        title="End the emergency shutdown?"
        size="md"
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setResetOpen(false)} disabled={busy}>
              Keep it on
            </Button>
            <Button variant="danger" onClick={reset} loading={busy} disabled={typed.trim().toUpperCase() !== 'RESET'}>
              Master Reset
            </Button>
          </div>
        }
      >
        <div className="space-y-4 text-sm text-gray-700">
          <div className="flex gap-3 rounded-md border border-amber-200 bg-amber-50 p-3 text-amber-900">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <p>
              Customers will be able to order again at once. The stores that were online before the shutdown go back online. Riders
              go online themselves. Cancelled orders stay cancelled.
            </p>
          </div>
          <label className="block">
            <span className="mb-1 block font-medium text-gray-900">Type RESET to confirm</span>
            <input
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              className="w-full rounded-md border border-gray-300 px-3 py-2 font-mono text-sm uppercase tracking-widest focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500/30"
            />
          </label>
        </div>
      </Modal>
    </>
  );
};

export default ContingencyBanner;
