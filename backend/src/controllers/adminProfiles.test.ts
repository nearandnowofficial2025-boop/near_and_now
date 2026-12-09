/**
 * Personal details and ID card of admin accounts: who may read and write,
 * what a save accepts, and which PDFs pass as an ID card.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Request } from 'express';
import { PDFDocument, degrees } from 'pdf-lib';
import { supabaseAdmin } from '../config/database.js';
import { checkIdCardPdf } from '../utils/idCardPdf.js';
import { dateOfBirth, getAdminProfile, profileChanges, saveAdminProfile, uploadAdminIdCard, whatsappNumber } from './adminProfiles.controller.js';
import { installFakeSupabase, mockRes, type Result } from '../test/fakeSupabase.js';

const ok = (data: unknown): Result => ({ data, error: null });
afterEach(() => vi.restoreAllMocks());
const req = (over: object) => ({ params: { id: 'target' }, body: {}, query: {}, headers: {}, adminId: 'me', adminRole: 'super_admin', ...over }) as unknown as Request;

const MM = 72 / 25.4;
async function pdf(pagesMm: Array<[number, number, number?]>): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (const [w, h, turn] of pagesMm) {
    const page = doc.addPage([w * MM, h * MM]);
    if (turn) page.setRotation(degrees(turn));
  }
  return Buffer.from(await doc.save());
}

describe('the ID card PDF', () => {
  it('accepts a standard card, sideways or upright, one page or two', async () => {
    expect(await checkIdCardPdf(await pdf([[85.6, 54]]))).toMatchObject({ ok: true, pages: 1, landscape: true });
    expect(await checkIdCardPdf(await pdf([[54, 85.6], [54, 85.6]]))).toMatchObject({ ok: true, pages: 2, landscape: false });
  });

  it('accepts the sizes export tools round to', async () => {
    expect((await checkIdCardPdf(await pdf([[86, 54]]))).ok).toBe(true);
    expect((await checkIdCardPdf(await pdf([[85.725, 53.975]]))).ok).toBe(true); // 3.375 x 2.125 in
  });

  it('reads a rotated page the way it is shown', async () => {
    expect(await checkIdCardPdf(await pdf([[54, 85.6, 90]]))).toMatchObject({ ok: true, landscape: true });
  });

  it('refuses any other page size and says what it found', async () => {
    const a4 = await checkIdCardPdf(await pdf([[210, 297]]));
    expect(a4.ok).toBe(false);
    expect((a4 as { error: string }).error).toContain('210 x 297 mm');
    expect((await checkIdCardPdf(await pdf([[90, 54]]))).ok).toBe(false);
    expect((await checkIdCardPdf(await pdf([[85.6, 54], [210, 297]]))).ok).toBe(false);
  });

  it('refuses three pages, mixed orientation, and things that are not PDFs', async () => {
    expect((await checkIdCardPdf(await pdf([[85.6, 54], [85.6, 54], [85.6, 54]]))).ok).toBe(false);
    expect((await checkIdCardPdf(await pdf([[85.6, 54], [54, 85.6]]))).ok).toBe(false);
    expect((await checkIdCardPdf(Buffer.from('\xff\xd8\xff\xe0 not a pdf'))).ok).toBe(false);
    expect((await checkIdCardPdf(Buffer.from('%PDF-1.7 broken'))).ok).toBe(false);
    expect((await checkIdCardPdf(Buffer.alloc(0))).ok).toBe(false);
  });
});

describe('what a save accepts', () => {
  it('reads a WhatsApp number however it is typed', () => {
    for (const typed of ['9812345678', '+91 98123 45678', '098123-45678', '919812345678', 9812345678]) {
      expect(whatsappNumber(typed), String(typed)).toBe('+919812345678');
    }
    for (const typed of ['12345', '5812345678', '98123456789', '', null]) expect(whatsappNumber(typed), String(typed)).toBeNull();
  });

  it('takes a real date of birth for a working-age person', () => {
    const today = new Date('2026-12-09T00:00:00Z');
    expect(dateOfBirth('1995-04-30', today)).toEqual({ value: '1995-04-30' });
    for (const bad of ['1995-02-30', '30/04/1995', '2020-01-01', '1900-01-01', '', 19950430]) expect('error' in dateOfBirth(bad, today), String(bad)).toBe(true);
  });

  it('checks each field, clears a blank one, and leaves an absent one alone', () => {
    expect(profileChanges({ blood_group: 'ab+', phone: '98123 45678', residential_address: '  12  Park St \n\n Kolkata ', date_of_birth: '' })).toEqual({
      changes: { blood_group: 'AB+', phone: '+919812345678', residential_address: '12 Park St\nKolkata', date_of_birth: null },
    });
    expect(profileChanges({})).toEqual({ changes: {} });
    expect('error' in profileChanges({ blood_group: 'C+' })).toBe(true);
    expect('error' in profileChanges({ phone: '123' })).toBe(true);
    expect('error' in profileChanges({ residential_address: 'x'.repeat(501) })).toBe(true);
  });
});

describe('who may read and write', () => {
  const world = (row: object | null = null) => installFakeSupabase(supabaseAdmin, (c) => {
    if (c.table === 'admins') return ok({ id: 'target' });
    if (c.table === 'admin_profiles' && c.op === 'select') return ok(row);
    return ok(null);
  });
  const writes = (fake: { calls: { table: string; op: string }[] }) => fake.calls.filter((c) => c.table === 'admin_profiles' && c.op !== 'select');

  it('an account reads its own details; another account that is not a super admin cannot', async () => {
    world({ date_of_birth: '1995-04-30', blood_group: 'O+', residential_address: null, phone: null, id_card_path: null });
    let res = mockRes();
    await getAdminProfile(req({ adminId: 'target', adminRole: 'field_partner' }), res as any);
    expect(res.statusCode).toBe(200);
    expect((res.body as any).profile.blood_group).toBe('O+');
    expect((res.body as any).id_card).toBeNull();

    res = mockRes();
    await getAdminProfile(req({ adminId: 'other', adminRole: 'admin' }), res as any);
    expect(res.statusCode).toBe(403);
  });

  it('only a super admin saves, not even the account itself', async () => {
    for (const who of [{ adminId: 'target', adminRole: 'field_partner' }, { adminId: 'target', adminRole: 'admin' }, { adminId: 'x', adminRole: 'manager' }]) {
      const fake = world();
      const res = mockRes();
      await saveAdminProfile(req({ ...who, body: { blood_group: 'O+' } }), res as any);
      expect(res.statusCode).toBe(403);
      expect(writes(fake)).toHaveLength(0);
    }
    const fake = world();
    const res = mockRes();
    await saveAdminProfile(req({ body: { blood_group: 'O+', phone: '9812345678' } }), res as any);
    expect(res.statusCode).toBe(200);
    expect(writes(fake)[0]).toMatchObject({ op: 'upsert' });
    expect((writes(fake)[0] as any).payload).toMatchObject({ admin_id: 'target', blood_group: 'O+', phone: '+919812345678', updated_by: 'me' });
  });

  it('a bad value is refused before anything is written', async () => {
    const fake = world();
    const res = mockRes();
    await saveAdminProfile(req({ body: { blood_group: 'Z' } }), res as any);
    expect(res.statusCode).toBe(400);
    expect(writes(fake)).toHaveLength(0);
  });

  it('a card of the wrong size is refused before it is stored; only a super admin uploads', async () => {
    let fake = world();
    let res = mockRes();
    await uploadAdminIdCard(req({ file: { buffer: await pdf([[210, 297]]) } }), res as any);
    expect(res.statusCode).toBe(400);
    expect((res.body as any).error).toContain('85.6 x 54 mm');
    expect(writes(fake)).toHaveLength(0);

    fake = world();
    res = mockRes();
    await uploadAdminIdCard(req({ adminId: 'target', adminRole: 'field_partner', file: { buffer: await pdf([[85.6, 54]]) } }), res as any);
    expect(res.statusCode).toBe(403);
  });

  it('says so when the migration has not been run', async () => {
    installFakeSupabase(supabaseAdmin, (c) => (c.table === 'admins' ? ok({ id: 'target' }) : { data: null, error: { code: 'PGRST205', message: "Could not find the table 'public.admin_profiles'" } }));
    let res = mockRes();
    await getAdminProfile(req({}), res as any);
    expect((res.body as any).setup_needed).toBe(true);
    res = mockRes();
    await saveAdminProfile(req({ body: { blood_group: 'O+' } }), res as any);
    expect(res.statusCode).toBe(503);
  });
});
