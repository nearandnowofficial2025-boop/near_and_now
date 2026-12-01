/**
 * Emergency shutdown (2026-12-01): the Node side of it. The state machine
 * (three armings in 10 minutes, the 30-second countdown, the offline switch,
 * the order block and Master Reset) is SQL and was tested against a real
 * Postgres. These pin what only Node does: cancel every open order through
 * databaseService.cancelOrder with the admin override, count what happened,
 * and stay off, without throwing, when the migration is not applied.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { supabaseAdmin } from '../config/database.js';
import { databaseService } from './database.service.js';
import { AppError } from '../utils/httpError.js';
import { installFakeSupabase, hasFilter, type Result } from '../test/fakeSupabase.js';
import * as contingency from './contingency.service.js';

const ok = (data: unknown): Result => ({ data, error: null });

let cancelSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  cancelSpy = vi.spyOn(databaseService, 'cancelOrder').mockResolvedValue(undefined as never);
});
afterEach(() => vi.restoreAllMocks());

describe('contingency.advance', () => {
  it('does nothing when no shutdown is due', async () => {
    const fake = installFakeSupabase(supabaseAdmin, () => undefined); // begin_execute -> null
    expect(await contingency.advance()).toBeNull();
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(fake.on('customer_orders')).toHaveLength(0);
  });

  it('cancels every open order with the admin override, then reports the shutdown complete', async () => {
    let reads = 0;
    const fake = installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'rpc:contingency_begin_execute') return ok('evt-1');
      if (c.table === 'customer_orders') return ok(reads++ === 0 ? [{ id: 'o1' }, { id: 'o2' }, { id: 'o3' }] : []);
      return undefined;
    });

    const result = await contingency.advance();

    expect(result).toEqual({ eventId: 'evt-1', cancelled: 3, failed: 0, done: true });
    expect(cancelSpy).toHaveBeenCalledTimes(3);
    expect(cancelSpy).toHaveBeenCalledWith('o1', { reason: contingency.SHUTDOWN_CANCEL_REASON, allowDriverAssigned: true });
    // Only open orders are read: delivered and cancelled ones are filtered out.
    expect(hasFilter(fake.on('customer_orders')[0], 'not', 'status', 'in', '("order_delivered","order_cancelled")')).toBe(true);
    expect(fake.on('rpc:contingency_record_progress')[0].payload).toEqual({ p_event_id: 'evt-1', p_cancelled: 3, p_failed: 0, p_done: true });
  });

  it('an order delivered or cancelled meanwhile is not a failure; a real failure is counted and does not stall the rest', async () => {
    cancelSpy.mockImplementation(async (id: string) => {
      if (id === 'gone') throw new AppError('Order is already cancelled', 409);
      if (id === 'stuck') throw new Error('refund provider down');
      return undefined as never;
    });
    let reads = 0;
    const fake = installFakeSupabase(supabaseAdmin, (c) => {
      if (c.table === 'rpc:contingency_begin_execute') return ok('evt-2');
      if (c.table === 'customer_orders') return ok(reads++ === 0 ? [{ id: 'gone' }, { id: 'stuck' }, { id: 'fine' }] : []);
      return undefined;
    });

    const result = await contingency.advance();

    expect(result).toEqual({ eventId: 'evt-2', cancelled: 1, failed: 1, done: true });
    // The stuck order is left out of the next read instead of being retried in a loop.
    expect(hasFilter(fake.on('customer_orders')[1], 'not', 'id', 'in', '(stuck)')).toBe(true);
  });

  it('stays off without throwing when the migration is not applied', async () => {
    installFakeSupabase(supabaseAdmin, (c) =>
      c.table.startsWith('rpc:') ? { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } } : undefined
    );
    expect(await contingency.advance()).toBeNull();
    expect((await contingency.getState()).status).toBe('idle');
    expect((await contingency.getState()).installed).toBe(false);
  });
});
