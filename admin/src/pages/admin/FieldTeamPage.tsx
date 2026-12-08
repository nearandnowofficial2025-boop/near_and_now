import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Lock, MapPin, RefreshCw } from 'lucide-react';
import { getFieldLocations, type FieldLocations, type FieldPartnerLocation } from '../../services/adminService';
import { getCurrentAdmin } from '../../services/secureAdminAuth';
import { loadGoogleMaps } from '../../services/googleMaps';
import { startVisiblePoll } from '../../utils/visiblePoll';
import { timeAgo } from '../../utils/format';
import { cn } from '../../utils/cn';
import { Alert, Badge, Button, Card, CardBody, EmptyState, PageHeader, PageLoader } from '../../components/ui';

/**
 * Field team (2026-12-08): where each field partner is right now.
 *
 * Field partners onboard shops with the KeepCheck app, which reports their
 * position about once a minute. Super admins only: the backend refuses every
 * other role, and this page does not ask it for them.
 */

const POLL_MS = 20_000;
const LIVE = '#0f9d58';
const STALE = '#9ca3af';
const KOLKATA = { lat: 22.4707, lng: 88.3712 };

function pinIcon(maps: typeof google.maps, color: string, selected: boolean): google.maps.Symbol {
  return {
    path: maps.SymbolPath.CIRCLE,
    scale: selected ? 11 : 8,
    fillColor: color,
    fillOpacity: 1,
    strokeColor: '#ffffff',
    strokeWeight: selected ? 3 : 2,
  };
}

const hasPosition = (p: FieldPartnerLocation): p is FieldPartnerLocation & { latitude: number; longitude: number } =>
  p.latitude !== null && p.longitude !== null;

const FieldTeamPage = () => {
  const isSuperAdmin = getCurrentAdmin()?.role === 'super_admin';

  const [data, setData] = useState<FieldLocations | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [mapError, setMapError] = useState<string | null>(null);
  const [mapReady, setMapReady] = useState(false);

  const requestRef = useRef(0);
  const load = useCallback(async () => {
    const request = ++requestRef.current;
    setRefreshing(true);
    try {
      const next = await getFieldLocations();
      if (request !== requestRef.current) return;
      setData(next);
      setError(null);
    } catch (err) {
      if (request !== requestRef.current) return;
      // Keep the last positions on screen: a dropped request must not blank the map.
      setError(err instanceof Error && err.message ? err.message : 'Could not load field partner locations.');
    } finally {
      if (request === requestRef.current) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (!isSuperAdmin) return;
    void load();
    return startVisiblePoll(() => void load(), POLL_MS);
  }, [isSuperAdmin, load]);

  // ---- map
  const divRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<google.maps.Map | null>(null);
  const markersRef = useRef(new Map<string, google.maps.Marker>());
  const circleRef = useRef<google.maps.Circle | null>(null);
  const fittedRef = useRef(false);

  useEffect(() => {
    if (!isSuperAdmin) return;
    let cancelled = false;
    loadGoogleMaps()
      .then((maps) => {
        if (cancelled || !divRef.current) return;
        mapRef.current = new maps.Map(divRef.current, {
          center: KOLKATA,
          zoom: 12,
          mapTypeControl: false,
          streetViewControl: false,
          fullscreenControl: true,
          clickableIcons: false,
        });
        setMapReady(true);
      })
      .catch((err) => {
        if (!cancelled) setMapError(err instanceof Error ? err.message : 'The map could not be loaded.');
      });
    const markers = markersRef.current;
    return () => {
      cancelled = true;
      markers.forEach((m) => m.setMap(null));
      markers.clear();
      circleRef.current?.setMap(null);
      circleRef.current = null;
      mapRef.current = null;
    };
  }, [isSuperAdmin]);

  const partners = useMemo(() => data?.partners ?? [], [data]);

  // Markers follow the data: moved, recoloured, added and removed in place.
  useEffect(() => {
    const map = mapRef.current;
    if (!mapReady || !map) return;
    const maps = google.maps;
    const markers = markersRef.current;
    const seen = new Set<string>();

    for (const p of partners) {
      if (!hasPosition(p)) continue;
      seen.add(p.id);
      const position = { lat: p.latitude, lng: p.longitude };
      const icon = pinIcon(maps, p.live ? LIVE : STALE, selected === p.id);
      const title = `${p.name} · ${p.live ? 'live' : 'last seen'} ${timeAgo(p.received_at)}`;
      const existing = markers.get(p.id);
      if (existing) {
        existing.setPosition(position);
        existing.setIcon(icon);
        existing.setTitle(title);
        existing.setZIndex(selected === p.id ? 10 : p.live ? 5 : 1);
      } else {
        const marker = new maps.Marker({ map, position, icon, title, zIndex: p.live ? 5 : 1 });
        marker.addListener('click', () => setSelected(p.id));
        markers.set(p.id, marker);
      }
    }
    markers.forEach((marker, id) => {
      if (!seen.has(id)) {
        marker.setMap(null);
        markers.delete(id);
      }
    });

    // Once, on the first positions: frame everyone.
    if (!fittedRef.current && seen.size > 0) {
      fittedRef.current = true;
      const bounds = new maps.LatLngBounds();
      partners.filter(hasPosition).forEach((p) => bounds.extend({ lat: p.latitude, lng: p.longitude }));
      if (seen.size === 1) {
        map.setCenter(bounds.getCenter());
        map.setZoom(15);
      } else {
        map.fitBounds(bounds, 64);
      }
    }
  }, [partners, selected, mapReady]);

  // The selected partner: centre on them and draw how exact the fix is.
  useEffect(() => {
    const map = mapRef.current;
    if (!mapReady || !map) return;
    circleRef.current?.setMap(null);
    circleRef.current = null;
    const p = partners.find((x) => x.id === selected);
    if (!p || !hasPosition(p)) return;
    if (p.accuracy_m && p.accuracy_m > 0) {
      circleRef.current = new google.maps.Circle({
        map,
        center: { lat: p.latitude, lng: p.longitude },
        radius: p.accuracy_m,
        strokeColor: p.live ? LIVE : STALE,
        strokeOpacity: 0.6,
        strokeWeight: 1,
        fillColor: p.live ? LIVE : STALE,
        fillOpacity: 0.12,
        clickable: false,
      });
    }
    // Only the selection moves the map, never a refresh: `partners` is read, not watched.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, mapReady]);

  const select = (p: FieldPartnerLocation) => {
    setSelected(p.id);
    const map = mapRef.current;
    if (map && hasPosition(p)) {
      map.panTo({ lat: p.latitude, lng: p.longitude });
      if ((map.getZoom() ?? 0) < 15) map.setZoom(15);
    }
  };

  if (!isSuperAdmin) {
    return (
      <div className="space-y-6">
        <PageHeader title="Field team" description="Where each field partner is right now." />
        <Card>
          <EmptyState icon={Lock} title="Super admins only" description="Only super admins can see where field partners are." />
        </Card>
      </div>
    );
  }

  const liveCount = partners.filter((p) => p.live).length;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Field team"
        description={
          data
            ? `${liveCount} of ${partners.length} field partner${partners.length === 1 ? '' : 's'} live. Updates every 20 seconds.`
            : 'Where each field partner is right now.'
        }
        actions={
          <Button variant="secondary" leftIcon={<RefreshCw aria-hidden="true" />} onClick={() => void load()} loading={refreshing}>
            Refresh
          </Button>
        }
      />

      {error ? <Alert tone="danger" title="Could not refresh">{error}</Alert> : null}
      {data?.setup_needed ? (
        <Alert tone="warning" title="Not set up yet">
          The field partner role is not in the database yet. Run migration 20261208030000_field_partners.sql.
        </Alert>
      ) : null}

      {/* The map's element is always mounted: the map is created once, on first render. */}
      <div className="grid gap-6 lg:grid-cols-[320px_minmax(0,1fr)]">
          <Card>
            <CardBody className="p-0">
              {!data ? (
                error ? null : <PageLoader />
              ) : partners.length === 0 ? (
                <EmptyState
                  icon={MapPin}
                  compact
                  title="No field partners yet"
                  description="Create an admin with the Field partner role. They sign in to the KeepCheck app, and appear here once it reports their location."
                />
              ) : (
                <ul className="divide-y divide-gray-100">
                  {partners.map((p) => (
                    <li key={p.id}>
                      <button
                        type="button"
                        onClick={() => select(p)}
                        className={cn(
                          'flex w-full items-start gap-3 px-4 py-3 text-left transition-colors hover:bg-gray-50',
                          selected === p.id && 'bg-brand-50 hover:bg-brand-50',
                        )}
                      >
                        <span
                          className="mt-1.5 h-2.5 w-2.5 flex-none rounded-full"
                          style={{ backgroundColor: p.live ? LIVE : STALE }}
                          aria-hidden="true"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-2">
                            <span className="truncate text-sm font-medium text-gray-900">{p.name}</span>
                            {p.status !== 'active' ? <Badge tone="neutral" size="sm">{p.status}</Badge> : null}
                          </span>
                          <span className="block truncate text-xs text-gray-500">{p.email}</span>
                          <span className="mt-0.5 block text-xs text-gray-600">
                            {!hasPosition(p)
                              ? 'No location received yet'
                              : p.live
                                ? `Live · updated ${timeAgo(p.received_at)}`
                                : `Location off or app closed · last seen ${timeAgo(p.received_at)}`}
                            {hasPosition(p) && p.accuracy_m ? ` · within ${Math.round(p.accuracy_m)} m` : ''}
                          </span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </CardBody>
          </Card>

          <Card className="overflow-hidden">
            {mapError ? (
              <CardBody>
                <Alert tone="warning" title="The map is not available">
                  {mapError} The list on the left still shows who is live.
                </Alert>
              </CardBody>
            ) : (
              <div ref={divRef} className="h-[560px] w-full bg-gray-100" role="application" aria-label="Map of field partners" />
            )}
          </Card>
      </div>
    </div>
  );
};

export default FieldTeamPage;
