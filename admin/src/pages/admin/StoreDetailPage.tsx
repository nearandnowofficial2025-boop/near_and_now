import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import {
  CheckCircle2,
  Clock,
  ExternalLink,
  ImageOff,
  IndianRupee,
  MapPin,
  Package,
  Phone,
  RefreshCw,
  ShoppingBag,
  Store,
  Timer,
} from 'lucide-react';
import { getAdminToken } from '../../services/adminSession';
import {
  Alert,
  Avatar,
  Badge,
  Button,
  Card,
  CardBody,
  CardHeader,
  DescriptionList,
  EmptyState,
  LinkButton,
  PageHeader,
  PageLoader,
  StatCard,
  StatGrid,
  StatusBadge,
  Table,
  TableContainer,
  TableEmptyRow,
  TBody,
  Td,
  Th,
  THead,
  Tr,
  buttonClasses,
} from '../../components/ui';
import { formatCurrency, formatDate, formatDateTime, formatNumber, humanize, timeAgo } from '../../utils/format';

const API_BASE = import.meta.env.VITE_API_URL || '';

// ── Response of GET /api/admin/live/stores/:id ──────────────────────────────
// Mirrors getStoreDetail() and summarise() in
// backend/src/controllers/adminEntityDetail.controller.ts and
// customPriceSummary() in backend/src/controllers/customPrices.controller.ts.

/** Money counts only for delivered orders. */
interface StatBucket {
  orders: number;
  delivered: number;
  cancelled: number;
  amount: number;
}

interface StoreStats {
  today: StatBucket;
  week: StatBucket;
  month: StatBucket;
  lifetime: StatBucket;
  /** The last 7 India-time days, oldest first. */
  days: Array<StatBucket & { date: string }>;
  open_now: number;
  last_order_at: string | null;
  /** Percent of ended orders that ended delivered; null until one has ended. */
  completion_rate: number | null;
  /** Accepted-to-ready minutes, averaged; null when nothing was timed. */
  avg_step_minutes: number | null;
  /** True when the store has more orders than the endpoint reads (10,000). */
  capped: boolean;
}

interface PriceChange {
  id: string;
  master_product_id: string;
  name: string | null;
  old_base_price: number;
  old_discounted_price: number;
  new_base_price: number;
  new_discounted_price: number;
  at: string;
}

interface PriceEditing {
  enabled: boolean;
  custom_items: number;
  open_items: number;
  custom_master_product_ids: string[];
  recent_changes: PriceChange[];
}

interface StoreDetail {
  as_of: string;
  store: {
    id: string;
    name: string;
    phone: string | null;
    address: string | null;
    pincode: string | null;
    lat: number | null;
    lng: number | null;
    online: boolean;
    approved: boolean;
    approved_at: string | null;
    created_at: string | null;
    verification_submitted_at: string | null;
    owner_image_url: string | null;
  };
  certified: boolean;
  owner: { name: string | null; phone: string | null; email: string | null; joined_at: string | null } | null;
  images: Array<{ id: string; url: string; status: string }>;
  documents: Array<{ doc_type: string; required: boolean; status: string | null; on_file: boolean }>;
  products: { active: number; total: number };
  price_editing: PriceEditing | null;
  payouts: { pending: number; paid: number };
  stats: StoreStats;
  recent: Array<{ code: string | null; status: string | null; amount: number; at: string }>;
}

class NotFoundError extends Error {}

async function fetchStoreDetail(storeId: string): Promise<StoreDetail> {
  const token = getAdminToken() || '';
  const res = await fetch(`${API_BASE}/api/admin/live/stores/${encodeURIComponent(storeId)}`, {
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  const json = await res.json().catch(() => ({}));
  if (res.status === 404) throw new NotFoundError(json.error || 'That store no longer exists.');
  if (!res.ok || !json.success) throw new Error(json.error || 'Request failed');
  return json as StoreDetail;
}

const LINK_CLASS = 'text-brand-700 hover:underline';

/** "2026-12-01" → "01 Dec 2026", read as a plain calendar day. */
const dayLabel = (date: string) => formatDate(`${date}T00:00:00`);

const StoreDetailPage = () => {
  const { storeId } = useParams<{ storeId: string }>();
  const [searchParams] = useSearchParams();
  const fromCluster = searchParams.get('from') === 'cluster';
  const backTo = fromCluster ? '/cluster' : '/stores';
  const backLabel = fromCluster ? 'Back to Cluster map' : 'Back to stores';

  const [detail, setDetail] = useState<StoreDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Monotonic request id: only the latest fetch may write state, so a slow
  // response for the previous store never lands under the new store's URL.
  const requestRef = useRef(0);

  const load = useCallback(async (id: string, options: { silent?: boolean } = {}) => {
    const requestId = ++requestRef.current;
    const isStale = () => requestId !== requestRef.current;
    if (options.silent) setRefreshing(true);
    else setLoading(true);
    setLoadError(null);
    try {
      const data = await fetchStoreDetail(id);
      if (isStale()) return;
      setDetail(data);
      setNotFound(false);
    } catch (err) {
      if (isStale()) return;
      if (err instanceof NotFoundError) {
        setDetail(null);
        setNotFound(true);
      } else {
        setLoadError(err instanceof Error && err.message ? err.message : 'Could not load the store');
      }
    } finally {
      if (!isStale()) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    setDetail(null);
    setNotFound(false);
    setLoadError(null);
    if (!storeId) {
      setLoading(false);
      setNotFound(true);
      return;
    }
    void load(storeId);
    return () => {
      requestRef.current += 1;
    };
  }, [storeId, load]);

  const retry = () => {
    if (storeId) void load(storeId, { silent: detail != null });
  };

  if (loading && !detail) {
    return <PageLoader label="Loading store…" />;
  }

  if (!detail) {
    return (
      <div className="space-y-6">
        <PageHeader title="Store details" backTo={backTo} backLabel={backLabel} />
        {notFound || !loadError ? (
          <Card>
            <EmptyState
              icon={Store}
              title="That store no longer exists."
              description="It may have been removed, or the link may be wrong."
              action={
                <LinkButton to={backTo} variant="primary" size="sm">
                  {backLabel}
                </LinkButton>
              }
            />
          </Card>
        ) : (
          <Alert
            tone="danger"
            title="Couldn't load this store"
            actions={
              <Button variant="secondary" size="sm" onClick={retry}>
                Retry
              </Button>
            }
          >
            {loadError}
          </Alert>
        )}
      </div>
    );
  }

  const { store, owner, stats, products, payouts, documents, images, recent } = detail;
  const priceEditing = detail.price_editing;
  const hasCoordinates = store.lat != null && store.lng != null;
  const mapsUrl = hasCoordinates ? `https://www.google.com/maps?q=${store.lat},${store.lng}` : null;
  const inventoryPath = `/stores/${store.id}/products`;
  const requiredDocs = documents.filter((d) => d.required);
  const requiredApproved = requiredDocs.filter((d) => d.status === 'approved').length;

  const periods: Array<{ label: string; bucket: StatBucket }> = [
    { label: 'Today', bucket: stats.today },
    { label: 'Last 7 days', bucket: stats.week },
    { label: 'Last 30 days', bucket: stats.month },
    { label: 'Lifetime', bucket: stats.lifetime },
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title={store.name || 'Store details'}
        description={store.address || undefined}
        backTo={backTo}
        backLabel={backLabel}
        actions={
          <>
            <Button variant="secondary" leftIcon={<RefreshCw />} loading={refreshing || loading} onClick={retry}>
              Refresh
            </Button>
            {store.phone ? (
              <a href={`tel:${store.phone}`} className={buttonClasses('secondary')}>
                <Phone className="h-4 w-4" aria-hidden="true" />
                {store.phone}
              </a>
            ) : null}
            <LinkButton to={`/cluster?store=${store.id}`} variant="secondary" leftIcon={<MapPin />}>
              Show on map
            </LinkButton>
            <LinkButton to={inventoryPath} variant="primary" leftIcon={<Package />}>
              Inventory
            </LinkButton>
          </>
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={store.online ? 'success' : 'neutral'} dot>
            {store.online ? 'Online' : 'Offline'}
          </Badge>
          <Badge tone={store.approved ? 'success' : 'warning'} dot>
            {store.approved ? 'Approved' : 'Pending approval'}
          </Badge>
          {detail.certified ? (
            <Badge tone="brand" title="Approved, with every required identity document still approved">
              Certified
            </Badge>
          ) : null}
          {store.pincode ? <Badge>Pincode {store.pincode}</Badge> : null}
          <span className="text-xs text-gray-500">Updated {formatDateTime(detail.as_of)}</span>
        </div>
      </PageHeader>

      {loadError ? (
        <Alert
          tone="danger"
          title="Couldn't refresh this store"
          actions={
            <Button variant="secondary" size="sm" onClick={retry}>
              Retry
            </Button>
          }
        >
          {loadError} The figures below are from {formatDateTime(detail.as_of)}.
        </Alert>
      ) : null}

      {stats.capped ? (
        <Alert tone="warning" title="Figures cover the newest 10,000 orders only">
          This store has more orders than this page reads, so lifetime totals, completion rate and average packing time
          are understated.
        </Alert>
      ) : null}

      <StatGrid columns={3}>
        <StatCard
          label="Orders today"
          value={formatNumber(stats.today.orders)}
          hint={`${formatNumber(stats.open_now)} open now · ${formatNumber(stats.lifetime.orders)} lifetime`}
          icon={ShoppingBag}
        />
        <StatCard
          label="Revenue today"
          value={formatCurrency(stats.today.amount)}
          hint={`${formatCurrency(stats.lifetime.amount)} lifetime, delivered orders only`}
          icon={IndianRupee}
        />
        <StatCard
          label="Completion rate"
          value={stats.completion_rate != null ? `${stats.completion_rate}%` : '—'}
          hint={
            stats.completion_rate != null
              ? `${formatNumber(stats.lifetime.delivered)} delivered, ${formatNumber(stats.lifetime.cancelled)} cancelled`
              : 'No order has ended yet'
          }
          icon={CheckCircle2}
        />
        <StatCard
          label="Average packing time"
          value={stats.avg_step_minutes != null ? `${stats.avg_step_minutes} min` : '—'}
          hint="From accepting an order to marking it ready"
          icon={Timer}
        />
        <StatCard
          label="Last order"
          value={stats.last_order_at ? timeAgo(stats.last_order_at) : '—'}
          hint={stats.last_order_at ? formatDateTime(stats.last_order_at) : 'No orders yet'}
          icon={Clock}
        />
        <StatCard
          label="Active products"
          value={formatNumber(products.active)}
          hint={`${formatNumber(products.total)} in the catalogue`}
          icon={Package}
          to={inventoryPath}
        />
      </StatGrid>

      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader title="Store details" />
          <CardBody>
            <DescriptionList
              items={[
                {
                  label: 'Phone',
                  value: store.phone ? (
                    <a href={`tel:${store.phone}`} className={LINK_CLASS}>
                      {store.phone}
                    </a>
                  ) : null,
                },
                { label: 'Pincode', value: store.pincode },
                { label: 'Address', value: store.address, fullWidth: true },
                {
                  label: 'Coordinates',
                  value: mapsUrl ? (
                    <a
                      href={mapsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={`inline-flex items-center gap-1 tabular-nums ${LINK_CLASS}`}
                    >
                      {store.lat!.toFixed(6)}, {store.lng!.toFixed(6)}
                      <ExternalLink className="h-4 w-4" aria-hidden="true" />
                      <span className="sr-only">Open in Google Maps</span>
                    </a>
                  ) : null,
                },
                { label: 'Created', value: store.created_at ? formatDateTime(store.created_at) : null },
                { label: 'Approved at', value: store.approved_at ? formatDateTime(store.approved_at) : null },
                {
                  label: 'Verification submitted',
                  value: store.verification_submitted_at ? formatDateTime(store.verification_submitted_at) : null,
                },
              ]}
            />
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Owner" />
          <CardBody>
            {owner || store.owner_image_url ? (
              <div className="space-y-4">
                <div className="flex items-center gap-3">
                  <Avatar name={owner?.name} src={store.owner_image_url} size="lg" className="shrink-0" />
                  <div className="min-w-0">
                    <p className="truncate font-medium text-gray-900">{owner?.name || 'Name not on file'}</p>
                    <p className="text-xs text-gray-500">
                      {owner?.joined_at ? `Joined ${formatDate(owner.joined_at)}` : 'Join date not on file'}
                    </p>
                  </div>
                </div>
                <DescriptionList
                  columns={1}
                  items={[
                    {
                      label: 'Phone',
                      value: owner?.phone ? (
                        <a href={`tel:${owner.phone}`} className={LINK_CLASS}>
                          {owner.phone}
                        </a>
                      ) : null,
                    },
                    {
                      label: 'Email',
                      value: owner?.email ? (
                        <a href={`mailto:${owner.email}`} className={`break-all ${LINK_CLASS}`}>
                          {owner.email}
                        </a>
                      ) : null,
                    },
                  ]}
                />
              </div>
            ) : (
              <p className="text-sm text-gray-500">No owner account is linked to this store.</p>
            )}
          </CardBody>
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <Card>
          <CardHeader
            title="Products"
            actions={
              <LinkButton to={inventoryPath} variant="link" size="sm">
                Open inventory
              </LinkButton>
            }
          />
          <CardBody>
            <DescriptionList
              items={[
                { label: 'Active', value: <span className="tabular-nums">{formatNumber(products.active)}</span> },
                { label: 'Total', value: <span className="tabular-nums">{formatNumber(products.total)}</span> },
              ]}
            />
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Payouts" description="Net amounts owed to and paid to this store." />
          <CardBody>
            <DescriptionList
              items={[
                { label: 'Pending', value: <span className="tabular-nums">{formatCurrency(payouts.pending)}</span> },
                { label: 'Paid', value: <span className="tabular-nums">{formatCurrency(payouts.paid)}</span> },
              ]}
            />
          </CardBody>
        </Card>

        <Card>
          <CardHeader
            title="Custom price editing"
            actions={
              priceEditing ? (
                <Badge tone={priceEditing.enabled ? 'success' : 'neutral'}>
                  {priceEditing.enabled ? 'Allowed' : 'Not allowed'}
                </Badge>
              ) : undefined
            }
          />
          <CardBody>
            {priceEditing ? (
              <DescriptionList
                items={[
                  {
                    label: 'Custom items',
                    value: <span className="tabular-nums">{formatNumber(priceEditing.custom_items)}</span>,
                  },
                  {
                    label: 'Open to price changes',
                    value: <span className="tabular-nums">{formatNumber(priceEditing.open_items)}</span>,
                  },
                ]}
              />
            ) : (
              <p className="text-sm text-gray-500">The price setting could not be read for this store.</p>
            )}
          </CardBody>
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader title="Orders by period" description="Revenue counts delivered orders only. Days are India time." />
          <CardBody padding="none">
            <TableContainer className="border-0 rounded-none">
              <Table>
                <THead>
                  <Tr>
                    <Th>Period</Th>
                    <Th align="right">Orders</Th>
                    <Th align="right">Delivered</Th>
                    <Th align="right">Cancelled</Th>
                    <Th align="right">Revenue</Th>
                  </Tr>
                </THead>
                <TBody>
                  {periods.map(({ label, bucket }) => (
                    <Tr key={label}>
                      <Td nowrap className="font-medium text-gray-900">
                        {label}
                      </Td>
                      <Td align="right" className="tabular-nums">
                        {formatNumber(bucket.orders)}
                      </Td>
                      <Td align="right" className="tabular-nums">
                        {formatNumber(bucket.delivered)}
                      </Td>
                      <Td align="right" className="tabular-nums">
                        {formatNumber(bucket.cancelled)}
                      </Td>
                      <Td align="right" nowrap className="tabular-nums font-medium text-gray-900">
                        {formatCurrency(bucket.amount)}
                      </Td>
                    </Tr>
                  ))}
                </TBody>
              </Table>
            </TableContainer>
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Last 7 days" description="Day by day, newest first." />
          <CardBody padding="none">
            <TableContainer className="border-0 rounded-none">
              <Table>
                <THead>
                  <Tr>
                    <Th>Day</Th>
                    <Th align="right">Orders</Th>
                    <Th align="right">Delivered</Th>
                    <Th align="right">Cancelled</Th>
                    <Th align="right">Revenue</Th>
                  </Tr>
                </THead>
                <TBody>
                  {[...stats.days].reverse().map((day) => (
                    <Tr key={day.date}>
                      <Td nowrap muted>
                        {dayLabel(day.date)}
                      </Td>
                      <Td align="right" className="tabular-nums">
                        {formatNumber(day.orders)}
                      </Td>
                      <Td align="right" className="tabular-nums">
                        {formatNumber(day.delivered)}
                      </Td>
                      <Td align="right" className="tabular-nums">
                        {formatNumber(day.cancelled)}
                      </Td>
                      <Td align="right" nowrap className="tabular-nums">
                        {formatCurrency(day.amount)}
                      </Td>
                    </Tr>
                  ))}
                </TBody>
              </Table>
            </TableContainer>
          </CardBody>
        </Card>
      </div>

      <Card>
        <CardHeader title="Recent orders" description="The newest orders this store received." />
        <CardBody padding="none">
          <TableContainer className="border-0 rounded-none">
            <Table>
              <THead>
                <Tr>
                  <Th>Order</Th>
                  <Th>Status</Th>
                  <Th align="right">Amount</Th>
                  <Th align="right">When</Th>
                </Tr>
              </THead>
              <TBody>
                {recent.length === 0 ? (
                  <TableEmptyRow colSpan={4}>
                    <EmptyState
                      compact
                      icon={ShoppingBag}
                      title="No orders yet"
                      description="This store has not received an order."
                    />
                  </TableEmptyRow>
                ) : (
                  recent.map((order, index) => (
                    <Tr key={`${order.code ?? 'order'}-${order.at}-${index}`}>
                      <Td nowrap className="font-medium text-gray-900">
                        {order.code || '—'}
                      </Td>
                      <Td nowrap>
                        <StatusBadge kind="order" value={order.status} />
                      </Td>
                      <Td align="right" nowrap className="tabular-nums font-medium text-gray-900">
                        {formatCurrency(order.amount)}
                      </Td>
                      <Td align="right" nowrap muted>
                        <span title={formatDateTime(order.at)}>{timeAgo(order.at)}</span>
                      </Td>
                    </Tr>
                  ))
                )}
              </TBody>
            </Table>
          </TableContainer>
        </CardBody>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader
            title="Verification documents"
            actions={
              requiredDocs.length > 0 ? (
                <Badge tone={requiredApproved === requiredDocs.length ? 'success' : 'warning'}>
                  {requiredApproved} of {requiredDocs.length} required approved
                </Badge>
              ) : undefined
            }
          />
          <CardBody padding="none">
            <TableContainer className="border-0 rounded-none">
              <Table>
                <THead>
                  <Tr>
                    <Th>Document</Th>
                    <Th>Required</Th>
                    <Th>Status</Th>
                    <Th>On file</Th>
                  </Tr>
                </THead>
                <TBody>
                  {documents.length === 0 ? (
                    <TableEmptyRow colSpan={4}>
                      <EmptyState compact title="No document types" />
                    </TableEmptyRow>
                  ) : (
                    documents.map((doc) => (
                      <Tr key={doc.doc_type}>
                        <Td className="font-medium text-gray-900">{humanize(doc.doc_type)}</Td>
                        <Td nowrap>
                          {doc.required ? <Badge tone="info">Required</Badge> : <span className="text-gray-500">Optional</span>}
                        </Td>
                        <Td nowrap>
                          <StatusBadge kind="document" value={doc.status} />
                        </Td>
                        <Td nowrap muted>
                          {doc.on_file ? 'Yes' : 'No'}
                        </Td>
                      </Tr>
                    ))
                  )}
                </TBody>
              </Table>
            </TableContainer>
          </CardBody>
        </Card>

        <Card>
          <CardHeader
            title="Photos"
            actions={images.length > 0 ? <Badge>{formatNumber(images.length)}</Badge> : undefined}
          />
          <CardBody>
            {images.length === 0 ? (
              <EmptyState compact icon={ImageOff} title="No photos" description="This store has not uploaded any pictures." />
            ) : (
              <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                {images.map((image, index) => (
                  <li key={image.id} className="space-y-2">
                    <a href={image.url} target="_blank" rel="noopener noreferrer" className="block">
                      <img
                        src={image.url}
                        alt={`${store.name} photo ${index + 1}`}
                        loading="lazy"
                        className="aspect-square w-full rounded-md border border-gray-200 bg-gray-50 object-cover"
                      />
                    </a>
                    <StatusBadge kind="verification" value={image.status} size="sm" />
                  </li>
                ))}
              </ul>
            )}
          </CardBody>
        </Card>
      </div>

      {priceEditing && priceEditing.recent_changes.length > 0 ? (
        <Card>
          <CardHeader
            title="Recent price changes"
            description="The latest prices this store set on its own custom items."
            actions={
              <Link to={inventoryPath} className={`text-sm font-medium ${LINK_CLASS}`}>
                Open inventory
              </Link>
            }
          />
          <CardBody padding="none">
            <TableContainer className="border-0 rounded-none">
              <Table>
                <THead>
                  <Tr>
                    <Th>Item</Th>
                    <Th align="right">Old price</Th>
                    <Th align="right">New price</Th>
                    <Th align="right">Old selling price</Th>
                    <Th align="right">New selling price</Th>
                    <Th align="right">When</Th>
                  </Tr>
                </THead>
                <TBody>
                  {priceEditing.recent_changes.map((change) => (
                    <Tr key={change.id}>
                      <Td className="font-medium text-gray-900">{change.name || '—'}</Td>
                      <Td align="right" nowrap muted className="tabular-nums">
                        {formatCurrency(change.old_base_price, { paise: true })}
                      </Td>
                      <Td align="right" nowrap className="tabular-nums">
                        {formatCurrency(change.new_base_price, { paise: true })}
                      </Td>
                      <Td align="right" nowrap muted className="tabular-nums">
                        {formatCurrency(change.old_discounted_price, { paise: true })}
                      </Td>
                      <Td align="right" nowrap className="tabular-nums font-medium text-gray-900">
                        {formatCurrency(change.new_discounted_price, { paise: true })}
                      </Td>
                      <Td align="right" nowrap muted>
                        <span title={formatDateTime(change.at)}>{timeAgo(change.at)}</span>
                      </Td>
                    </Tr>
                  ))}
                </TBody>
              </Table>
            </TableContainer>
          </CardBody>
        </Card>
      ) : null}
    </div>
  );
};

export default StoreDetailPage;
