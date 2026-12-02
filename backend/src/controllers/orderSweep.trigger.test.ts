/**
 * triggerOrderSweep (2026-10-04): on Vercel the sweep is driven by requests,
 * so it must run at most once a minute per instance however much traffic
 * arrives, and never overlap itself.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { supabaseAdmin } from '../config/database.js';
import { triggerOrderSweep } from './shopkeeper.controller.js';
import { installFakeSupabase } from '../test/fakeSupabase.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

describe('triggerOrderSweep', () => {
  it('runs once for a burst of requests, and again only after the 55 s throttle', async () => {
    // A fresh instance waits 20 s before its first sweep (it exists to answer a request), so start a minute in.
    const t0 = Date.now() + 60_000;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(t0));
    const fake = installFakeSupabase(supabaseAdmin, (c) => (c.table === 'customer_orders' ? { data: [], error: null } : undefined));
    // Each sweep starts with one read: the abandoned-payment query (columns 'id').
    const sweeps = () => fake.on('customer_orders', 'select').filter((c) => c.columns === 'id').length;

    for (let i = 0; i < 25; i++) triggerOrderSweep();
    await flush();
    expect(sweeps()).toBe(1);

    vi.setSystemTime(new Date(t0 + 54_000));
    triggerOrderSweep();
    await flush();
    expect(sweeps()).toBe(1);

    vi.setSystemTime(new Date(t0 + 56_000));
    triggerOrderSweep();
    await flush();
    expect(sweeps()).toBe(2);
  });

  it('does not sweep on the first request of a fresh instance', async () => {
    vi.resetModules();
    const fresh = await import('./shopkeeper.controller.js');
    const { supabaseAdmin: db } = await import('../config/database.js');
    const fake = installFakeSupabase(db, (c) => (c.table === 'customer_orders' ? { data: [], error: null } : undefined));
    fresh.triggerOrderSweep();
    await flush();
    expect(fake.on('customer_orders', 'select')).toHaveLength(0);
  });
});
