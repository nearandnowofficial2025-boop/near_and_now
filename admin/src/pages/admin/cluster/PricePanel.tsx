import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Alert, Badge, Button, EmptyState, Input, SearchInput, SegmentedControl, Spinner } from '../../../components/ui';
import { useToast } from '../../../context/ToastContext';
import { formatCurrency } from '../../../utils/format';
import { effectivePrice, parseAdminPrice, regionItemRows, type LooseItem, type LooseOverview } from '../../../utils/loosePrices';
import { call, errorMessage } from './api';

type Day = 'today' | 'tomorrow';
type Props = { regionId: string; regionName: string; today: string; tomorrow: string; canEdit: boolean };

const SOURCE_LABEL = { admin: 'Set by admin', shops: 'From shops', catalogue: 'Catalogue price' } as const;
const SOURCE_TONE = { admin: 'brand', shops: 'success', catalogue: 'neutral' } as const;

/**
 * Loose prices of one region, set from the map. The same rules and the same
 * endpoint as the Loose prices page: an admin price applies to that day only,
 * can never be above the MRP, and shops selling the item are told.
 */
const PricePanel = ({ regionId, regionName, today, tomorrow, canEdit }: Props) => {
  const { showToast } = useToast();
  const [day, setDay] = useState<Day>('today');
  const [ov, setOv] = useState<LooseOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const reqId = useRef(0);
  const date = day === 'today' ? today : tomorrow;

  const load = useCallback(async () => {
    const id = ++reqId.current;
    setLoading(true);
    setError(null);
    try {
      const data = await call<LooseOverview & { success: boolean }>(`/api/admin/loose-prices?date=${date}`);
      if (id === reqId.current) setOv(data);
    } catch (err) {
      if (id === reqId.current) setError(errorMessage(err, 'Could not load prices'));
    } finally {
      if (id === reqId.current) setLoading(false);
    }
  }, [date]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => setDrafts({}), [regionId, date]);

  const rows = useMemo(() => (ov ? regionItemRows(ov, regionId, search, 40) : []), [ov, regionId, search]);

  const setPrice = async (item: LooseItem, price: number | null) => {
    setBusy(item.id);
    try {
      await call('/api/admin/loose-prices/region-price', 'PUT', { region_id: regionId, master_product_id: item.id, date, price });
      showToast(price == null ? `${item.name}: admin price cleared in ${regionName}` : `${item.name}: ${formatCurrency(price, { paise: true })}/kg in ${regionName} for ${day}`, 'success');
      setDrafts((d) => ({ ...d, [item.id]: '' }));
      await load();
    } catch (err) {
      showToast(errorMessage(err, 'Could not change the price'), 'error');
    } finally {
      setBusy(null);
    }
  };

  const submit = (item: LooseItem) => {
    const parsed = parseAdminPrice(drafts[item.id] ?? '', item.mrp);
    if ('error' in parsed) return showToast(parsed.error, 'error');
    void setPrice(item, parsed.price);
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl<Day>
          value={day}
          onChange={setDay}
          aria-label="Day"
          items={[{ value: 'today', label: 'Today' }, { value: 'tomorrow', label: 'Tomorrow' }]}
        />
        <Link to="/loose-prices" className="text-xs font-medium text-brand-700 hover:underline">Open Loose prices</Link>
      </div>
      <p className="text-xs text-gray-500">
        Per-kg prices customers pay in <span className="font-medium text-gray-700">{regionName}</span> {day}. A price you set here applies to that day only and wins over the shops' price.
      </p>
      <SearchInput value={search} onChange={setSearch} placeholder="Search any loose item to price it" containerClassName="w-full sm:w-full" aria-label="Search loose items" />

      {error && <Alert tone="danger" actions={<Button variant="secondary" size="sm" onClick={() => void load()}>Retry</Button>}>{error}</Alert>}
      {loading && !ov && <div className="flex justify-center py-8"><Spinner /></div>}
      {ov && rows.length === 0 && (
        <EmptyState
          compact
          title={search ? 'No loose item matches' : 'No prices in this region yet'}
          description={search ? 'Try another name.' : 'No shop here has priced a loose item. Search for an item to set its price yourself.'}
        />
      )}
      {rows.length > 0 && <ul className="divide-y divide-gray-200 rounded-md border border-gray-200">
        {rows.map(({ item, row, shops, flagged }) => {
          const eff = effectivePrice(item, row);
          return (
            <li key={item.id} className="space-y-2 p-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-gray-900">{item.name}</p>
                  <p className="text-xs text-gray-500">
                    Catalogue {formatCurrency(item.catalogue_price, { paise: true })}
                    {item.mrp ? ` · MRP ${formatCurrency(item.mrp, { paise: true })}` : ''}
                    {shops.length ? ` · ${shops.length} shop price${shops.length === 1 ? '' : 's'}` : ''}
                  </p>
                </div>
                <div className="shrink-0 text-right">
                  <p className="text-base font-semibold tabular-nums text-gray-900">{formatCurrency(eff.price, { paise: true })}<span className="text-xs font-normal text-gray-500">/kg</span></p>
                  <Badge tone={SOURCE_TONE[eff.source]} size="sm">{SOURCE_LABEL[eff.source]}</Badge>
                </div>
              </div>
              {flagged > 0 && <p className="text-xs text-amber-800">{flagged} shop price{flagged === 1 ? ' was' : 's were'} ignored as too high.</p>}
              {canEdit && (
                <form
                  className="flex items-center gap-2"
                  onSubmit={(e) => { e.preventDefault(); submit(item); }}
                >
                  <Input
                    inputSize="sm"
                    inputMode="decimal"
                    placeholder="New price per kg"
                    aria-label={`New price per kg for ${item.name}`}
                    value={drafts[item.id] ?? ''}
                    onChange={(e) => setDrafts((d) => ({ ...d, [item.id]: e.target.value }))}
                    className="w-36 tabular-nums"
                  />
                  <Button type="submit" size="sm" loading={busy === item.id} disabled={!(drafts[item.id] ?? '').trim()}>Set</Button>
                  {row?.admin_price != null && (
                    <Button size="sm" variant="ghost" disabled={busy === item.id} onClick={() => void setPrice(item, null)}>Clear admin price</Button>
                  )}
                </form>
              )}
            </li>
          );
        })}
      </ul>}
    </div>
  );
};

export default PricePanel;
