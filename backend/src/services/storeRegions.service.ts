/**
 * Which price region a shop is in (2026-12-07).
 *
 * A shop is in the region whose Cluster boundary its location is inside
 * (price_region_stores, written here); a shop inside no boundary is in its
 * pincode's region (price_region_pincodes). Both are dated and a change always
 * applies from a given day, so prices never jump in the middle of a day. The
 * database function loose_region_of_store() reads the same two tables.
 *
 * This module only reads and writes those tables; the loose price rules
 * (loosePrices.service.ts) and the Cluster page (clusters.service.ts) sit on
 * top of it.
 */
import { supabaseAdmin } from '../config/database.js';
import { fetchAllRows } from '../utils/fetchAllRows.js';
import { boundaryAreaKm2, readBoundary, regionForPoint, type BoundedRegion } from '../utils/regionGeometry.js';

/** "That table/column does not exist": the Cluster migration has not been run yet. */
export function clusterMigrationMissing(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  if (['42P01', '42703', 'PGRST204', 'PGRST205'].includes(String(error.code))) return true;
  return /price_region_stores|boundary|archived_at/.test(error.message ?? '') && /does not exist|could not find/i.test(error.message ?? '');
}

/** pincode → region id (or null) on `date`, from the dated mapping. */
export async function regionPincodesOn(date: string): Promise<Map<string, string | null>> {
  const { data, error } = await supabaseAdmin
    .from('price_region_pincodes')
    .select('pincode, valid_from, region_id')
    .lte('valid_from', date)
    .order('valid_from', { ascending: true });
  if (error) throw error;
  const out = new Map<string, string | null>();
  for (const r of (data ?? []) as Array<{ pincode: string; region_id: string | null }>) out.set(r.pincode, r.region_id);
  return out;
}

/**
 * store id → the region its boundary row gives on `date` (null = inside no
 * boundary from that row's date). A shop with no row is not in the map.
 * Empty before the migration is run, which is the old pincode-only behaviour.
 */
export async function storeBoundaryRegionsOn(date: string): Promise<Map<string, string | null>> {
  let rows: Array<{ store_id: string; region_id: string | null }>;
  try {
    rows = await fetchAllRows<{ store_id: string; region_id: string | null }>((from, to) =>
      supabaseAdmin
        .from('price_region_stores')
        .select('store_id, valid_from, region_id')
        .lte('valid_from', date)
        .order('valid_from', { ascending: true })
        .order('store_id', { ascending: true })
        .range(from, to)
    );
  } catch (err) {
    if (clusterMigrationMissing(err as { code?: string; message?: string })) return new Map();
    throw err;
  }
  const out = new Map<string, string | null>();
  for (const r of rows) out.set(r.store_id, r.region_id);
  return out;
}

/** The region a shop is in, given both lookups: its boundary's, else its pincode's, else none. */
export function resolveRegion(
  storeId: string,
  pincode: string | null | undefined,
  byBoundary: Map<string, string | null>,
  byPincode: Map<string, string | null>
): string | null {
  return byBoundary.get(storeId) ?? (pincode ? byPincode.get(pincode) ?? null : null);
}

/** Both lookups for a day, and a function that answers for one shop. */
export async function regionResolverOn(date: string) {
  const [byPincode, byBoundary] = await Promise.all([regionPincodesOn(date), storeBoundaryRegionsOn(date)]);
  return {
    byPincode,
    byBoundary,
    regionOf: (storeId: string, pincode: string | null | undefined) => resolveRegion(storeId, pincode, byBoundary, byPincode),
  };
}

export type StoreMove = { store_id: string; name: string; from_region_id: string | null; to_region_id: string | null };

type SyncStore = { id: string; name: string; pincode: string | null; latitude: number | string | null; longitude: number | string | null };

/** Every region that takes shops by boundary: not archived, with a usable boundary. */
export async function boundedRegions(): Promise<BoundedRegion[]> {
  const { data, error } = await supabaseAdmin.from('price_regions').select('*');
  if (error) throw error;
  const out: BoundedRegion[] = [];
  for (const r of (data ?? []) as Array<{ id: string; boundary?: unknown; archived_at?: string | null }>) {
    if (r.archived_at) continue;
    const boundary = readBoundary(r.boundary);
    if (boundary) out.push({ id: r.id, boundary, areaKm2: boundaryAreaKm2(boundary) });
  }
  return out;
}

/**
 * What saving the current boundaries would change from `validFrom`: for every
 * shop, the boundary it is inside now against the boundary row that would
 * apply on that day. `regions` can be passed to try boundaries that are not
 * saved yet (the map's preview).
 */
export async function planStoreRegions(validFrom: string, regions?: BoundedRegion[]) {
  const [bounded, stores, resolver] = await Promise.all([
    regions ? Promise.resolve(regions) : boundedRegions(),
    fetchAllRows<SyncStore>((from, to) =>
      supabaseAdmin
        .from('stores')
        .select('id, name, pincode, latitude, longitude')
        .is('deleted_at', null)
        .order('id', { ascending: true })
        .range(from, to)
    ),
    regionResolverOn(validFrom),
  ]);

  const writes: Array<{ store_id: string; region_id: string | null }> = [];
  const moves: StoreMove[] = [];
  for (const s of stores) {
    const lat = Number(s.latitude);
    const lng = Number(s.longitude);
    const located = s.latitude != null && s.longitude != null && Number.isFinite(lat) && Number.isFinite(lng);
    const target = located ? regionForPoint(lng, lat, bounded) : null;
    const hasRow = resolver.byBoundary.has(s.id);
    const current = resolver.byBoundary.get(s.id) ?? null;
    // No row and inside nothing: the pincode already decides, nothing to write.
    if (current === target && (hasRow || target === null)) continue;
    if (!hasRow && target === null) continue;
    writes.push({ store_id: s.id, region_id: target });
    const before = resolver.regionOf(s.id, s.pincode);
    const after = target ?? (s.pincode ? resolver.byPincode.get(s.pincode) ?? null : null);
    if (before !== after) moves.push({ store_id: s.id, name: s.name, from_region_id: before, to_region_id: after });
  }
  return { valid_from: validFrom, writes, moves };
}

/**
 * Brings price_region_stores in line with the saved boundaries from
 * `validFrom`. Safe to run any number of times: it writes only the shops whose
 * boundary changed. Returns the shops whose region (and so price) changes.
 */
export async function syncStoreRegions(validFrom: string, adminId: string | null): Promise<{ valid_from: string; moves: StoreMove[]; written: number }> {
  const plan = await planStoreRegions(validFrom);
  if (plan.writes.length) {
    const { error } = await supabaseAdmin.from('price_region_stores').upsert(
      plan.writes.map((w) => ({ ...w, valid_from: validFrom, created_by: adminId })),
      { onConflict: 'store_id,valid_from' }
    );
    if (error) throw error;
  }
  return { valid_from: validFrom, moves: plan.moves, written: plan.writes.length };
}
