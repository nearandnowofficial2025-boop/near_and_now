/**
 * Pincode outlines for the Cluster page's ExpressPIN.
 *
 * Google Maps does not hand out pincode outlines, so the official India Post
 * ones are shipped with the admin panel under /pincode-boundaries/, one small
 * file per three-digit prefix (700.json holds every 700xxx pincode), fetched
 * the first time a pincode with that prefix is asked for. index.json lists
 * what is covered (West Bengal and the pincodes along its border).
 *
 * A pincode that is not covered gets a rectangle from Google's geocoder
 * instead, clearly marked as approximate, for the admin to reshape by hand.
 */
import { rectangleBoundary, boundaryFromPolygons, type Boundary, type Ring } from '../utils/clusterGeo';

export type PincodeShape = {
  pincode: string;
  /** Post office name, e.g. "Garia SO South 24 Parganas". Empty for an approximate shape. */
  office: string;
  district: string;
  boundary: Boundary;
  /** official = India Post outline; approximate = a rectangle around where Google places the pincode. */
  quality: 'official' | 'approximate';
};

type PrefixFile = Record<string, { n: string; d: string; g: Ring[][] }>;

const files = new Map<string, Promise<PrefixFile>>();
let index: Promise<Record<string, number>> | null = null;

const API_ORIGIN = String(import.meta.env.VITE_API_URL || '').replace(/\/$/, '');

function coveredPrefixes(): Promise<Record<string, number>> {
  if (!index) {
    index = fetch('/pincode-boundaries/index.json')
      .then((r) => (r.ok ? r.json() : { prefixes: {} }))
      .then((j) => (j?.prefixes ?? {}) as Record<string, number>)
      .catch(() => { index = null; return {}; });
  }
  return index;
}

function prefixFile(prefix: string): Promise<PrefixFile> {
  let file = files.get(prefix);
  if (!file) {
    file = fetch(`/pincode-boundaries/${prefix}.json`)
      .then((r) => {
        if (!r.ok) throw new Error(`Could not load pincode outlines (${r.status})`);
        return r.json() as Promise<PrefixFile>;
      })
      .catch((err) => { files.delete(prefix); throw err; });
    files.set(prefix, file);
  }
  return file;
}

/** The official outline of a pincode, or null when it is not in the shipped set. */
export async function officialPincodeShape(pincode: string): Promise<PincodeShape | null> {
  const prefix = pincode.slice(0, 3);
  if (!(prefix in (await coveredPrefixes()))) return null;
  const entry = (await prefixFile(prefix))[pincode];
  const boundary = entry ? boundaryFromPolygons(entry.g) : null;
  return entry && boundary ? { pincode, office: entry.n, district: entry.d, boundary, quality: 'official' } : null;
}

/** Every official outline with the same three-digit prefix (the neighbours shown faintly on the map). */
export async function officialShapesForPrefix(prefix: string): Promise<PincodeShape[]> {
  if (!(prefix in (await coveredPrefixes()))) return [];
  const file = await prefixFile(prefix);
  const out: PincodeShape[] = [];
  for (const [pincode, entry] of Object.entries(file)) {
    const boundary = boundaryFromPolygons(entry.g);
    if (boundary) out.push({ pincode, office: entry.n, district: entry.d, boundary, quality: 'official' });
  }
  return out;
}

/** A rectangle around where Google places the pincode, or null when Google does not know it. */
export async function approximatePincodeShape(pincode: string): Promise<PincodeShape | null> {
  const res = await fetch(`${API_ORIGIN}/api/places/geocode?address=${encodeURIComponent(`${pincode}, India`)}`);
  const data = await res.json().catch(() => null);
  const hit = (data?.results ?? []).find((r: { types?: string[] }) => (r.types ?? []).includes('postal_code'));
  const box = hit?.geometry?.bounds ?? hit?.geometry?.viewport;
  if (!box?.northeast || !box?.southwest) return null;
  const district = (hit.address_components ?? []).find((c: { types?: string[] }) => (c.types ?? []).includes('administrative_area_level_3') || (c.types ?? []).includes('locality'))?.long_name ?? '';
  return {
    pincode,
    office: '',
    district,
    boundary: rectangleBoundary({
      minLng: Number(box.southwest.lng), minLat: Number(box.southwest.lat),
      maxLng: Number(box.northeast.lng), maxLat: Number(box.northeast.lat),
    }),
    quality: 'approximate',
  };
}

/** The official outline if there is one, else the approximate rectangle, else null. */
export async function pincodeShape(pincode: string): Promise<PincodeShape | null> {
  return (await officialPincodeShape(pincode)) ?? (await approximatePincodeShape(pincode).catch(() => null));
}
