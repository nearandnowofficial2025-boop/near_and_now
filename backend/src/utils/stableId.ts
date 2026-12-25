import { createHash } from 'crypto';

/**
 * The same UUID for the same parts, every time. As a row's id with an insert that skips existing rows, it lets the
 * database refuse the second of two writers that both checked first and found nothing.
 */
export function stableUuid(...parts: Array<string | number>): string {
  const hex = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
