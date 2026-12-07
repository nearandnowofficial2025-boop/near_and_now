import { GSTIN_EXAMPLE, isValidGstin } from './gstin.js';

export const DOC_TYPES = [
  'aadhaar_front', 'aadhaar_back',
  'pan_front', 'pan_back',
  'trade', 'gst', 'fssai',
] as const;
export type DocType = (typeof DOC_TYPES)[number];

/**
 * Only these gate first-time store approval — Aadhaar + PAN establish
 * identity, which is what admin review actually requires today. Trade
 * License/GST/FSSAI are collected later from the post-approval profile
 * screen and never block onboarding or trigger the suspend-on-edit path
 * below (see ONBOARDING_REQUIRED_DOC_TYPES.has() in storeOwner.controller.ts).
 */
export const ONBOARDING_REQUIRED_DOC_TYPES = new Set<DocType>([
  'aadhaar_front', 'aadhaar_back', 'pan_front', 'pan_back',
]);

export const VERIFICATION_DOCS_BUCKET = 'store-documents';

/**
 * 4 MB, not 5: documents arrive as a multipart POST to the Vercel function, and Vercel refuses any
 * request body over 4.5 MB before this code runs, answering with a non-JSON 413 that the apps showed
 * as "Failed to save document" (R1, docs/bug-register-2026-12.md). 4 MB leaves room for the form fields.
 */
export const MAX_DOC_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB

export const ALLOWED_DOC_MIME_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
};

export function isDocType(value: unknown): value is DocType {
  return typeof value === 'string' && (DOC_TYPES as readonly string[]).includes(value);
}

/** Human-readable label per doc type — used in admin-notification messages. */
export const DOC_LABELS: Record<DocType, string> = {
  aadhaar_front: 'Aadhaar Card (Front)',
  aadhaar_back: 'Aadhaar Card (Back)',
  pan_front: 'PAN Card (Front)',
  pan_back: 'PAN Card (Back)',
  trade: 'Trade License',
  gst: 'GST Certificate',
  fssai: 'FSSAI License',
};

/**
 * Format checks for the centrally-standardized documents. Trade License
 * deliberately has no entry — unlike Aadhaar/PAN/GST/FSSAI, it's issued by
 * local municipal corporations with no single national format, so any fixed
 * pattern would be wrong for shopkeepers in most cities. The "back" side of
 * Aadhaar/PAN also has no entry — the number is printed on the front only,
 * so the back is an image-only upload with no number field, same as Trade
 * License's "no fixed format" treatment below.
 */
export const DOC_NUMBER_PATTERNS: Partial<Record<DocType, RegExp>> = {
  aadhaar_front: /^[2-9][0-9]{11}$/,
  pan_front: /^[A-Z]{5}[0-9]{4}[A-Z]$/,
  gst: /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/,
  fssai: /^[0-9]{14}$/,
};

export const DOC_NUMBER_FORMATS: Partial<Record<DocType, { description: string; example: string }>> = {
  aadhaar_front: { description: '12 digits', example: '234567890123' },
  pan_front: { description: '5 letters + 4 digits + 1 letter (10 characters)', example: 'ABCDE1234F' },
  gst: {
    description: '15 characters: 2-digit state code + 10-character PAN + 1 digit (entity number) + "Z" + 1 check character that must match the rest (catches typos)',
    example: GSTIN_EXAMPLE,
  },
  fssai: { description: '14 digits', example: '12345678901234' },
};

// aadhaar_back/pan_back genuinely have no number field at all (the number is
// printed on the front only) — distinct from `trade`, which has no *fixed
// format* but is still a legitimate field to submit. Previously both cases
// were treated identically (no pattern in DOC_NUMBER_PATTERNS → accept
// anything), so a number submitted alongside a back-side upload was silently
// stored unvalidated instead of rejected.
const DOC_TYPES_WITH_NO_NUMBER_FIELD = new Set<DocType>(['aadhaar_back', 'pan_back']);

export function docNumberErrorMessage(docType: DocType): string {
  if (DOC_TYPES_WITH_NO_NUMBER_FIELD.has(docType)) {
    const label = docType.replace(/_/g, ' ').toUpperCase();
    return `${label} does not have a document number — upload the image only.`;
  }
  const format = DOC_NUMBER_FORMATS[docType];
  if (!format) return 'Invalid document number format';
  const label = docType.replace(/_/g, ' ').toUpperCase();
  return `Invalid ${label} number.\nFormat: ${format.description}\nExample: ${format.example}`;
}

export function validateDocNumber(docType: DocType, number: string): boolean {
  if (DOC_TYPES_WITH_NO_NUMBER_FIELD.has(docType)) return false;
  const pattern = DOC_NUMBER_PATTERNS[docType];
  if (!pattern) return true; // trade — no fixed format to check
  // GST: the shape alone let mistyped GSTINs through — 3 of 5 admin-approved
  // GST numbers on file failed the check character (2026-10-02). The 15th
  // character is a checksum over the first 14 (gstin.ts).
  if (docType === 'gst') return pattern.test(number) && isValidGstin(number);
  return pattern.test(number);
}

/** Signed URLs are short-lived — regenerated on every GET, never persisted. */
export const SIGNED_URL_TTL_SECONDS = 600;

/** Human-readable size (e.g. "340 KB", "1.2 MB") — stored as-is, not recomputed later. */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
