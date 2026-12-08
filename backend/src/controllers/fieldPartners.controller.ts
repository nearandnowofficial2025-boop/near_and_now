/**
 * Field partners' live location (2026-12-08).
 *
 * KeepCheck reports a signed-in field partner's position about once a minute,
 * in the foreground and the background. The latest one is kept in
 * admin_live_locations (migration 20261208030000). The database refuses a
 * field partner's store entries when no position has arrived in the last
 * FRESH_MINUTES, so the app is of no use to them with location off. Super
 * admins read every field partner's latest position for the map in the admin
 * panel and in KeepCheck.
 */
import { Request, Response } from 'express';
import { supabaseAdmin } from '../config/database.js';
import { sendError } from '../utils/httpError.js';

/** Matches admin_location_is_fresh() in the database: how old a position may be for their work to be accepted. */
export const FRESH_MINUTES = 15;

/**
 * How old a position may be for the map to call a field partner live.
 * KeepCheck reports about once a minute, so three missed reports means the
 * phone is offline, the app was killed, or location is off. Much shorter than
 * FRESH_MINUTES on purpose: that one forgives a patch of bad signal while
 * they work; this one says where they are now.
 */
export const LIVE_MINUTES = 3;

/** True for "that column does not exist": migration 20261208050000 (stopped_at) has not been run yet. */
function stopColumnMissing(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return ['42703', 'PGRST204'].includes(String(error.code)) && /stopped_at/.test(error.message ?? '');
}

/**
 * Marks a field partner's location sharing as stopped, keeping the last
 * position. Used when KeepCheck says so and when they sign out. Never throws:
 * without it the map still drops them after LIVE_MINUTES.
 */
export async function markFieldLocationStopped(adminId: string | undefined): Promise<void> {
  if (!adminId) return;
  try {
    const { error } = await supabaseAdmin
      .from('admin_live_locations')
      .update({ stopped_at: new Date().toISOString() })
      .eq('admin_id', adminId)
      .is('stopped_at', null);
    if (error && !stopColumnMissing(error) && !migrationMissing(error)) console.error('markFieldLocationStopped failed:', error);
  } catch (err) {
    console.error('markFieldLocationStopped failed:', err);
  }
}

/** True for "that table does not exist": the migration has not been run yet. */
function migrationMissing(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return ['42P01', 'PGRST205'].includes(String(error.code)) ||
    /admin_live_locations/.test(error.message ?? '') && /does not exist|could not find/i.test(error.message ?? '');
}

const MIGRATION_MESSAGE = 'Live location is not set up yet. Run migration 20261208030000_field_partners.sql.';

/** A finite number inside [min, max], or null. Strings of digits are accepted. */
export function coordinate(value: unknown, min: number, max: number): number | null {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

/** When the phone took the fix: its own time when sane, else the server's. */
export function fixTime(value: unknown, now: Date): string {
  const t = typeof value === 'string' || typeof value === 'number' ? new Date(value).getTime() : NaN;
  // A phone clock that is ahead, or a fix older than a day, says nothing useful.
  if (!Number.isFinite(t) || t > now.getTime() + 60_000 || t < now.getTime() - 24 * 60 * 60_000) return now.toISOString();
  return new Date(t).toISOString();
}

// POST /api/admin/field/location  { latitude, longitude, accuracy?, recorded_at? }
export async function reportFieldLocation(req: Request, res: Response) {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const latitude = coordinate(body.latitude, -90, 90);
    const longitude = coordinate(body.longitude, -180, 180);
    if (latitude === null || longitude === null) {
      return res.status(400).json({ error: 'latitude and longitude are required.' });
    }
    const accuracy = coordinate(body.accuracy, 0, 1_000_000);
    const now = new Date();

    const row = {
      admin_id: req.adminId,
      latitude,
      longitude,
      accuracy_m: accuracy,
      recorded_at: fixTime(body.recorded_at, now),
      received_at: now.toISOString(),
    };
    // A position arriving means sharing is on again.
    let { error } = await supabaseAdmin.from('admin_live_locations').upsert({ ...row, stopped_at: null }, { onConflict: 'admin_id' });
    if (stopColumnMissing(error)) {
      ({ error } = await supabaseAdmin.from('admin_live_locations').upsert(row, { onConflict: 'admin_id' }));
    }
    if (error) {
      if (migrationMissing(error)) return res.status(503).json({ error: MIGRATION_MESSAGE });
      throw error;
    }
    res.json({ ok: true, received_at: now.toISOString(), fresh_minutes: FRESH_MINUTES });
  } catch (err) {
    return sendError(res, 'fieldPartners.reportFieldLocation', 'Could not save the location', err);
  }
}

// POST /api/admin/field/location/stop
// KeepCheck: location was switched off on the phone, or the permission was taken away.
export async function stopFieldLocation(req: Request, res: Response) {
  await markFieldLocationStopped(req.adminId);
  res.json({ ok: true });
}

// GET /api/admin/field/locations — super admins only.
export async function getFieldLocations(req: Request, res: Response) {
  try {
    if (req.adminRole !== 'super_admin') {
      return res.status(403).json({ error: 'Only super admins can see where field partners are.' });
    }

    const { data: partners, error: partnersError } = await supabaseAdmin
      .from('admins')
      .select('id, full_name, email, status, last_login_at')
      .eq('role', 'field_partner')
      .order('full_name');
    if (partnersError) {
      // Before the migration the role is not in the enum: there are no field partners yet.
      if (String((partnersError as { code?: string }).code) === '22P02') {
        return res.json({ partners: [], fresh_minutes: FRESH_MINUTES, now: new Date().toISOString(), setup_needed: true });
      }
      throw partnersError;
    }

    const ids = (partners ?? []).map((p) => (p as { id: string }).id);
    const byAdmin = new Map<string, Record<string, unknown>>();
    if (ids.length > 0) {
      const { data: rows, error } = await supabaseAdmin
        .from('admin_live_locations')
        .select('*')
        .in('admin_id', ids);
      if (error) {
        if (migrationMissing(error)) return res.status(503).json({ error: MIGRATION_MESSAGE });
        throw error;
      }
      for (const row of rows ?? []) byAdmin.set((row as { admin_id: string }).admin_id, row as Record<string, unknown>);
    }

    const now = Date.now();
    res.json({
      now: new Date(now).toISOString(),
      fresh_minutes: FRESH_MINUTES,
      live_minutes: LIVE_MINUTES,
      partners: (partners ?? []).map((p) => {
        const admin = p as { id: string; full_name: string; email: string; status: string; last_login_at: string | null };
        const loc = byAdmin.get(admin.id);
        const receivedAt = loc ? String(loc.received_at) : null;
        const stoppedAt = loc && loc.stopped_at ? String(loc.stopped_at) : null;
        return {
          id: admin.id,
          name: admin.full_name,
          email: admin.email,
          status: admin.status,
          last_login_at: admin.last_login_at,
          latitude: loc ? Number(loc.latitude) : null,
          longitude: loc ? Number(loc.longitude) : null,
          accuracy_m: loc && loc.accuracy_m !== null ? Number(loc.accuracy_m) : null,
          recorded_at: loc ? String(loc.recorded_at) : null,
          received_at: receivedAt,
          stopped_at: stoppedAt,
          // Live = positions are arriving now: not stopped (signed out, location off), and one came in the last few minutes.
          live: receivedAt !== null && stoppedAt === null && now - new Date(receivedAt).getTime() < LIVE_MINUTES * 60_000,
        };
      }),
    });
  } catch (err) {
    return sendError(res, 'fieldPartners.getFieldLocations', 'Could not load field partner locations', err);
  }
}
