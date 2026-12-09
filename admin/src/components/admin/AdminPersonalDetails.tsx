import { useEffect, useRef, useState } from 'react';
import { FileText, RefreshCw, Save, Trash2, Upload } from 'lucide-react';
import {
  Alert,
  Button,
  Card,
  CardBody,
  CardFooter,
  CardHeader,
  DescriptionList,
  FormField,
  Input,
  Select,
  Textarea,
} from '../ui';
import {
  deleteAdminIdCard,
  getAdminProfile,
  saveAdminProfile,
  uploadAdminIdCard,
  type AdminIdCard,
  type AdminProfileResponse,
} from '../../services/adminService';
import { formatDate, formatDateTime } from '../../utils/format';

/**
 * Personal details and ID card of an admin account (2026-12-09).
 *
 * Date of birth, blood group, residential address and WhatsApp number, plus
 * the staff ID card (a PDF the size of a real card). A super admin enters
 * them on the edit page (AdminPersonalDetailsEditor); the account's owner
 * sees them on their own profile page (AdminPersonalDetailsView) and in the
 * KeepCheck app, and cannot change them in either.
 */

const BLOOD_GROUPS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];
const DEFAULT_RULES =
  'PDF, each page 85.6 x 54 mm (standard ID card, CR80), upright or sideways. One page (front) or two (front and back). Up to 4 MB.';
const SETUP_TEXT = 'Personal details are not set up yet. Run migration 20261209010000_admin_profiles_and_id_cards.sql.';

const messageOf = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);

/** "+919812345678" as "+91 98123 45678". */
function phoneText(phone: string | null): string | null {
  const m = phone?.match(/^\+91(\d{5})(\d{5})$/);
  return m ? `+91 ${m[1]} ${m[2]}` : phone;
}

/**
 * The card itself, drawn from the PDF onto a canvas so it looks like a card
 * and not like a document in a viewer: exact shape, rounded corners, no
 * toolbar. Two pages show as front and back side by side.
 */
export function IdCardPreview({ card }: { card: AdminIdCard }) {
  const holder = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');

  useEffect(() => {
    let cancelled = false;
    setState('loading');
    (async () => {
      try {
        const pdfjs = await import('pdfjs-dist');
        const worker = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
        pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
        const doc = await pdfjs.getDocument({ url: card.url }).promise;
        const canvases: HTMLCanvasElement[] = [];
        for (let n = 1; n <= Math.min(doc.numPages, 2); n++) {
          const page = await doc.getPage(n);
          const base = page.getViewport({ scale: 1 });
          // Drawn at about 900 px on the long side: sharp on a high-density screen at the size shown.
          const viewport = page.getViewport({ scale: 900 / Math.max(base.width, base.height) });
          const canvas = document.createElement('canvas');
          canvas.width = Math.round(viewport.width);
          canvas.height = Math.round(viewport.height);
          const context = canvas.getContext('2d');
          if (!context) throw new Error('no canvas');
          await page.render({ canvasContext: context, viewport }).promise;
          canvas.className = 'block h-auto w-full';
          canvases.push(canvas);
        }
        if (cancelled || !holder.current) return;
        holder.current.replaceChildren(
          ...canvases.map((canvas, i) => {
            const frame = document.createElement('div');
            frame.className = 'overflow-hidden rounded-xl bg-white shadow-md ring-1 ring-gray-200';
            frame.style.width = canvas.width >= canvas.height ? '320px' : '202px';
            frame.style.maxWidth = '100%';
            frame.setAttribute('role', 'img');
            frame.setAttribute('aria-label', canvases.length > 1 ? (i === 0 ? 'ID card, front' : 'ID card, back') : 'ID card');
            frame.appendChild(canvas);
            return frame;
          }),
        );
        setState('ready');
      } catch (err) {
        console.error('ID card preview failed:', err);
        if (!cancelled) setState('failed');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [card.url]);

  return (
    <div>
      <div ref={holder} className="flex flex-wrap items-start gap-4" />
      {state === 'loading' ? <p className="text-sm text-gray-500">Loading the ID card…</p> : null}
      {state === 'failed' ? (
        <p className="text-sm text-gray-600">
          The card could not be drawn in this browser.{' '}
          <a href={card.url} target="_blank" rel="noreferrer" className="font-medium text-brand-700 underline">
            Open the PDF
          </a>
        </p>
      ) : null}
      {state === 'ready' && card.uploaded_at ? (
        <p className="mt-2 text-xs text-gray-500">
          {card.pages > 1 ? 'Front and back' : 'One side'} · uploaded {formatDateTime(card.uploaded_at)}
        </p>
      ) : null}
    </div>
  );
}

function useAdminProfile(adminId: string) {
  const [data, setData] = useState<AdminProfileResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    getAdminProfile(adminId)
      .then((d) => {
        if (!cancelled) setData(d);
      })
      .catch((err) => {
        if (!cancelled) setError(messageOf(err, 'Could not load the personal details.'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [adminId, reload]);

  return { data, setData, error, loading, retry: () => setReload((n) => n + 1) };
}

/** Read-only: an admin's own profile page. */
export function AdminPersonalDetailsView({
  adminId,
  fullName,
  email,
}: {
  adminId: string;
  fullName: string;
  email: string;
}) {
  const { data, error, loading, retry } = useAdminProfile(adminId);
  const p = data?.profile;

  return (
    <Card>
      <CardHeader
        title="Personal details and ID card"
        description="Company records. Only a super admin can change these, from Admin users. They also show in the KeepCheck app."
      />
      <CardBody className="space-y-6">
        {error ? (
          <Alert tone="danger" actions={<Button variant="secondary" size="sm" onClick={retry} leftIcon={<RefreshCw />}>Retry</Button>}>
            {error}
          </Alert>
        ) : null}
        {data?.setup_needed ? <Alert tone="warning">{SETUP_TEXT}</Alert> : null}
        {loading && !data ? <p className="text-sm text-gray-500">Loading…</p> : null}
        {data ? (
          <>
            <DescriptionList
              columns={2}
              items={[
                { label: 'Full name', value: fullName },
                { label: 'Date of birth', value: p?.date_of_birth ? formatDate(p.date_of_birth) : null },
                { label: 'Blood group', value: p?.blood_group },
                { label: 'Phone number (WhatsApp)', value: phoneText(p?.phone ?? null) },
                { label: 'Email address', value: email },
                {
                  label: 'Residential address',
                  value: p?.residential_address ? <span className="whitespace-pre-line">{p.residential_address}</span> : null,
                  fullWidth: true,
                },
              ]}
            />
            <div>
              <h3 className="text-xs font-medium uppercase tracking-wide text-gray-500">ID card</h3>
              <div className="mt-2">
                {data.id_card ? (
                  <IdCardPreview card={data.id_card} />
                ) : (
                  <p className="text-sm text-gray-600">No ID card has been uploaded for this account yet.</p>
                )}
              </div>
            </div>
          </>
        ) : null}
      </CardBody>
    </Card>
  );
}

/** Super admins: enter the details and upload the card for any account. */
export function AdminPersonalDetailsEditor({ adminId }: { adminId: string }) {
  const { data, setData, error: loadError, loading, retry } = useAdminProfile(adminId);
  const [form, setForm] = useState({ date_of_birth: '', blood_group: '', phone: '', residential_address: '' });
  const [saving, setSaving] = useState(false);
  const [cardBusy, setCardBusy] = useState<'upload' | 'remove' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cardError, setCardError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  // Fill the form from what the server holds, on load and after every save.
  const profile = data?.profile;
  useEffect(() => {
    if (!profile) return;
    setForm({
      date_of_birth: profile.date_of_birth ?? '',
      blood_group: profile.blood_group ?? '',
      phone: profile.phone ? profile.phone.replace(/^\+91/, '') : '',
      residential_address: profile.residential_address ?? '',
    });
  }, [profile]);

  const rules = data?.id_card_rules?.text ?? DEFAULT_RULES;
  const maxBytes = data?.id_card_rules?.max_bytes ?? 4 * 1024 * 1024;
  const groups = data?.blood_groups ?? BLOOD_GROUPS;
  const busy = saving || cardBusy !== null;

  const save = async () => {
    setError(null);
    setNotice(null);
    const digits = form.phone.replace(/\D/g, '');
    if (form.phone.trim() && !/^(91|0)?[6-9]\d{9}$/.test(digits)) {
      setError('The WhatsApp number must be a 10-digit mobile number.');
      return;
    }
    setSaving(true);
    try {
      setData({ ...(data as AdminProfileResponse), ...(await saveAdminProfile(adminId, form)) });
      setNotice('Personal details saved.');
    } catch (err) {
      setError(messageOf(err, 'Could not save the personal details.'));
    } finally {
      setSaving(false);
    }
  };

  const upload = async (file: File | undefined) => {
    if (fileInput.current) fileInput.current.value = '';
    if (!file) return;
    setCardError(null);
    setNotice(null);
    if (file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) {
      setCardError('The ID card must be a PDF.');
      return;
    }
    if (file.size > maxBytes) {
      setCardError(`That PDF is ${(file.size / (1024 * 1024)).toFixed(1)} MB. The limit is ${maxBytes / (1024 * 1024)} MB.`);
      return;
    }
    setCardBusy('upload');
    try {
      setData({ ...(data as AdminProfileResponse), ...(await uploadAdminIdCard(adminId, file)) });
      setNotice('ID card saved. It now shows in the KeepCheck app.');
    } catch (err) {
      setCardError(messageOf(err, 'Could not save the ID card.'));
    } finally {
      setCardBusy(null);
    }
  };

  const remove = async () => {
    if (!window.confirm('Remove this ID card? It will no longer show in the KeepCheck app.')) return;
    setCardError(null);
    setNotice(null);
    setCardBusy('remove');
    try {
      setData({ ...(data as AdminProfileResponse), ...(await deleteAdminIdCard(adminId)) });
      setNotice('ID card removed.');
    } catch (err) {
      setCardError(messageOf(err, 'Could not remove the ID card.'));
    } finally {
      setCardBusy(null);
    }
  };

  return (
    <Card>
      <CardHeader
        title="Personal details and ID card"
        description="Company records for this person. They see these on their profile here and in the KeepCheck app, and cannot change them."
      />
      <CardBody className="space-y-6">
        {loadError ? (
          <Alert tone="danger" actions={<Button variant="secondary" size="sm" onClick={retry} leftIcon={<RefreshCw />}>Retry</Button>}>
            {loadError}
          </Alert>
        ) : null}
        {data?.setup_needed ? <Alert tone="warning">{SETUP_TEXT}</Alert> : null}
        {notice ? (
          <Alert tone="success" onDismiss={() => setNotice(null)}>
            {notice}
          </Alert>
        ) : null}
        {error ? (
          <Alert tone="danger" onDismiss={() => setError(null)}>
            {error}
          </Alert>
        ) : null}
        {loading && !data ? <p className="text-sm text-gray-500">Loading…</p> : null}

        {data ? (
          <>
            <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
              <FormField label="Date of birth" htmlFor="pd-dob">
                <Input
                  id="pd-dob"
                  type="date"
                  value={form.date_of_birth}
                  max={new Date().toISOString().slice(0, 10)}
                  onChange={(e) => setForm({ ...form, date_of_birth: e.target.value })}
                  disabled={busy}
                />
              </FormField>
              <FormField label="Blood group" htmlFor="pd-blood">
                <Select id="pd-blood" value={form.blood_group} onChange={(e) => setForm({ ...form, blood_group: e.target.value })} disabled={busy}>
                  <option value="">Not recorded</option>
                  {groups.map((g) => (
                    <option key={g} value={g}>
                      {g}
                    </option>
                  ))}
                </Select>
              </FormField>
              <FormField label="Phone number (WhatsApp)" htmlFor="pd-phone" hint="10-digit Indian mobile number.">
                <Input
                  id="pd-phone"
                  type="tel"
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder="98123 45678"
                  value={form.phone}
                  onChange={(e) => setForm({ ...form, phone: e.target.value })}
                  disabled={busy}
                />
              </FormField>
              <FormField label="Residential address" htmlFor="pd-address" hint="For company records." className="sm:col-span-2">
                <Textarea
                  id="pd-address"
                  rows={3}
                  maxLength={500}
                  value={form.residential_address}
                  onChange={(e) => setForm({ ...form, residential_address: e.target.value })}
                  disabled={busy}
                />
              </FormField>
            </div>
            <p className="text-xs text-gray-500">Full name and email address are in Account details above.</p>

            <div className="border-t border-gray-200 pt-6">
              <h3 className="text-sm font-semibold text-gray-900">ID card</h3>
              <p className="mt-1 text-sm text-gray-500">{rules}</p>
              {cardError ? (
                <Alert tone="danger" className="mt-3" onDismiss={() => setCardError(null)}>
                  {cardError}
                </Alert>
              ) : null}
              <div className="mt-4">
                {data.id_card ? (
                  <IdCardPreview card={data.id_card} />
                ) : (
                  <div className="flex items-center gap-3 rounded-lg border border-dashed border-gray-300 px-4 py-6 text-sm text-gray-600">
                    <FileText className="h-5 w-5 shrink-0 text-gray-400" aria-hidden="true" />
                    No ID card uploaded yet.
                  </div>
                )}
              </div>
              <input
                ref={fileInput}
                type="file"
                accept="application/pdf,.pdf"
                className="hidden"
                onChange={(e) => void upload(e.target.files?.[0])}
              />
              <div className="mt-4 flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  leftIcon={<Upload aria-hidden="true" />}
                  loading={cardBusy === 'upload'}
                  disabled={busy || Boolean(data.setup_needed)}
                  onClick={() => fileInput.current?.click()}
                >
                  {data.id_card ? 'Replace PDF' : 'Upload PDF'}
                </Button>
                {data.id_card ? (
                  <Button
                    type="button"
                    variant="dangerOutline"
                    leftIcon={<Trash2 aria-hidden="true" />}
                    loading={cardBusy === 'remove'}
                    disabled={busy}
                    onClick={() => void remove()}
                  >
                    Remove
                  </Button>
                ) : null}
              </div>
            </div>
          </>
        ) : null}
      </CardBody>
      {data ? (
        <CardFooter className="flex items-center justify-end">
          <Button type="button" onClick={() => void save()} loading={saving} disabled={busy || Boolean(data.setup_needed)} leftIcon={<Save aria-hidden="true" />}>
            Save personal details
          </Button>
        </CardFooter>
      ) : null}
    </Card>
  );
}
