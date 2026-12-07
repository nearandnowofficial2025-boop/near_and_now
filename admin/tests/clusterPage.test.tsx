// @vitest-environment jsdom
/**
 * Cluster page (admin, 2026-12-07). Renders the real page and the real map
 * component against a stand-in for the Google Maps script, with the API and
 * the pincode outlines stubbed. Pins what the page does, not what Google
 * draws: regions become shaded shapes in their colour, shops become dots in
 * their region's colour, and the ExpressPIN, ManualDraw and reshape flows
 * send the right thing to the backend.
 *
 * Uses react-dom directly (no testing-library), like productsPage.test.tsx.
 *
 *   npx vitest run --root admin tests
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ── A stand-in for the parts of google.maps the map component uses ──────────
const g = vi.hoisted(() => {
  type Listener = (e?: unknown) => void;
  class Emitter {
    listeners = new Map<string, Set<Listener>>();
    addListener(name: string, fn: Listener) {
      if (!this.listeners.has(name)) this.listeners.set(name, new Set());
      this.listeners.get(name)!.add(fn);
      return { remove: () => this.listeners.get(name)?.delete(fn) };
    }
    emit(name: string, e?: unknown) { [...(this.listeners.get(name) ?? [])].forEach((fn) => fn(e)); }
  }
  class LatLng {
    constructor(private a: number, private b: number) {}
    lat() { return this.a; }
    lng() { return this.b; }
  }
  class Path extends Emitter {
    constructor(public points: LatLng[]) { super(); }
    getArray() { return this.points; }
    getLength() { return this.points.length; }
    push(p: LatLng) { this.points.push(p); }
    setAt(i: number, p: LatLng) { this.points[i] = p; this.emit('set_at'); }
    removeAt(i: number) { this.points.splice(i, 1); this.emit('remove_at'); }
  }
  const state = { maps: [] as FakeMap[], polygons: [] as Shape[], polylines: [] as Shape[], circles: [] as Shape[] };
  class FakeMap extends Emitter {
    zoom = 13;
    fits: unknown[] = [];
    pans: unknown[] = [];
    options: Record<string, unknown> = {};
    constructor(public div: HTMLElement, opts: Record<string, unknown>) { super(); this.options = { ...opts }; state.maps.push(this); }
    setOptions(o: Record<string, unknown>) { Object.assign(this.options, o); }
    setMapTypeId(t: string) { this.options.mapTypeId = t; }
    getZoom() { return this.zoom; }
    setZoom(z: number) { this.zoom = z; this.emit('zoom_changed'); }
    fitBounds(b: unknown) { this.fits.push(b); }
    panTo(p: unknown) { this.pans.push(p); }
  }
  class Shape extends Emitter {
    map: unknown;
    paths: Path[] = [];
    constructor(public opts: Record<string, any>, private bucket: Shape[]) {
      super();
      this.map = opts.map;
      const raw = opts.paths ?? (opts.path ? [opts.path] : []);
      this.paths = raw.map((ring: Array<{ lat: number; lng: number }>) => new Path(ring.map((p) => new LatLng(p.lat, p.lng))));
      bucket.push(this);
    }
    setMap(m: unknown) { this.map = m; if (!m) { const i = this.bucket.indexOf(this); if (i >= 0) this.bucket.splice(i, 1); } }
    setOptions(o: Record<string, unknown>) { Object.assign(this.opts, o); }
    setPath(path: Array<{ lat: number; lng: number }>) { this.paths = [new Path(path.map((p) => new LatLng(p.lat, p.lng)))]; }
    getPath() { return this.paths[0] ?? (this.paths[0] = new Path([])); }
    getPaths() { const paths = this.paths; return { getArray: () => paths, forEach: (fn: (p: Path) => void) => paths.forEach(fn), getAt: (i: number) => paths[i] }; }
  }
  class Polygon extends Shape { constructor(o: Record<string, any>) { super(o, state.polygons); } }
  class Polyline extends Shape { constructor(o: Record<string, any>) { super(o, state.polylines); } }
  class Circle extends Shape { constructor(o: Record<string, any>) { super(o, state.circles); } }
  class OverlayView {
    panes = { overlayLayer: document.createElement('div'), overlayMouseTarget: document.createElement('div') };
    static preventMapHitsFrom() {}
    onAdd() {}
    onRemove() {}
    draw() {}
    setMap(m: unknown) {
      if (m) {
        this.panes.overlayLayer.dataset.pane = 'labels';
        this.panes.overlayMouseTarget.dataset.pane = 'dots';
        document.body.append(this.panes.overlayLayer, this.panes.overlayMouseTarget);
        this.onAdd();
        this.draw();
      } else {
        this.onRemove();
        this.panes.overlayLayer.remove();
        this.panes.overlayMouseTarget.remove();
      }
    }
    getPanes() { return this.panes; }
    getProjection() {
      return {
        fromLatLngToDivPixel: (ll: LatLng) => ({ x: ll.lng() * 1000, y: ll.lat() * 1000 }),
        fromLatLngToContainerPixel: (ll: LatLng) => ({ x: ll.lng() * 1000, y: ll.lat() * 1000 }),
        fromContainerPixelToLatLng: (p: { x: number; y: number }) => new LatLng(p.y / 1000, p.x / 1000),
      };
    }
  }
  class LatLngBounds { constructor(public sw: unknown, public ne: unknown) {} }
  class Point { constructor(public x: number, public y: number) {} }
  const maps = {
    Map: FakeMap, Polygon, Polyline, Circle, OverlayView, LatLng, LatLngBounds, Point,
    event: { addListenerOnce: (_t: unknown, _n: string, fn: () => void) => { queueMicrotask(fn); return { remove() {} }; } },
  };
  return { maps, state, LatLng };
});

vi.mock('../src/services/googleMaps', () => ({
  loadGoogleMaps: () => Promise.resolve(g.maps),
  MapsLoadError: class extends Error {},
  googleMapsKey: () => 'test',
}));
vi.mock('../src/services/supabase', () => ({ getAdminClient: () => ({}), supabase: {}, supabaseAdmin: {} }));
vi.mock('../src/services/secureAdminAuth', () => ({
  getCurrentAdmin: () => ({ id: 'a1', full_name: 'Test Admin', role: 'super_admin', status: 'active' }),
}));
vi.mock('../src/pages/admin/cluster/api', async (orig) => ({
  ...(await orig<typeof import('../src/pages/admin/cluster/api')>()),
  getClusters: vi.fn(),
  createCluster: vi.fn(),
  updateCluster: vi.fn(),
  archiveCluster: vi.fn(),
  restoreCluster: vi.fn(),
  syncClusters: vi.fn(),
}));
vi.mock('../src/services/pincodeBoundaries', () => ({
  officialPincodeShape: vi.fn(),
  officialShapesForPrefix: vi.fn(async () => []),
  pincodeShape: vi.fn(),
}));

import * as api from '../src/pages/admin/cluster/api';
import * as pins from '../src/services/pincodeBoundaries';
import ClusterPage from '../src/pages/admin/ClusterPage';
import { ToastProvider } from '../src/context/ToastContext';
import { ConfirmProvider } from '../src/context/ConfirmContext';
import type { Boundary } from '../src/utils/clusterGeo';

const mocked = vi.mocked(api);
const mockedPins = vi.mocked(pins);

const square = (lng: number, lat: number, size: number): Boundary => ({
  type: 'Polygon',
  coordinates: [[[lng, lat], [lng + size, lat], [lng + size, lat + size], [lng, lat + size], [lng, lat]]],
});
const GARIA = square(88.37, 22.46, 0.02);
const BORAL_PIN = square(88.30, 22.40, 0.02);
const NEW_PIN = square(88.42, 22.50, 0.02);

const region = (over: Record<string, unknown>) => ({
  nickname: null, tags: [], notes: null, boundary: null, boundary_source: null, boundary_updated_at: null, area_km2: null,
  archived_at: null, created_at: '2026-11-17T00:00:00Z', pincodes: [], pincodes_from_tomorrow: [], ...over,
});
const store = (over: Record<string, unknown>) => ({
  phone: '9000000000', address: 'Somewhere, Kolkata', pincode: null, online: true, approved: true, loose_price_counts: true,
  region_id: null, region_id_tomorrow: null, region_by: null, ...over,
});

const DATA = () => ({
  success: true,
  today: '2026-12-07',
  tomorrow: '2026-12-08',
  migration_ready: true,
  palette: ['#e6194b', '#3cb44b', '#4363d8'],
  regions: [
    region({ id: 'r-garia', name: 'Garia', nickname: 'G-South', color: '#e6194b', tags: ['Pilot'], boundary: GARIA, boundary_source: 'manual', area_km2: 4.5, pincodes: ['700084'], pincodes_from_tomorrow: ['700084'] }),
    region({ id: 'r-boral', name: 'Boral', color: '#3cb44b', pincodes: ['700154'], pincodes_from_tomorrow: ['700154'] }),
  ],
  stores: [
    store({ id: 's1', name: 'Alam Stores', lat: 22.47, lng: 88.38, pincode: '700154', region_id: 'r-garia', region_id_tomorrow: 'r-garia', region_by: 'boundary' }),
    store({ id: 's2', name: 'Boral Mart', lat: 22.41, lng: 88.31, pincode: '700154', online: false, region_id: 'r-boral', region_id_tomorrow: 'r-boral', region_by: 'pincode' }),
    store({ id: 's3', name: 'Lone Shop', lat: 22.51, lng: 88.43, pincode: null }),
  ],
  pending_moves: [],
});

let container: HTMLDivElement;
let root: Root;
let path = '';

function Where() {
  const loc = useLocation();
  path = loc.pathname + loc.search;
  return null;
}

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

async function renderPage(url = '/cluster') {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[url]}>
        <ToastProvider>
          <ConfirmProvider>
            <Where />
            <Routes>
              <Route path="/cluster" element={<ClusterPage />} />
              <Route path="/stores/:storeId" element={<p>store page</p>} />
            </Routes>
          </ConfirmProvider>
        </ToastProvider>
      </MemoryRouter>,
    );
  });
  await flush();
  await flush();
}

const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('button')];
const button = (text: string | RegExp) => buttons().find((b) => (typeof text === 'string' ? b.textContent?.trim() === text : text.test(b.textContent ?? '')));
const click = async (el: Element | null | undefined) => {
  expect(el).toBeTruthy();
  await act(async () => { (el as HTMLElement).click(); });
  await flush();
};
const typeInto = async (input: HTMLInputElement | null, value: string) => {
  expect(input).toBeTruthy();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(input, value);
    input!.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const text = () => document.body.textContent ?? '';
const map = () => g.state.maps.at(-1)!;
const dots = () => [...document.querySelectorAll<HTMLButtonElement>('[data-pane="dots"] button')];
const regionShapes = (color: string) => g.state.polygons.filter((p) => p.opts.fillColor === color && !p.opts.editable);
const editable = () => g.state.polygons.filter((p) => p.opts.editable);
const mapClick = async (lat: number, lng: number) => {
  await act(async () => { map().emit('click', { latLng: new g.LatLng(lat, lng) }); });
};
const confirmButton = (label: string) => [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].flatMap((d) => [...d.querySelectorAll('button')]).find((b) => b.textContent?.trim() === label);

beforeEach(() => {
  g.state.maps.length = 0;
  g.state.polygons.length = 0;
  g.state.polylines.length = 0;
  g.state.circles.length = 0;
  mocked.getClusters.mockImplementation(async () => DATA() as never);
  mocked.createCluster.mockResolvedValue({ region_id: 'r-new', valid_from: '2026-12-08', moves: [] } as never);
  mocked.updateCluster.mockResolvedValue({ region_id: 'r-garia', valid_from: '2026-12-08', moves: [] } as never);
  mockedPins.officialPincodeShape.mockImplementation(async (pin: string) =>
    pin === '700154' ? { pincode: pin, office: 'Boral SO', district: 'South 24 pgs', boundary: BORAL_PIN, quality: 'official' } : null);
  mockedPins.pincodeShape.mockImplementation(async (pin: string) =>
    pin === '700156' ? { pincode: pin, office: 'New Town SO Kolkata', district: 'North 24 pgs', boundary: NEW_PIN, quality: 'official' } : null);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.querySelectorAll('[data-pane]').forEach((n) => n.remove());
  vi.clearAllMocks();
});

describe('the map and the legend', () => {
  it('shades each region in its colour, dashed when its area comes from pincodes only', async () => {
    await renderPage();
    // Garia has a saved boundary: one solid shape. Boral has none: its pincode outline, drawn with a dashed line.
    expect(regionShapes('#e6194b')).toHaveLength(1);
    expect(regionShapes('#e6194b')[0].opts.strokeOpacity).toBeGreaterThan(0.9);
    expect(regionShapes('#3cb44b')).toHaveLength(1);
    expect(regionShapes('#3cb44b')[0].opts.strokeOpacity).toBe(0);
    expect(g.state.polylines.some((l) => l.opts.icons?.[0]?.icon?.strokeColor === '#3cb44b')).toBe(true);
    // The first view fits everything.
    expect(map().fits).toHaveLength(1);
  });

  it('draws every approved shop as a dot in its region\'s colour: solid when online, a ring when offline, grey with no region', async () => {
    await renderPage();
    const byName = (n: string) => dots().find((d) => d.title.startsWith(n))!;
    expect(dots()).toHaveLength(3);
    expect(byName('Alam Stores').style.backgroundColor).toBe('rgb(230, 25, 75)');
    expect(byName('Boral Mart').style.backgroundColor).toBe('rgb(255, 255, 255)');
    expect(byName('Boral Mart').style.border).toContain('rgb(60, 180, 75)');
    expect(byName('Boral Mart').title).toBe('Boral Mart (offline)');
    expect(byName('Lone Shop').style.backgroundColor).toBe('rgb(107, 114, 128)');
  });

  it('lists the regions with their shop counts up front', async () => {
    await renderPage();
    expect(text()).toContain('Garia');
    expect(text()).toContain('G-South');
    expect(text()).toContain('By pincode 700154');
    expect(text()).toContain('Drawn boundary');
    expect(text()).toMatch(/No region.*1 shop/);
    // One region has no boundary of its own, and says so.
    expect(text()).toContain('1 region has no boundary of its own');
  });

  it('a click on a shop shows its card with a link to its page; a double-click opens the page', async () => {
    await renderPage();
    const dot = dots().find((d) => d.title.startsWith('Alam Stores'))!;
    await click(dot);
    expect(text()).toContain('Open store page');
    expect(text()).toContain('The shop is inside the region\'s boundary.');
    expect(document.querySelector('a[href="/stores/s1?from=cluster"]')).toBeTruthy();
    await act(async () => { dots().find((d) => d.title.startsWith('Alam Stores'))!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
    await flush();
    expect(path).toBe('/stores/s1?from=cluster');
  });

  it('opens on the shop named in the link', async () => {
    await renderPage('/cluster?store=s2');
    expect(text()).toContain('Boral Mart');
    expect(text()).toContain('Its pincode 700154 belongs to the region.');
    expect(map().pans).toEqual([{ lat: 22.41, lng: 88.31 }]);
  });

  it('a click on a region opens it with its shops, and its details can be changed', async () => {
    await renderPage();
    await act(async () => { regionShapes('#e6194b')[0].emit('click'); });
    await flush();
    expect(text()).toContain('All regions');
    expect(text()).toContain('Alam Stores');
    await click(button(/^Details/));
    const nick = document.querySelector<HTMLInputElement>('#cluster-nickname')!;
    expect(nick.value).toBe('G-South');
    await typeInto(nick, 'Garia South');
    // A custom colour through the red channel.
    await typeInto(document.querySelector<HTMLInputElement>('input[aria-label="Red, 0 to 255"]'), '10');
    await click(button('Save details'));
    expect(mocked.updateCluster).toHaveBeenCalledWith('r-garia', { name: 'Garia', nickname: 'Garia South', color: '#0a194b', tags: ['Pilot'], notes: '' });
  });
});

describe('Add grouping region', () => {
  it('ExpressPIN: a pincode becomes the region, after asking whether to adjust it by hand', async () => {
    await renderPage();
    await click(button('Add grouping region'));
    expect(text()).toContain('ExpressPIN');
    expect(text()).toContain('ManualDraw');
    await click(button(/^ExpressPIN/));
    await typeInto(document.querySelector<HTMLInputElement>('#cluster-pin'), '700156');
    await click(button('Find'));
    expect(text()).toContain('Official outline');
    expect(text()).toContain('New Town SO Kolkata');
    expect(text()).toContain('Do you want to adjust the boundary by hand?');
    // The outline is previewed on the map in the new region's colour (the first one nobody uses).
    expect(g.state.polygons.some((p) => p.opts.fillColor === '#4363d8')).toBe(true);
    // Lone Shop is inside this pincode.
    expect(text()).toMatch(/1Shops inside/);

    await click(button('No, use it as it is'));
    const name = document.querySelector<HTMLInputElement>('#cluster-name')!;
    expect(name.value).toBe('New Town'); // from the post office name
    await click(button('Create region'));
    // Lone Shop changes region, so the page asks first.
    expect(text()).toContain('1 approved shop will change region from 08 Dec 2026');
    await click(confirmButton('Create region'));
    expect(mocked.createCluster).toHaveBeenCalledTimes(1);
    expect(mocked.createCluster.mock.calls[0][0]).toMatchObject({
      name: 'New Town', color: '#4363d8', pincodes: ['700156'], boundary_source: 'pincode', boundary: NEW_PIN,
    });
  });

  it('ExpressPIN: says so when a pincode has no area, and refuses what is not a pincode', async () => {
    await renderPage();
    await click(button('Add grouping region'));
    await click(button(/^ExpressPIN/));
    await typeInto(document.querySelector<HTMLInputElement>('#cluster-pin'), '700999');
    await click(button('Find'));
    expect(text()).toContain('No area could be found for 700999');
    expect(button('No, use it as it is')).toBeUndefined();
    await typeInto(document.querySelector<HTMLInputElement>('#cluster-pin'), '70099');
    await click(button('Find'));
    expect(mockedPins.pincodeShape).toHaveBeenCalledTimes(1);
  });

  it('ExpressPIN then "adjust it": the outline gets handles and the saved boundary is the reshaped one', async () => {
    await renderPage();
    await click(button('Add grouping region'));
    await click(button(/^ExpressPIN/));
    await typeInto(document.querySelector<HTMLInputElement>('#cluster-pin'), '700156');
    await click(button('Find'));
    await click(button('Yes, adjust it'));
    expect(editable()).toHaveLength(1);
    // Drag one corner outwards.
    await act(async () => { editable()[0].paths[0].setAt(2, new g.LatLng(22.53, 88.45)); });
    await flush();
    expect(button('Undo')!.disabled).toBe(false);
    await click(button('Continue'));
    await click(button('Create region'));
    await click(confirmButton('Create region'));
    const body = mocked.createCluster.mock.calls[0][0];
    expect(body.boundary_source).toBe('manual');
    expect((body.boundary as Boundary).coordinates[0]).toContainEqual([88.45, 22.53]);
    expect(body.pincodes).toEqual(['700156']);
  });

  it('ManualDraw corner by corner: clicks become corners, the shape closes, and the shops inside are counted', async () => {
    await renderPage();
    await click(button('Add grouping region'));
    await click(button(/^ManualDraw/));
    await click(button('Corner by corner'));
    expect(button(/^Close shape/)!.disabled).toBe(true);
    // A triangle around Lone Shop (22.51, 88.43).
    await mapClick(22.49, 88.41);
    await mapClick(22.49, 88.46);
    await mapClick(22.54, 88.43);
    await flush();
    expect(button(/^Close shape/)!.textContent).toContain('3 corners');
    await click(button(/^Close shape/));
    expect(editable()).toHaveLength(1);
    expect(text()).toMatch(/1Shops inside/);
    expect(text()).toContain('1 shop will change region from 08 Dec 2026');
    expect(text()).toContain('Lone Shop');

    // The details are required before it can be created.
    await click(button('Continue'));
    await click(button('Create region'));
    expect(mocked.createCluster).not.toHaveBeenCalled();
    await typeInto(document.querySelector<HTMLInputElement>('#cluster-name'), 'Lake Side');
    await click(button('Create region'));
    await click(confirmButton('Create region'));
    const body = mocked.createCluster.mock.calls[0][0];
    expect(body).toMatchObject({ name: 'Lake Side', boundary_source: 'manual', pincodes: [] });
    expect((body.boundary as Boundary).coordinates[0]).toEqual([[88.41, 22.49], [88.46, 22.49], [88.43, 22.54], [88.41, 22.49]]);
  });

  it('ManualDraw: undo removes the last corner', async () => {
    await renderPage();
    await click(button('Add grouping region'));
    await click(button(/^ManualDraw/));
    await click(button('Corner by corner'));
    await mapClick(22.49, 88.41);
    await mapClick(22.49, 88.46);
    await flush();
    await click(button('Undo corner'));
    expect(button(/^Close shape/)!.textContent).toContain('1 corner');
  });

  it('cancelling leaves everything as it was', async () => {
    await renderPage();
    const before = g.state.polygons.length;
    await click(button('Add grouping region'));
    await click(button(/^ManualDraw/));
    await click(document.querySelector('button[aria-label="Cancel"]'));
    expect(text()).toContain('Reading the map');
    expect(g.state.polygons.length).toBe(before);
    expect(mocked.createCluster).not.toHaveBeenCalled();
  });
});

describe('reshaping an existing region', () => {
  it('Edit boundary puts handles on it; a moved corner is saved, after asking about the shop it now leaves out', async () => {
    await renderPage();
    await act(async () => { regionShapes('#e6194b')[0].emit('click'); });
    await flush();
    await click(button('Edit boundary'));
    expect(editable()).toHaveLength(1);
    // The region is no longer drawn as a plain shape while it is being reshaped.
    expect(regionShapes('#e6194b')).toHaveLength(0);
    // Shrink it so Alam Stores (22.47, 88.38) falls outside: move the two eastern corners west.
    await act(async () => {
      editable()[0].paths[0].setAt(1, new g.LatLng(22.46, 88.375));
      editable()[0].paths[0].setAt(2, new g.LatLng(22.48, 88.375));
    });
    await flush();
    expect(text()).toMatch(/0Shops inside/);
    // Its pincode belongs to Boral, so outside Garia's boundary it becomes a Boral shop.
    expect(text()).toContain('Alam Stores: Garia to Boral');
    await click(button('Save boundary'));
    await click(confirmButton('Save boundary'));
    expect(mocked.updateCluster).toHaveBeenCalledTimes(1);
    const [id, body] = mocked.updateCluster.mock.calls[0];
    expect(id).toBe('r-garia');
    expect(body.boundary_source).toBe('manual');
    expect((body.boundary as Boundary).coordinates[0]).toEqual([[88.37, 22.46], [88.375, 22.46], [88.375, 22.48], [88.37, 22.48], [88.37, 22.46]]);
  });

  it('undo puts the corner back', async () => {
    await renderPage();
    await act(async () => { regionShapes('#e6194b')[0].emit('click'); });
    await flush();
    await click(button('Edit boundary'));
    await act(async () => { editable()[0].paths[0].setAt(1, new g.LatLng(22.46, 88.375)); });
    await flush();
    await click(button('Undo'));
    expect(editable()[0].paths[0].getArray().map((p) => [p.lng(), p.lat()])).toEqual([[88.37, 22.46], [88.39, 22.46], [88.39, 22.48], [88.37, 22.48]]);
    expect(button('Undo')!.disabled).toBe(true);
  });

  it('a region with only pincodes can take its pincode outline as its boundary', async () => {
    await renderPage();
    await act(async () => { regionShapes('#3cb44b')[0].emit('click'); });
    await flush();
    await click(button('Use pincode outline'));
    // Boral Mart is already in Boral, so nothing moves and nothing is asked.
    expect(mocked.updateCluster).toHaveBeenCalledWith('r-boral', { boundary: BORAL_PIN, boundary_source: 'pincode' });
  });
});

describe('read-only states', () => {
  it('before the migration is applied the page says so and offers no editing', async () => {
    mocked.getClusters.mockImplementation(async () => ({ ...DATA(), migration_ready: false }) as never);
    await renderPage();
    expect(text()).toContain('The database is not ready for Cluster');
    expect(button('Add grouping region')).toBeUndefined();
  });

  it('shops that are not yet in the region they are inside can be synced', async () => {
    mocked.getClusters.mockImplementation(async () => ({ ...DATA(), pending_moves: [{ store_id: 's3', name: 'Lone Shop', from_region_id: null, to_region_id: 'r-garia' }] }) as never);
    mocked.syncClusters.mockResolvedValue({ valid_from: '2026-12-08', moves: [] } as never);
    await renderPage();
    expect(text()).toContain('1 shop is not yet in the region whose boundary it is inside');
    expect(text()).toContain('Lone Shop (No region to Garia)');
    await click(button('Sync now'));
    expect(mocked.syncClusters).toHaveBeenCalledTimes(1);
  });
});

describe('full screen', () => {
  it('the map and its panel cover the window, with adding still at hand, and Esc or the button leaves it', async () => {
    await renderPage();
    const fixed = () => document.querySelector('.fixed.inset-0');
    expect(fixed()).toBeNull();
    await click(button('Full screen'));
    expect(fixed()).not.toBeNull();
    expect(fixed()?.textContent).toContain('Regions');
    expect(fixed()?.textContent).toContain('Add grouping region');
    await click(button('Exit full screen'));
    expect(fixed()).toBeNull();

    await click(button('Full screen'));
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
    expect(fixed()).toBeNull();
  });
});
