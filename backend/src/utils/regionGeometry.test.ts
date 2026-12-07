/**
 * Cluster boundaries (2026-12-07): which region a shop's location is inside
 * decides the price it sells loose items at, so the inside test, the
 * "smaller region wins" rule and the checks on a drawn boundary are pinned here.
 */
import { describe, it, expect } from 'vitest';
import {
  boundaryAreaKm2, normalizeBoundary, pointInBoundary, readBoundary, regionForPoint,
  type Boundary, type Ring,
} from './regionGeometry.js';

/** A square of `size` degrees with its south-west corner at (lng, lat). */
const square = (lng: number, lat: number, size: number): Ring => [
  [lng, lat], [lng + size, lat], [lng + size, lat + size], [lng, lat + size], [lng, lat],
];
const poly = (...rings: Ring[]): Boundary => ({ type: 'Polygon', coordinates: rings });

describe('pointInBoundary', () => {
  const garia = poly(square(88.37, 22.46, 0.02));
  it('is true inside and false outside', () => {
    expect(pointInBoundary(88.38, 22.47, garia)).toBe(true);
    expect(pointInBoundary(88.40, 22.47, garia)).toBe(false);
    expect(pointInBoundary(88.38, 22.49, garia)).toBe(false);
  });
  it('a hole is outside', () => {
    const ring = poly(square(88.37, 22.46, 0.02), square(88.375, 22.465, 0.01));
    expect(pointInBoundary(88.38, 22.47, ring)).toBe(false);
    expect(pointInBoundary(88.372, 22.462, ring)).toBe(true);
  });
  it('any piece of a MultiPolygon counts', () => {
    const two: Boundary = { type: 'MultiPolygon', coordinates: [[square(88.30, 22.40, 0.01)], [square(88.37, 22.46, 0.02)]] };
    expect(pointInBoundary(88.305, 22.405, two)).toBe(true);
    expect(pointInBoundary(88.38, 22.47, two)).toBe(true);
    expect(pointInBoundary(88.34, 22.43, two)).toBe(false);
  });
  it('works for an L-shaped (concave) region', () => {
    const l = poly([[0, 0], [2, 0], [2, 1], [1, 1], [1, 2], [0, 2], [0, 0]].map(([x, y]) => [88 + x / 100, 22 + y / 100] as [number, number]));
    expect(pointInBoundary(88.005, 22.015, l)).toBe(true);
    expect(pointInBoundary(88.015, 22.015, l)).toBe(false);
  });
});

describe('boundaryAreaKm2', () => {
  it('is close to the real area at Kolkata\'s latitude, holes taken out', () => {
    // 0.01° × 0.01° at 22.5°N is about 1.028 km × 1.113 km.
    const a = boundaryAreaKm2(poly(square(88.37, 22.495, 0.01)));
    expect(a).toBeGreaterThan(1.13);
    expect(a).toBeLessThan(1.16);
    const holed = boundaryAreaKm2(poly(square(88.37, 22.495, 0.01), square(88.372, 22.497, 0.005)));
    expect(holed).toBeCloseTo(a * 0.75, 2);
  });
});

describe('regionForPoint', () => {
  const big = { id: 'big', boundary: poly(square(88.30, 22.40, 0.10)), areaKm2: 100 };
  const small = { id: 'small', boundary: poly(square(88.34, 22.44, 0.02)), areaKm2: 4 };
  it('gives the region the point is inside, or null', () => {
    expect(regionForPoint(88.31, 22.41, [big, small])).toBe('big');
    expect(regionForPoint(88.50, 22.41, [big, small])).toBeNull();
  });
  it('where regions overlap the smaller one wins, whatever the order', () => {
    expect(regionForPoint(88.35, 22.45, [big, small])).toBe('small');
    expect(regionForPoint(88.35, 22.45, [small, big])).toBe('small');
  });
});

describe('normalizeBoundary', () => {
  it('closes the ring, drops repeated points and rounds to 6 decimals', () => {
    const b = normalizeBoundary({ type: 'Polygon', coordinates: [[[88.3700001234, 22.46], [88.39, 22.46], [88.39, 22.46], [88.39, 22.48]]] });
    expect(b).toEqual({ type: 'Polygon', coordinates: [[[88.37, 22.46], [88.39, 22.46], [88.39, 22.48], [88.37, 22.46]]] });
  });
  it('a MultiPolygon with one usable piece becomes a Polygon', () => {
    const b = normalizeBoundary({ type: 'MultiPolygon', coordinates: [[square(88.37, 22.46, 0.02)], [[[88, 22], [88, 22]]]] });
    expect(b.type).toBe('Polygon');
  });
  it.each([
    ['nothing', null],
    ['a point', { type: 'Point', coordinates: [88, 22] }],
    ['two corners', { type: 'Polygon', coordinates: [[[88.37, 22.46], [88.39, 22.46]]] }],
    ['a point off the map', { type: 'Polygon', coordinates: [[[188.37, 22.46], [88.39, 22.46], [88.39, 22.48]]] }],
    ['text for a coordinate', { type: 'Polygon', coordinates: [[['a', 22.46], [88.39, 22.46], [88.39, 22.48]]] }],
    ['a speck', { type: 'Polygon', coordinates: [square(88.37, 22.46, 0.00001)] }],
    ['half a country', { type: 'Polygon', coordinates: [square(80, 20, 5)] }],
  ])('refuses %s with a 400', (_what, input) => {
    expect(() => normalizeBoundary(input)).toThrowError(expect.objectContaining({ status: 400 }));
  });
  it('readBoundary gives null for an unusable stored value instead of throwing', () => {
    expect(readBoundary(null)).toBeNull();
    expect(readBoundary({ type: 'Polygon', coordinates: [] })).toBeNull();
    expect(readBoundary(poly(square(88.37, 22.46, 0.02)))?.type).toBe('Polygon');
  });
});
