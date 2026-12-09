/**
 * The staff ID card is uploaded as a PDF made to the size of a real card, so
 * KeepCheck can show it edge to edge like one. This checks an upload is that:
 * a readable PDF, one page (front) or two (front and back), every page the
 * size of a standard ID card.
 */
import { PDFDocument } from 'pdf-lib';

/** ISO/IEC 7810 ID-1 (CR80): the size of a bank card, and of nearly every staff ID card. */
export const ID_CARD_LONG_MM = 85.6;
export const ID_CARD_SHORT_MM = 54;
/** Export tools round differently (86 x 54 mm, 3.375 x 2.125 in); this much either way is the same card. */
export const ID_CARD_TOLERANCE_MM = 1.5;
export const ID_CARD_MAX_PAGES = 2;
export const ID_CARD_MAX_BYTES = 4 * 1024 * 1024; // the upload limit of the server, as for every other document

export const ID_CARD_SIZE_TEXT =
  `${ID_CARD_LONG_MM} x ${ID_CARD_SHORT_MM} mm (standard ID card, CR80), upright or sideways`;

const MM_PER_POINT = 25.4 / 72;
const near = (value: number, target: number) => Math.abs(value - target) <= ID_CARD_TOLERANCE_MM;
const oneDecimal = (n: number) => Math.round(n * 10) / 10;

export type IdCardCheck =
  | { ok: true; pages: number; landscape: boolean; width_mm: number; height_mm: number }
  | { ok: false; error: string };

export async function checkIdCardPdf(file: Buffer): Promise<IdCardCheck> {
  if (file.length === 0) return { ok: false, error: 'The file is empty.' };
  if (file.length > ID_CARD_MAX_BYTES) return { ok: false, error: `The PDF is larger than ${ID_CARD_MAX_BYTES / (1024 * 1024)} MB.` };
  if (file.subarray(0, 1024).indexOf('%PDF-') === -1) return { ok: false, error: 'That file is not a PDF.' };

  // A damaged file can load and still fail when its pages are read, so both are inside the try.
  let pages: ReturnType<PDFDocument['getPages']>;
  try {
    const doc = await PDFDocument.load(file, { updateMetadata: false });
    pages = doc.getPages();
  } catch (err) {
    const encrypted = /encrypt/i.test(err instanceof Error ? err.message : '');
    return { ok: false, error: encrypted ? 'That PDF is password protected. Export it without a password.' : 'That PDF could not be read. Export it again and retry.' };
  }

  if (pages.length === 0) return { ok: false, error: 'That PDF has no pages.' };
  if (pages.length > ID_CARD_MAX_PAGES) {
    return { ok: false, error: `The ID card PDF has ${pages.length} pages. Use one page (front) or two (front and back).` };
  }

  let first: { width: number; height: number } | null = null;
  try {
    for (const [i, page] of pages.entries()) {
      const box = page.getCropBox();
      const turned = Math.abs(page.getRotation().angle) % 180 === 90;
      const width = (turned ? box.height : box.width) * MM_PER_POINT;
      const height = (turned ? box.width : box.height) * MM_PER_POINT;
      const landscape = near(width, ID_CARD_LONG_MM) && near(height, ID_CARD_SHORT_MM);
      const portrait = near(width, ID_CARD_SHORT_MM) && near(height, ID_CARD_LONG_MM);
      if (!landscape && !portrait) {
        return {
          ok: false,
          error: `Page ${i + 1} is ${oneDecimal(width)} x ${oneDecimal(height)} mm. The ID card must be ${ID_CARD_SIZE_TEXT}.`,
        };
      }
      if (first && (near(first.width, ID_CARD_LONG_MM) !== landscape)) {
        return { ok: false, error: 'The front and back are turned differently. Make both pages upright or both sideways.' };
      }
      first ??= { width, height };
    }
  } catch (err) {
    return { ok: false, error: 'That PDF could not be read. Export it again and retry.' };
  }

  const size = first as { width: number; height: number };
  return { ok: true, pages: pages.length, landscape: size.width > size.height, width_mm: oneDecimal(size.width), height_mm: oneDecimal(size.height) };
}
