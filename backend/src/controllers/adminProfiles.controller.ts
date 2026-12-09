/**
 * Personal details and ID card of admin accounts (2026-12-09, migration
 * 20261209010000).
 *
 * Date of birth, blood group, residential address and WhatsApp number, plus
 * the staff ID card as a PDF. A super admin enters them on the admin website.
 * The account's owner sees them there and in KeepCheck; neither place lets
 * the owner change them, and KeepCheck has no way to write them at all
 * (these routes are the only writers, and they take super admins only).
 */
import { Request, Response } from 'express';
import { supabaseAdmin } from '../config/database.js';
import { sendError } from '../utils/httpError.js';
import { checkIdCardPdf, ID_CARD_LONG_MM, ID_CARD_SHORT_MM, ID_CARD_MAX_PAGES, ID_CARD_MAX_BYTES, ID_CARD_SIZE_TEXT } from '../utils/idCardPdf.js';

export const ID_CARD_BUCKET = 'admin-id-cards';
/** Long enough for KeepCheck to download the card on a slow connection; it keeps its own copy after that. */
const CARD_URL_TTL_SECONDS = 15 * 60;
export const BLOOD_GROUPS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];
const SETUP_MESSAGE = 'Personal details are not set up yet. Run migration 20261209010000_admin_profiles_and_id_cards.sql.';

/** What the card must be, for the upload form to show. */
const ID_CARD_RULES = {
  long_mm: ID_CARD_LONG_MM,
  short_mm: ID_CARD_SHORT_MM,
  max_pages: ID_CARD_MAX_PAGES,
  max_bytes: ID_CARD_MAX_BYTES,
  text: `PDF, each page ${ID_CARD_SIZE_TEXT}. One page (front) or two (front and back). Up to ${ID_CARD_MAX_BYTES / (1024 * 1024)} MB.`,
};

type ProfileRow = {
  date_of_birth: string | null;
  blood_group: string | null;
  residential_address: string | null;
  phone: string | null;
  id_card_path: string | null;
  id_card_pages: number | null;
  id_card_landscape: boolean | null;
  id_card_uploaded_at: string | null;
  updated_at?: string | null;
};

function tableMissing(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return ['42P01', 'PGRST205'].includes(String(error.code)) ||
    (/admin_profiles/.test(error.message ?? '') && /does not exist|could not find/i.test(error.message ?? ''));
}

/**
 * One admin's personal details and card, as every reader gets them. Never
 * throws: a profile that cannot be read must not take the account page down
 * with it.
 */
export async function loadAdminProfile(adminId: string | undefined): Promise<{
  profile: { date_of_birth: string | null; blood_group: string | null; residential_address: string | null; phone: string | null; updated_at: string | null };
  id_card: { url: string; pages: number; landscape: boolean; uploaded_at: string | null } | null;
  setup_needed?: boolean;
}> {
  const empty = { date_of_birth: null, blood_group: null, residential_address: null, phone: null, updated_at: null };
  if (!adminId) return { profile: empty, id_card: null };
  try {
    const { data, error } = await supabaseAdmin.from('admin_profiles').select('*').eq('admin_id', adminId).maybeSingle();
    if (error) {
      if (tableMissing(error)) return { profile: empty, id_card: null, setup_needed: true };
      console.error('loadAdminProfile failed:', error);
      return { profile: empty, id_card: null };
    }
    const row = data as ProfileRow | null;
    if (!row) return { profile: empty, id_card: null };

    let idCard = null;
    if (row.id_card_path) {
      const { data: signed } = await supabaseAdmin.storage.from(ID_CARD_BUCKET).createSignedUrl(row.id_card_path, CARD_URL_TTL_SECONDS);
      if (signed?.signedUrl) {
        idCard = {
          url: signed.signedUrl,
          pages: row.id_card_pages ?? 1,
          landscape: row.id_card_landscape ?? true,
          uploaded_at: row.id_card_uploaded_at,
        };
      }
    }
    return {
      profile: {
        date_of_birth: row.date_of_birth,
        blood_group: row.blood_group,
        residential_address: row.residential_address,
        phone: row.phone,
        updated_at: row.updated_at ?? null,
      },
      id_card: idCard,
    };
  } catch (err) {
    console.error('loadAdminProfile failed:', err);
    return { profile: empty, id_card: null };
  }
}

/** "+91" and ten digits from what was typed (spaces, dashes, a leading 0 or 91 allowed); null when it is not a mobile number. */
export function whatsappNumber(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  let digits = String(value).replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? `+91${digits}` : null;
}

/** A real calendar date, YYYY-MM-DD, for someone between 16 and 100 years old today. */
export function dateOfBirth(value: unknown, today = new Date()): { value: string } | { error: string } {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return { error: 'Enter the date of birth as a date.' };
  const text = value.trim();
  const date = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text) return { error: 'That date of birth is not a real date.' };
  const years = (today.getTime() - date.getTime()) / (365.25 * 24 * 60 * 60 * 1000);
  if (years < 16 || years > 100) return { error: 'The date of birth must make the person between 16 and 100 years old.' };
  return { value: text };
}

const blank = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');

/** The fields of a save, checked. Only the keys present in the body are returned; a blank value clears the field. */
export function profileChanges(body: Record<string, unknown>): { changes: Record<string, string | null> } | { error: string } {
  const changes: Record<string, string | null> = {};
  if ('date_of_birth' in body) {
    if (blank(body.date_of_birth)) changes.date_of_birth = null;
    else {
      const d = dateOfBirth(body.date_of_birth);
      if ('error' in d) return d;
      changes.date_of_birth = d.value;
    }
  }
  if ('blood_group' in body) {
    if (blank(body.blood_group)) changes.blood_group = null;
    else {
      const group = String(body.blood_group).trim().toUpperCase();
      if (!BLOOD_GROUPS.includes(group)) return { error: `The blood group must be one of ${BLOOD_GROUPS.join(', ')}.` };
      changes.blood_group = group;
    }
  }
  if ('residential_address' in body) {
    if (blank(body.residential_address)) changes.residential_address = null;
    else {
      const address = String(body.residential_address).replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
      if (address.length > 500) return { error: 'The address is longer than 500 characters.' };
      changes.residential_address = address;
    }
  }
  if ('phone' in body) {
    if (blank(body.phone)) changes.phone = null;
    else {
      const phone = whatsappNumber(body.phone);
      if (!phone) return { error: 'The WhatsApp number must be a 10-digit mobile number.' };
      changes.phone = phone;
    }
  }
  return { changes };
}

async function audit(req: Request, action: string, targetId: string, details: Record<string, unknown>) {
  try {
    const { error } = await supabaseAdmin.from('audit_logs').insert({
      admin_id: req.adminId, action, resource_type: 'admin', resource_id: targetId, status: 'success', new_values: details,
    });
    if (error) console.error('audit log write failed (non-blocking):', error);
  } catch (err) {
    console.error('audit log write failed (non-blocking):', err);
  }
}

/** The account these routes act on, or the refusal already sent. Writers must be super admins. */
async function target(req: Request, res: Response, write: boolean): Promise<string | null> {
  const id = req.params.id;
  if (write ? req.adminRole !== 'super_admin' : req.adminRole !== 'super_admin' && id !== req.adminId) {
    res.status(403).json({ error: write ? 'Only a super admin can change personal details and ID cards.' : 'You can see only your own personal details.' });
    return null;
  }
  const { data, error } = await supabaseAdmin.from('admins').select('id').eq('id', id).maybeSingle();
  if (error || !data) {
    res.status(404).json({ error: 'That admin account does not exist.' });
    return null;
  }
  return id;
}

// GET /api/admin/profiles/:id — the account itself, or a super admin.
export async function getAdminProfile(req: Request, res: Response) {
  try {
    const id = await target(req, res, false);
    if (!id) return;
    res.json({ success: true, ...(await loadAdminProfile(id)), id_card_rules: ID_CARD_RULES, blood_groups: BLOOD_GROUPS });
  } catch (err) {
    return sendError(res, 'adminProfiles.getAdminProfile', 'Could not load the personal details', err);
  }
}

// PUT /api/admin/profiles/:id  { date_of_birth?, blood_group?, residential_address?, phone? } — super admins only.
export async function saveAdminProfile(req: Request, res: Response) {
  try {
    const id = await target(req, res, true);
    if (!id) return;
    const checked = profileChanges((req.body ?? {}) as Record<string, unknown>);
    if ('error' in checked) return res.status(400).json({ error: checked.error });
    if (Object.keys(checked.changes).length === 0) return res.status(400).json({ error: 'Nothing to save.' });

    const { error } = await supabaseAdmin.from('admin_profiles').upsert(
      { admin_id: id, ...checked.changes, updated_by: req.adminId, updated_at: new Date().toISOString() },
      { onConflict: 'admin_id' },
    );
    if (error) {
      if (tableMissing(error)) return res.status(503).json({ error: SETUP_MESSAGE });
      throw error;
    }
    await audit(req, 'ADMIN_PROFILE_UPDATED', id, { fields: Object.keys(checked.changes) });
    res.json({ success: true, ...(await loadAdminProfile(id)) });
  } catch (err) {
    return sendError(res, 'adminProfiles.saveAdminProfile', 'Could not save the personal details', err);
  }
}

// POST /api/admin/profiles/:id/id-card  multipart `file` (PDF) — super admins only.
export async function uploadAdminIdCard(req: Request, res: Response) {
  try {
    const id = await target(req, res, true);
    if (!id) return;
    const file = (req as Request & { file?: { buffer: Buffer } }).file;
    if (!file) return res.status(400).json({ error: 'Choose the ID card PDF.' });

    const check = await checkIdCardPdf(file.buffer);
    if (!check.ok) return res.status(400).json({ error: check.error });

    const { data: before, error: readError } = await supabaseAdmin.from('admin_profiles').select('id_card_path').eq('admin_id', id).maybeSingle();
    if (readError) {
      if (tableMissing(readError)) return res.status(503).json({ error: SETUP_MESSAGE });
      throw readError;
    }

    const now = new Date();
    // A new name each time, so a link to the old card never serves the new one from a cache.
    const path = `${id}/id-card-${now.getTime()}.pdf`;
    let upload = await supabaseAdmin.storage.from(ID_CARD_BUCKET).upload(path, file.buffer, { contentType: 'application/pdf', upsert: true });
    if (upload.error && /bucket not found/i.test(upload.error.message ?? '')) {
      // The migration makes the bucket; this covers a project where only the table part was run.
      await supabaseAdmin.storage.createBucket(ID_CARD_BUCKET, { public: false, fileSizeLimit: ID_CARD_MAX_BYTES, allowedMimeTypes: ['application/pdf'] });
      upload = await supabaseAdmin.storage.from(ID_CARD_BUCKET).upload(path, file.buffer, { contentType: 'application/pdf', upsert: true });
    }
    if (upload.error) throw upload.error;

    const { error } = await supabaseAdmin.from('admin_profiles').upsert({
      admin_id: id,
      id_card_path: path,
      id_card_pages: check.pages,
      id_card_landscape: check.landscape,
      id_card_uploaded_at: now.toISOString(),
      updated_by: req.adminId,
      updated_at: now.toISOString(),
    }, { onConflict: 'admin_id' });
    if (error) {
      await supabaseAdmin.storage.from(ID_CARD_BUCKET).remove([path]);
      throw error;
    }

    const oldPath = (before as { id_card_path: string | null } | null)?.id_card_path;
    if (oldPath && oldPath !== path) await supabaseAdmin.storage.from(ID_CARD_BUCKET).remove([oldPath]);
    await audit(req, 'ADMIN_ID_CARD_UPLOADED', id, { pages: check.pages, width_mm: check.width_mm, height_mm: check.height_mm });
    res.json({ success: true, ...(await loadAdminProfile(id)) });
  } catch (err) {
    return sendError(res, 'adminProfiles.uploadAdminIdCard', 'Could not save the ID card', err);
  }
}

// DELETE /api/admin/profiles/:id/id-card — super admins only.
export async function deleteAdminIdCard(req: Request, res: Response) {
  try {
    const id = await target(req, res, true);
    if (!id) return;
    const { data: before, error: readError } = await supabaseAdmin.from('admin_profiles').select('id_card_path').eq('admin_id', id).maybeSingle();
    if (readError) {
      if (tableMissing(readError)) return res.status(503).json({ error: SETUP_MESSAGE });
      throw readError;
    }
    const oldPath = (before as { id_card_path: string | null } | null)?.id_card_path;
    if (oldPath) {
      const { error } = await supabaseAdmin.from('admin_profiles')
        .update({ id_card_path: null, id_card_pages: null, id_card_landscape: null, id_card_uploaded_at: null, updated_by: req.adminId, updated_at: new Date().toISOString() })
        .eq('admin_id', id);
      if (error) throw error;
      await supabaseAdmin.storage.from(ID_CARD_BUCKET).remove([oldPath]);
      await audit(req, 'ADMIN_ID_CARD_REMOVED', id, {});
    }
    res.json({ success: true, ...(await loadAdminProfile(id)) });
  } catch (err) {
    return sendError(res, 'adminProfiles.deleteAdminIdCard', 'Could not remove the ID card', err);
  }
}
