/**
 * Cluster (2026-12-07): the pure logic behind the admin Cluster map, kept here
 * so it is unit-tested. Boundaries are GeoJSON Polygons or MultiPolygons with
 * [lng, lat] points.
 *
 * The inside test, the area formula and the "smaller region wins" rule are the
 * same as backend/src/utils/regionGeometry.ts, which is what a save is checked
 * against; here they drive the live preview while a boundary is being drawn.
 */

export type Position = [number, number];
export type Ring = Position[];
export type Boundary =
  | { type: 'Polygon'; coordinates: Ring[] }
  | { type: 'MultiPolygon'; coordinates: Ring[][] };

export type LatLng = { lat: number; lng: number };
export type Bounds = { minLng: number; minLat: number; maxLng: number; maxLat: number };

const KM_PER_DEG_LAT = 111.32;

/** The polygons of a boundary, each a list of rings (outer first, then holes). */
export function polygonsOf(boundary: Boundary): Ring[][] {
  return boundary.type === 'Polygon' ? [boundary.coordinates] : boundary.coordinates;
}

/** A boundary from polygons: a Polygon for one, a MultiPolygon for several, null for none. */
export function boundaryFromPolygons(polys: Ring[][]): Boundary | null {
  const usable = polys.filter((rings) => rings.length > 0 && rings[0].length >= 4);
  if (!usable.length) return null;
  return usable.length === 1 ? { type: 'Polygon', coordinates: usable[0] } : { type: 'MultiPolygon', coordinates: usable };
}

/** Several boundaries shown as one (a region with more than one pincode). Pieces are kept side by side, not merged. */
export function combineBoundaries(list: Array<Boundary | null | undefined>): Boundary | null {
  return boundaryFromPolygons(list.flatMap((b) => (b ? polygonsOf(b) : [])));
}

function ringAreaKm2(ring: Ring): number {
  if (ring.length < 4) return 0;
  const lat0 = ring.reduce((t, p) => t + p[1], 0) / ring.length;
  const kx = KM_PER_DEG_LAT * Math.cos((lat0 * Math.PI) / 180);
  let twice = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    twice += ring[j][0] * kx * (ring[i][1] * KM_PER_DEG_LAT) - ring[i][0] * kx * (ring[j][1] * KM_PER_DEG_LAT);
  }
  return Math.abs(twice) / 2;
}

/** Area in km²: outer rings minus their holes. */
export function boundaryAreaKm2(boundary: Boundary): number {
  let total = 0;
  for (const rings of polygonsOf(boundary)) {
    rings.forEach((ring, i) => { total += (i === 0 ? 1 : -1) * ringAreaKm2(ring); });
  }
  return Math.max(total, 0);
}

function inRing(lng: number, lat: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Whether a point is inside the boundary (inside an outer ring and not in one of its holes). */
export function pointInBoundary(lng: number, lat: number, boundary: Boundary): boolean {
  for (const rings of polygonsOf(boundary)) {
    if (!rings.length || !inRing(lng, lat, rings[0])) continue;
    if (!rings.slice(1).some((hole) => inRing(lng, lat, hole))) return true;
  }
  return false;
}

export type BoundedRegion = { id: string; boundary: Boundary; areaKm2: number };

/** The region whose boundary holds the point; where several do, the smallest (ties: the lower id). */
export function regionForPoint(lng: number, lat: number, regions: BoundedRegion[]): string | null {
  let best: BoundedRegion | null = null;
  for (const r of regions) {
    if (!pointInBoundary(lng, lat, r.boundary)) continue;
    if (!best || r.areaKm2 < best.areaKm2 || (r.areaKm2 === best.areaKm2 && r.id < best.id)) best = r;
  }
  return best?.id ?? null;
}

/** The box around a boundary, for zooming the map to it. */
export function boundaryBounds(boundary: Boundary): Bounds | null {
  let b: Bounds | null = null;
  for (const rings of polygonsOf(boundary)) {
    for (const [lng, lat] of rings[0] ?? []) {
      if (!b) b = { minLng: lng, minLat: lat, maxLng: lng, maxLat: lat };
      else {
        b.minLng = Math.min(b.minLng, lng); b.maxLng = Math.max(b.maxLng, lng);
        b.minLat = Math.min(b.minLat, lat); b.maxLat = Math.max(b.maxLat, lat);
      }
    }
  }
  return b;
}

/** Where to put a region's name: the centre of mass of its largest piece. */
export function boundaryLabelPoint(boundary: Boundary): LatLng | null {
  let best: Ring | null = null;
  let bestArea = -1;
  for (const rings of polygonsOf(boundary)) {
    const a = ringAreaKm2(rings[0] ?? []);
    if (a > bestArea) { bestArea = a; best = rings[0] ?? null; }
  }
  if (!best || best.length < 4) return null;
  let twice = 0; let cx = 0; let cy = 0;
  for (let i = 0, j = best.length - 1; i < best.length; j = i++) {
    const cross = best[j][0] * best[i][1] - best[i][0] * best[j][1];
    twice += cross;
    cx += (best[j][0] + best[i][0]) * cross;
    cy += (best[j][1] + best[i][1]) * cross;
  }
  if (Math.abs(twice) < 1e-14) return { lng: best[0][0], lat: best[0][1] };
  return { lng: cx / (3 * twice), lat: cy / (3 * twice) };
}

/** A rectangle as a boundary (the stand-in for a pincode that has no official outline). */
export function rectangleBoundary(b: Bounds): Boundary {
  return {
    type: 'Polygon',
    coordinates: [[[b.minLng, b.minLat], [b.maxLng, b.minLat], [b.maxLng, b.maxLat], [b.minLng, b.maxLat], [b.minLng, b.minLat]]],
  };
}

/** Distance in metres from p to the line a–b, on a flat projection (fine at city scale). */
function metresFromLine(p: Position, a: Position, b: Position): number {
  const kx = KM_PER_DEG_LAT * 1000 * Math.cos((p[1] * Math.PI) / 180);
  const ky = KM_PER_DEG_LAT * 1000;
  const px = p[0] * kx, py = p[1] * ky, ax = a[0] * kx, ay = a[1] * ky, bx = b[0] * kx, by = b[1] * ky;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function simplifyOpen(points: Position[], tolerance: number): Position[] {
  if (points.length <= 2) return points;
  const keep = new Array<boolean>(points.length).fill(false);
  keep[0] = keep[points.length - 1] = true;
  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop()!;
    let worst = 0; let index = -1;
    for (let i = first + 1; i < last; i++) {
      const d = metresFromLine(points[i], points[first], points[last]);
      if (d > worst) { worst = d; index = i; }
    }
    if (index !== -1 && worst > tolerance) {
      keep[index] = true;
      stack.push([first, index], [index, last]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

/**
 * Fewer points for the same outline (Douglas–Peucker): drops every point that
 * is within `toleranceMetres` of the line through its kept neighbours. Used on
 * a freehand drawing, which has a point per mouse movement. The ring comes
 * back closed; a ring that would lose its shape is returned unchanged.
 */
export function simplifyRing(ring: Ring, toleranceMetres: number): Ring {
  const open = ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1] ? ring.slice(0, -1) : ring.slice();
  if (open.length < 4) return closeRing(open);
  // Split at the point farthest from the start so the closing edge is simplified too.
  let far = 0; let farD = -1;
  for (let i = 1; i < open.length; i++) {
    const d = Math.hypot(open[i][0] - open[0][0], open[i][1] - open[0][1]);
    if (d > farD) { farD = d; far = i; }
  }
  const a = simplifyOpen(open.slice(0, far + 1), toleranceMetres);
  const b = simplifyOpen([...open.slice(far), open[0]], toleranceMetres);
  const out = [...a, ...b.slice(1, -1)];
  return out.length >= 3 ? closeRing(out) : closeRing(open);
}

/** The same boundary with every ring simplified. */
export function simplifyBoundary(boundary: Boundary, toleranceMetres: number): Boundary {
  const polys = polygonsOf(boundary).map((rings) => rings.map((r) => simplifyRing(r, toleranceMetres)));
  return boundaryFromPolygons(polys) ?? boundary;
}

/** A ring whose last point repeats its first. */
export function closeRing(points: Position[]): Ring {
  if (!points.length) return [];
  const first = points[0];
  const last = points[points.length - 1];
  return first[0] === last[0] && first[1] === last[1] ? points.slice() : [...points, [first[0], first[1]]];
}

/** How many corners a boundary has (closing points not counted). */
export function boundaryPointCount(boundary: Boundary): number {
  return polygonsOf(boundary).reduce((t, rings) => t + rings.reduce((n, r) => n + Math.max(r.length - 1, 0), 0), 0);
}

/** "0.42 km²", "3.1 km²", "128 km²". */
export function formatArea(km2: number | null | undefined): string {
  if (km2 == null || !Number.isFinite(km2)) return '—';
  if (km2 < 1) return `${km2.toFixed(2)} km²`;
  if (km2 < 100) return `${km2.toFixed(1)} km²`;
  return `${Math.round(km2)} km²`;
}

// ── Colours ──────────────────────────────────────────────────────────────────

export const HEX_RE = /^#[0-9a-f]{6}$/i;

export function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const h = HEX_RE.test(hex) ? hex.slice(1) : '808080';
  return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
}

export function rgbToHex(r: number, g: number, b: number): string {
  const part = (n: number) => Math.max(0, Math.min(255, Math.round(Number.isFinite(n) ? n : 0))).toString(16).padStart(2, '0');
  return `#${part(r)}${part(g)}${part(b)}`;
}

/** Black or white, whichever reads better on the colour. */
export function textOn(hex: string): '#111827' | '#ffffff' {
  const { r, g, b } = hexToRgb(hex);
  return (r * 299 + g * 587 + b * 114) / 1000 > 150 ? '#111827' : '#ffffff';
}

/** The first palette colour no region uses yet (else the least used). */
export function nextColor(palette: string[], used: string[]): string {
  const counts = new Map(palette.map((c) => [c.toLowerCase(), 0]));
  for (const c of used) if (counts.has(c.toLowerCase())) counts.set(c.toLowerCase(), counts.get(c.toLowerCase())! + 1);
  let best = palette[0] ?? '#19a596';
  let bestCount = Infinity;
  for (const c of palette) {
    const n = counts.get(c.toLowerCase()) ?? 0;
    if (n < bestCount) { best = c; bestCount = n; }
  }
  return best;
}

// ── Regions and shops on the map ─────────────────────────────────────────────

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
  region_by: 'boundary' | 'pincode' | null;
};

export type StoreMove = { store_id: string; name: string; from_region_id: string | null; to_region_id: string | null };

export type StoreFilter = 'approved' | 'online' | 'all';

/** The shops the map shows for a filter: approved ones (the default), only those online now, or every shop. */
export function visibleStores(stores: ClusterStore[], filter: StoreFilter): ClusterStore[] {
  const located = stores.filter((s) => s.lat != null && s.lng != null);
  if (filter === 'all') return located;
  if (filter === 'online') return located.filter((s) => s.approved && s.online);
  return located.filter((s) => s.approved);
}

/** The shops whose location is inside a boundary. */
export function storesInside(boundary: Boundary | null, stores: ClusterStore[]): ClusterStore[] {
  if (!boundary) return [];
  return stores.filter((s) => s.lat != null && s.lng != null && pointInBoundary(s.lng, s.lat, boundary));
}

/**
 * Which shops would be in a different region from tomorrow if the saved
 * boundaries were replaced by `trial` (region id → boundary; null removes a
 * region's boundary; an id not in `regions` is a new region). The same rule
 * the backend applies on save: the boundary a shop is inside, the smaller one
 * where they overlap, else its pincode's region.
 */
export function planMoves(
  regions: ClusterRegion[],
  stores: ClusterStore[],
  trial: Record<string, Boundary | null>,
  trialPincodes: Record<string, string[]> = {}
): StoreMove[] {
  const bounded: BoundedRegion[] = [];
  const pincodeRegion = new Map<string, string>();
  for (const r of regions) {
    if (r.archived_at) continue;
    const boundary = r.id in trial ? trial[r.id] : r.boundary;
    if (boundary) bounded.push({ id: r.id, boundary, areaKm2: boundaryAreaKm2(boundary) });
    for (const pin of r.id in trialPincodes ? [] : r.pincodes_from_tomorrow) pincodeRegion.set(pin, r.id);
  }
  for (const [id, boundary] of Object.entries(trial)) {
    if (boundary && !regions.some((r) => r.id === id)) bounded.push({ id, boundary, areaKm2: boundaryAreaKm2(boundary) });
  }
  // Pincodes named for a region move to it, away from whichever region had them.
  for (const [id, pins] of Object.entries(trialPincodes)) for (const pin of pins) pincodeRegion.set(pin, id);

  const moves: StoreMove[] = [];
  for (const s of stores) {
    const inside = s.lat != null && s.lng != null ? regionForPoint(s.lng, s.lat, bounded) : null;
    const after = inside ?? (s.pincode ? pincodeRegion.get(s.pincode) ?? null : null);
    if (after !== s.region_id_tomorrow) moves.push({ store_id: s.id, name: s.name, from_region_id: s.region_id_tomorrow, to_region_id: after });
  }
  return moves;
}

/** "Garia SO South 24 Parganas" → "Garia": a post office name as a region name. */
export function regionNameFromOffice(office: string): string {
  const cleaned = office.replace(/\s+/g, ' ').trim();
  const cut = cleaned.search(/\s+(S\.?O\.?|B\.?O\.?|H\.?O\.?|G\.?P\.?O\.?|P\.?O\.?)(\s|$)/i);
  const base = (cut > 0 ? cleaned.slice(0, cut) : cleaned).trim();
  return base
    .toLowerCase()
    .replace(/(^|[\s-])([a-z])/g, (_m, sep: string, ch: string) => sep + ch.toUpperCase());
}

/** Pincodes typed as "700084, 700152 700086": the valid ones without repeats, and what was not a pincode. */
export function parsePincodes(input: string): { pincodes: string[]; invalid: string[] } {
  const parts = input.split(/[\s,;]+/).map((p) => p.trim()).filter(Boolean);
  const pincodes: string[] = [];
  const invalid: string[] = [];
  for (const p of parts) {
    if (/^[1-9]\d{5}$/.test(p)) { if (!pincodes.includes(p)) pincodes.push(p); }
    else if (!invalid.includes(p)) invalid.push(p);
  }
  return { pincodes, invalid };
}
