/**
 * Cluster (2026-12-07): price regions as areas on a map. The admin Cluster
 * page draws a region's boundary, gives it a colour, nickname, tags and notes,
 * and sees every shop coloured by the region it is in.
 *
 * A region is still a row of price_regions, so the daily loose prices work on
 * it unchanged. What is new is the boundary: a shop inside a region's boundary
 * is in that region (the smaller region where two overlap); a shop inside no
 * boundary stays in its pincode's region. Every change to who is in which
 * region applies from the next midnight in India, like pincode changes, so a
 * price never jumps during the day. See storeRegions.service.ts.
 */
import { supabaseAdmin } from '../config/database.js';
import { AppError } from '../utils/httpError.js';
import { fetchAllRows } from '../utils/fetchAllRows.js';
import { boundaryAreaKm2, normalizeBoundary, readBoundary, type Boundary } from '../utils/regionGeometry.js';
import { addDays, assignPincode, istNow } from './loosePrices.service.js';
import { planStoreRegions, regionResolverOn, syncStoreRegions, type StoreMove } from './storeRegions.service.js';

const PINCODE_RE = /^[1-9]\d{5}$/;
const COLOR_RE = /^#[0-9a-f]{6}$/;
export const MAX_TAGS = 12;

/** Colours handed to new regions in turn, far apart enough to tell neighbours apart. */
export const CLUSTER_PALETTE = [
  '#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#008080',
  '#f032e6', '#9a6324', '#808000', '#000075', '#42d4f4', '#800000',
];

export type ClusterRegion = {
  id: string;
  name: string;
  nickname: string | null;
  color: string;
  tags: string[];
  notes: string | null;
  boundary: Boundary | null;
  boundary_source: 'pincode' | 'manual' | null;
  boundary_updated_at: string | null;
  area_km2: number | null;
  archived_at: string | null;
  created_at: string | null;
  pincodes: string[];
  pincodes_from_tomorrow: string[];
};

export type ClusterStore = {
  id: string;
  name: string;
  phone: string | null;
  address: string | null;
  pincode: string | null;
  lat: number | null;
  lng: number | null;
  online: boolean;
  approved: boolean;
  loose_price_counts: boolean;
  region_id: string | null;
  region_id_tomorrow: string | null;
  /** Why the shop is in tomorrow's region: it is inside the boundary, or its pincode belongs to it. */
  region_by: 'boundary' | 'pincode' | null;
};

type FieldInput = {
  name?: unknown; nickname?: unknown; color?: unknown; tags?: unknown; notes?: unknown;
  boundary?: unknown; boundary_source?: unknown; pincodes?: unknown;
};

function cleanName(v: unknown): string {
  const name = String(v ?? '').trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 60) throw new AppError('Region name must be 2–60 characters', 400);
  return name;
}

function cleanNickname(v: unknown): string | null {
  const nick = String(v ?? '').trim().replace(/\s+/g, ' ');
  if (!nick) return null;
  if (nick.length > 40) throw new AppError('Nickname must be 40 characters or fewer', 400);
  return nick;
}

function cleanColor(v: unknown): string {
  const color = String(v ?? '').trim().toLowerCase();
  if (!COLOR_RE.test(color)) throw new AppError('Pick a colour', 400);
  return color;
}

/** Tags trimmed, without repeats (whatever the capitals), at most 12 of up to 24 characters. */
export function cleanTags(v: unknown): string[] {
  if (v == null) return [];
  if (!Array.isArray(v)) throw new AppError('Tags must be a list', 400);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of v) {
    const tag = String(raw ?? '').trim().replace(/\s+/g, ' ');
    if (!tag) continue;
    if (tag.length > 24) throw new AppError(`Tag "${tag.slice(0, 24)}…" is too long (24 characters at most)`, 400);
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  if (out.length > MAX_TAGS) throw new AppError(`A region can have ${MAX_TAGS} tags at most`, 400);
  return out;
}

function cleanNotes(v: unknown): string | null {
  const notes = String(v ?? '').trim();
  if (!notes) return null;
  if (notes.length > 1000) throw new AppError('Notes must be 1000 characters or fewer', 400);
  return notes;
}

function cleanPincodes(v: unknown): string[] {
  if (!Array.isArray(v)) throw new AppError('Pincodes must be a list', 400);
  const pins = [...new Set(v.map((p) => String(p ?? '').trim()).filter(Boolean))];
  for (const p of pins) if (!PINCODE_RE.test(p)) throw new AppError(`${p} is not a 6-digit pincode`, 400);
  if (pins.length > 60) throw new AppError('A region can hold 60 pincodes at most', 400);
  return pins.sort();
}

function cleanSource(v: unknown): 'pincode' | 'manual' {
  return v === 'pincode' ? 'pincode' : 'manual';
}

/** "column … does not exist" on a write: the migration has not been run. */
function migrationNeeded(error: { code?: string; message?: string }): never | void {
  if (['42703', 'PGRST204', '42P01', 'PGRST205'].includes(String(error.code))) {
    throw new AppError('The Cluster database migration (20261207010000_clusters.sql) has not been applied yet.', 503);
  }
}

function tomorrowIst(): { today: string; tomorrow: string } {
  const { date: today } = istNow();
  return { today, tomorrow: addDays(today, 1) };
}

function groupPincodes(pins: Map<string, string | null>): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const [pin, region] of pins) if (region) m.set(region, [...(m.get(region) ?? []), pin]);
  return m;
}

function toRegion(row: any, index: number, today: Map<string, string[]>, tomorrow: Map<string, string[]>): ClusterRegion {
  const boundary = readBoundary(row.boundary);
  return {
    id: row.id,
    name: row.name,
    nickname: row.nickname ?? null,
    color: COLOR_RE.test(String(row.color ?? '')) ? row.color : CLUSTER_PALETTE[index % CLUSTER_PALETTE.length],
    tags: Array.isArray(row.tags) ? row.tags : [],
    notes: row.notes ?? null,
    boundary,
    boundary_source: boundary ? (row.boundary_source === 'pincode' ? 'pincode' : 'manual') : null,
    boundary_updated_at: row.boundary_updated_at ?? null,
    area_km2: boundary ? Math.round(boundaryAreaKm2(boundary) * 1000) / 1000 : null,
    archived_at: row.archived_at ?? null,
    created_at: row.created_at ?? null,
    pincodes: (today.get(row.id) ?? []).sort(),
    pincodes_from_tomorrow: (tomorrow.get(row.id) ?? []).sort(),
  };
}

/** Everything the Cluster page shows: regions, shops with their region today and tomorrow, and what a sync would move. */
export async function getClusters() {
  const { today, tomorrow } = tomorrowIst();
  const [regionsRes, stores, resolverToday, resolverTomorrow] = await Promise.all([
    supabaseAdmin.from('price_regions').select('*').order('name'),
    fetchAllRows<any>((from, to) =>
      supabaseAdmin
        .from('stores')
        .select('id, name, phone, address, pincode, latitude, longitude, is_active, is_approved, loose_price_counts')
        .is('deleted_at', null)
        .order('id', { ascending: true })
        .range(from, to)
    ),
    regionResolverOn(today),
    regionResolverOn(tomorrow),
  ]);
  if (regionsRes.error) throw regionsRes.error;
  const rows = (regionsRes.data ?? []) as any[];
  // Before the migration the new columns are simply absent from the rows.
  const migrationReady = rows.length === 0 || 'boundary' in rows[0];
  const pinsToday = groupPincodes(resolverToday.byPincode);
  const pinsTomorrow = groupPincodes(resolverTomorrow.byPincode);

  let pending: StoreMove[] = [];
  if (migrationReady) pending = (await planStoreRegions(tomorrow)).moves;

  const num = (v: unknown) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
  return {
    today,
    tomorrow,
    migration_ready: migrationReady,
    palette: CLUSTER_PALETTE,
    regions: rows.map((r, i) => toRegion(r, i, pinsToday, pinsTomorrow)),
    stores: stores
      .map((s): ClusterStore => ({
        id: s.id,
        name: s.name,
        phone: s.phone ?? null,
        address: s.address ?? null,
        pincode: s.pincode ?? null,
        lat: num(s.latitude),
        lng: num(s.longitude),
        online: s.is_active === true,
        approved: s.is_approved === true,
        loose_price_counts: s.loose_price_counts !== false,
        region_id: resolverToday.regionOf(s.id, s.pincode ?? null),
        region_id_tomorrow: resolverTomorrow.regionOf(s.id, s.pincode ?? null),
        region_by: resolverTomorrow.byBoundary.get(s.id) ? 'boundary' : resolverTomorrow.regionOf(s.id, s.pincode ?? null) ? 'pincode' : null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    // Shops that are inside a different boundary than the one saved for them
    // (they opened or moved since the last save). The nightly job fixes this
    // before the cut-off; "Sync now" on the page does it at once.
    pending_moves: pending,
  };
}

async function loadRegion(id: string): Promise<any> {
  const { data, error } = await supabaseAdmin.from('price_regions').select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!data) throw new AppError('Region not found', 404);
  return data;
}

function nameTaken(error: { code?: string }): void {
  if (error.code === '23505') throw new AppError('A region with that name already exists (it may be archived)', 409);
}

/** Sets the region's pincodes from tomorrow to exactly `pincodes`. */
async function setRegionPincodes(regionId: string, pincodes: string[], adminId: string) {
  const { tomorrow } = tomorrowIst();
  const current = groupPincodes((await regionResolverOn(tomorrow)).byPincode).get(regionId) ?? [];
  const want = new Set(pincodes);
  const have = new Set(current);
  for (const pin of pincodes) if (!have.has(pin)) await assignPincode(pin, regionId, adminId);
  for (const pin of current) if (!want.has(pin)) await assignPincode(pin, null, adminId);
}

export type ClusterChange = { region_id: string; valid_from: string; moves: StoreMove[] };

/** POST /clusters: a new region, with a boundary and/or pincodes. */
export async function createCluster(input: FieldInput, adminId: string): Promise<ClusterChange> {
  const { tomorrow } = tomorrowIst();
  const boundary = input.boundary == null ? null : normalizeBoundary(input.boundary);
  const pincodes = input.pincodes == null ? [] : cleanPincodes(input.pincodes);
  if (!boundary && !pincodes.length) throw new AppError('Draw a boundary or add a pincode for the region', 400);

  let color: string;
  if (input.color == null || input.color === '') {
    const { count } = await supabaseAdmin.from('price_regions').select('id', { count: 'exact', head: true });
    color = CLUSTER_PALETTE[(count ?? 0) % CLUSTER_PALETTE.length];
  } else {
    color = cleanColor(input.color);
  }

  const now = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from('price_regions')
    .insert({
      name: cleanName(input.name),
      nickname: cleanNickname(input.nickname),
      color,
      tags: cleanTags(input.tags),
      notes: cleanNotes(input.notes),
      boundary,
      boundary_source: boundary ? cleanSource(input.boundary_source) : null,
      boundary_updated_at: boundary ? now : null,
      boundary_updated_by: boundary ? adminId : null,
    })
    .select('id')
    .single();
  if (error) {
    nameTaken(error as { code?: string });
    migrationNeeded(error as { code?: string });
    throw error;
  }
  const regionId = (data as { id: string }).id;
  for (const pin of pincodes) await assignPincode(pin, regionId, adminId);
  const sync = await syncStoreRegions(tomorrow, adminId);
  return { region_id: regionId, valid_from: tomorrow, moves: sync.moves };
}

/** PATCH /clusters/:id: any of the details, the boundary (null removes it) and the pincodes. */
export async function updateCluster(id: string, input: FieldInput, adminId: string): Promise<ClusterChange> {
  const { tomorrow } = tomorrowIst();
  const existing = await loadRegion(id);
  const patch: Record<string, unknown> = {};
  if ('name' in input) patch.name = cleanName(input.name);
  if ('nickname' in input) patch.nickname = cleanNickname(input.nickname);
  if ('color' in input) patch.color = cleanColor(input.color);
  if ('tags' in input) patch.tags = cleanTags(input.tags);
  if ('notes' in input) patch.notes = cleanNotes(input.notes);
  const boundaryChanged = 'boundary' in input;
  if (boundaryChanged) {
    const boundary = input.boundary == null ? null : normalizeBoundary(input.boundary);
    patch.boundary = boundary;
    patch.boundary_source = boundary ? cleanSource(input.boundary_source) : null;
    patch.boundary_updated_at = new Date().toISOString();
    patch.boundary_updated_by = adminId;
  }
  const pincodes = 'pincodes' in input ? cleanPincodes(input.pincodes) : null;
  if (existing.archived_at && (boundaryChanged || pincodes)) throw new AppError('Restore the region before changing its area', 409);

  if (Object.keys(patch).length) {
    patch.updated_at = new Date().toISOString();
    const { error } = await supabaseAdmin.from('price_regions').update(patch).eq('id', id);
    if (error) {
      nameTaken(error as { code?: string });
      migrationNeeded(error as { code?: string });
      throw error;
    }
  }
  if (pincodes) await setRegionPincodes(id, pincodes, adminId);
  const moves = boundaryChanged || pincodes ? (await syncStoreRegions(tomorrow, adminId)).moves : [];
  return { region_id: id, valid_from: tomorrow, moves };
}

/** Archive: the region takes no shops from tomorrow and is hidden; its price history stays. */
export async function archiveCluster(id: string, adminId: string): Promise<ClusterChange> {
  const { tomorrow } = tomorrowIst();
  const existing = await loadRegion(id);
  if (existing.archived_at) return { region_id: id, valid_from: tomorrow, moves: [] };
  const { error } = await supabaseAdmin
    .from('price_regions')
    .update({ archived_at: new Date().toISOString(), archived_by: adminId, updated_at: new Date().toISOString() })
    .eq('id', id);
  if (error) {
    migrationNeeded(error as { code?: string });
    throw error;
  }
  await setRegionPincodes(id, [], adminId);
  const sync = await syncStoreRegions(tomorrow, adminId);
  return { region_id: id, valid_from: tomorrow, moves: sync.moves };
}

/** Restore an archived region. Its boundary takes shops again from tomorrow; its old pincodes are not put back. */
export async function restoreCluster(id: string, adminId: string): Promise<ClusterChange> {
  const { tomorrow } = tomorrowIst();
  await loadRegion(id);
  const { error } = await supabaseAdmin
    .from('price_regions')
    .update({ archived_at: null, archived_by: null, updated_at: new Date().toISOString() })
    .eq('id', id);
  if (error) {
    migrationNeeded(error as { code?: string });
    throw error;
  }
  const sync = await syncStoreRegions(tomorrow, adminId);
  return { region_id: id, valid_from: tomorrow, moves: sync.moves };
}

/** Writes the boundary rows for shops that opened or moved since the last save. */
export async function syncClusters(adminId: string): Promise<{ valid_from: string; moves: StoreMove[] }> {
  const { tomorrow } = tomorrowIst();
  const sync = await syncStoreRegions(tomorrow, adminId);
  return { valid_from: tomorrow, moves: sync.moves };
}
