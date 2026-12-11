/**
 * Reading dates and money from provider files: bank and card CSVs, the manager's owner statements and invoices,
 * reservation exports, calendar feeds, Stripe and Airbnb. Each reader answers "unreadable" rather than guessing, so an import can skip and report
 * the row instead of storing a date that isn't on the calendar or counting an amount as 0. Imports nothing.
 */

export type DateFormat = "YMD" | "MDY" | "DMY";
export type NumberFormat = "us" | "eu";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function ymd(y: number, m: number, d: number): string | null {
  if (y < 100) y += 2000;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * A date in common export shapes (2026-03-04, 20260304, 03/04/2026, 04-Mar-2026, Mar 4, 2026; a time after it is
 * ignored) → YYYY-MM-DD, or null when it isn't one or isn't on the calendar (02/30, a day-first 25/12 read
 * month-first). `format` decides ambiguous numeric dates like 03/04/2026.
 */
export function readDate(raw: string | null | undefined, format: DateFormat = "MDY"): string | null {
  const s = (raw ?? "").trim();
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/))) return ymd(+m[1]!, +m[2]!, +m[3]!);
  if ((m = s.match(/^(\d{4})(\d{2})(\d{2})$/))) return ymd(+m[1]!, +m[2]!, +m[3]!);
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/))) {
    const [a, b, y] = [+m[1]!, +m[2]!, +m[3]!];
    if (format === "YMD") return null;
    return format === "DMY" ? ymd(y, b, a) : ymd(y, a, b);
  }
  const mon = (x: string) => MONTHS.indexOf(x.slice(0, 3).toLowerCase()) + 1;
  // 05-Jan-2026, 5 Jan 2026
  if ((m = s.match(/^(\d{1,2})[\s-]+([A-Za-z]{3,})\.?[\s,-]+(\d{2,4})\b/)) && mon(m[2]!))
    return ymd(+m[3]!, mon(m[2]!), +m[1]!);
  // Jan 5, 2026
  if ((m = s.match(/^([A-Za-z]{3,})\.?\s+(\d{1,2}),?\s+(\d{2,4})\b/)) && mon(m[1]!))
    return ymd(+m[3]!, mon(m[1]!), +m[2]!);
  return null;
}

/** Guess the date format from a column's values (a first part over 12 means day-first). */
export function guessDateFormat(values: string[]): DateFormat {
  let dmy = false;
  let mdy = false;
  let iso = 0;
  let total = 0;
  for (const v of values) {
    const s = v.trim();
    if (!s) continue;
    total++;
    if (/^\d{4}[-/.]?\d{1,2}[-/.]?\d{1,2}/.test(s)) iso++;
    const m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.]\d{2,4}/);
    if (m) {
      if (+m[1]! > 12) dmy = true;
      if (+m[2]! > 12) mdy = true;
    }
  }
  if (total && iso === total) return "YMD";
  return dmy && !mdy ? "DMY" : "MDY";
}

/**
 * Money as signed dollars. Handles $ / currency codes, thousands separators, (parentheses), trailing minus and DR/CR
 * suffixes. Returns null for an empty cell (or a lone dash) and NaN when it can't be read: never 0 for either.
 */
export function readMoney(raw: string | null | undefined, format: NumberFormat = "us"): number | null {
  let s = (raw ?? "").trim();
  if (!s || /^[-–—]$/.test(s)) return null;
  if (!/\d/.test(s)) return NaN;
  let sign = 1;
  const suffix = s.match(/\s*\b(DR|CR)\.?$/i);
  if (suffix) {
    if (suffix[1]!.toUpperCase() === "DR") sign = -1;
    s = s.slice(0, suffix.index);
  }
  if (/^\(.*\)$/.test(s)) {
    sign = -sign;
    s = s.slice(1, -1);
  }
  // Currency symbols and a currency code before or after are dropped; any other letter makes it unreadable
  // ("1OO.00" typed with the letter O is not $1.00).
  s = s
    .replace(/^[A-Z]{1,3}(?=[$€£¥])|^[A-Z]{3}(?=[\s\d(+\-−])|(?<=[\d\s])[A-Z]{3}$/i, "")
    .replace(/[$€£¥'\s]/g, "")
    .replace(/[−–]/g, "-");
  if (/^\(.*\)$/.test(s)) {
    sign = -sign;
    s = s.slice(1, -1);
  }
  if (/[^\d.,+-]/.test(s)) return NaN;
  if (s.endsWith("-")) {
    sign = -sign;
    s = s.slice(0, -1);
  }
  if (s.startsWith("-")) {
    sign = -sign;
    s = s.slice(1);
  } else if (s.startsWith("+")) s = s.slice(1);
  s = format === "eu" ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) return s === "" ? null : NaN;
  return sign * Number(s);
}

/** Money read as integer cents: null for an empty cell, NaN when it can't be read. */
export function readCents(raw: string | null | undefined, format: NumberFormat = "us"): number | null {
  const d = readMoney(raw, format);
  return d == null || Number.isNaN(d) ? d : Math.round(d * 100);
}

/** Whether a reader said the value can't be read (as opposed to an empty cell). */
export const unreadable = (n: number | null): n is number => n != null && Number.isNaN(n);

/**
 * Reads one row's cells and collects the ones that can't be read, so the import can leave the row out and say which
 * cells: `bad` names each (`amount "1OO.00"`), and `problem()` is the sentence to report, or null when all were read.
 */
export function rowReader() {
  const bad: string[] = [];
  return {
    bad,
    /** Money in dollars; an empty cell is 0. */
    money(name: string, raw: string | undefined, format: NumberFormat = "us") {
      const n = readMoney(raw, format);
      if (unreadable(n)) bad.push(`${name} "${(raw ?? "").trim()}"`);
      return n == null || unreadable(n) ? 0 : n;
    },
    /** A date; an empty cell is null unless `required`. */
    date(name: string, raw: string | undefined, opts: { required?: boolean; format?: DateFormat } = {}) {
      if (!(raw ?? "").trim() && !opts.required) return null;
      const d = readDate(raw, opts.format);
      if (!d) bad.push(`${name} "${(raw ?? "").trim()}"`);
      return d;
    },
    /** "Charge ch_1: amount "1OO.00" can't be read, so it was left out. Check that row of the file." */
    problem(what: string, left = "it was left out") {
      return bad.length ? `${what}: ${bad.join(" and ")} can't be read, so ${left}. Check that row of the file.` : null;
    },
  };
}
