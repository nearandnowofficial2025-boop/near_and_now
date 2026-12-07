import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Archive, ArrowLeft, Download, Eye, EyeOff, Hand, MapPin, Maximize2, Minimize2, MousePointerClick, PenLine, Plus, RefreshCw,
  RotateCcw, Settings2, Store as StoreIcon, Undo2, X, Zap,
} from 'lucide-react';
import { getCurrentAdmin } from '../../services/secureAdminAuth';
import { hasPermission } from '../../services/adminAuthService';
import { useToast } from '../../context/ToastContext';
import {
  Alert, Badge, Button, Card, DescriptionList, EmptyState, FormField, IconButton, Input, LinkButton,
  PageHeader, PageLoader, SearchInput, SegmentedControl, StatCard, StatGrid, Tabs, Toggle, Tooltip, useConfirm,
} from '../../components/ui';
import { cn } from '../../utils/cn';
import { formatDate } from '../../utils/format';
import {
  boundaryAreaKm2, boundaryBounds, boundaryLabelPoint, boundaryPointCount, combineBoundaries, formatArea,
  nextColor, parsePincodes, planMoves, regionNameFromOffice, simplifyBoundary, storesInside, visibleStores,
  type Boundary, type Bounds, type ClusterRegion, type ClusterStore, type StoreFilter, type StoreMove,
} from '../../utils/clusterGeo';
import { officialPincodeShape, officialShapesForPrefix, pincodeShape, type PincodeShape } from '../../services/pincodeBoundaries';
import ClusterMap, { type ClusterMapHandle, type MapMode, type MapOutline, type MapRegion, type MapStore } from './cluster/ClusterMap';
import ChipInput from './cluster/ChipInput';
import PricePanel from './cluster/PricePanel';
import RegionForm, { regionFieldsError } from './cluster/RegionForm';
import {
  archiveCluster, createCluster, errorMessage, getClusters, restoreCluster, syncClusters, updateCluster,
  type ClusterData, type RegionFields,
} from './cluster/api';

const NO_REGION_COLOR = '#6b7280';
const FALLBACK_PALETTE = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#008080'];

type Panel =
  | { kind: 'legend' }
  | { kind: 'region'; id: string }
  | { kind: 'store'; id: string };
type RegionTab = 'shops' | 'prices' | 'details';
type ColorBy = 'today' | 'tomorrow';

/**
 * One piece of work on a region's area: adding a region (ExpressPIN or
 * ManualDraw) or reshaping an existing one. While it is open the map shows
 * only this boundary in full colour and the side panel walks through it.
 */
type Session = {
  regionId: string | null;
  method: 'express' | 'manual' | 'existing';
  phase: 'method' | 'pin' | 'draw' | 'shape' | 'details';
  fields: RegionFields;
  /** Pincodes that will belong to the region (ExpressPIN). */
  pincodes: string[];
  shapes: PincodeShape[];
  /** Pincodes typed that have no outline at all. */
  missing: string[];
  boundary: Boundary | null;
  source: 'pincode' | 'manual';
  history: Boundary[];
  version: number;
  tool: 'freehand' | 'points';
  panning: boolean;
  corners: number;
};

const emptyFields = (color: string): RegionFields => ({ name: '', nickname: '', color, tags: [], notes: '' });
const boundsOfStores = (stores: ClusterStore[]): Bounds | null => {
  const pts = stores.filter((s) => s.lat != null && s.lng != null);
  if (!pts.length) return null;
  const lats = pts.map((s) => s.lat!);
  const lngs = pts.map((s) => s.lng!);
  const pad = 0.004;
  return { minLat: Math.min(...lats) - pad, maxLat: Math.max(...lats) + pad, minLng: Math.min(...lngs) - pad, maxLng: Math.max(...lngs) + pad };
};
const mergeBounds = (list: Array<Bounds | null>): Bounds | null => {
  const real = list.filter((b): b is Bounds => b != null);
  if (!real.length) return null;
  return {
    minLat: Math.min(...real.map((b) => b.minLat)), maxLat: Math.max(...real.map((b) => b.maxLat)),
    minLng: Math.min(...real.map((b) => b.minLng)), maxLng: Math.max(...real.map((b) => b.maxLng)),
  };
};

/**
 * Cluster (2026-12-07): price regions as areas on a map. Every region is
 * shaded in its colour and every shop is a dot in the colour of the region it
 * is in. A region's area is either a pincode's official outline (ExpressPIN)
 * or a boundary drawn by hand (ManualDraw), and any boundary can be reshaped
 * later. A shop inside a boundary belongs to that region; a shop inside none
 * keeps the region of its pincode. Changes to who is in which region apply
 * from the next midnight, like every other region change, so a price never
 * moves during the day. Loose prices for a region can be set from here.
 */
const ClusterPage = () => {
  const confirm = useConfirm();
  const { showToast } = useToast();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const admin = getCurrentAdmin();
  const mayEdit = Boolean(admin && hasPermission(admin, 'products.edit'));

  const mapRef = useRef<ClusterMapHandle>(null);
  const [data, setData] = useState<ClusterData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [mapReady, setMapReady] = useState(false);

  const [panel, setPanel] = useState<Panel>({ kind: 'legend' });
  const [regionTab, setRegionTab] = useState<RegionTab>('shops');
  const [session, setSession] = useState<Session | null>(null);
  const [pinText, setPinText] = useState('');
  const [finding, setFinding] = useState(false);

  // Map options
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [mapType, setMapType] = useState<'roadmap' | 'hybrid'>('roadmap');
  const [storeFilter, setStoreFilter] = useState<StoreFilter>('approved');
  const [colorBy, setColorBy] = useState<ColorBy>('tomorrow');
  const [showLabels, setShowLabels] = useState(true);
  const [showStoreNames, setShowStoreNames] = useState(false);
  const [showOutlines, setShowOutlines] = useState(false);
  const [fillOpacity, setFillOpacity] = useState(0.3);

  // Legend
  const [search, setSearch] = useState('');
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [showArchived, setShowArchived] = useState(false);

  // Pincode outlines: null = looked up and not found.
  const [pinShapes, setPinShapes] = useState<Record<string, PincodeShape | null>>({});
  const [outlineShapes, setOutlineShapes] = useState<PincodeShape[]>([]);

  // Details form of the selected region
  const [detailFields, setDetailFields] = useState<RegionFields | null>(null);
  const [detailPins, setDetailPins] = useState<string[]>([]);

  const reqId = useRef(0);
  const load = useCallback(async (): Promise<ClusterData | null> => {
    const id = ++reqId.current;
    setLoading(true);
    setError(null);
    try {
      const next = await getClusters();
      if (id !== reqId.current) return null;
      setData(next);
      return next;
    } catch (err) {
      if (id === reqId.current) setError(errorMessage(err, 'Could not load the Cluster map'));
      return null;
    } finally {
      if (id === reqId.current) setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const canEdit = mayEdit && Boolean(data?.migration_ready);
  const palette = data?.palette?.length ? data.palette : FALLBACK_PALETTE;
  const regions = useMemo(() => data?.regions ?? [], [data]);
  const stores = useMemo(() => data?.stores ?? [], [data]);
  const liveRegions = useMemo(() => regions.filter((r) => !r.archived_at), [regions]);
  const archivedRegions = useMemo(() => regions.filter((r) => r.archived_at), [regions]);
  const regionById = useMemo(() => new Map(regions.map((r) => [r.id, r])), [regions]);
  const regionName = useCallback((id: string | null) => {
    if (!id) return 'No region';
    if (id === 'new') return session?.fields.name.trim() || 'the new region';
    return regionById.get(id)?.name ?? 'Unknown region';
  }, [regionById, session?.fields.name]);
  const allTags = useMemo(() => [...new Set(liveRegions.flatMap((r) => r.tags))].sort((a, b) => a.localeCompare(b)), [liveRegions]);

  // ── Pincode outlines for regions that have no boundary of their own ───────
  useEffect(() => {
    const wanted = [...new Set(liveRegions.flatMap((r) => r.pincodes_from_tomorrow))].filter((p) => !(p in pinShapes));
    if (!wanted.length) return;
    let cancelled = false;
    void Promise.all(wanted.map((p) => officialPincodeShape(p).catch(() => null).then((shape) => [p, shape] as const))).then((found) => {
      if (!cancelled) setPinShapes((cur) => ({ ...cur, ...Object.fromEntries(found) }));
    });
    return () => { cancelled = true; };
  }, [liveRegions, pinShapes]);

  /** What the map shades for a region: its saved boundary, else the outlines of its pincodes. */
  const displayBoundary = useCallback(
    (r: ClusterRegion): Boundary | null => r.boundary ?? combineBoundaries(r.pincodes_from_tomorrow.map((p) => pinShapes[p]?.boundary)),
    [pinShapes]
  );

  // ── Faint outlines of every pincode nearby (optional) ─────────────────────
  useEffect(() => {
    if (!showOutlines) return;
    const prefixes = [...new Set([...liveRegions.flatMap((r) => r.pincodes_from_tomorrow), ...stores.map((s) => s.pincode ?? '')].filter(Boolean).map((p) => p.slice(0, 3)))];
    let cancelled = false;
    void Promise.all(prefixes.map((p) => officialShapesForPrefix(p).catch(() => []))).then((lists) => {
      if (!cancelled) setOutlineShapes(lists.flat());
    });
    return () => { cancelled = true; };
  }, [showOutlines, liveRegions, stores]);

  // ── What the map draws ────────────────────────────────────────────────────
  const sessionColor = session?.fields.color ?? '#19a596';
  const shown = useMemo(() => visibleStores(stores, storeFilter), [stores, storeFilter]);
  const insideDraft = useMemo(
    () => new Set(session?.boundary ? storesInside(session.boundary, shown).map((s) => s.id) : []),
    [session?.boundary, shown]
  );

  const mapRegions = useMemo<MapRegion[]>(() => {
    const out: MapRegion[] = [];
    for (const r of liveRegions) {
      if (hidden.has(r.id)) continue;
      // The region being reshaped is drawn by the edit tool, not here.
      if (session && session.regionId === r.id) continue;
      const boundary = displayBoundary(r);
      out.push({
        id: r.id,
        label: r.nickname || r.name,
        color: r.color,
        boundary,
        dashed: !r.boundary,
        dimmed: Boolean(session) || Boolean(tagFilter && !r.tags.includes(tagFilter)),
        labelAt: boundary ? boundaryLabelPoint(boundary) : null,
      });
    }
    return out;
  }, [liveRegions, hidden, session, displayBoundary, tagFilter]);

  const mapStores = useMemo<MapStore[]>(() => shown.map((s) => {
    const regionId = colorBy === 'today' ? s.region_id : s.region_id_tomorrow;
    const region = regionId ? regionById.get(regionId) : undefined;
    const inDraft = insideDraft.has(s.id);
    return {
      id: s.id,
      name: s.name,
      lat: s.lat!,
      lng: s.lng!,
      color: session?.boundary ? (inDraft ? sessionColor : region?.color ?? NO_REGION_COLOR) : region?.color ?? NO_REGION_COLOR,
      online: s.online,
      approved: s.approved,
      dimmed: session?.boundary
        ? !inDraft
        : Boolean((regionId && hidden.has(regionId)) || (tagFilter && !(region?.tags ?? []).includes(tagFilter))),
    };
  }), [shown, colorBy, regionById, insideDraft, session?.boundary, sessionColor, hidden, tagFilter]);

  const mapOutlines = useMemo<MapOutline[]>(
    () => (showOutlines ? outlineShapes.map((o) => ({ pincode: o.pincode, boundary: o.boundary, labelAt: boundaryLabelPoint(o.boundary) })) : []),
    [showOutlines, outlineShapes]
  );

  const mapMode = useMemo<MapMode>(() => {
    if (!session) return { kind: 'view' };
    if (session.phase === 'draw') return { kind: 'draw', tool: session.tool, color: session.fields.color, panning: session.panning };
    if (session.phase === 'shape' && session.boundary) return { kind: 'edit', boundary: session.boundary, color: session.fields.color, version: session.version };
    return { kind: 'view' };
    // The boundary itself is read only when `version` changes (see ClusterMap).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.phase, session?.tool, session?.panning, session?.fields.color, session?.version, Boolean(session?.boundary)]);

  const mapPreview = useMemo(
    () => (session?.boundary && (session.phase === 'pin' || session.phase === 'details') ? { boundary: session.boundary, color: session.fields.color } : null),
    [session?.boundary, session?.phase, session?.fields.color]
  );

  // ── Numbers shown up front ────────────────────────────────────────────────
  const counts = useMemo(() => {
    const by = new Map<string, { shops: number; online: number }>();
    let none = 0;
    for (const s of stores) {
      if (!s.approved) continue;
      const id = colorBy === 'today' ? s.region_id : s.region_id_tomorrow;
      if (!id) { none++; continue; }
      const c = by.get(id) ?? { shops: 0, online: 0 };
      c.shops++;
      if (s.online) c.online++;
      by.set(id, c);
    }
    return { by, none };
  }, [stores, colorBy]);
  const approvedStores = useMemo(() => stores.filter((s) => s.approved), [stores]);
  const changingAtMidnight = useMemo(() => approvedStores.filter((s) => s.region_id !== s.region_id_tomorrow), [approvedStores]);
  const unlocated = useMemo(() => approvedStores.filter((s) => s.lat == null || s.lng == null), [approvedStores]);
  const pincodeOnly = useMemo(() => liveRegions.filter((r) => !r.boundary), [liveRegions]);

  // ── Moving the map ────────────────────────────────────────────────────────
  const fitAll = useCallback(() => {
    const b = mergeBounds([...liveRegions.map((r) => { const d = displayBoundary(r); return d ? boundaryBounds(d) : null; }), boundsOfStores(shown)]);
    if (b) mapRef.current?.fitBounds(b);
  }, [liveRegions, displayBoundary, shown]);

  const fitRegion = useCallback((r: ClusterRegion) => {
    const boundary = displayBoundary(r);
    const b = boundary ? boundaryBounds(boundary) : boundsOfStores(stores.filter((s) => s.region_id_tomorrow === r.id));
    if (b) mapRef.current?.fitBounds(b);
  }, [displayBoundary, stores]);

  // First view: everything, or the shop / region named in the link.
  const didInitialFit = useRef(false);
  useEffect(() => {
    if (didInitialFit.current || !mapReady || !data) return;
    const storeId = params.get('store');
    const regionId = params.get('region');
    const store = storeId ? data.stores.find((s) => s.id === storeId) : undefined;
    const region = regionId ? data.regions.find((r) => r.id === regionId) : undefined;
    // Wait for the outlines of pincode-only regions before fitting to them.
    const waiting = data.regions.some((r) => !r.archived_at && !r.boundary && r.pincodes_from_tomorrow.some((p) => !(p in pinShapes)));
    if (waiting && !store) return;
    didInitialFit.current = true;
    if (store) {
      setPanel({ kind: 'store', id: store.id });
      if (store.lat != null && store.lng != null) mapRef.current?.panTo(store.lat, store.lng, 16);
    } else if (region) {
      setPanel({ kind: 'region', id: region.id });
      fitRegion(region);
    } else {
      fitAll();
    }
  }, [mapReady, data, params, pinShapes, fitAll, fitRegion]);

  const clearLinkParams = () => {
    if (params.has('store') || params.has('region')) setParams({}, { replace: true });
  };

  const selectRegion = (id: string, tab?: RegionTab) => {
    const r = regionById.get(id);
    if (!r) return;
    clearLinkParams();
    setPanel({ kind: 'region', id });
    if (tab) setRegionTab(tab);
    setDetailFields(null);
    if (!r.archived_at) fitRegion(r);
  };

  const selectStore = (id: string, openPage = false) => {
    if (openPage) return navigate(`/stores/${id}?from=cluster`);
    const s = stores.find((x) => x.id === id);
    if (!s) return;
    clearLinkParams();
    setPanel({ kind: 'store', id });
    if (s.lat != null && s.lng != null) mapRef.current?.panTo(s.lat, s.lng, 15);
  };

  // ── Sessions: adding a region, reshaping one ──────────────────────────────
  const startAdd = (pincode?: string) => {
    const color = nextColor(palette, liveRegions.map((r) => r.color));
    setPanel({ kind: 'legend' });
    setPinText(pincode ?? '');
    setSession({
      regionId: null, method: pincode ? 'express' : 'manual', phase: pincode ? 'pin' : 'method',
      fields: emptyFields(color), pincodes: [], shapes: [], missing: [], boundary: null, source: 'manual',
      history: [], version: 0, tool: 'freehand', panning: false, corners: 0,
    });
    if (pincode) void findPincodes(pincode, emptyFields(color));
  };

  const startReshape = (r: ClusterRegion, redraw = false) => {
    const boundary = redraw ? null : displayBoundary(r);
    setSession({
      regionId: r.id, method: 'existing', phase: boundary ? 'shape' : 'draw',
      fields: { name: r.name, nickname: r.nickname ?? '', color: r.color, tags: r.tags, notes: r.notes ?? '' },
      pincodes: r.pincodes_from_tomorrow, shapes: [], missing: [], boundary,
      source: r.boundary ? r.boundary_source ?? 'manual' : 'pincode',
      history: [], version: 1, tool: 'freehand', panning: false, corners: 0,
    });
    const b = boundary ? boundaryBounds(boundary) : null;
    if (b) mapRef.current?.fitBounds(b);
  };

  const closeSession = () => { setSession(null); setPinText(''); };

  const findPincodes = async (text: string, fieldsOverride?: RegionFields) => {
    const { pincodes, invalid } = parsePincodes(text);
    if (invalid.length) return showToast(`${invalid.join(', ')} ${invalid.length === 1 ? 'is not a' : 'are not'} 6-digit pincode${invalid.length === 1 ? '' : 's'}`, 'error');
    if (!pincodes.length) return showToast('Enter a 6-digit pincode', 'error');
    setFinding(true);
    try {
      const found = await Promise.all(pincodes.map((p) => pincodeShape(p).catch(() => null)));
      const shapes = found.filter((s): s is PincodeShape => s != null);
      const missing = pincodes.filter((_, i) => !found[i]);
      const boundary = combineBoundaries(shapes.map((s) => s.boundary));
      setSession((cur) => {
        if (!cur) return cur;
        const fields = fieldsOverride ?? cur.fields;
        const office = shapes.find((s) => s.office)?.office;
        return {
          ...cur, method: 'express', phase: 'pin', pincodes, shapes, missing, boundary, source: 'pincode', history: [], version: cur.version + 1,
          fields: { ...fields, name: fields.name.trim() ? fields.name : office ? regionNameFromOffice(office) : fields.name },
        };
      });
      const b = boundary ? boundaryBounds(boundary) : null;
      if (b) mapRef.current?.fitBounds(b);
    } finally {
      setFinding(false);
    }
  };

  const onDrawn = (boundary: Boundary) => {
    setSession((cur) => cur && {
      ...cur, phase: 'shape', boundary, source: 'manual', version: cur.version + 1, corners: 0, panning: false,
      history: cur.boundary ? [...cur.history, cur.boundary] : cur.history,
    });
  };

  const onEditChange = (boundary: Boundary) => {
    setSession((cur) => cur && { ...cur, boundary, source: 'manual', history: cur.boundary ? [...cur.history.slice(-49), cur.boundary] : cur.history });
  };

  const undoShape = useCallback(() => {
    setSession((cur) => {
      if (!cur || !cur.history.length) return cur;
      return { ...cur, boundary: cur.history[cur.history.length - 1], history: cur.history.slice(0, -1), version: cur.version + 1 };
    });
  }, []);

  const simplifyShape = () => {
    setSession((cur) => {
      if (!cur?.boundary) return cur;
      // About 1% of the region's width: enough to drop wobble, not corners.
      const b = boundaryBounds(cur.boundary);
      const widthM = b ? Math.max((b.maxLat - b.minLat) * 111_320, 100) : 1000;
      const next = simplifyBoundary(cur.boundary, widthM * 0.01);
      if (boundaryPointCount(next) === boundaryPointCount(cur.boundary)) return cur;
      return { ...cur, boundary: next, source: 'manual', history: [...cur.history, cur.boundary], version: cur.version + 1 };
    });
  };

  const resetToPincodes = async () => {
    if (!session) return;
    const found = await Promise.all(session.pincodes.map((p) => officialPincodeShape(p).catch(() => null)));
    const boundary = combineBoundaries(found.map((s) => s?.boundary));
    if (!boundary) return showToast('There is no official outline for this region\'s pincodes', 'error');
    setSession((cur) => cur && { ...cur, boundary, source: 'pincode', history: cur.boundary ? [...cur.history, cur.boundary] : cur.history, version: cur.version + 1, phase: 'shape' });
  };

  // Full screen: the map and its side panel cover the window, and the browser
  // goes full screen too where it allows it. Leaving the browser's full screen
  // (Esc) leaves ours.
  const toggleFullscreen = useCallback(() => {
    setFullscreen((on) => {
      const next = !on;
      try {
        if (next) void document.documentElement.requestFullscreen?.()?.catch(() => undefined);
        else if (document.fullscreenElement) void document.exitFullscreen?.()?.catch(() => undefined);
      } catch { /* the page still fills the window */ }
      return next;
    });
  }, []);
  useEffect(() => {
    if (!fullscreen) return;
    let entered = !!document.fullscreenElement;
    const onChange = () => {
      if (document.fullscreenElement) entered = true;
      else if (entered) setFullscreen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      // Only when the browser itself is not full screen (it takes Esc there),
      // and never while Esc means something to the drawing tool or a dialog.
      if (e.key !== 'Escape' || document.fullscreenElement || session || document.querySelector('[role="dialog"]')) return;
      setFullscreen(false);
    };
    document.addEventListener('fullscreenchange', onChange);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('fullscreenchange', onChange);
      window.removeEventListener('keydown', onKey);
    };
  }, [fullscreen, session]);
  useEffect(() => () => { if (document.fullscreenElement) void document.exitFullscreen?.()?.catch(() => undefined); }, []);

  // Escape leaves the drawing tool; Ctrl/Cmd+Z undoes a reshape.
  useEffect(() => {
    if (!session) return;
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName);
      if (typing) return;
      if (e.key === 'Escape' && session.phase === 'draw' && session.boundary) setSession((cur) => cur && { ...cur, phase: 'shape', panning: false });
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && session.phase === 'shape') { e.preventDefault(); undoShape(); }
      if (e.key === 'Backspace' && session.phase === 'draw' && session.tool === 'points') mapRef.current?.undoPoint();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [session, undoShape]);

  // ── What a save would move ────────────────────────────────────────────────
  const sessionMoves = useMemo<StoreMove[]>(() => {
    if (!session || !data) return [];
    const id = session.regionId ?? 'new';
    const pins: Record<string, string[]> = session.regionId ? {} : { new: session.pincodes };
    return planMoves(regions, approvedStores, { [id]: session.boundary }, pins);
  }, [session, data, regions, approvedStores]);

  const movesList = (moves: StoreMove[]): ReactNode => (
    <ul className="mt-2 space-y-1 text-sm text-gray-700">
      {moves.slice(0, 8).map((m) => (
        <li key={m.store_id}>
          <span className="font-medium text-gray-900">{m.name}</span>: {regionName(m.from_region_id)} to {regionName(m.to_region_id)}
        </li>
      ))}
      {moves.length > 8 && <li className="text-gray-500">and {moves.length - 8} more</li>}
    </ul>
  );

  /** Asks before a change that moves shops between regions. Resolves true when there is nothing to ask. */
  const confirmMoves = async (moves: StoreMove[], title: string, confirmLabel: string): Promise<boolean> => {
    if (!moves.length) return true;
    return confirm({
      title,
      confirmLabel,
      message: (
        <div>
          <p>
            {moves.length} approved shop{moves.length === 1 ? '' : 's'} will change region from <span className="font-medium">{data ? formatDate(data.tomorrow) : 'tomorrow'}</span>.
            {' '}From then {moves.length === 1 ? 'it sells' : 'they sell'} loose items at the new region's prices.
          </p>
          {movesList(moves)}
        </div>
      ),
    });
  };

  const afterChange = async (message: string, moved: number, select?: string) => {
    const next = await load();
    showToast(moved > 0 && next ? `${message} ${moved} shop${moved === 1 ? '' : 's'} change region from ${formatDate(next.tomorrow)}.` : message, 'success');
    if (select && next?.regions.some((r) => r.id === select)) setPanel({ kind: 'region', id: select });
  };

  const saveSession = async () => {
    if (!session || !canEdit) return;
    const problem = regionFieldsError(session.fields);
    if (!session.regionId && problem) return showToast(problem, 'error');
    if (!session.boundary && !session.pincodes.length) return showToast('Draw a boundary first', 'error');
    const taken = !session.regionId
      ? session.pincodes.map((p) => ({ p, r: liveRegions.find((r) => r.pincodes_from_tomorrow.includes(p)) })).filter((x) => x.r)
      : [];
    if (!(await confirmMoves(sessionMoves, session.regionId ? 'Save this boundary?' : 'Create this region?', session.regionId ? 'Save boundary' : 'Create region'))) return;
    if (!sessionMoves.length && taken.length) {
      const ok = await confirm({
        title: 'Move pincodes to the new region?',
        message: `${taken.map((x) => `${x.p} (now in ${x.r!.name})`).join(', ')} will belong to the new region from tomorrow.`,
        confirmLabel: 'Create region',
      });
      if (!ok) return;
    }
    setBusy('save');
    try {
      if (session.regionId) {
        const res = await updateCluster(session.regionId, { boundary: session.boundary, boundary_source: session.source });
        closeSession();
        await afterChange('Boundary saved.', res.moves.length, session.regionId);
      } else {
        const res = await createCluster({ ...session.fields, boundary: session.boundary, boundary_source: session.source, pincodes: session.pincodes });
        closeSession();
        setRegionTab('shops');
        await afterChange(`${session.fields.name.trim()} created.`, res.moves.length, res.region_id);
      }
    } catch (err) {
      showToast(errorMessage(err, 'Could not save the region'), 'error');
    } finally {
      setBusy(null);
    }
  };

  // ── Actions on a saved region ─────────────────────────────────────────────
  const runRegionChange = async (key: string, work: () => Promise<{ moves: StoreMove[] }>, done: string, select?: string) => {
    setBusy(key);
    try {
      const res = await work();
      await afterChange(done, res.moves.length, select);
    } catch (err) {
      showToast(errorMessage(err, 'Could not save the change'), 'error');
    } finally {
      setBusy(null);
    }
  };

  const saveDetails = async (r: ClusterRegion) => {
    if (!detailFields) return;
    const problem = regionFieldsError(detailFields);
    if (problem) return showToast(problem, 'error');
    const pinsChanged = detailPins.join(',') !== r.pincodes_from_tomorrow.join(',');
    if (pinsChanged) {
      const moves = planMoves(regions, approvedStores, {}, { [r.id]: detailPins });
      if (!(await confirmMoves(moves, 'Change this region\'s pincodes?', 'Save'))) return;
    }
    await runRegionChange('details', () => updateCluster(r.id, { ...detailFields, ...(pinsChanged ? { pincodes: detailPins } : {}) }), `${detailFields.name.trim()} saved.`, r.id);
    setDetailFields(null);
  };

  const applyPincodeOutline = async (r: ClusterRegion) => {
    const boundary = combineBoundaries(r.pincodes_from_tomorrow.map((p) => pinShapes[p]?.boundary));
    if (!boundary) return showToast('There is no official outline for this region\'s pincodes', 'error');
    const moves = planMoves(regions, approvedStores, { [r.id]: boundary });
    if (!(await confirmMoves(moves, `Give ${r.name} its pincode outline as a boundary?`, 'Save boundary'))) return;
    await runRegionChange('outline', () => updateCluster(r.id, { boundary, boundary_source: 'pincode' }), `${r.name} now has a boundary.`, r.id);
  };

  const removeBoundary = async (r: ClusterRegion) => {
    const moves = planMoves(regions, approvedStores, { [r.id]: null });
    const ok = moves.length
      ? await confirmMoves(moves, `Remove ${r.name}'s boundary?`, 'Remove boundary')
      : await confirm({ title: `Remove ${r.name}'s boundary?`, message: 'The region will take shops by pincode only.', confirmLabel: 'Remove boundary', tone: 'danger' });
    if (!ok) return;
    await runRegionChange('remove', () => updateCluster(r.id, { boundary: null }), `${r.name}'s boundary removed.`, r.id);
  };

  const archive = async (r: ClusterRegion) => {
    const moves = approvedStores.filter((s) => s.region_id_tomorrow === r.id);
    const ok = await confirm({
      title: `Archive ${r.name}?`,
      tone: 'danger',
      confirmLabel: 'Archive region',
      message: (
        <div>
          <p>
            From {data ? formatDate(data.tomorrow) : 'tomorrow'} the region takes no shops and its pincodes belong to no region.
            {moves.length > 0 && ` Its ${moves.length} shop${moves.length === 1 ? '' : 's'} will sell loose items at catalogue prices unless another region covers them.`}
            {' '}Its price history is kept and it can be restored.
          </p>
        </div>
      ),
    });
    if (!ok) return;
    setPanel({ kind: 'legend' });
    await runRegionChange('archive', () => archiveCluster(r.id), `${r.name} archived.`);
  };

  const lockInAll = async () => {
    const trial: Record<string, Boundary | null> = {};
    for (const r of pincodeOnly) {
      const b = combineBoundaries(r.pincodes_from_tomorrow.map((p) => pinShapes[p]?.boundary));
      if (b) trial[r.id] = b;
    }
    const ids = Object.keys(trial);
    if (!ids.length) return showToast('None of these regions has a pincode with an official outline', 'error');
    const moves = planMoves(regions, approvedStores, trial);
    const ok = moves.length
      ? await confirmMoves(moves, `Give ${ids.length} region${ids.length === 1 ? '' : 's'} a boundary?`, 'Save boundaries')
      : await confirm({ title: `Give ${ids.length} region${ids.length === 1 ? '' : 's'} a boundary?`, message: 'Each gets the official outline of its pincodes. No shop changes region.', confirmLabel: 'Save boundaries' });
    if (!ok) return;
    setBusy('lock');
    try {
      let moved = 0;
      for (const id of ids) moved = (await updateCluster(id, { boundary: trial[id], boundary_source: 'pincode' })).moves.length + moved;
      await afterChange(`${ids.length} region${ids.length === 1 ? '' : 's'} now ${ids.length === 1 ? 'has a boundary' : 'have boundaries'}.`, moved);
    } catch (err) {
      showToast(errorMessage(err, 'Could not save the boundaries'), 'error');
      await load();
    } finally {
      setBusy(null);
    }
  };

  const syncNow = async () => {
    setBusy('sync');
    try {
      const res = await syncClusters();
      await afterChange('Shops synced with the boundaries.', res.moves.length);
    } catch (err) {
      showToast(errorMessage(err, 'Could not sync the shops'), 'error');
    } finally {
      setBusy(null);
    }
  };

  const downloadGeoJson = () => {
    const features = liveRegions
      .map((r) => ({ r, boundary: displayBoundary(r) }))
      .filter((x) => x.boundary)
      .map(({ r, boundary }) => ({
        type: 'Feature',
        geometry: boundary,
        properties: {
          id: r.id, name: r.name, nickname: r.nickname, color: r.color, tags: r.tags, pincodes: r.pincodes_from_tomorrow,
          boundary: r.boundary ? r.boundary_source : 'pincode outline (not saved)',
          area_km2: boundary ? Math.round(boundaryAreaKm2(boundary) * 1000) / 1000 : null,
        },
      }));
    const blob = new Blob([JSON.stringify({ type: 'FeatureCollection', features }, null, 2)], { type: 'application/geo+json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `near-and-now-clusters-${data?.today ?? 'export'}.geojson`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // ── Side panel: legend ────────────────────────────────────────────────────
  const q = search.trim().toLowerCase();
  const legendRegions = liveRegions.filter((r) =>
    (!tagFilter || r.tags.includes(tagFilter)) &&
    (!q || r.name.toLowerCase().includes(q) || (r.nickname ?? '').toLowerCase().includes(q) || r.pincodes_from_tomorrow.some((p) => p.includes(q)) || r.tags.some((t) => t.toLowerCase().includes(q)))
  );
  const matchedStores = q ? stores.filter((s) => s.name.toLowerCase().includes(q) || (s.pincode ?? '').includes(q)).slice(0, 12) : [];

  const boundaryLine = (r: ClusterRegion) =>
    r.boundary
      ? r.boundary_source === 'pincode' ? `Pincode outline${r.pincodes_from_tomorrow.length ? ` ${r.pincodes_from_tomorrow.join(', ')}` : ''}` : 'Drawn boundary'
      : r.pincodes_from_tomorrow.length ? `By pincode ${r.pincodes_from_tomorrow.join(', ')}` : 'No area yet';

  const legendPanel = (
    <>
      <div className="space-y-3 border-b border-gray-200 p-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-gray-900">Regions</h2>
          <Badge tone="neutral" className="tabular-nums">{liveRegions.length}</Badge>
        </div>
        <SearchInput value={search} onChange={setSearch} placeholder="Search regions, shops, pincodes" containerClassName="w-full sm:w-full" aria-label="Search regions and shops" />
        {allTags.length > 0 && (
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filter by tag">
            {allTags.map((t) => (
              <button
                key={t}
                type="button"
                aria-pressed={tagFilter === t}
                onClick={() => setTagFilter((cur) => (cur === t ? null : t))}
                className={cn(
                  'rounded border px-2 py-0.5 text-xs font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500',
                  tagFilter === t ? 'border-brand-600 bg-brand-50 text-brand-800' : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50'
                )}
              >
                {t}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin">
        {matchedStores.length > 0 && (
          <div className="border-b border-gray-200 p-2">
            <p className="px-2 py-1 text-xs font-semibold uppercase tracking-wide text-gray-500">Shops</p>
            {matchedStores.map((s) => (
              <button key={s.id} type="button" onClick={() => selectStore(s.id)} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500">
                <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: regionById.get(s.region_id_tomorrow ?? '')?.color ?? NO_REGION_COLOR }} />
                <span className="min-w-0 flex-1 truncate text-gray-900">{s.name}</span>
                <span className="shrink-0 text-xs text-gray-500">{regionName(s.region_id_tomorrow)}</span>
              </button>
            ))}
          </div>
        )}
        {legendRegions.length === 0 && !loading && (
          <EmptyState compact icon={MapPin} title={q || tagFilter ? 'No region matches' : 'No regions yet'} description={q || tagFilter ? 'Clear the search or the tag.' : 'Add the first grouping region to start.'} />
        )}
        <ul className="divide-y divide-gray-100">
          {legendRegions.map((r) => {
            const c = counts.by.get(r.id) ?? { shops: 0, online: 0 };
            const isHidden = hidden.has(r.id);
            return (
              <li key={r.id} className="flex items-stretch">
                <button
                  type="button"
                  onClick={() => selectRegion(r.id)}
                  className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-500"
                >
                  <span className={cn('h-8 w-8 shrink-0 rounded border border-black/10', isHidden && 'opacity-30')} style={{ backgroundColor: r.color }} aria-hidden="true" />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className="truncate text-sm font-semibold text-gray-900">{r.name}</span>
                      {r.nickname && <span className="truncate text-xs text-gray-500">{r.nickname}</span>}
                    </span>
                    <span className="block truncate text-xs text-gray-500">{boundaryLine(r)}</span>
                  </span>
                  <span className="shrink-0 text-right">
                    <span className="block text-sm font-semibold tabular-nums text-gray-900">{c.shops} shop{c.shops === 1 ? '' : 's'}</span>
                    <span className="block text-xs tabular-nums text-gray-500">{c.online} online</span>
                  </span>
                </button>
                <div className="flex items-center pr-2">
                  <Tooltip content={isHidden ? 'Show on the map' : 'Hide from the map'} side="left">
                    <IconButton
                      aria-label={isHidden ? `Show ${r.name} on the map` : `Hide ${r.name} from the map`}
                      size="sm"
                      onClick={() => setHidden((cur) => { const next = new Set(cur); if (next.has(r.id)) next.delete(r.id); else next.add(r.id); return next; })}
                    >
                      {isHidden ? <EyeOff /> : <Eye />}
                    </IconButton>
                  </Tooltip>
                </div>
              </li>
            );
          })}
          {!q && !tagFilter && (
            <li className="flex items-center gap-3 px-4 py-3">
              <span className="h-8 w-8 shrink-0 rounded border border-black/10" style={{ backgroundColor: NO_REGION_COLOR }} aria-hidden="true" />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold text-gray-900">No region</span>
                <span className="block text-xs text-gray-500">Loose items at catalogue prices</span>
              </span>
              <span className="text-sm font-semibold tabular-nums text-gray-900">{counts.none} shop{counts.none === 1 ? '' : 's'}</span>
            </li>
          )}
        </ul>
        <div className="space-y-2 border-t border-gray-200 p-4 text-xs text-gray-600">
          <p className="font-semibold uppercase tracking-wide text-gray-500">Reading the map</p>
          <p className="flex items-center gap-2"><span className="h-3 w-3 rounded-full border-2 border-white bg-gray-700 shadow-[0_0_0_1px_rgba(17,24,39,0.45)]" /> Shop online now</p>
          <p className="flex items-center gap-2"><span className="h-3 w-3 rounded-full border-[3px] border-gray-700 bg-white" /> Shop offline</p>
          <p className="flex items-center gap-2"><span className="h-3 w-5 border-2 border-gray-700 bg-gray-300" /> Solid outline: saved boundary</p>
          <p className="flex items-center gap-2"><span className="h-3 w-5 border-2 border-dashed border-gray-700 bg-gray-200" /> Dashed outline: area from pincodes only</p>
          <p>Click a shop for its details; double-click it to open its page.</p>
        </div>
        {archivedRegions.length > 0 && (
          <div className="border-t border-gray-200 p-4">
            <Toggle size="sm" checked={showArchived} onChange={setShowArchived} label={`Show archived regions (${archivedRegions.length})`} />
            {showArchived && (
              <ul className="mt-3 space-y-2">
                {archivedRegions.map((r) => (
                  <li key={r.id} className="flex items-center justify-between gap-2 text-sm">
                    <span className="min-w-0 truncate text-gray-700">{r.name}</span>
                    {canEdit && (
                      <Button size="sm" variant="secondary" loading={busy === `restore:${r.id}`} onClick={() => void runRegionChange(`restore:${r.id}`, () => restoreCluster(r.id), `${r.name} restored.`, r.id)}>
                        Restore
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </>
  );

  // ── Side panel: one region ────────────────────────────────────────────────
  const regionPanel = (r: ClusterRegion) => {
    const c = counts.by.get(r.id) ?? { shops: 0, online: 0 };
    const shops = stores.filter((s) => (colorBy === 'today' ? s.region_id : s.region_id_tomorrow) === r.id);
    const boundary = displayBoundary(r);
    const fields = detailFields ?? { name: r.name, nickname: r.nickname ?? '', color: r.color, tags: r.tags, notes: r.notes ?? '' };
    const hasOutline = r.pincodes_from_tomorrow.some((p) => pinShapes[p]);
    return (
      <>
        <div className="space-y-3 border-b border-gray-200 p-4">
          <button type="button" onClick={() => { setPanel({ kind: 'legend' }); setDetailFields(null); }} className="inline-flex items-center gap-1 text-xs font-medium text-gray-600 hover:text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500">
            <ArrowLeft className="h-3.5 w-3.5" /> All regions
          </button>
          <div className="flex items-start gap-3">
            <span className="mt-0.5 h-10 w-10 shrink-0 rounded border border-black/10" style={{ backgroundColor: r.color }} aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <h2 className="truncate text-lg font-semibold text-gray-900">{r.name}</h2>
              <p className="truncate text-sm text-gray-600">{r.nickname ? `${r.nickname} · ` : ''}{boundaryLine(r)}</p>
            </div>
          </div>
          <div className="grid grid-cols-3 gap-2 text-center">
            {[
              { label: 'Shops', value: c.shops },
              { label: 'Online now', value: c.online },
              { label: 'Area', value: formatArea(boundary ? boundaryAreaKm2(boundary) : null) },
            ].map((f) => (
              <div key={f.label} className="rounded-md border border-gray-200 px-2 py-2">
                <p className="text-lg font-semibold tabular-nums text-gray-900">{f.value}</p>
                <p className="text-xs text-gray-500">{f.label}</p>
              </div>
            ))}
          </div>
          {r.tags.length > 0 && <div className="flex flex-wrap gap-1.5">{r.tags.map((t) => <Badge key={t} tone="neutral" size="sm">{t}</Badge>)}</div>}
          {r.archived_at ? (
            <Alert tone="warning" title="Archived">
              This region takes no shops.
              {canEdit && <Button className="mt-2" size="sm" variant="secondary" onClick={() => void runRegionChange('restore', () => restoreCluster(r.id), `${r.name} restored.`, r.id)}>Restore region</Button>}
            </Alert>
          ) : canEdit && (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" leftIcon={<PenLine />} onClick={() => startReshape(r)}>{boundary ? 'Edit boundary' : 'Draw boundary'}</Button>
              {boundary && <Button size="sm" variant="secondary" onClick={() => startReshape(r, true)}>Redraw</Button>}
              {!r.boundary && hasOutline && (
                <Tooltip content="Save the official outline of its pincodes as this region's boundary">
                  <Button size="sm" variant="secondary" loading={busy === 'outline'} onClick={() => void applyPincodeOutline(r)}>Use pincode outline</Button>
                </Tooltip>
              )}
              {r.boundary && <Button size="sm" variant="ghost" loading={busy === 'remove'} onClick={() => void removeBoundary(r)}>Remove boundary</Button>}
            </div>
          )}
          <Tabs<RegionTab>
            value={regionTab}
            onChange={setRegionTab}
            aria-label="Region sections"
            items={[{ value: 'shops', label: 'Shops', count: shops.length }, { value: 'prices', label: 'Prices' }, { value: 'details', label: 'Details' }]}
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4 scrollbar-thin">
          {regionTab === 'shops' && (
            shops.length === 0
              ? <EmptyState compact icon={StoreIcon} title="No shops in this region" description={boundary ? 'No shop is inside this area.' : 'Draw a boundary or add a pincode.'} />
              : (
                <ul className="divide-y divide-gray-100 rounded-md border border-gray-200">
                  {shops.map((s) => (
                    <li key={s.id}>
                      <button type="button" onClick={() => selectStore(s.id)} className="flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-500">
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium text-gray-900">{s.name}</span>
                          <span className="block truncate text-xs text-gray-500">{s.pincode ?? 'No pincode'} · {s.region_by === 'boundary' ? 'inside the boundary' : 'by pincode'}</span>
                        </span>
                        <Badge size="sm" dot tone={!s.approved ? 'warning' : s.online ? 'success' : 'neutral'}>{!s.approved ? 'Not approved' : s.online ? 'Online' : 'Offline'}</Badge>
                      </button>
                    </li>
                  ))}
                </ul>
              )
          )}
          {regionTab === 'prices' && data && (
            r.archived_at
              ? <EmptyState compact title="Archived regions are not priced" />
              : <PricePanel regionId={r.id} regionName={r.name} today={data.today} tomorrow={data.tomorrow} canEdit={canEdit} />
          )}
          {regionTab === 'details' && (
            <div className="space-y-4">
              <RegionForm
                value={fields}
                onChange={(next) => { if (!detailFields) setDetailPins(r.pincodes_from_tomorrow); setDetailFields(next); }}
                palette={palette}
                takenColors={liveRegions.filter((x) => x.id !== r.id).map((x) => x.color)}
                tagSuggestions={allTags}
                disabled={!canEdit}
              />
              {!r.archived_at && (
                <FormField label="Pincodes" hint="A shop inside no boundary joins the region of its pincode. Changes apply from tomorrow.">
                  <ChipInput
                    values={detailFields ? detailPins : r.pincodes_from_tomorrow}
                    onChange={(pins) => { if (!detailFields) setDetailFields(fields); setDetailPins(pins); }}
                    placeholder="Add a pincode"
                    aria-label="Add a pincode"
                    disabled={!canEdit}
                    parse={(t) => (/^[1-9]\d{5}$/.test(t) ? { value: t } : { error: 'A pincode has 6 digits' })}
                  />
                </FormField>
              )}
              <DescriptionList
                columns={1}
                items={[
                  { label: 'Created', value: r.created_at ? formatDate(r.created_at) : null },
                  { label: 'Boundary last changed', value: r.boundary_updated_at ? formatDate(r.boundary_updated_at) : null },
                  { label: 'Corners', value: r.boundary ? String(boundaryPointCount(r.boundary)) : null },
                ]}
              />
              {canEdit && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-gray-200 pt-4">
                  {!r.archived_at && <Button variant="dangerOutline" size="sm" leftIcon={<Archive />} loading={busy === 'archive'} onClick={() => void archive(r)}>Archive region</Button>}
                  <div className="ml-auto flex gap-2">
                    {detailFields && <Button variant="secondary" size="sm" onClick={() => setDetailFields(null)}>Discard</Button>}
                    <Button size="sm" disabled={!detailFields} loading={busy === 'details'} onClick={() => void saveDetails(r)}>Save details</Button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </>
    );
  };

  // ── Side panel: one shop ──────────────────────────────────────────────────
  const storePanel = (s: ClusterStore) => {
    const today = s.region_id ? regionById.get(s.region_id) : undefined;
    const tomorrow = s.region_id_tomorrow ? regionById.get(s.region_id_tomorrow) : undefined;
    const swatch = (r: ClusterRegion | undefined) => (
      <span className="inline-flex items-center gap-2">
        <span className="h-3 w-3 rounded-full" style={{ backgroundColor: r?.color ?? NO_REGION_COLOR }} />
        {r ? <button type="button" className="font-medium text-brand-700 hover:underline" onClick={() => selectRegion(r.id)}>{r.name}</button> : <span>No region</span>}
      </span>
    );
    return (
      <>
        <div className="space-y-3 border-b border-gray-200 p-4">
          <button type="button" onClick={() => setPanel({ kind: 'legend' })} className="inline-flex items-center gap-1 text-xs font-medium text-gray-600 hover:text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500">
            <ArrowLeft className="h-3.5 w-3.5" /> All regions
          </button>
          <div>
            <h2 className="text-lg font-semibold text-gray-900">{s.name}</h2>
            <p className="text-sm text-gray-600">{s.address || 'No address on file'}</p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Badge dot tone={s.online ? 'success' : 'neutral'}>{s.online ? 'Online' : 'Offline'}</Badge>
            <Badge tone={s.approved ? 'success' : 'warning'}>{s.approved ? 'Approved' : 'Not approved'}</Badge>
            {!s.loose_price_counts && <Badge tone="neutral">Left out of loose price calculation</Badge>}
          </div>
          <LinkButton to={`/stores/${s.id}?from=cluster`} fullWidth leftIcon={<StoreIcon />}>Open store page</LinkButton>
          <div className="flex gap-2">
            <LinkButton to={`/stores/${s.id}/products`} variant="secondary" size="sm" fullWidth>Inventory</LinkButton>
            {s.phone && <a href={`tel:${s.phone}`} className="inline-flex h-8 flex-1 items-center justify-center rounded-md border border-gray-300 bg-white px-3 text-xs font-medium text-gray-700 transition-colors hover:bg-gray-50">Call {s.phone}</a>}
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4 scrollbar-thin">
          <DescriptionList
            columns={1}
            items={[
              { label: 'Region today', value: swatch(today) },
              { label: `Region from ${data ? formatDate(data.tomorrow) : 'tomorrow'}`, value: swatch(tomorrow) },
              { label: 'Why', value: s.region_by === 'boundary' ? 'The shop is inside the region\'s boundary.' : s.region_by === 'pincode' ? `Its pincode ${s.pincode} belongs to the region.` : 'It is inside no boundary and its pincode is in no region.' },
              { label: 'Pincode', value: s.pincode },
              { label: 'Location', value: s.lat != null && s.lng != null ? <a className="text-brand-700 hover:underline" href={`https://www.google.com/maps?q=${s.lat},${s.lng}`} target="_blank" rel="noreferrer">{s.lat.toFixed(5)}, {s.lng.toFixed(5)}</a> : 'Not set' },
            ]}
          />
          {s.region_id !== s.region_id_tomorrow && (
            <Alert tone="info" className="mt-4" title="Changes region at midnight">From then it sells loose items at {tomorrow ? `${tomorrow.name}'s` : 'catalogue'} prices.</Alert>
          )}
        </div>
      </>
    );
  };

  // ── Side panel: adding or reshaping ───────────────────────────────────────
  const sessionPanel = (s: Session) => {
    const region = s.regionId ? regionById.get(s.regionId) : undefined;
    const inside = s.boundary ? storesInside(s.boundary, approvedStores) : [];
    const title = region ? `Boundary of ${region.name}` : 'Add grouping region';
    const stats = s.boundary && (
      <div className="grid grid-cols-3 gap-2 text-center">
        {[
          { label: 'Shops inside', value: inside.length },
          { label: 'Area', value: formatArea(boundaryAreaKm2(s.boundary)) },
          { label: 'Corners', value: boundaryPointCount(s.boundary) },
        ].map((f) => (
          <div key={f.label} className="rounded-md border border-gray-200 px-2 py-2">
            <p className="text-lg font-semibold tabular-nums text-gray-900">{f.value}</p>
            <p className="text-xs text-gray-500">{f.label}</p>
          </div>
        ))}
      </div>
    );
    const moves = sessionMoves.length > 0 && (
      <Alert tone="warning" title={`${sessionMoves.length} shop${sessionMoves.length === 1 ? '' : 's'} will change region from ${data ? formatDate(data.tomorrow) : 'tomorrow'}`}>
        {movesList(sessionMoves)}
      </Alert>
    );
    const methodCard = (key: 'express' | 'manual', icon: ReactNode, name: string, text: string) => (
      <button
        type="button"
        onClick={() => setSession({ ...s, method: key, phase: key === 'express' ? 'pin' : 'draw' })}
        className="flex w-full items-start gap-3 rounded-md border border-gray-300 bg-white p-4 text-left transition-colors hover:border-brand-500 hover:bg-brand-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
      >
        <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-brand-100 text-brand-700 [&>svg]:h-5 [&>svg]:w-5">{icon}</span>
        <span>
          <span className="block text-sm font-semibold text-gray-900">{name}</span>
          <span className="block text-sm text-gray-600">{text}</span>
        </span>
      </button>
    );
    return (
      <>
        <div className="flex items-center justify-between gap-2 border-b border-gray-200 p-4">
          <h2 className="truncate text-base font-semibold text-gray-900">{title}</h2>
          <IconButton aria-label="Cancel" size="sm" onClick={closeSession}><X /></IconButton>
        </div>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 scrollbar-thin">
          {s.phase === 'method' && (
            <>
              <p className="text-sm text-gray-600">How do you want to set the region's area?</p>
              {methodCard('express', <Zap />, 'ExpressPIN', 'Enter a pincode and the whole pincode becomes the region, using its official outline.')}
              {methodCard('manual', <PenLine />, 'ManualDraw', 'Draw the boundary on the map yourself, freehand or corner by corner.')}
              <p className="text-xs text-gray-500">Either way you can reshape the boundary before saving and at any time afterwards.</p>
            </>
          )}

          {s.phase === 'pin' && (
            <>
              <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); void findPincodes(pinText); }}>
                <FormField label="Pincode" htmlFor="cluster-pin" hint="One pincode, or several separated by commas to make one region out of them.">
                  <div className="flex gap-2">
                    <Input id="cluster-pin" value={pinText} onChange={(e) => setPinText(e.target.value)} placeholder="e.g. 700084" inputMode="numeric" autoFocus />
                    <Button type="submit" loading={finding}>Find</Button>
                  </div>
                </FormField>
              </form>
              {s.shapes.map((shape) => {
                const owner = liveRegions.find((r) => r.pincodes_from_tomorrow.includes(shape.pincode));
                return (
                  <div key={shape.pincode} className="rounded-md border border-gray-200 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-base font-semibold tabular-nums text-gray-900">{shape.pincode}</p>
                      <Badge tone={shape.quality === 'official' ? 'success' : 'warning'} size="sm">{shape.quality === 'official' ? 'Official outline' : 'Approximate area'}</Badge>
                    </div>
                    <p className="text-sm text-gray-600">{[shape.office, shape.district].filter(Boolean).join(' · ') || 'No post office name on file'}</p>
                    <p className="text-xs text-gray-500">{formatArea(boundaryAreaKm2(shape.boundary))} · {storesInside(shape.boundary, approvedStores).length} shop(s) inside</p>
                    {shape.quality === 'approximate' && <p className="mt-1 text-xs text-amber-800">There is no official outline for this pincode, so this is only a rectangle around it. Adjust it by hand.</p>}
                    {owner && <p className="mt-1 text-xs text-amber-800">This pincode is in {owner.name} now. It will move to the new region from tomorrow.</p>}
                  </div>
                );
              })}
              {s.missing.length > 0 && <Alert tone="danger">No area could be found for {s.missing.join(', ')}. Check the pincode, or draw the region by hand.</Alert>}
              {s.boundary && (
                <>
                  {stats}
                  <div className="rounded-md border border-brand-200 bg-brand-50 p-3">
                    <p className="text-sm font-semibold text-gray-900">Do you want to adjust the boundary by hand?</p>
                    <p className="text-sm text-gray-600">You can also do this any time after the region is saved.</p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <Button size="sm" onClick={() => setSession({ ...s, phase: 'details' })}>No, use it as it is</Button>
                      <Button size="sm" variant="secondary" leftIcon={<PenLine />} onClick={() => setSession({ ...s, phase: 'shape', version: s.version + 1 })}>Yes, adjust it</Button>
                    </div>
                  </div>
                </>
              )}
              <Button variant="link" size="sm" onClick={() => setSession({ ...s, method: 'manual', phase: 'draw' })}>Draw the region by hand instead</Button>
            </>
          )}

          {s.phase === 'draw' && (
            <>
              <SegmentedControl<'freehand' | 'points'>
                value={s.tool}
                onChange={(tool) => setSession({ ...s, tool, panning: false, corners: 0 })}
                size="md"
                aria-label="Drawing tool"
                items={[{ value: 'freehand', label: 'Freehand', icon: <PenLine /> }, { value: 'points', label: 'Corner by corner', icon: <MousePointerClick /> }]}
              />
              {s.tool === 'freehand' ? (
                <ol className="list-decimal space-y-1 pl-5 text-sm text-gray-700">
                  <li>Move the map to the area first: turn on <span className="font-medium">Move map</span>, drag, then turn it off. The mouse wheel zooms at any time.</li>
                  <li>Press the mouse button on the map, drag all the way around the area, and release.</li>
                  <li>The shape closes by itself. You can then move its corners.</li>
                </ol>
              ) : (
                <ol className="list-decimal space-y-1 pl-5 text-sm text-gray-700">
                  <li>Click the map once for each corner of the region. You can drag the map between clicks.</li>
                  <li>Click the first corner again, or double-click, to close the shape.</li>
                  <li>Backspace removes the last corner.</li>
                </ol>
              )}
              <div className="flex flex-wrap gap-2">
                {s.tool === 'freehand' && (
                  <Button size="sm" variant={s.panning ? 'primary' : 'secondary'} leftIcon={<Hand />} aria-pressed={s.panning} onClick={() => setSession({ ...s, panning: !s.panning })}>
                    {s.panning ? 'Moving the map: click to draw' : 'Move map'}
                  </Button>
                )}
                {s.tool === 'points' && (
                  <>
                    <Button size="sm" variant="secondary" leftIcon={<Undo2 />} disabled={s.corners === 0} onClick={() => mapRef.current?.undoPoint()}>Undo corner</Button>
                    <Button size="sm" disabled={s.corners < 3} onClick={() => mapRef.current?.finishDrawing()}>Close shape ({s.corners} corner{s.corners === 1 ? '' : 's'})</Button>
                  </>
                )}
                {s.boundary && <Button size="sm" variant="ghost" onClick={() => setSession({ ...s, phase: 'shape', panning: false, version: s.version + 1 })}>Keep the current shape</Button>}
              </div>
            </>
          )}

          {s.phase === 'shape' && s.boundary && (
            <>
              {stats}
              <ul className="space-y-1 text-sm text-gray-700">
                <li><span className="font-medium text-gray-900">Move a corner:</span> drag its white handle.</li>
                <li><span className="font-medium text-gray-900">Add a corner:</span> drag a faded handle between two corners.</li>
                <li><span className="font-medium text-gray-900">Remove a corner:</span> right-click it.</li>
              </ul>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="secondary" leftIcon={<Undo2 />} disabled={!s.history.length} onClick={undoShape}>Undo</Button>
                <Tooltip content="Drop corners that barely change the shape"><Button size="sm" variant="secondary" onClick={simplifyShape}>Simplify</Button></Tooltip>
                <Button size="sm" variant="secondary" leftIcon={<PenLine />} onClick={() => setSession({ ...s, phase: 'draw', corners: 0, panning: false })}>Redraw</Button>
                {s.pincodes.length > 0 && <Button size="sm" variant="ghost" leftIcon={<RotateCcw />} onClick={() => void resetToPincodes()}>Reset to pincode outline</Button>}
              </div>
              {moves}
              <div className="flex justify-end gap-2 border-t border-gray-200 pt-4">
                <Button variant="secondary" onClick={closeSession}>Cancel</Button>
                {s.regionId
                  ? <Button loading={busy === 'save'} disabled={!canEdit} onClick={() => void saveSession()}>Save boundary</Button>
                  : <Button onClick={() => setSession({ ...s, phase: 'details' })}>Continue</Button>}
              </div>
            </>
          )}

          {s.phase === 'details' && (
            <>
              {stats}
              <p className="text-sm text-gray-600">
                {s.source === 'pincode' && s.pincodes.length ? `Boundary: official outline of ${s.pincodes.join(', ')}.` : 'Boundary: drawn by hand.'}{' '}
                <button type="button" className="font-medium text-brand-700 hover:underline" onClick={() => setSession({ ...s, phase: 'shape', version: s.version + 1 })}>Adjust it</button>
              </p>
              <RegionForm
                value={s.fields}
                onChange={(fields) => setSession({ ...s, fields })}
                palette={palette}
                takenColors={liveRegions.map((r) => r.color)}
                tagSuggestions={allTags}
              />
              {moves}
              <div className="flex justify-end gap-2 border-t border-gray-200 pt-4">
                <Button variant="secondary" onClick={closeSession}>Cancel</Button>
                <Button loading={busy === 'save'} disabled={!canEdit} onClick={() => void saveSession()}>Create region</Button>
              </div>
            </>
          )}
        </div>
      </>
    );
  };

  const selectedRegion = panel.kind === 'region' ? regionById.get(panel.id) : undefined;
  const selectedStore = panel.kind === 'store' ? stores.find((s) => s.id === panel.id) : undefined;

  if (loading && !data) return <PageLoader label="Loading the Cluster map" />;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Cluster"
        description="Price regions on the map. Shops take the colour of the region they are in; changes to regions apply from the next midnight."
        className="mb-0"
        actions={(
          <>
            <Button variant="secondary" leftIcon={<RefreshCw />} loading={loading} onClick={() => void load()}>Refresh</Button>
            <Button variant="secondary" leftIcon={<Download />} disabled={!liveRegions.length} onClick={downloadGeoJson}>Export</Button>
            <Button variant="secondary" leftIcon={<Maximize2 />} onClick={toggleFullscreen}>Full screen</Button>
            {canEdit && !session && <Button leftIcon={<Plus />} onClick={() => startAdd()}>Add grouping region</Button>}
          </>
        )}
      />

      {error && <Alert tone="danger" actions={<Button variant="secondary" size="sm" onClick={() => void load()}>Retry</Button>}>{error}</Alert>}
      {data && !data.migration_ready && (
        <Alert tone="danger" title="The database is not ready for Cluster">
          The migration 20261207010000_clusters.sql has not been applied, so the map is read-only and regions follow pincodes only.
        </Alert>
      )}
      {data && data.pending_moves.length > 0 && !session && (
        <Alert
          tone="warning"
          title={`${data.pending_moves.length} shop${data.pending_moves.length === 1 ? ' is' : 's are'} not yet in the region whose boundary ${data.pending_moves.length === 1 ? 'it is' : 'they are'} inside`}
          actions={canEdit ? <Button size="sm" variant="secondary" loading={busy === 'sync'} onClick={() => void syncNow()}>Sync now</Button> : undefined}
        >
          {data.pending_moves.slice(0, 4).map((m) => `${m.name} (${regionName(m.from_region_id)} to ${regionName(m.to_region_id)})`).join(', ')}
          {data.pending_moves.length > 4 ? ` and ${data.pending_moves.length - 4} more` : ''}. This happens by itself every evening before prices are worked out.
        </Alert>
      )}
      {canEdit && pincodeOnly.length > 0 && !session && pincodeOnly.some((r) => r.pincodes_from_tomorrow.some((p) => pinShapes[p])) && (
        <Alert
          tone="info"
          title={`${pincodeOnly.length} region${pincodeOnly.length === 1 ? ' has' : 's have'} no boundary of ${pincodeOnly.length === 1 ? 'its' : 'their'} own (dashed on the map)`}
          actions={<Button size="sm" variant="secondary" loading={busy === 'lock'} onClick={() => void lockInAll()}>Use pincode outlines as boundaries</Button>}
        >
          They take shops by the pincode written in the shop's address. With a boundary, a region takes every shop that is actually inside it.
        </Alert>
      )}

      <StatGrid columns={4}>
        <StatCard label="Regions" value={liveRegions.length} hint={`${liveRegions.length - pincodeOnly.length} with a boundary`} icon={MapPin} />
        <StatCard label="Approved shops" value={approvedStores.length} hint={unlocated.length ? `${unlocated.length} without a location` : `${approvedStores.filter((s) => s.online).length} online now`} icon={StoreIcon} />
        <StatCard label="Shops without a region" value={counts.none} hint="Sell loose items at catalogue prices" />
        <StatCard label="Changing region at midnight" value={changingAtMidnight.length} hint={data ? `From ${formatDate(data.tomorrow)}` : undefined} />
      </StatGrid>

      <div
        className={fullscreen
          ? 'fixed inset-0 z-50 grid grid-rows-[minmax(0,3fr)_minmax(0,2fr)] gap-3 bg-gray-50 p-3 lg:grid-cols-[minmax(0,1fr)_25rem] lg:grid-rows-1'
          : 'grid gap-4 lg:grid-cols-[minmax(0,1fr)_25rem]'}
      >
        <div className={fullscreen ? 'relative min-h-0' : 'relative h-[70vh] min-h-[520px]'}>
          <ClusterMap
            ref={mapRef}
            regions={mapRegions}
            stores={mapStores}
            outlines={mapOutlines}
            preview={mapPreview}
            mode={mapMode}
            selectedRegionId={selectedRegion?.id ?? null}
            selectedStoreId={selectedStore?.id ?? null}
            fillOpacity={fillOpacity}
            showLabels={showLabels}
            showStoreNames={showStoreNames}
            mapType={mapType}
            onReady={() => setMapReady(true)}
            onRegionClick={(id) => { if (!session) selectRegion(id); }}
            onStoreClick={(id, open) => { if (!session) selectStore(id, open); }}
            onOutlineClick={(pin) => { if (!session && canEdit) startAdd(pin); }}
            onBackgroundClick={() => { if (!session && panel.kind !== 'legend') { setPanel({ kind: 'legend' }); setDetailFields(null); } }}
            onDrawn={onDrawn}
            onDrawProgress={(corners) => setSession((cur) => (cur && cur.corners !== corners ? { ...cur, corners } : cur))}
            onEditChange={onEditChange}
          />

          <div className="absolute left-3 top-3 z-20 flex flex-col items-start gap-2">
            <div className="flex gap-2">
              <Button size="sm" variant="secondary" leftIcon={<Settings2 />} aria-expanded={optionsOpen} onClick={() => setOptionsOpen((o) => !o)}>Map options</Button>
              <Button size="sm" variant="secondary" onClick={fitAll}>Show everything</Button>
              <Button size="sm" variant="secondary" leftIcon={fullscreen ? <Minimize2 /> : <Maximize2 />} aria-pressed={fullscreen} onClick={toggleFullscreen}>
                {fullscreen ? 'Exit full screen' : 'Full screen'}
              </Button>
              {fullscreen && canEdit && !session && <Button size="sm" leftIcon={<Plus />} onClick={() => startAdd()}>Add grouping region</Button>}
            </div>
            {optionsOpen && (
              <div className="w-72 space-y-3 rounded-lg border border-gray-200 bg-white p-3 shadow-popover">
                <FormField label="Map">
                  <SegmentedControl<'roadmap' | 'hybrid'> value={mapType} onChange={setMapType} aria-label="Map type" items={[{ value: 'roadmap', label: 'Streets' }, { value: 'hybrid', label: 'Satellite' }]} />
                </FormField>
                <FormField label="Shops shown">
                  <SegmentedControl<StoreFilter> value={storeFilter} onChange={setStoreFilter} aria-label="Shops shown" items={[{ value: 'approved', label: 'Approved' }, { value: 'online', label: 'Online now' }, { value: 'all', label: 'All' }]} />
                </FormField>
                <FormField label="Colour shops by their region" hint="Region changes apply at midnight, so the two can differ.">
                  <SegmentedControl<ColorBy> value={colorBy} onChange={setColorBy} aria-label="Colour shops by" items={[{ value: 'today', label: 'Today' }, { value: 'tomorrow', label: 'From tomorrow' }]} />
                </FormField>
                <FormField label={`Shading strength ${Math.round(fillOpacity * 100)}%`} htmlFor="cluster-opacity">
                  <input id="cluster-opacity" type="range" min={5} max={70} step={5} value={Math.round(fillOpacity * 100)} onChange={(e) => setFillOpacity(Number(e.target.value) / 100)} className="w-full accent-brand-600" />
                </FormField>
                <Toggle size="sm" checked={showLabels} onChange={setShowLabels} label="Region names" />
                <Toggle size="sm" checked={showStoreNames} onChange={setShowStoreNames} label="Shop names" description="Shown when zoomed in." />
                <Toggle size="sm" checked={showOutlines} onChange={setShowOutlines} label="All pincode outlines" description={canEdit ? 'Click an outline to make it a region.' : undefined} />
              </div>
            )}
          </div>

          {session && (session.phase === 'draw' || session.phase === 'shape') && (
            <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-4">
              <p className="rounded-md bg-gray-900 px-3 py-2 text-sm font-medium text-white shadow-popover">
                {session.phase === 'shape'
                  ? 'Drag the handles to reshape. Right-click a corner to remove it.'
                  : session.tool === 'points'
                    ? 'Click each corner. Click the first corner again to close the shape.'
                    : session.panning ? 'Moving the map. Turn off Move map to draw.' : 'Press, drag around the area, and release.'}
              </p>
            </div>
          )}
        </div>

        <Card className={fullscreen ? 'flex min-h-0 flex-col overflow-hidden' : 'flex h-[70vh] min-h-[520px] flex-col overflow-hidden'}>
          {session
            ? sessionPanel(session)
            : selectedRegion
              ? regionPanel(selectedRegion)
              : selectedStore
                ? storePanel(selectedStore)
                : legendPanel}
        </Card>
      </div>
    </div>
  );
};

export default ClusterPage;
