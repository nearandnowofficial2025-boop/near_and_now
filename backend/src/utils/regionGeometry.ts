/**
 * Geometry for Cluster boundaries (2026-12-07): which region a shop's location
 * is inside. Boundaries are GeoJSON Polygons or MultiPolygons with [lng, lat]
 * points. Regions are a few kilometres across, so a flat (equirectangular)
 * projection is accurate enough for areas, and the inside test needs none.
 *
 * admin/src/utils/clusterGeo.ts holds the same inside test and area formula
 * for the live preview on the map; this file is what is saved against.
 */
import { AppError } from './httpError.js';

export type Position = [number, number];
export type Ring = Position[];
export type Boundary =
  | { type: 'Polygon'; coordinates: Ring[] }
  | { type: 'MultiPolygon'; coordinates: Ring[][] };

export const MAX_BOUNDARY_POINTS = 6000;
export const MAX_BOUNDARY_POLYGONS = 40;
/** Larger than any city: a slip of the mouse, not a region. */
export const MAX_BOUNDARY_AREA_KM2 = 5000;
/** About the size of one building: a mis-click, not a region. */
export const MIN_BOUNDARY_AREA_KM2 = 0.0005;

const KM_PER_DEG_LAT = 111.32;

/** The polygons of a boundary, each a list of rings (outer first, then holes). */
export function polygonsOf(boundary: Boundary): Ring[][] {
  return boundary.type === 'Polygon' ? [boundary.coordinates] : boundary.coordinates;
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

function cleanRing(raw: unknown): Ring {
  if (!Array.isArray(raw)) throw new AppError('The boundary is not a valid shape', 400);
  const ring: Ring = [];
  for (const p of raw) {
    if (!Array.isArray(p) || p.length < 2) throw new AppError('The boundary is not a valid shape', 400);
    const lng = Math.round(Number(p[0]) * 1e6) / 1e6;
    const lat = Math.round(Number(p[1]) * 1e6) / 1e6;
    if (!Number.isFinite(lng) || !Number.isFinite(lat) || Math.abs(lng) > 180 || Math.abs(lat) > 90) {
      throw new AppError('The boundary has a point that is not on the map', 400);
    }
    const last = ring[ring.length - 1];
    if (!last || last[0] !== lng || last[1] !== lat) ring.push([lng, lat]);
  }
  if (ring.length && (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1])) {
    ring.push([ring[0][0], ring[0][1]]);
  }
  return ring;
}

/**
 * Checks a boundary sent by the map and returns it cleaned: points rounded to
 * 6 decimals (about 10 cm), repeated points dropped, rings closed, empty
 * pieces removed. Throws a 400 with a sentence for the admin when it is not
 * a usable region.
 */
export function normalizeBoundary(input: unknown): Boundary {
  const g = input as { type?: unknown; coordinates?: unknown } | null;
  if (!g || typeof g !== 'object' || (g.type !== 'Polygon' && g.type !== 'MultiPolygon') || !Array.isArray(g.coordinates)) {
    throw new AppError('The boundary is not a valid shape', 400);
  }
  const rawPolys = (g.type === 'Polygon' ? [g.coordinates] : g.coordinates) as unknown[];
  const polys: Ring[][] = [];
  let points = 0;
  for (const rawPoly of rawPolys) {
    if (!Array.isArray(rawPoly)) throw new AppError('The boundary is not a valid shape', 400);
    const rings = rawPoly.map(cleanRing).filter((r) => r.length >= 4);
    // Without a usable outer ring the holes mean nothing.
    if (!rings.length || cleanRing(rawPoly[0]).length < 4) continue;
    if (ringAreaKm2(rings[0]) <= 0) continue;
    points += rings.reduce((t, r) => t + r.length, 0);
    polys.push(rings);
  }
  if (!polys.length) throw new AppError('Draw a boundary with at least three corners', 400);
  if (polys.length > MAX_BOUNDARY_POLYGONS) throw new AppError('The boundary has too many separate pieces', 400);
  if (points > MAX_BOUNDARY_POINTS) throw new AppError('The boundary has too many points. Simplify it and save again.', 400);
  const boundary: Boundary = polys.length === 1 ? { type: 'Polygon', coordinates: polys[0] } : { type: 'MultiPolygon', coordinates: polys };
  const area = boundaryAreaKm2(boundary);
  if (area < MIN_BOUNDARY_AREA_KM2) throw new AppError('The boundary is too small to be a region', 400);
  if (area > MAX_BOUNDARY_AREA_KM2) throw new AppError('The boundary is too large to be a region', 400);
  return boundary;
}

/** A stored boundary, or null when the column holds something unusable. */
export function readBoundary(value: unknown): Boundary | null {
  try {
    return value == null ? null : normalizeBoundary(value);
  } catch {
    return null;
  }
}
