/**
 * Recurring bills and income. A recurring bill is a stored series (`recurring_series`) that its payments belong to
 * (`transactions.recurring_id`), so what counts as paid never depends on spelling: a vendor filled in later, a renamed
 * subcategory or a merged category leave the bill as it was. History is the series' own entries; gaps in its cadence
 * are reported as missing.
 *
 * A new entry joins a series by itself when it has the same property, category and subcategory as the series' entries
 * and a vendor it has seen (or one of them has none): `autoLinkEntry`. Anything that doesn't fit stays unlinked, and
 * unlinked entries that follow a steady schedule are offered as suggestions to confirm (`trackSeries`). Existing
 * ledgers were converted once from what the old history-based detection found (`backfillRecurringSeries`).
 * User feedback: "nothing was due this month" is `recurring_dismissals`, "not tracked" is the series' `tracked` flag.
 */
import { and, eq, gte, inArray, isNotNull, isNull, lte, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
// db.ts imports this file (backfillRecurringSeries); `tx` is only called at runtime, so the cycle is harmless.
import { tx, type DB } from "../db.ts";
import { categories, recurringDismissals, recurringSeries, transactions } from "../db/schema.ts";
import { currentPortfolioId, inPortfolio, propertyScope } from "../portfolio.ts";
import { audit, badRequest, diff, notFound, requireWrite, type Actor } from "../context.ts";
import { isFeeSource, notFeeImport } from "./fee-sources.ts";
import { localToday } from "../dates.ts";
import { putBack, type Audits } from "./reversal.ts";
import { owned, ownedId, ownedIds } from "../ownership.ts";

const CADENCES = [1, 2, 3, 4, 6, 12] as const;
const CADENCE_LABEL: Record<number, string> = {
  1: "Monthly",
  2: "Every 2 months",
  3: "Quarterly",
  4: "Every 4 months",
  6: "Twice a year",
  12: "Yearly",
};
/** How far back to look for suggestions. */
const HISTORY_MONTHS = 36;
/** Share of expected payments (over the last year, or 3 cycles) that must be present to call entries recurring. */
const MIN_COVERAGE = 0.75;

type Status = "ok" | "due" | "missing" | "stopped" | "ignored";

export interface SeriesMonth {
  month: string;
  amount: number;
  count: number;
  ids: number[];
  dates: string[];
  amounts: number[];
}

/** What a recurring bill looks like, worked out from its entries (a stored series, or a suggestion). */
interface Core {
  /** Named like its entries (`txParts` in src/month-view.ts), or by the series' own name */
  label: string;
  property_id: number;
  category_id: number;
  category: string;
  kind: "income" | "expense";
  vendor: string;
  subcategory: string;
  allocation: "direct" | "indirect" | null;
  cadence: number;
  cadence_label: string;
  occurrences: number;
  first_date: string;
  last_date: string;
  last_amount: number;
  typical_amount: number;
  fixed_amount: boolean;
  expected_day: number;
  next_due: string;
  /** Months inside the schedule (its start → today) */
  expected_months: string[];
}

export interface Series extends Core {
  id: number;
  /** The series' own name; "" = named after its latest entry */
  name: string;
  tracked: boolean;
  status: Status;
  missing_months: string[];
  history: SeriesMonth[];
}

/** Entries that look like a bill nobody has confirmed yet. */
export interface Suggestion extends Core {
  /** The unlinked entries behind it; pass any one of them to `trackSeries` */
  transaction_ids: number[];
}

export interface RecurringAlert {
  level: "warning" | "info";
  type: "missing" | "duplicate" | "amount_changed" | "unusual";
  series_id: number;
  label: string;
  month: string;
  message: string;
  expected_amount: number;
  ids?: number[];
}

// ---------- month arithmetic ----------
const monthIdx = (ym: string) => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1;
const idxMonth = (i: number) => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`;
const daysIn = (i: number) => new Date(Date.UTC(Math.floor(i / 12), (i % 12) + 1, 0)).getUTCDate();
const dateIn = (i: number, day: number) => `${idxMonth(i)}-${String(Math.min(day, daysIn(i))).padStart(2, "0")}`;
const addDays = (iso: string, n: number) =>
  new Date(Date.parse(iso + "T00:00:00Z") + n * 86_400_000).toISOString().slice(0, 10);
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)]! : 0;
};
const money = (c: number) => `$${(Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}`;
const norm = (s: string) => s.trim().toLowerCase();
const MONTH_NAMES = "January February March April May June July August September October November December".split(" ");
/** "2026-08" → "August 2026" */
const monthName = (ym: string) => `${MONTH_NAMES[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
/** "2026-08-05" → "Aug 5" */
const shortDate = (iso: string) =>
  `${MONTH_NAMES[Number(iso.slice(5, 7)) - 1]!.slice(0, 3)} ${Number(iso.slice(8, 10))}`;
const ordinal = (n: number) =>
  `${n}${n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th"}`;
const whenInMonth = (day: number) => (day >= 28 ? "at month end" : `around the ${ordinal(day)}`);

/**
 * A bill is named the way its entries are (`txParts` in src/month-view.ts): vendor, then subcategory, without saying
 * the same thing twice ("Example Fiber · Internet", "Acme PM"); the category only when there's nothing else.
 */
function labelOf(category: string, vendor: string, subcategory: string) {
  const parts = [vendor.trim(), subcategory.trim()].filter(Boolean);
  if (parts.length === 2 && norm(parts[0]!) === norm(parts[1]!)) parts.pop();
  return parts.length ? parts.join(" · ") : category;
}

/** Grace period after a due date before a payment counts as missing. */
const graceDays = (cadence: number) => (cadence === 1 ? 10 : 21);

interface Row {
  id: number;
  propertyId: number;
  date: string;
  amountCents: number;
  categoryId: number;
  category: string;
  kind: "income" | "expense";
  vendor: string;
  subcategory: string;
  allocation: "direct" | "indirect" | null;
  recurringId: number | null;
}

const t = transactions;

/** Live entries (never a payout-fee import's rows) with their category, oldest first. */
function loadRows(db: DB, where: SQL | undefined): Row[] {
  return db
    .select({
      id: t.id,
      propertyId: t.propertyId,
      date: t.date,
      amountCents: t.amountCents,
      categoryId: t.categoryId,
      category: categories.name,
      kind: categories.kind,
      vendor: t.vendor,
      subcategory: t.subcategory,
      allocation: t.allocation,
      recurringId: t.recurringId,
    })
    .from(t)
    .innerJoin(categories, eq(categories.id, t.categoryId))
    .where(and(isNull(t.deletedAt), notFeeImport, where))
    .orderBy(t.date, t.id)
    .all();
}

/** Walk back from the latest payment one cycle at a time: each step lands on a payment (within ±tol) or is a hole. */
function walkGrid(months: number[], p: number) {
  const tol = p >= 3 ? 1 : 0; // quarterly and longer bills drift by a month (a Jan 15 tax paid Dec 28)
  const present = new Set(months);
  const lastIdx = months[months.length - 1]!;
  const nearest = (i: number) =>
    [0, -1, 1]
      .slice(0, 2 * tol + 1)
      .map((d) => i + d)
      .find((j) => present.has(j));
  // The schedule starts at the earliest payment before a run of 3 holes; holes inside it are missing.
  const grid: { idx: number; hit: boolean }[] = [];
  for (let i = lastIdx, holes = 0; i >= months[0]! - tol && holes < 3;) {
    const h = nearest(i);
    if (h !== undefined) {
      grid.unshift({ idx: h, hit: true });
      holes = 0;
      i = h - p;
    } else {
      grid.unshift({ idx: i, hit: false });
      holes++;
      i -= p;
    }
  }
  while (grid.length && !grid[0]!.hit) grid.shift();
  return { grid, nearest, lastIdx, tol };
}

const monthsOf = (rows: Row[]) => [...new Set(rows.map((r) => monthIdx(r.date)))].sort((a, b) => a - b);

/** The cadence entries follow, or null when they don't follow a steady one (irregular spending, one-offs). */
function detectCadence(rows: Row[], today: string): number | null {
  const months = monthsOf(rows);
  if (months.length < 3) return null;
  // Cadence = median of the recent gaps, if the latest gaps agree with it.
  const gaps = months.slice(1).map((m, i) => m - months[i]!);
  const p = median(gaps.slice(-6));
  if (!(CADENCES as readonly number[]).includes(p)) return null;
  const tol = p >= 3 ? 1 : 0;
  const latestGaps = gaps.slice(-4);
  if (latestGaps.filter((g) => Math.abs(g - p) <= tol).length / latestGaps.length < 0.75) return null;

  const { grid, nearest, lastIdx } = walkGrid(months, p);
  if (grid.filter((g) => g.hit).length < (p === 1 ? 3 : 4)) return null;

  // Coverage over the last year (at least 3 cycles): most expected payments must be there. Rejects things that
  // bunch up seasonally (e.g. booking fees) or one-off purchases that happen to line up.
  const windowStart = Math.max(months[0]!, monthIdx(today) - Math.max(12, 3 * p));
  let steps = 0;
  let hits = 0;
  for (let i = lastIdx; i >= windowStart; i -= p) {
    steps++;
    const h = nearest(i);
    if (h !== undefined) {
      hits++;
      i = h;
    }
  }
  if (steps < 3 || hits / steps < MIN_COVERAGE) return null;
  return p;
}

/** A bill's schedule and typical amount, from its entries (oldest first, at least one) and its cadence. */
function describe(rows: Row[], p: number, today: string, skip: Set<string>) {
  const byMonth = new Map<number, Row[]>();
  for (const r of rows) {
    const i = monthIdx(r.date);
    byMonth.set(i, [...(byMonth.get(i) ?? []), r]);
  }
  const months = [...byMonth.keys()].sort((a, b) => a - b);
  const { grid, lastIdx } = walkGrid(months, p);
  const regime = grid.filter((g) => g.hit).map((g) => g.idx);
  const latest = rows[rows.length - 1]!;

  const sums = regime.map((m) => byMonth.get(m)!.reduce((a, r) => a + r.amountCents, 0));
  const last3 = sums.slice(-3);
  const typical = median(last3);
  const fixed = last3.every((s) => s === last3[0]);
  const expectedDay = median(
    regime.slice(-3).map((m) => Math.max(...byMonth.get(m)!.map((r) => Number(r.date.slice(8, 10))))),
  );

  // Holes in the schedule, then cycles after the latest payment whose due date (+ grace) has passed.
  const todayIdx = monthIdx(today);
  const missing = grid
    .filter((g) => !g.hit && addDays(dateIn(g.idx, expectedDay), graceDays(p)) < today)
    .map((g) => g.idx);
  const expected = grid.map((g) => g.idx);
  let nextIdx = lastIdx + p;
  for (; nextIdx <= todayIdx; nextIdx += p) {
    expected.push(nextIdx);
    if (addDays(dateIn(nextIdx, expectedDay), graceDays(p)) >= today) break;
    missing.push(nextIdx);
  }
  const nextDue = dateIn(nextIdx, expectedDay);

  const liveMissing = missing.filter((i) => !skip.has(idxMonth(i)));
  const missedSinceLast = missing.filter((i) => i > lastIdx).length;
  let status: Exclude<Status, "ignored"> = "ok";
  if (missedSinceLast >= 3) status = "stopped";
  else if (liveMissing.length) status = "missing";
  else if (nextDue <= today) status = "due";

  const core: Core = {
    label: labelOf(latest.category, latest.vendor, latest.subcategory),
    property_id: latest.propertyId,
    category_id: latest.categoryId,
    category: latest.category,
    kind: latest.kind,
    vendor: latest.vendor,
    subcategory: latest.subcategory,
    allocation: latest.allocation,
    cadence: p,
    cadence_label: CADENCE_LABEL[p]!,
    occurrences: regime.reduce((a, m) => a + byMonth.get(m)!.length, 0),
    first_date: byMonth.get(regime[0]!)![0]!.date,
    last_date: latest.date,
    last_amount: sums[sums.length - 1]! / 100,
    typical_amount: typical / 100,
    fixed_amount: fixed,
    expected_day: expectedDay,
    next_due: nextDue,
    expected_months: expected.map(idxMonth),
  };
  const history: SeriesMonth[] = months.map((m) => {
    const rs = byMonth.get(m)!;
    return {
      month: idxMonth(m),
      amount: rs.reduce((a, r) => a + r.amountCents, 0) / 100,
      count: rs.length,
      ids: rs.map((r) => r.id),
      dates: rs.map((r) => r.date),
      amounts: rs.map((r) => r.amountCents / 100),
    };
  });
  return { core, status, missing_months: liveMissing.map(idxMonth), history };
}

function alertsFor(s: Series, today: string, skip: Set<string>): RecurringAlert[] {
  if (!s.tracked || s.status === "stopped") return [];
  const out: RecurringAlert[] = [];
  // Report back to January of last year: anything older has already gone to the tax preparer.
  const windowStart = `${Number(today.slice(0, 4)) - 1}-01`;
  const base = { series_id: s.id, label: s.label, expected_amount: s.typical_amount };
  const amt = (n: number) => money(n * 100);

  for (const m of s.missing_months.filter((m) => m >= windowStart))
    out.push({
      ...base,
      level: "warning",
      type: "missing",
      month: m,
      message: `No ${s.label} recorded for ${monthName(m)}. It's usually about ${amt(s.typical_amount)} ${whenInMonth(s.expected_day)}.`,
    });

  // Duplicates: a once-a-cycle expense recorded twice in a month for the exact same amount.
  const expected = new Set(s.expected_months);
  const typicalCount = median(s.history.filter((h) => expected.has(h.month)).map((h) => h.count));
  if (s.kind === "expense" && typicalCount === 1)
    for (const h of s.history) {
      if (h.month < windowStart || skip.has(h.month) || h.count < 2) continue;
      const amounts = h.amounts;
      const dupAmount = amounts.find((a, i) => amounts.indexOf(a) !== i);
      if (dupAmount === undefined) continue;
      out.push({
        ...base,
        level: "warning",
        type: "duplicate",
        month: h.month,
        ids: h.ids.filter((_, i) => amounts[i] === dupAmount),
        message: `${s.label} was recorded twice in ${monthName(h.month)} for ${amt(dupAmount)} (${h.dates
          .filter((_, i) => amounts[i] === dupAmount)
          .map(shortDate)
          .join(" and ")}). Possible duplicate.`,
      });
    }

  // Amount checks on the latest payment only, and only if it's recent.
  const inSchedule = s.history.filter((h) => expected.has(h.month));
  const last = inSchedule[inSchedule.length - 1];
  const prev = inSchedule.slice(-7, -1).map((h) => h.amount);
  if (last && prev.length >= 3 && last.month >= idxMonth(monthIdx(today) - 2) && !skip.has(last.month)) {
    const prevFixed = prev.slice(-3).every((a) => a === prev[prev.length - 1]);
    const usual = median(prev.map(Math.abs));
    if (prevFixed && last.amount !== prev[prev.length - 1])
      out.push({
        ...base,
        level: "info",
        type: "amount_changed",
        month: last.month,
        ids: last.ids,
        message: `${s.label} changed from ${amt(prev[prev.length - 1]!)} to ${amt(last.amount)} in ${monthName(last.month)}.`,
      });
    else if (!prevFixed && Math.abs(last.amount) > usual * 1.5 && Math.abs(last.amount) - usual > 50)
      out.push({
        ...base,
        level: "info",
        type: "unusual",
        month: last.month,
        ids: last.ids,
        message: `${s.label} was ${amt(last.amount)} in ${monthName(last.month)}, well above the usual ${amt(usual)}.`,
      });
  }
  return out;
}

// ---------- reading ----------

function loadSeriesRow(db: DB, id: number) {
  const row = db
    .select()
    .from(recurringSeries)
    .where(ownedId(db, recurringSeries, id))
    .get();
  if (!row) throw notFound("Recurring transaction");
  return row;
}

function loadDismissals(db: DB) {
  const map = new Map<number, Set<string>>();
  for (const d of db
    .select()
    .from(recurringDismissals)
    .where(and(owned(db, recurringDismissals), isNotNull(recurringDismissals.seriesId)))
    .all()) {
    if (!map.has(d.seriesId!)) map.set(d.seriesId!, new Set());
    map.get(d.seriesId!)!.add(d.month);
  }
  return map;
}

export interface RecurringOptions {
  propertyId?: number;
  /** YYYY-MM-DD; defaults to the current date */
  today?: string;
}

/**
 * The portfolio's recurring bills with alerts (missing payments, duplicates, amount changes), and suggestions: unlinked
 * entries that follow a steady schedule but nobody has confirmed as a bill.
 */
export function recurring(db: DB, opts: RecurringOptions = {}) {
  const today = opts.today ?? localToday();
  const dismissed = loadDismissals(db);

  const stored = db
    .select()
    .from(recurringSeries)
    .where(and(owned(db, recurringSeries), propertyScope(db, recurringSeries.propertyId, opts.propertyId)))
    .all();
  const linked = stored.length
    ? loadRows(
        db,
        inArray(
          t.recurringId,
          stored.map((s) => s.id),
        ),
      )
    : [];
  const bySeries = new Map<number, Row[]>();
  for (const r of linked) bySeries.set(r.recurringId!, [...(bySeries.get(r.recurringId!) ?? []), r]);

  const series: Series[] = [];
  for (const s of stored) {
    const rows = bySeries.get(s.id);
    if (!rows?.length) continue; // every payment deleted: nothing to show until one is added back
    const skip = dismissed.get(s.id) ?? new Set<string>();
    const d = describe(rows, s.cadence, today, skip);
    series.push({
      ...d.core,
      label: s.name.trim() || d.core.label,
      id: s.id,
      name: s.name,
      tracked: s.tracked,
      status: s.tracked ? d.status : "ignored",
      missing_months: d.missing_months,
      history: d.history,
    });
  }
  series.sort((a, b) => a.label.localeCompare(b.label) || a.id - b.id);

  const alerts = series
    .flatMap((s) => alertsFor(s, today, dismissed.get(s.id) ?? new Set()))
    .sort((a, b) => (a.level === b.level ? b.month.localeCompare(a.month) : a.level === "warning" ? -1 : 1));

  const dismissals = stored.length
    ? db
        .select({
          id: recurringDismissals.id,
          series_id: recurringDismissals.seriesId,
          month: recurringDismissals.month,
          note: recurringDismissals.note,
          created_at: recurringDismissals.createdAt,
        })
        .from(recurringDismissals)
        .where(
          and(
            owned(db, recurringDismissals),
            inArray(
              recurringDismissals.seriesId,
              stored.map((s) => s.id),
            ),
          ),
        )
        .all()
    : [];
  // The entries each recurring-bill duplicate alert names, counting the alerts someone dismissed too: the
  // possible-duplicates scan (duplicate-scan.ts) leaves those groups to the bill that already reported them.
  const duplicateAlertIds = series
    .flatMap((s) => alertsFor(s, today, new Set()))
    .flatMap((a) => (a.type === "duplicate" && a.ids ? [a.ids] : []));
  return {
    today,
    series,
    suggestions: suggest(db, opts, today),
    alerts,
    dismissals,
    duplicate_alert_ids: duplicateAlertIds,
  };
}

/** Group key of entries that would be one bill: property, category, vendor and subcategory. */
const groupKey = (r: Row) => `${r.propertyId}:${r.categoryId}:${norm(r.vendor)}:${norm(r.subcategory)}`;

/** Unlinked entries that follow a steady schedule. */
function suggest(db: DB, opts: RecurringOptions, today: string): Suggestion[] {
  const since = `${idxMonth(monthIdx(today) - HISTORY_MONTHS)}-01`;
  const rows = loadRows(
    db,
    and(isNull(t.recurringId), gte(t.date, since), propertyScope(db, t.propertyId, opts.propertyId)),
  );
  const groups = new Map<string, Row[]>();
  for (const r of rows) groups.set(groupKey(r), [...(groups.get(groupKey(r)) ?? []), r]);
  const out: Suggestion[] = [];
  for (const g of groups.values()) {
    const p = detectCadence(g, today);
    if (!p) continue;
    const d = describe(g, p, today, new Set());
    if (d.status === "stopped") continue; // ended a while ago: not worth asking about
    out.push({ ...d.core, transaction_ids: g.map((r) => r.id) });
  }
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

/** For one month: each recurring bill expected (or paid) that month, and whether it was found. */
export function monthChecklist(db: DB, ym: string, opts: RecurringOptions = {}) {
  const { series, alerts, today } = recurring(db, opts);
  // Entries of the month in no bill: one of the same property, category and subcategory as an unpaid bill is offered
  // as "is this it?" (it didn't join on its own: another vendor, or two bills it could belong to).
  const loose = loadRows(
    db,
    and(
      isNull(t.recurringId),
      gte(t.date, `${ym}-01`),
      lte(t.date, `${ym}-31`),
      propertyScope(db, t.propertyId, opts.propertyId),
    ),
  );
  const candidatesFor = (s: Series) =>
    loose
      .filter(
        (r) =>
          r.propertyId === s.property_id &&
          r.categoryId === s.category_id &&
          norm(r.subcategory) === norm(s.subcategory),
      )
      .map((r) => ({ id: r.id, date: r.date, amount: r.amountCents / 100, vendor: r.vendor }));
  const items = series
    .filter((s) => s.tracked)
    .map((s) => {
      const h = s.history.find((x) => x.month === ym);
      const expected = s.expected_months.includes(ym) || (s.next_due.slice(0, 7) === ym && s.status !== "stopped");
      if (!h && !expected) return null;
      let state: "paid" | "missing" | "upcoming" | "skipped" = "paid";
      if (!h) {
        if (s.missing_months.includes(ym)) state = "missing";
        else if (s.expected_months.includes(ym) && s.next_due.slice(0, 7) !== ym && ym < today.slice(0, 7))
          state = "skipped";
        else state = "upcoming";
      }
      return {
        series_id: s.id,
        label: s.label,
        category_id: s.category_id,
        category: s.category,
        vendor: s.vendor,
        subcategory: s.subcategory,
        kind: s.kind,
        cadence_label: s.cadence_label,
        typical_amount: s.typical_amount,
        fixed_amount: s.fixed_amount,
        allocation: s.allocation,
        property_id: s.property_id,
        expected_date: dateIn(monthIdx(ym), s.expected_day),
        state,
        amount: h?.amount ?? null,
        ids: h?.ids ?? [],
        /** unlinked entries of the month that may be this payment (only while it's unpaid) */
        candidates: h || state === "skipped" ? [] : candidatesFor(s),
      };
    })
    .filter((x) => x !== null)
    .sort((a, b) => a.expected_date.localeCompare(b.expected_date) || a.label.localeCompare(b.label));
  return { month: ym, items, alerts: alerts.filter((a) => a.month === ym) };
}

// ---------- linking entries ----------

/** The entry's own details, for matching it against the bills in its portfolio. */
interface Linkable {
  id: number;
  date: string;
  portfolioId: number;
  propertyId: number;
  categoryId: number;
  subcategory: string;
  vendor: string;
}

/**
 * The series a new entry belongs to, or null. Candidates are the series whose entries share the entry's property,
 * category and subcategory (names ignoring case). One whose entries include the entry's vendor wins; failing that,
 * one whose entries include a nameless payment (the vendor was filled in later); a blank vendor fits any. If that
 * leaves more than one, the entry isn't guessed.
 */
function matchSeries(db: DB, e: Linkable): number | null {
  const sub = norm(e.subcategory);
  const rows = db
    .select({ sid: t.recurringId, vendor: t.vendor, date: t.date })
    .from(t)
    .where(
      and(
        eq(t.portfolioId, e.portfolioId),
        eq(t.propertyId, e.propertyId),
        eq(t.categoryId, e.categoryId),
        isNotNull(t.recurringId),
        isNull(t.deletedAt),
        sql`lower(trim(${t.subcategory})) = ${sub}`,
      ),
    )
    .all();
  const vendors = new Map<number, Set<string>>();
  const paid = new Map<number, Set<string>>(); // months a series already has a payment in
  for (const r of rows) {
    if (!vendors.has(r.sid!)) vendors.set(r.sid!, new Set());
    vendors.get(r.sid!)!.add(norm(r.vendor));
    if (!paid.has(r.sid!)) paid.set(r.sid!, new Set());
    paid.get(r.sid!)!.add(r.date.slice(0, 7));
  }
  const v = norm(e.vendor);
  const exact = [...vendors].filter(([, seen]) => seen.has(v)).map(([id]) => id);
  if (exact.length) return exact.length === 1 ? exact[0]! : null;
  // Without the same vendor it's a guess, so not into a month the bill already has a payment in (a one-off would
  // otherwise hide a missing payment).
  const fits = [...vendors]
    .filter(([id, seen]) => (v === "" || seen.has("")) && !paid.get(id)!.has(e.date.slice(0, 7)))
    .map(([id]) => id);
  return fits.length === 1 ? fits[0]! : null;
}

/** Put an unlinked entry into the series it belongs to, if there is exactly one. Payout-fee rows never join. */
export function autoLinkEntry(db: DB, id: number): number | null {
  const e = db
    .select({
      id: t.id,
      date: t.date,
      portfolioId: t.portfolioId,
      propertyId: t.propertyId,
      categoryId: t.categoryId,
      subcategory: t.subcategory,
      vendor: t.vendor,
      source: t.source,
      recurringId: t.recurringId,
      deletedAt: t.deletedAt,
    })
    .from(t)
    .where(ownedId(db, t, id))
    .get();
  if (!e || e.recurringId != null || e.deletedAt != null || isFeeSource(e.source)) return null;
  const sid = matchSeries(db, e);
  if (sid != null)
    db.update(t)
      .set({ recurringId: sid })
      .where(ownedId(db, t, id))
      .run();
  return sid;
}

/** An entry can only belong to a bill of its own property in its own portfolio. */
export function assertSeriesFits(db: DB, seriesId: number, propertyId: number) {
  const s = loadSeriesRow(db, seriesId);
  if (s.propertyId !== propertyId) throw badRequest("That recurring transaction belongs to another property");
}

// ---------- confirming and editing ----------

const cadenceSchema = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(6), z.literal(12)]);

export const trackInput = z.object({
  transaction_id: z.number().int().describe("Any one of the entries; the ones that go with it come along"),
  cadence: cadenceSchema.optional().describe("Months between payments (1, 2, 3, 4, 6, 12); worked out when omitted"),
  name: z.string().trim().max(100).default(""),
  tracked: z
    .boolean()
    .default(true)
    .describe("false = record that these transactions are not a recurring transaction, so they stop being suggested"),
});

/**
 * Make entries a recurring bill: the entry and every unlinked one of the same property, category, vendor and
 * subcategory become payments of a new series.
 */
export function trackSeries(db: DB, actor: Actor, raw: unknown) {
  requireWrite(actor);
  const d = trackInput.parse(raw);
  const pid = currentPortfolioId(db);
  const [entry] = loadRows(db, ownedId(db, t, d.transaction_id));
  if (!entry) throw notFound(`Transaction ${d.transaction_id}`);
  if (entry.recurringId != null) throw badRequest("That transaction is already part of a recurring transaction");
  const group = loadRows(
    db,
    and(
      isNull(t.recurringId),
      eq(t.portfolioId, pid),
      eq(t.propertyId, entry.propertyId),
      eq(t.categoryId, entry.categoryId),
    ),
  ).filter((r) => groupKey(r) === groupKey(entry));
  const cadence = d.cadence ?? detectCadence(group, localToday()) ?? 1;
  return tx(db, () => {
    const { id } = db
      .insert(recurringSeries)
      .values({
        portfolioId: pid,
        propertyId: entry.propertyId,
        name: d.name,
        cadence,
        tracked: d.tracked,
        createdBy: actor.user.id,
      })
      .returning({ id: recurringSeries.id })
      .get();
    const ids = group.map((r) => r.id);
    db.update(t)
      .set({ recurringId: id })
      .where(ownedIds(db, t, ids))
      .run();
    audit(db, actor, "create", "recurring_series", id, {
      property_id: entry.propertyId,
      name: d.name,
      cadence,
      tracked: d.tracked,
      entry_ids: ids,
    });
    return { id, entries: ids.length };
  });
}

export const seriesPatch = z.object({
  name: z.string().trim().max(100).optional().describe('"" = named after its latest entry'),
  cadence: cadenceSchema.optional(),
  tracked: z.boolean().optional().describe("false = not tracked (stop expecting it)"),
});

export function updateSeries(db: DB, actor: Actor, id: number, raw: unknown) {
  requireWrite(actor);
  const p = seriesPatch.parse(raw);
  const before = loadSeriesRow(db, id);
  if (p.name === undefined && p.cadence === undefined && p.tracked === undefined) return { id };
  return tx(db, () => {
    db.update(recurringSeries)
      .set({ name: p.name, cadence: p.cadence, tracked: p.tracked })
      .where(ownedId(db, recurringSeries, id))
      .run();
    const after = loadSeriesRow(db, id);
    const pick = ({ name, cadence, tracked }: typeof before) => ({ name, cadence, tracked });
    audit(db, actor, "update", "recurring_series", id, diff(pick(before), pick(after)));
    return { id };
  });
}

/** Unlink every payment and delete the bill (and its "fine this month" notes). The entries are untouched. */
export function deleteSeries(db: DB, actor: Actor, id: number) {
  requireWrite(actor);
  const s = loadSeriesRow(db, id);
  return tx(db, () => {
    const ids = db.select({ id: t.id }).from(t).where(eq(t.recurringId, id)).all();
    db.update(t).set({ recurringId: null }).where(eq(t.recurringId, id)).run();
    db.delete(recurringDismissals).where(eq(recurringDismissals.seriesId, id)).run();
    db.delete(recurringSeries)
      .where(ownedId(db, recurringSeries, id))
      .run();
    audit(db, actor, "delete", "recurring_series", id, {
      property_id: s.propertyId,
      name: s.name,
      cadence: s.cadence,
      tracked: s.tracked,
      entry_ids: ids.map((r) => r.id),
    });
    return { ok: true };
  });
}

// ---------- feedback ----------

export const dismissInput = z.object({
  series_id: z.number().int(),
  month: z
    .string()
    .regex(/^\d{4}-\d{2}$/)
    .describe("YYYY-MM: nothing was due that month / it's fine"),
  note: z.string().max(500).default(""),
});

export function dismiss(db: DB, actor: Actor, raw: unknown) {
  requireWrite(actor);
  const d = dismissInput.parse(raw);
  loadSeriesRow(db, d.series_id);
  const existing = db
    .select({ id: recurringDismissals.id })
    .from(recurringDismissals)
    .where(and(eq(recurringDismissals.seriesId, d.series_id), eq(recurringDismissals.month, d.month)))
    .get();
  if (existing) return { id: existing.id };
  const { id } = db
    .insert(recurringDismissals)
    .values({
      portfolioId: currentPortfolioId(db),
      seriesId: d.series_id,
      month: d.month,
      note: d.note,
      createdBy: actor.user.id,
    })
    .returning({ id: recurringDismissals.id })
    .get();
  audit(db, actor, "create", "recurring_dismissal", id, d);
  return { id };
}

export function undismiss(db: DB, actor: Actor, id: number) {
  requireWrite(actor);
  const row = db
    .select()
    .from(recurringDismissals)
    .where(ownedId(db, recurringDismissals, id))
    .get();
  if (!row) throw notFound("Dismissal");
  db.delete(recurringDismissals)
    .where(ownedId(db, recurringDismissals, id))
    .run();
  audit(db, actor, "delete", "recurring_dismissal", id, { series_id: row.seriesId, month: row.month || null });
  return { ok: true };
}

export function assertMonth(ym: string | undefined) {
  if (!ym || !/^\d{4}-(0[1-9]|1[0-2])$/.test(ym)) throw badRequest("Use month=YYYY-MM");
  return ym;
}

// ---------- one-time conversion ----------

/**
 * Turn each portfolio's recurring bills, as the old history-based detection found them, into stored series (once per
 * portfolio: `portfolios.recurring_backfilled`). Runs after migrating, so a restored older backup goes through it too.
 * A detected bill becomes a tracked series with its entries linked; "stop tracking" dismissals make it not tracked and
 * "fine this month" ones follow it; then the remaining entries are linked by the same rule as new ones, which is what
 * brings in entries whose vendor was filled in after the bill was learned. Dismissals of bills that weren't detected
 * any more are dropped.
 */
export function backfillRecurringSeries(db: DB) {
  const pending = db.$client.prepare("SELECT id FROM portfolios WHERE recurring_backfilled = 0 ORDER BY id").all() as {
    id: number;
  }[];
  const today = localToday();
  const since = `${idxMonth(monthIdx(today) - HISTORY_MONTHS)}-01`;
  const summary: { portfolio: number; series: number; linked: number; dismissals: number }[] = [];
  for (const { id: pid } of pending) {
    tx(db, () => {
      const rows = loadRows(db, and(eq(t.portfolioId, pid), isNull(t.recurringId), gte(t.date, since)));
      const groups = new Map<string, Row[]>();
      for (const r of rows) groups.set(groupKey(r), [...(groups.get(groupKey(r)) ?? []), r]);
      const byKey = new Map<string, number>();
      let linked = 0;
      for (const [key, g] of groups) {
        const cadence = detectCadence(g, today);
        if (!cadence) continue;
        const { id } = db
          .insert(recurringSeries)
          .values({ portfolioId: pid, propertyId: g[0]!.propertyId, cadence })
          .returning({ id: recurringSeries.id })
          .get();
        db.update(t)
          .set({ recurringId: id })
          .where(
            inArray(
              t.id,
              g.map((r) => r.id),
            ),
          )
          .run();
        byKey.set(key, id);
        linked += g.length;
      }

      let dismissals = 0;
      for (const d of db
        .select()
        .from(recurringDismissals)
        .where(and(eq(recurringDismissals.portfolioId, pid), isNull(recurringDismissals.seriesId)))
        .all()) {
        const sid = d.seriesKey ? byKey.get(d.seriesKey) : undefined;
        if (sid == null)
          db.delete(recurringDismissals)
            .where(ownedId(db, recurringDismissals, d.id))
            .run();
        else if (d.month === "") {
          db.update(recurringSeries)
            .set({ tracked: false })
            .where(ownedId(db, recurringSeries, sid))
            .run();
          db.delete(recurringDismissals)
            .where(ownedId(db, recurringDismissals, d.id))
            .run();
        } else
          db.update(recurringDismissals)
            .set({ seriesId: sid })
            .where(ownedId(db, recurringDismissals, d.id))
            .run();
        dismissals++;
      }

      // Entries outside the detected groups (older ones, a vendor filled in since) join by the usual rule.
      if (byKey.size) {
        const homes = new Set(
          loadRows(db, and(eq(t.portfolioId, pid), isNotNull(t.recurringId))).map(
            (r) => `${r.propertyId}:${r.categoryId}`,
          ),
        );
        for (const r of loadRows(db, and(eq(t.portfolioId, pid), isNull(t.recurringId))))
          if (homes.has(`${r.propertyId}:${r.categoryId}`) && autoLinkEntry(db, r.id) != null) linked++;
      }
      db.$client.prepare("UPDATE portfolios SET recurring_backfilled = 1 WHERE id = ?").run(pid);
      const result = { series: byKey.size, linked, dismissals };
      inPortfolio(pid, () => audit(db, null, "backfill", "recurring_series", null, result));
      summary.push({ portfolio: pid, ...result });
    });
  }
  return summary;
}

/** `recurring()`, leaving out each bill's payment history unless asked for (agents keep answers small). */
export function recurringBills(db: DB, opts: RecurringOptions & { includeHistory: boolean }) {
  const r = recurring(db, opts);
  return opts.includeHistory ? r : { ...r, series: r.series.map(({ history: _h, expected_months: _e, ...s }) => s) };
}

// ======================= undo (reversal.ts) =======================

export const RESTORABLE_SERIES_FIELDS = ["name", "cadence", "tracked"] as const satisfies readonly (keyof z.output<
  typeof seriesPatch
>)[];

export const recurringAudits = {
  "recurring_series:create": ({ entityId: id }) =>
    id
      ? {
          describe: "Stop tracking it as a recurring transaction (its payments stay)",
          run: (db, a) => {
            if (
              db
                .select({ id: recurringSeries.id })
                .from(recurringSeries)
                .where(ownedId(db, recurringSeries, id))
                .get()
            )
              deleteSeries(db, a, id);
          },
        }
      : null,
  "recurring_series:update": ({ entityId: id, changes }) =>
    id
      ? putBack(changes, RESTORABLE_SERIES_FIELDS, "on the recurring transaction", (db, a, patch) =>
          updateSeries(db, a, id, patch),
        )
      : null,
  "recurring_series:delete": null,
  "recurring_series:backfill": null,

  "recurring_dismissal:create": ({ entityId: id }) =>
    id
      ? {
          describe: "Flag it again",
          run: (db, a) => {
            if (
              db
                .select({ id: recurringDismissals.id })
                .from(recurringDismissals)
                .where(ownedId(db, recurringDismissals, id))
                .get()
            )
              undismiss(db, a, id);
          },
        }
      : null,
  // Entries from before recurring bills were stored name the bill by a text key and can't be put back.
  "recurring_dismissal:delete": ({ changes: { series_id, month } }) =>
    typeof series_id === "number" && typeof month === "string"
      ? { describe: "Mark it as fine again", run: (db, a) => dismiss(db, a, { series_id, month }) }
      : null,
} satisfies Audits;
