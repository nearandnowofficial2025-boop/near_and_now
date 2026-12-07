/**
 * Cluster (2026-12-07): a shop inside a region's boundary is in that region;
 * a shop inside none is in its pincode's region; changes apply from tomorrow.
 * These tests pin the writes to price_region_stores (what the database reads
 * to price a shop) and the checks on what an admin can save.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { supabaseAdmin } from '../config/database.js';
import * as clusters from './clusters.service.js';
import * as storeRegions from './storeRegions.service.js';
import { addDays, istNow } from './loosePrices.service.js';
import { installFakeSupabase, type Call, type Result } from '../test/fakeSupabase.js';

const ok = (data: unknown): Result => ({ data, error: null });
const TOMORROW = addDays(istNow().date, 1);

const square = (lng: number, lat: number, size: number) => ({
  type: 'Polygon',
  coordinates: [[[lng, lat], [lng + size, lat], [lng + size, lat + size], [lng, lat + size], [lng, lat]]],
});
const GARIA = square(88.37, 22.46, 0.02); // holds s1
const BORAL = square(88.30, 22.40, 0.02); // holds s3

type World = {
  regions: any[];
  stores: any[];
  pincodes: any[];
  storeRows: any[];
};
const world = (over: Partial<World> = {}): World => ({
  regions: [
    { id: 'r-garia', name: 'Garia', color: '#e6194b', tags: [], boundary: GARIA, boundary_source: 'manual', archived_at: null },
    { id: 'r-boral', name: 'Boral', color: '#3cb44b', tags: [], boundary: null, archived_at: null },
  ],
  stores: [
    { id: 's1', name: 'Inside Garia', pincode: '700154', latitude: 22.47, longitude: 88.38, is_active: true, is_approved: true },
    { id: 's2', name: 'Outside all', pincode: '700154', latitude: 22.60, longitude: 88.60, is_active: true, is_approved: true },
    { id: 's3', name: 'No pincode', pincode: null, latitude: 22.41, longitude: 88.31, is_active: false, is_approved: true },
  ],
  pincodes: [{ pincode: '700154', valid_from: '2026-01-01', region_id: 'r-boral' }],
  storeRows: [],
  ...over,
});

function setup(w: World) {
  return installFakeSupabase(supabaseAdmin, (c: Call) => {
    if (c.table === 'price_regions' && c.op === 'select' && c.terminal) {
      const id = c.filters.find(([m, col]) => m === 'eq' && col === 'id')?.[2];
      return ok(w.regions.filter((r) => r.id === id));
    }
    if (c.table === 'price_regions' && c.op === 'select') return ok(w.regions);
    if (c.table === 'price_regions' && c.op === 'insert') return ok([{ id: 'r-new' }]);
    if (c.table === 'stores') return ok(w.stores);
    if (c.table === 'price_region_pincodes' && c.op === 'select') return ok(w.pincodes);
    if (c.table === 'price_region_stores' && c.op === 'select') return ok(w.storeRows);
    return undefined;
  });
}

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

describe('which region a shop is in', () => {
  it('the boundary it is inside comes first, then its pincode, then none', () => {
    const byBoundary = new Map<string, string | null>([['s1', 'r-garia'], ['s2', null]]);
    const byPincode = new Map<string, string | null>([['700154', 'r-boral']]);
    expect(storeRegions.resolveRegion('s1', '700154', byBoundary, byPincode)).toBe('r-garia');
    // A row saying "inside no boundary" hands the shop back to its pincode.
    expect(storeRegions.resolveRegion('s2', '700154', byBoundary, byPincode)).toBe('r-boral');
    expect(storeRegions.resolveRegion('s9', '700154', byBoundary, byPincode)).toBe('r-boral');
    expect(storeRegions.resolveRegion('s9', null, byBoundary, byPincode)).toBeNull();
    expect(storeRegions.resolveRegion('s9', '700001', byBoundary, byPincode)).toBeNull();
  });

  it('before the migration is run there are no boundary rows, not an error', async () => {
    installFakeSupabase(supabaseAdmin, (c) =>
      c.table === 'price_region_stores' ? { data: null, error: { code: '42P01', message: 'relation "price_region_stores" does not exist' } } : undefined);
    expect((await storeRegions.storeBoundaryRegionsOn(TOMORROW)).size).toBe(0);
  });
});

describe('syncStoreRegions', () => {
  it('writes a row, dated tomorrow, only for shops whose boundary changed', async () => {
    const fake = setup(world());
    const r = await storeRegions.syncStoreRegions(TOMORROW, 'a1');
    const writes = fake.on('price_region_stores', 'upsert');
    expect(writes).toHaveLength(1);
    // s1 is inside Garia; s2 and s3 are inside nothing and have no row, so nothing is written for them.
    expect(writes[0].payload).toEqual([{ store_id: 's1', region_id: 'r-garia', valid_from: TOMORROW, created_by: 'a1' }]);
    expect(r.moves).toEqual([{ store_id: 's1', name: 'Inside Garia', from_region_id: 'r-boral', to_region_id: 'r-garia' }]);
  });

  it('writes nothing when every shop is already where its boundary puts it', async () => {
    const fake = setup(world({ storeRows: [{ store_id: 's1', valid_from: '2026-12-01', region_id: 'r-garia' }] }));
    const r = await storeRegions.syncStoreRegions(TOMORROW, 'a1');
    expect(fake.on('price_region_stores', 'upsert')).toHaveLength(0);
    expect(r).toMatchObject({ written: 0, moves: [] });
  });

  it('a shop no longer inside any boundary goes back to its pincode\'s region', async () => {
    const w = world({ storeRows: [{ store_id: 's1', valid_from: '2026-12-01', region_id: 'r-garia' }] });
    w.regions[0].boundary = null; // Garia's boundary was removed
    const fake = setup(w);
    const r = await storeRegions.syncStoreRegions(TOMORROW, null);
    expect(fake.on('price_region_stores', 'upsert')[0].payload).toEqual([{ store_id: 's1', region_id: null, valid_from: TOMORROW, created_by: null }]);
    expect(r.moves).toEqual([{ store_id: 's1', name: 'Inside Garia', from_region_id: 'r-garia', to_region_id: 'r-boral' }]);
  });

  it('an archived region takes no shops', async () => {
    const w = world();
    w.regions[0].archived_at = '2026-12-06T00:00:00Z';
    const fake = setup(w);
    await storeRegions.syncStoreRegions(TOMORROW, null);
    expect(fake.on('price_region_stores', 'upsert')).toHaveLength(0);
  });
});

describe('the Cluster page data', () => {
  it('gives each shop its region today and tomorrow and says why', async () => {
    setup(world({ storeRows: [{ store_id: 's1', valid_from: TOMORROW, region_id: 'r-garia' }] }));
    const data = await clusters.getClusters();
    expect(data.migration_ready).toBe(true);
    const s1 = data.stores.find((s) => s.id === 's1')!;
    // The fake returns the same rows for both days, so the boundary row applies to both here.
    expect(s1).toMatchObject({ region_id_tomorrow: 'r-garia', region_by: 'boundary', lat: 22.47, lng: 88.38, online: true });
    expect(data.stores.find((s) => s.id === 's2')).toMatchObject({ region_id_tomorrow: 'r-boral', region_by: 'pincode' });
    expect(data.stores.find((s) => s.id === 's3')).toMatchObject({ region_id_tomorrow: null, region_by: null, online: false });
    const garia = data.regions.find((r) => r.id === 'r-garia')!;
    expect(garia.area_km2).toBeGreaterThan(4);
    expect(garia.boundary_source).toBe('manual');
    expect(data.regions.find((r) => r.id === 'r-boral')).toMatchObject({ boundary: null, pincodes: ['700154'] });
    expect(data.pending_moves).toEqual([]);
  });

  it('says so when the migration has not been applied', async () => {
    const w = world();
    w.regions = [{ id: 'r-garia', name: 'Garia' }];
    setup(w);
    const data = await clusters.getClusters();
    expect(data.migration_ready).toBe(false);
    // A colour is still handed out so the map can draw.
    expect(data.regions[0].color).toMatch(/^#[0-9a-f]{6}$/);
  });
});

describe('saving a region', () => {
  it('creates it with a cleaned boundary, assigns its pincode from tomorrow and moves the shops inside', async () => {
    const fake = setup(world());
    const r = await clusters.createCluster({
      name: '  New   Town ', nickname: 'NT', color: '#AABBCC', tags: ['Premium', 'premium', ' Fast '], notes: '',
      boundary: BORAL, boundary_source: 'pincode', pincodes: ['700156'],
    }, 'a1');
    const insert = fake.on('price_regions', 'insert')[0].payload as any;
    expect(insert).toMatchObject({ name: 'New Town', nickname: 'NT', color: '#aabbcc', tags: ['Premium', 'Fast'], notes: null, boundary_source: 'pincode', boundary_updated_by: 'a1' });
    expect(insert.boundary.type).toBe('Polygon');
    expect(fake.on('price_region_pincodes', 'upsert')[0].payload).toMatchObject({ pincode: '700156', region_id: 'r-new', valid_from: TOMORROW, created_by: 'a1' });
    expect(r).toMatchObject({ region_id: 'r-new', valid_from: TOMORROW });
  });

  it.each([
    ['no boundary and no pincode', { name: 'Empty' }, 'Draw a boundary or add a pincode for the region'],
    ['a one-letter name', { name: 'A', boundary: BORAL }, 'Region name must be 2–60 characters'],
    ['a colour that is not a colour', { name: 'Blue', color: 'blue', boundary: BORAL }, 'Pick a colour'],
    ['a bad pincode', { name: 'Pins', pincodes: ['12345'] }, '12345 is not a 6-digit pincode'],
    ['too many tags', { name: 'Tags', boundary: BORAL, tags: Array.from({ length: 13 }, (_, i) => `t${i}`) }, 'A region can have 12 tags at most'],
  ])('refuses %s', async (_what, input, message) => {
    const fake = setup(world());
    await expect(clusters.createCluster(input, 'a1')).rejects.toMatchObject({ status: 400, message });
    expect(fake.on('price_regions', 'insert')).toHaveLength(0);
  });

  it('changing only the details writes no boundary rows', async () => {
    const fake = setup(world());
    const r = await clusters.updateCluster('r-garia', { nickname: 'G', color: '#112233', tags: ['south'] }, 'a1');
    const patch = fake.on('price_regions', 'update')[0].payload as any;
    expect(patch).toMatchObject({ nickname: 'G', color: '#112233', tags: ['south'] });
    expect(patch).not.toHaveProperty('boundary');
    expect(fake.on('price_region_stores', 'upsert')).toHaveLength(0);
    expect(r.moves).toEqual([]);
  });

  it('removing the boundary is saved as null and the shops are re-synced', async () => {
    const fake = setup(world());
    await clusters.updateCluster('r-garia', { boundary: null }, 'a1');
    expect(fake.on('price_regions', 'update')[0].payload).toMatchObject({ boundary: null, boundary_source: null, boundary_updated_by: 'a1' });
    // The fake still returns the old boundary, so the sync runs and finds s1 inside it.
    expect(fake.on('price_region_stores', 'upsert')).toHaveLength(1);
  });

  it('an unknown region is a 404', async () => {
    setup(world());
    await expect(clusters.updateCluster('r-missing', { nickname: 'x' }, 'a1')).rejects.toMatchObject({ status: 404 });
  });

  it('archiving takes its pincodes away from tomorrow', async () => {
    const fake = setup(world());
    await clusters.archiveCluster('r-boral', 'a1');
    expect(fake.on('price_regions', 'update')[0].payload).toMatchObject({ archived_by: 'a1' });
    expect(fake.on('price_region_pincodes', 'upsert')[0].payload).toMatchObject({ pincode: '700154', region_id: null, valid_from: TOMORROW });
  });

  it('an archived region cannot have its area changed until it is restored', async () => {
    const w = world();
    w.regions[0].archived_at = '2026-12-06T00:00:00Z';
    setup(w);
    await expect(clusters.updateCluster('r-garia', { boundary: BORAL }, 'a1')).rejects.toMatchObject({ status: 409 });
  });
});
