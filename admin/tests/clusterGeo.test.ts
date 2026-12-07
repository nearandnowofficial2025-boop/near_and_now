/**
 * Cluster (2026-12-07): the map's own copy of "which region is a shop in" and
 * the helpers around drawing. The preview an admin sees before saving must
 * agree with what the backend then saves (backend/src/utils/regionGeometry.ts
 * has the same cases).
 */
import { describe, it, expect } from 'vitest';
import {
  boundaryAreaKm2, boundaryBounds, boundaryFromPolygons, boundaryLabelPoint, boundaryPointCount,
  combineBoundaries, formatArea, hexToRgb, nextColor, parsePincodes, planMoves, pointInBoundary, rectangleBoundary,
  regionForPoint, regionNameFromOffice, rgbToHex, simplifyRing, storesInside, textOn, visibleStores,
  type Boundary, type ClusterRegion, type ClusterStore, type Ring,
} from '../src/utils/clusterGeo';

const square = (lng: number, lat: number, size: number): Ring => [
  [lng, lat], [lng + size, lat], [lng + size, lat + size], [lng, lat + size], [lng, lat],
];
const poly = (...rings: Ring[]): Boundary => ({ type: 'Polygon', coordinates: rings });

const region = (over: Partial<ClusterRegion> & { id: string }): ClusterRegion => ({
  name: over.id, nickname: null, color: '#e6194b', tags: [], notes: null, boundary: null, boundary_source: null,
  boundary_updated_at: null, area_km2: null, archived_at: null, created_at: null, pincodes: [], pincodes_from_tomorrow: [], ...over,
});
const store = (over: Partial<ClusterStore> & { id: string }): ClusterStore => ({
  name: over.id, phone: null, address: null, pincode: null, lat: 22.47, lng: 88.38, online: true, approved: true,
  loose_price_counts: true, region_id: null, region_id_tomorrow: null, region_by: null, ...over,
});

describe('inside test and areas', () => {
  const garia = poly(square(88.37, 22.46, 0.02));
  it('inside, outside, holes and separate pieces', () => {
    expect(pointInBoundary(88.38, 22.47, garia)).toBe(true);
    expect(pointInBoundary(88.40, 22.47, garia)).toBe(false);
    expect(pointInBoundary(88.38, 22.47, poly(square(88.37, 22.46, 0.02), square(88.375, 22.465, 0.01)))).toBe(false);
    const two = combineBoundaries([poly(square(88.30, 22.40, 0.01)), null, garia])!;
    expect(two.type).toBe('MultiPolygon');
    expect(pointInBoundary(88.305, 22.405, two)).toBe(true);
    expect(pointInBoundary(88.34, 22.43, two)).toBe(false);
  });
  it('area is right for Kolkata\'s latitude', () => {
    const a = boundaryAreaKm2(poly(square(88.37, 22.495, 0.01)));
    expect(a).toBeGreaterThan(1.13);
    expect(a).toBeLessThan(1.16);
  });
  it('the smaller of two overlapping regions wins', () => {
    const big = { id: 'big', boundary: poly(square(88.30, 22.40, 0.10)), areaKm2: 100 };
    const small = { id: 'small', boundary: poly(square(88.34, 22.44, 0.02)), areaKm2: 4 };
    expect(regionForPoint(88.35, 22.45, [big, small])).toBe('small');
    expect(regionForPoint(88.31, 22.41, [small, big])).toBe('big');
    expect(regionForPoint(89, 23, [small, big])).toBeNull();
  });
  it('bounds, label point and corner count', () => {
    expect(boundaryBounds(garia)).toEqual({ minLng: 88.37, minLat: 22.46, maxLng: 88.39, maxLat: 22.48 });
    const c = boundaryLabelPoint(garia)!;
    expect(c.lng).toBeCloseTo(88.38, 5);
    expect(c.lat).toBeCloseTo(22.47, 5);
    expect(boundaryPointCount(garia)).toBe(4);
    expect(boundaryFromPolygons([])).toBeNull();
    expect(rectangleBoundary({ minLng: 1, minLat: 2, maxLng: 3, maxLat: 4 }).coordinates[0]).toHaveLength(5);
  });
});

describe('simplifyRing (freehand drawings)', () => {
  it('drops the wobble of a hand-drawn square but keeps its corners', () => {
    const ring: Ring = [];
    const step = 0.0002; // about 20 m
    for (let x = 0; x < 0.02; x += step) ring.push([88.37 + x, 22.46 + Math.sin(x * 9000) * 0.00002]);
    for (let y = 0; y < 0.02; y += step) ring.push([88.39, 22.46 + y]);
    for (let x = 0; x < 0.02; x += step) ring.push([88.39 - x, 22.48]);
    for (let y = 0; y < 0.02; y += step) ring.push([88.37, 22.48 - y]);
    const out = simplifyRing(ring, 10);
    expect(out.length).toBeLessThan(12);
    expect(out[0]).toEqual(out[out.length - 1]);
    // Same area to within 2%.
    const before = boundaryAreaKm2(poly([...ring, ring[0]]));
    expect(Math.abs(boundaryAreaKm2(poly(out)) - before) / before).toBeLessThan(0.02);
  });
  it('leaves a triangle alone', () => {
    const tri: Ring = [[88.37, 22.46], [88.39, 22.46], [88.38, 22.48], [88.37, 22.46]];
    expect(simplifyRing(tri, 50)).toEqual(tri);
  });
});

describe('planMoves (the preview before saving)', () => {
  const GARIA = poly(square(88.37, 22.46, 0.02));
  const regions = [
    region({ id: 'garia', boundary: GARIA, pincodes_from_tomorrow: ['700084'] }),
    region({ id: 'boral', pincodes_from_tomorrow: ['700154'] }),
    region({ id: 'old', archived_at: '2026-12-01', boundary: poly(square(88.0, 22.0, 1)) }),
  ];
  const stores = [
    store({ id: 'in-garia', lat: 22.47, lng: 88.38, pincode: '700154', region_id_tomorrow: 'garia' }),
    store({ id: 'by-pin', lat: 22.60, lng: 88.60, pincode: '700154', region_id_tomorrow: 'boral' }),
    store({ id: 'nowhere', lat: 22.41, lng: 88.31, pincode: null, region_id_tomorrow: null }),
  ];
  it('nothing moves when nothing changes (archived regions take no shops)', () => {
    expect(planMoves(regions, stores, {})).toEqual([]);
  });
  it('a new boundary takes the shops inside it', () => {
    expect(planMoves(regions, stores, { new: poly(square(88.30, 22.40, 0.02)) })).toEqual([
      { store_id: 'nowhere', name: 'nowhere', from_region_id: null, to_region_id: 'new' },
    ]);
  });
  it('removing a boundary hands its shops back to their pincode', () => {
    expect(planMoves(regions, stores, { garia: null })).toEqual([
      { store_id: 'in-garia', name: 'in-garia', from_region_id: 'garia', to_region_id: 'boral' },
    ]);
  });
  it('a smaller boundary drawn inside a region takes its shops', () => {
    expect(planMoves(regions, stores, { boral: poly(square(88.375, 22.465, 0.01)) })).toEqual([
      { store_id: 'in-garia', name: 'in-garia', from_region_id: 'garia', to_region_id: 'boral' },
    ]);
  });
  it('a pincode given to a new region moves the shops that were in by that pincode', () => {
    expect(planMoves(regions, stores, {}, { new: ['700154'] })).toEqual([
      { store_id: 'by-pin', name: 'by-pin', from_region_id: 'boral', to_region_id: 'new' },
    ]);
  });
  it('taking a region\'s last pincode away leaves its shops with no region', () => {
    expect(planMoves(regions, stores, {}, { boral: [] })).toEqual([
      { store_id: 'by-pin', name: 'by-pin', from_region_id: 'boral', to_region_id: null },
    ]);
  });
});

describe('shops on the map', () => {
  const stores = [
    store({ id: 'a' }), store({ id: 'b', online: false }), store({ id: 'c', approved: false }), store({ id: 'd', lat: null, lng: null }),
  ];
  it('filters by approved, online, all; shops without a location are never drawn', () => {
    expect(visibleStores(stores, 'approved').map((s) => s.id)).toEqual(['a', 'b']);
    expect(visibleStores(stores, 'online').map((s) => s.id)).toEqual(['a']);
    expect(visibleStores(stores, 'all').map((s) => s.id)).toEqual(['a', 'b', 'c']);
  });
  it('storesInside ignores shops without a location', () => {
    expect(storesInside(poly(square(88.37, 22.46, 0.02)), stores).map((s) => s.id)).toEqual(['a', 'b', 'c']);
    expect(storesInside(null, stores)).toEqual([]);
  });
});

describe('colours, names and pincodes', () => {
  it('converts between hex and RGB and clamps', () => {
    expect(hexToRgb('#3cb44b')).toEqual({ r: 60, g: 180, b: 75 });
    expect(rgbToHex(60, 180, 75)).toBe('#3cb44b');
    expect(rgbToHex(300, -5, NaN)).toBe('#ff0000');
    expect(hexToRgb('nonsense')).toEqual({ r: 128, g: 128, b: 128 });
  });
  it('picks readable text for a colour', () => {
    expect(textOn('#000075')).toBe('#ffffff');
    expect(textOn('#42d4f4')).toBe('#111827');
  });
  it('offers the first colour nobody uses, then the least used', () => {
    expect(nextColor(['#aa0000', '#00aa00', '#0000aa'], ['#AA0000'])).toBe('#00aa00');
    expect(nextColor(['#aa0000', '#00aa00'], ['#aa0000', '#00aa00', '#aa0000'])).toBe('#00aa00');
  });
  it('turns a post office name into a region name', () => {
    expect(regionNameFromOffice('Garia SO South 24 Parganas')).toBe('Garia');
    expect(regionNameFromOffice('KOLKATA GPO')).toBe('Kolkata');
    expect(regionNameFromOffice('Laskar Pur SO')).toBe('Laskar Pur');
    expect(regionNameFromOffice('Narendrapur')).toBe('Narendrapur');
  });
  it('reads typed pincodes', () => {
    expect(parsePincodes('700084, 700152 700084;12345 abc')).toEqual({ pincodes: ['700084', '700152'], invalid: ['12345', 'abc'] });
    expect(parsePincodes('  ')).toEqual({ pincodes: [], invalid: [] });
  });
  it('formats areas', () => {
    expect(formatArea(0.4239)).toBe('0.42 km²');
    expect(formatArea(3.14)).toBe('3.1 km²');
    expect(formatArea(128.4)).toBe('128 km²');
    expect(formatArea(null)).toBe('—');
  });
});
