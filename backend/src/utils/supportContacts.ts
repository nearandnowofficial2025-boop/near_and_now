/**
 * Support contacts shown in the rider app (GET /delivery-partner/support-contacts).
 *
 * The rider app asked for this route and got a 404 on every call (B12,
 * docs/bug-register-2026-12.md); it then fell back to the numbers built into
 * the app. The list now comes from the server environment, so it can change
 * without an app release:
 *
 *   RIDER_SUPPORT_CONTACTS="Tias Mondal:+919062692914;Rounak Jana:+919836307146"
 *
 * Entries are separated by ";", name and phone by the last ":". Unset or empty
 * = no contacts, and the app keeps using its built-in ones.
 */
export type SupportContact = { name: string; phone: string };

const PHONE_RE = /^\+?\d{8,15}$/;

export function parseSupportContacts(raw: string | undefined): SupportContact[] {
  const out: SupportContact[] = [];
  for (const entry of String(raw ?? '').split(';')) {
    const at = entry.lastIndexOf(':');
    if (at <= 0) continue;
    const name = entry.slice(0, at).trim();
    const phone = entry.slice(at + 1).replace(/[\s-]/g, '');
    if (name && PHONE_RE.test(phone)) out.push({ name, phone });
  }
  return out;
}

export function riderSupportContacts(): SupportContact[] {
  return parseSupportContacts(process.env.RIDER_SUPPORT_CONTACTS);
}
