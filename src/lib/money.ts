/**
 * আর্থিক হিসাবের জন্য integer minor-unit (paisa) helper।
 * Floating point rounding ত্রুটি এড়াতে সব নতুন হিসাব minor unit-এ হয়।
 * পুরোনো `amount` (taka, number) field-এর সাথে compatibility বজায় থাকে।
 */

export const MINOR_UNITS_PER_TAKA = 100;

/** Taka (number) → integer minor units (paisa)। */
export function toMinor(taka: number): number {
  if (!Number.isFinite(taka)) return 0;
  return Math.round(taka * MINOR_UNITS_PER_TAKA);
}

/** Integer minor units → taka (number, 2 দশমিক)। */
export function fromMinor(minor: number): number {
  if (!Number.isFinite(minor)) return 0;
  return Math.round(minor) / MINOR_UNITS_PER_TAKA;
}

/** Minor unit-কে প্রদর্শনের জন্য "1234.50" আকারে। */
export function formatMinor(minor: number): string {
  const safe = Number.isFinite(minor) ? Math.round(minor) : 0;
  const sign = safe < 0 ? "-" : "";
  const abs = Math.abs(safe);
  const whole = Math.floor(abs / MINOR_UNITS_PER_TAKA);
  const fraction = abs % MINOR_UNITS_PER_TAKA;
  return `${sign}${whole}.${String(fraction).padStart(2, "0")}`;
}

/**
 * Basis point (1 bps = 0.01%) ভিত্তিক percentage হিসাব — half-up rounding।
 * commission = round(amountMinor * bps / 10000)
 */
export function applyBasisPoints(amountMinor: number, basisPoints: number): number {
  if (!Number.isFinite(amountMinor) || !Number.isFinite(basisPoints)) return 0;
  if (amountMinor <= 0 || basisPoints <= 0) return 0;
  return Math.round((amountMinor * basisPoints) / 10_000);
}

/** Percentage (0–100, দশমিক সহ) → basis points (integer)। */
export function percentageToBasisPoints(percentage: number): number {
  if (!Number.isFinite(percentage)) return 0;
  return Math.round(percentage * 100);
}

/** Basis points → percentage (number)। */
export function basisPointsToPercentage(basisPoints: number): number {
  if (!Number.isFinite(basisPoints)) return 0;
  return basisPoints / 100;
}

/**
 * CSV cell escape — spreadsheet formula injection প্রতিরোধ সহ।
 * `=`, `+`, `-`, `@`, tab, CR দিয়ে শুরু হলে একটি apostrophe prefix করি।
 */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  if (/[",\n\r]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/** Row array → CSV string (CRLF line ending, formula-safe)। */
export function toCsv(rows: Array<Array<unknown>>): string {
  return rows.map((row) => row.map(escapeCsvCell).join(",")).join("\r\n");
}
