/**
 * The Google map of the Cluster page: regions shaded in their colour, shops as
 * dots in the colour of their region, and the tools that draw and reshape a
 * boundary.
 *
 * Google's own drawing library was retired, so drawing is done here:
 *  - Freehand: a layer over the map takes the pointer; press, drag around the
 *    area, release (like a paint program). The line is then thinned to the
 *    corners that matter.
 *  - Point by point: click each corner on the map; click the first corner
 *    again (or double-click) to close.
 *  - Edit: the boundary gets a handle on every corner. Drag a handle to move
 *    it, drag a mid-point to add a corner, right-click a corner to remove it.
 *
 * The component is driven by props; the parent owns what is selected and the
 * boundary being edited.
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Alert, Button, PageLoader } from '../../../components/ui';
import { loadGoogleMaps, MapsLoadError } from '../../../services/googleMaps';
import {
  boundaryFromPolygons,
  closeRing,
  polygonsOf,
  simplifyRing,
  textOn,
  type Boundary,
  type Bounds,
  type Position,
  type Ring,
} from '../../../utils/clusterGeo';

export type MapRegion = {
  id: string;
  label: string;
  color: string;
  boundary: Boundary | null;
  /** Drawn with a dashed outline: the area comes from pincodes, not from a saved boundary. */
  dashed: boolean;
  dimmed: boolean;
  labelAt: { lat: number; lng: number } | null;
};

export type MapStore = {
  id: string;
  name: string;
  lat: number;
  lng: number;
  color: string;
  online: boolean;
  approved: boolean;
  dimmed: boolean;
};

export type MapOutline = { pincode: string; boundary: Boundary; labelAt: { lat: number; lng: number } | null };

export type MapMode =
  | { kind: 'view' }
  | { kind: 'draw'; tool: 'freehand' | 'points'; color: string; panning: boolean }
  /** `version` changes when the parent replaces the boundary (undo, simplify, a new drawing); dragging a handle does not change it. */
  | { kind: 'edit'; boundary: Boundary; color: string; version: number };

export type ClusterMapHandle = {
  fitBounds: (bounds: Bounds) => void;
  panTo: (lat: number, lng: number, minZoom?: number) => void;
  /** Point-by-point drawing: remove the last corner. */
  undoPoint: () => void;
  /** Point-by-point drawing: close the shape now. */
  finishDrawing: () => void;
};

type Props = {
  regions: MapRegion[];
  stores: MapStore[];
  outlines: MapOutline[];
  /** A shape shown dashed on top of everything (an ExpressPIN outline before it is saved). */
  preview: { boundary: Boundary; color: string } | null;
  mode: MapMode;
  selectedRegionId: string | null;
  selectedStoreId: string | null;
  fillOpacity: number;
  showLabels: boolean;
  showStoreNames: boolean;
  mapType: 'roadmap' | 'hybrid';
  onRegionClick: (id: string) => void;
  onStoreClick: (id: string, openPage: boolean) => void;
  onOutlineClick: (pincode: string) => void;
  onBackgroundClick: () => void;
  onDrawn: (boundary: Boundary) => void;
  onDrawProgress: (corners: number) => void;
  onEditChange: (boundary: Boundary) => void;
  onReady?: () => void;
};

// South Kolkata, where the first regions are.
const DEFAULT_CENTER = { lat: 22.47, lng: 88.385 };
const DEFAULT_ZOOM = 13;

const toPath = (ring: Ring) => {
  const open = ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1] ? ring.slice(0, -1) : ring;
  return open.map(([lng, lat]) => ({ lat, lng }));
};

/** Metres per screen pixel at a latitude and zoom (Web Mercator). */
const metresPerPixel = (lat: number, zoom: number) => (156543.03392 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom;

type OverlayApi = {
  setMap: (map: google.maps.Map | null) => void;
  setStores: (stores: MapStore[], selectedId: string | null, showNames: boolean) => void;
  setLabels: (labels: Array<{ key: string; text: string; lat: number; lng: number; color: string; small?: boolean }>) => void;
  setInteractive: (on: boolean) => void;
  pixelToPosition: (x: number, y: number) => Position | null;
  positionToPixel: (p: Position) => { x: number; y: number } | null;
};

/** The layer of shop dots and region names. Built after the Maps script loads, because it extends a Maps class. */
function createOverlay(
  maps: typeof google.maps,
  handlers: { onStoreClick: (id: string, openPage: boolean) => void }
): OverlayApi {
  class DotsOverlay extends maps.OverlayView {
    dots = document.createElement('div');
    labels = document.createElement('div');
    dotItems: Array<{ el: HTMLElement; lat: number; lng: number }> = [];
    labelItems: Array<{ el: HTMLElement; lat: number; lng: number; width: number; height: number }> = [];

    onAdd() {
      const panes = this.getPanes();
      this.dots.style.position = 'absolute';
      this.labels.style.position = 'absolute';
      this.labels.style.pointerEvents = 'none';
      panes?.overlayLayer.appendChild(this.labels);
      panes?.overlayMouseTarget.appendChild(this.dots);
      // A click on a dot must not also count as a click on the map or a region.
      maps.OverlayView.preventMapHitsFrom(this.dots);
    }

    onRemove() {
      this.dots.remove();
      this.labels.remove();
    }

    draw() {
      const projection = this.getProjection();
      if (!projection) return;
      for (const item of this.dotItems) {
        const p = projection.fromLatLngToDivPixel(new maps.LatLng(item.lat, item.lng));
        if (p) item.el.style.transform = `translate(${Math.round(p.x)}px, ${Math.round(p.y)}px)`;
      }
      // Names are placed in order; one that would sit on top of an earlier one is left out until the map is zoomed in.
      const placed: Array<{ x: number; y: number; w: number; h: number }> = [];
      for (const item of this.labelItems) {
        const p = projection.fromLatLngToDivPixel(new maps.LatLng(item.lat, item.lng));
        if (!p) continue;
        const box = { x: p.x - item.width / 2, y: p.y - item.height / 2, w: item.width, h: item.height };
        const clash = placed.some((o) => box.x < o.x + o.w && o.x < box.x + box.w && box.y < o.y + o.h && o.y < box.y + box.h);
        item.el.style.display = clash ? 'none' : '';
        if (clash) continue;
        placed.push(box);
        item.el.style.transform = `translate(${Math.round(p.x)}px, ${Math.round(p.y)}px)`;
      }
    }
  }

  const overlay = new DotsOverlay();

  return {
    setMap: (map) => overlay.setMap(map),
    setInteractive: (on) => { overlay.dots.style.pointerEvents = on ? 'auto' : 'none'; },
    setStores: (stores, selectedId, showNames) => {
      overlay.dots.replaceChildren();
      overlay.dotItems = [];
      // Selected last so it sits on top of its neighbours.
      const ordered = [...stores].sort((a, b) => Number(a.id === selectedId) - Number(b.id === selectedId));
      for (const s of ordered) {
        const selected = s.id === selectedId;
        const size = selected ? 20 : 14;
        const wrap = document.createElement('div');
        wrap.style.cssText = 'position:absolute;left:0;top:0;will-change:transform;';
        const dot = document.createElement('button');
        dot.type = 'button';
        dot.title = `${s.name}${s.approved ? (s.online ? '' : ' (offline)') : ' (not approved)'}`;
        dot.setAttribute('aria-label', dot.title);
        // Online: a solid dot. Offline: a ring. Not approved: a faded square.
        dot.style.cssText = [
          'position:absolute', `width:${size}px`, `height:${size}px`, `left:${-size / 2}px`, `top:${-size / 2}px`,
          `border-radius:${s.approved ? '9999px' : '3px'}`, 'padding:0', 'cursor:pointer',
          `background-color:${s.online && s.approved ? s.color : '#ffffff'}`,
          `border:${s.online && s.approved ? '2px solid #ffffff' : `3px solid ${s.color}`}`,
          `box-shadow:0 0 0 ${selected ? 3 : 1}px ${selected ? '#111827' : 'rgba(17,24,39,0.45)'}`,
          `opacity:${s.dimmed ? 0.25 : s.approved ? 1 : 0.7}`,
        ].join(';');
        dot.addEventListener('click', (e) => { e.stopPropagation(); handlers.onStoreClick(s.id, e.metaKey || e.ctrlKey); });
        dot.addEventListener('dblclick', (e) => { e.stopPropagation(); handlers.onStoreClick(s.id, true); });
        wrap.appendChild(dot);
        if (showNames || selected) {
          const name = document.createElement('span');
          name.textContent = s.name;
          name.style.cssText = [
            'position:absolute', `left:${size / 2 + 4}px`, 'top:-9px', 'white-space:nowrap', 'pointer-events:none',
            'font:600 11px/18px Inter,system-ui,sans-serif', 'color:#111827', 'background:rgba(255,255,255,0.92)',
            'border:1px solid #e5e7eb', 'border-radius:4px', 'padding:0 5px', `opacity:${s.dimmed ? 0.4 : 1}`,
          ].join(';');
          wrap.appendChild(name);
        }
        overlay.dots.appendChild(wrap);
        overlay.dotItems.push({ el: wrap, lat: s.lat, lng: s.lng });
      }
      overlay.draw();
    },
    setLabels: (labels) => {
      overlay.labels.replaceChildren();
      overlay.labelItems = [];
      for (const l of labels) {
        const wrap = document.createElement('div');
        wrap.style.cssText = 'position:absolute;left:0;top:0;will-change:transform;';
        const text = document.createElement('span');
        text.textContent = l.text;
        text.style.cssText = l.small
          ? 'position:absolute;transform:translate(-50%,-50%);white-space:nowrap;font:500 10px/14px Inter,system-ui,sans-serif;color:#4b5563;text-shadow:0 0 3px #fff,0 0 3px #fff;'
          : [
            'position:absolute', 'transform:translate(-50%,-50%)', 'white-space:nowrap',
            'font:700 12px/20px Inter,system-ui,sans-serif', `background:${l.color}`, `color:${textOn(l.color)}`,
            'border-radius:4px', 'padding:0 7px', 'box-shadow:0 1px 2px rgba(16,24,40,0.25)',
          ].join(';');
        wrap.appendChild(text);
        overlay.labels.appendChild(wrap);
        // Sized from the text rather than measured, so placing names needs no layout pass.
        overlay.labelItems.push({ el: wrap, lat: l.lat, lng: l.lng, width: l.text.length * (l.small ? 6 : 7.5) + (l.small ? 4 : 18), height: l.small ? 14 : 22 });
      }
      overlay.draw();
    },
    pixelToPosition: (x, y) => {
      const ll = overlay.getProjection()?.fromContainerPixelToLatLng(new maps.Point(x, y));
      return ll ? [ll.lng(), ll.lat()] : null;
    },
    positionToPixel: (p) => {
      const px = overlay.getProjection()?.fromLatLngToContainerPixel(new maps.LatLng(p[1], p[0]));
      return px ? { x: px.x, y: px.y } : null;
    },
  };
}

const ClusterMap = forwardRef<ClusterMapHandle, Props>(function ClusterMap(props, ref) {
  const {
    regions, stores, outlines, preview, mode, selectedRegionId, selectedStoreId,
    fillOpacity, showLabels, showStoreNames, mapType,
  } = props;

  const divRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<google.maps.Map | null>(null);
  const mapsRef = useRef<typeof google.maps | null>(null);
  const overlayRef = useRef<OverlayApi | null>(null);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [zoom, setZoom] = useState(DEFAULT_ZOOM);

  // The newest callbacks, so map listeners added once never call a stale one.
  const cb = useRef(props);
  cb.current = props;

  // Point-by-point drawing state lives outside React: it changes on every mouse move.
  const pointsRef = useRef<Position[]>([]);
  const finishPointsRef = useRef<() => void>(() => {});
  const undoPointRef = useRef<() => void>(() => {});

  // ── Load the script and create the map (once) ─────────────────────────────
  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    loadGoogleMaps()
      .then((maps) => {
        if (cancelled || !divRef.current) return;
        mapsRef.current = maps;
        const map = new maps.Map(divRef.current, {
          center: DEFAULT_CENTER,
          zoom: DEFAULT_ZOOM,
          mapTypeControl: false,
          streetViewControl: false,
          fullscreenControl: false,
          clickableIcons: false,
          gestureHandling: 'greedy',
          zoomControl: true,
        });
        mapRef.current = map;
        overlayRef.current = createOverlay(maps, { onStoreClick: (id, open) => cb.current.onStoreClick(id, open) });
        overlayRef.current.setMap(map);
        map.addListener('zoom_changed', () => setZoom(map.getZoom() ?? DEFAULT_ZOOM));
        // The overlay can only place dots once the map has a projection.
        maps.event.addListenerOnce(map, 'idle', () => {
          if (cancelled) return;
          setReady(true);
          cb.current.onReady?.();
        });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoadError(err instanceof MapsLoadError || err instanceof Error ? err.message : 'Google Maps could not be loaded.');
      });
    return () => {
      cancelled = true;
      overlayRef.current?.setMap(null);
      overlayRef.current = null;
      mapRef.current = null;
    };
  }, [attempt]);

  useEffect(() => {
    if (ready) mapRef.current?.setMapTypeId(mapType);
  }, [ready, mapType]);

  const viewing = mode.kind === 'view';

  // ── Regions ───────────────────────────────────────────────────────────────
  useEffect(() => {
    const maps = mapsRef.current;
    const map = mapRef.current;
    if (!ready || !maps || !map) return;
    const shapes: Array<google.maps.Polygon | google.maps.Polyline> = [];
    const listeners: google.maps.MapsEventListener[] = [];
    for (const r of regions) {
      if (!r.boundary) continue;
      const selected = r.id === selectedRegionId;
      const fill = r.dimmed ? Math.min(fillOpacity, 0.06) : selected ? Math.min(fillOpacity + 0.15, 0.7) : fillOpacity;
      for (const rings of polygonsOf(r.boundary)) {
        const polygon = new maps.Polygon({
          map,
          paths: rings.map(toPath),
          fillColor: r.color,
          fillOpacity: fill,
          strokeColor: r.color,
          strokeOpacity: r.dashed ? 0 : r.dimmed ? 0.35 : 0.95,
          strokeWeight: selected ? 3 : 1.5,
          clickable: viewing,
          zIndex: selected ? 20 : 10,
        });
        shapes.push(polygon);
        if (viewing) listeners.push(polygon.addListener('click', () => cb.current.onRegionClick(r.id)));
        if (r.dashed) {
          for (const ring of rings) {
            shapes.push(new maps.Polyline({
              map,
              path: closeRing(ring).map(([lng, lat]) => ({ lat, lng })),
              strokeOpacity: 0,
              clickable: false,
              zIndex: selected ? 21 : 11,
              icons: [{
                icon: { path: 'M 0,-1 0,1', strokeOpacity: r.dimmed ? 0.4 : 1, strokeColor: r.color, scale: selected ? 3 : 2 },
                offset: '0',
                repeat: selected ? '14px' : '10px',
              }],
            }));
          }
        }
      }
    }
    return () => {
      listeners.forEach((l) => l.remove());
      shapes.forEach((s) => s.setMap(null));
    };
  }, [ready, regions, selectedRegionId, fillOpacity, viewing]);

  // ── Faint pincode outlines ────────────────────────────────────────────────
  useEffect(() => {
    const maps = mapsRef.current;
    const map = mapRef.current;
    if (!ready || !maps || !map || !outlines.length) return;
    const shapes: google.maps.Polygon[] = [];
    const listeners: google.maps.MapsEventListener[] = [];
    for (const o of outlines) {
      for (const rings of polygonsOf(o.boundary)) {
        const polygon = new maps.Polygon({
          map,
          paths: rings.map(toPath),
          fillColor: '#6b7280',
          fillOpacity: 0,
          strokeColor: '#6b7280',
          strokeOpacity: 0.7,
          strokeWeight: 1,
          clickable: viewing,
          zIndex: 1,
        });
        shapes.push(polygon);
        if (viewing) {
          listeners.push(polygon.addListener('click', () => cb.current.onOutlineClick(o.pincode)));
          listeners.push(polygon.addListener('mouseover', () => polygon.setOptions({ fillOpacity: 0.12, strokeWeight: 2 })));
          listeners.push(polygon.addListener('mouseout', () => polygon.setOptions({ fillOpacity: 0, strokeWeight: 1 })));
        }
      }
    }
    return () => {
      listeners.forEach((l) => l.remove());
      shapes.forEach((s) => s.setMap(null));
    };
  }, [ready, outlines, viewing]);

  // ── Dashed preview (ExpressPIN before it is saved) ────────────────────────
  useEffect(() => {
    const maps = mapsRef.current;
    const map = mapRef.current;
    if (!ready || !maps || !map || !preview) return;
    const shapes: Array<google.maps.Polygon | google.maps.Polyline> = [];
    for (const rings of polygonsOf(preview.boundary)) {
      shapes.push(new maps.Polygon({
        map, paths: rings.map(toPath), fillColor: preview.color, fillOpacity: 0.28, strokeOpacity: 0, clickable: false, zIndex: 40,
      }));
      for (const ring of rings) {
        shapes.push(new maps.Polyline({
          map,
          path: closeRing(ring).map(([lng, lat]) => ({ lat, lng })),
          strokeOpacity: 0,
          clickable: false,
          zIndex: 41,
          icons: [{ icon: { path: 'M 0,-1 0,1', strokeOpacity: 1, strokeColor: preview.color, scale: 3 }, offset: '0', repeat: '14px' }],
        }));
      }
    }
    return () => shapes.forEach((s) => s.setMap(null));
  }, [ready, preview]);

  // ── Shop dots and names ───────────────────────────────────────────────────
  useEffect(() => {
    if (!ready) return;
    overlayRef.current?.setStores(stores, selectedStoreId, showStoreNames && zoom >= 14);
  }, [ready, stores, selectedStoreId, showStoreNames, zoom]);

  useEffect(() => {
    if (!ready) return;
    const labels: Parameters<OverlayApi['setLabels']>[0] = [];
    if (showLabels && zoom >= 11) {
      const ordered = [...regions].sort((a, b) => Number(b.id === selectedRegionId) - Number(a.id === selectedRegionId));
      for (const r of ordered) if (r.labelAt && !r.dimmed) labels.push({ key: r.id, text: r.label, lat: r.labelAt.lat, lng: r.labelAt.lng, color: r.color });
    }
    if (zoom >= 13) {
      for (const o of outlines) if (o.labelAt) labels.push({ key: `pin:${o.pincode}`, text: o.pincode, lat: o.labelAt.lat, lng: o.labelAt.lng, color: '#6b7280', small: true });
    }
    overlayRef.current?.setLabels(labels);
  }, [ready, regions, outlines, showLabels, zoom, selectedRegionId]);

  useEffect(() => {
    if (ready) overlayRef.current?.setInteractive(viewing);
  }, [ready, viewing]);

  // ── A click on empty map ──────────────────────────────────────────────────
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || !viewing) return;
    const l = map.addListener('click', () => cb.current.onBackgroundClick());
    return () => l.remove();
  }, [ready, viewing]);

  // ── Point-by-point drawing ────────────────────────────────────────────────
  const drawingPoints = mode.kind === 'draw' && mode.tool === 'points';
  const drawColor = mode.kind === 'draw' || mode.kind === 'edit' ? mode.color : '#19a596';
  useEffect(() => {
    const maps = mapsRef.current;
    const map = mapRef.current;
    if (!ready || !maps || !map || !drawingPoints) return;
    pointsRef.current = [];
    cb.current.onDrawProgress(0);
    map.setOptions({ draggableCursor: 'crosshair', disableDoubleClickZoom: true });
    const line = new maps.Polyline({ map, clickable: false, strokeColor: drawColor, strokeWeight: 3, zIndex: 60 });
    const band = new maps.Polyline({ map, clickable: false, strokeColor: drawColor, strokeWeight: 2, strokeOpacity: 0.6, zIndex: 59 });
    const corners: google.maps.Circle[] = [];

    const redraw = () => {
      line.setPath(pointsRef.current.map(([lng, lat]) => ({ lat, lng })));
      corners.splice(0).forEach((c) => c.setMap(null));
      const z = map.getZoom() ?? DEFAULT_ZOOM;
      pointsRef.current.forEach(([lng, lat], i) => {
        corners.push(new maps.Circle({
          map, center: { lat, lng }, radius: metresPerPixel(lat, z) * (i === 0 ? 7 : 4),
          fillColor: i === 0 ? drawColor : '#ffffff', fillOpacity: 1, strokeColor: drawColor, strokeWeight: 2, clickable: false, zIndex: 61,
        }));
      });
      cb.current.onDrawProgress(pointsRef.current.length);
    };
    const finish = () => {
      const pts = pointsRef.current;
      if (pts.length < 3) return;
      const boundary = boundaryFromPolygons([[closeRing(pts)]]);
      pointsRef.current = [];
      if (boundary) cb.current.onDrawn(boundary);
    };
    finishPointsRef.current = finish;
    undoPointRef.current = () => { pointsRef.current = pointsRef.current.slice(0, -1); band.setPath([]); redraw(); };

    const listeners = [
      map.addListener('click', (e: google.maps.MapMouseEvent) => {
        if (!e.latLng) return;
        const p: Position = [e.latLng.lng(), e.latLng.lat()];
        const pts = pointsRef.current;
        // A click on the first corner closes the shape.
        if (pts.length >= 3) {
          const a = overlayRef.current?.positionToPixel(pts[0]);
          const b = overlayRef.current?.positionToPixel(p);
          if (a && b && Math.hypot(a.x - b.x, a.y - b.y) <= 12) return finish();
        }
        const last = pts[pts.length - 1];
        // A double-click arrives as two clicks on the same spot first.
        if (last && last[0] === p[0] && last[1] === p[1]) return;
        pointsRef.current = [...pts, p];
        redraw();
      }),
      map.addListener('dblclick', () => finish()),
      map.addListener('mousemove', (e: google.maps.MapMouseEvent) => {
        const last = pointsRef.current[pointsRef.current.length - 1];
        if (!e.latLng || !last) return;
        band.setPath([{ lat: last[1], lng: last[0] }, { lat: e.latLng.lat(), lng: e.latLng.lng() }]);
      }),
      map.addListener('zoom_changed', redraw),
    ];
    return () => {
      listeners.forEach((l) => l.remove());
      line.setMap(null);
      band.setMap(null);
      corners.forEach((c) => c.setMap(null));
      finishPointsRef.current = () => {};
      undoPointRef.current = () => {};
      map.setOptions({ draggableCursor: null, disableDoubleClickZoom: false });
    };
  }, [ready, drawingPoints, drawColor]);

  // ── Freehand drawing: a layer over the map takes the pointer ──────────────
  const freehand = mode.kind === 'draw' && mode.tool === 'freehand' && !mode.panning;
  const strokeRef = useRef<{ line: google.maps.Polyline; points: Position[] } | null>(null);

  const freehandPoint = useCallback((e: React.PointerEvent<HTMLDivElement>): Position | null => {
    const rect = e.currentTarget.getBoundingClientRect();
    return overlayRef.current?.pixelToPosition(e.clientX - rect.left, e.clientY - rect.top) ?? null;
  }, []);

  const onFreehandDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const maps = mapsRef.current;
    const map = mapRef.current;
    const p = freehandPoint(e);
    if (!maps || !map || !p || e.button !== 0) return;
    // Keeps the stroke going if the pointer leaves the map; not every pointer can be captured.
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* the stroke still works inside the map */ }
    strokeRef.current?.line.setMap(null);
    strokeRef.current = {
      points: [p],
      line: new maps.Polyline({ map, clickable: false, strokeColor: drawColor, strokeWeight: 3, zIndex: 60, path: [{ lat: p[1], lng: p[0] }] }),
    };
  };
  const onFreehandMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const stroke = strokeRef.current;
    const p = stroke ? freehandPoint(e) : null;
    if (!stroke || !p) return;
    stroke.points.push(p);
    stroke.line.getPath().push(new google.maps.LatLng(p[1], p[0]));
  };
  const onFreehandUp = () => {
    const stroke = strokeRef.current;
    const map = mapRef.current;
    strokeRef.current = null;
    if (!stroke) return;
    stroke.line.setMap(null);
    if (stroke.points.length < 8 || !map) return; // a click or a twitch, not a shape
    // Keep the corners that matter: anything within 3 pixels of the line is dropped.
    const lat = stroke.points[0][1];
    const ring = simplifyRing(closeRing(stroke.points), metresPerPixel(lat, map.getZoom() ?? DEFAULT_ZOOM) * 3);
    const boundary = boundaryFromPolygons([[ring]]);
    if (boundary) cb.current.onDrawn(boundary);
  };
  const onFreehandWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const map = mapRef.current;
    if (!map || strokeRef.current) return;
    map.setZoom((map.getZoom() ?? DEFAULT_ZOOM) + (e.deltaY < 0 ? 1 : -1));
  };
  useEffect(() => {
    if (!freehand) { strokeRef.current?.line.setMap(null); strokeRef.current = null; }
  }, [freehand]);

  // ── Editing a boundary ────────────────────────────────────────────────────
  const editVersion = mode.kind === 'edit' ? mode.version : -1;
  const editBoundaryRef = useRef<Boundary | null>(null);
  editBoundaryRef.current = mode.kind === 'edit' ? mode.boundary : null;
  useEffect(() => {
    const maps = mapsRef.current;
    const map = mapRef.current;
    const boundary = editBoundaryRef.current;
    if (!ready || !maps || !map || editVersion < 0 || !boundary) return;
    const polygons: google.maps.Polygon[] = [];
    const listeners: google.maps.MapsEventListener[] = [];
    const emit = () => {
      const polys = polygons.map((polygon) =>
        polygon.getPaths().getArray().map((path) => closeRing(path.getArray().map((ll): Position => [ll.lng(), ll.lat()])))
      );
      const next = boundaryFromPolygons(polys);
      if (next) cb.current.onEditChange(next);
    };
    for (const rings of polygonsOf(boundary)) {
      const polygon = new maps.Polygon({
        map,
        paths: rings.map(toPath),
        editable: true,
        draggable: false,
        fillColor: drawColor,
        fillOpacity: 0.22,
        strokeColor: drawColor,
        strokeWeight: 3,
        zIndex: 50,
      });
      polygons.push(polygon);
      polygon.getPaths().forEach((path) => {
        listeners.push(path.addListener('set_at', emit), path.addListener('insert_at', emit), path.addListener('remove_at', emit));
      });
      // Right-click a corner to remove it (a shape keeps at least three).
      listeners.push(polygon.addListener('contextmenu', (e: google.maps.PolyMouseEvent) => {
        if (e.vertex == null || e.path == null) return;
        const path = polygon.getPaths().getAt(e.path);
        if (path.getLength() > 3) path.removeAt(e.vertex);
      }));
    }
    return () => {
      listeners.forEach((l) => l.remove());
      polygons.forEach((p) => p.setMap(null));
    };
  }, [ready, editVersion, drawColor]);

  useImperativeHandle(ref, () => ({
    fitBounds: (b) => {
      const maps = mapsRef.current;
      const map = mapRef.current;
      if (!maps || !map) return;
      map.fitBounds(new maps.LatLngBounds({ lat: b.minLat, lng: b.minLng }, { lat: b.maxLat, lng: b.maxLng }), 56);
    },
    panTo: (lat, lng, minZoom) => {
      const map = mapRef.current;
      if (!map) return;
      map.panTo({ lat, lng });
      if (minZoom && (map.getZoom() ?? 0) < minZoom) map.setZoom(minZoom);
    },
    undoPoint: () => undoPointRef.current(),
    finishDrawing: () => finishPointsRef.current(),
  }), []);

  return (
    <div className="relative h-full w-full overflow-hidden rounded-md border border-gray-200 bg-gray-100">
      <div ref={divRef} className="absolute inset-0" />
      {freehand && (
        <div
          className="absolute inset-0 z-10 cursor-crosshair touch-none"
          onPointerDown={onFreehandDown}
          onPointerMove={onFreehandMove}
          onPointerUp={onFreehandUp}
          onPointerCancel={onFreehandUp}
          onWheel={onFreehandWheel}
        />
      )}
      {!ready && !loadError && (
        <div className="absolute inset-0 flex items-center justify-center bg-white">
          <PageLoader label="Loading the map" />
        </div>
      )}
      {loadError && (
        <div className="absolute inset-0 flex items-center justify-center bg-white p-6">
          <Alert
            tone="danger"
            title="The map could not be loaded"
            className="max-w-lg"
            actions={<Button variant="secondary" size="sm" onClick={() => setAttempt((n) => n + 1)}>Try again</Button>}
          >
            {loadError}
          </Alert>
        </div>
      )}
    </div>
  );
});

export default ClusterMap;
