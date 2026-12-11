/**
 * "Is this already in the books?": which saved entries a new one is compared with, and how. Two kinds of match:
 *
 * - **Possible duplicate** (GLOSSARY.md): same property and signed amount, dated within `POSSIBLE_DUPLICATE_DAYS`
 *   either side, whatever the wording. A suspicion the person decides: the entry form's warning, To do's "Possible
 *   duplicates" and the Manager review. The CSV preview's "possible" rows are the same idea over these candidates,
 *   with the window the person picks.
 * - **Same bank line**: same property, date and signed amount, and references that don't disagree. An import skips it
 *   (agent bulk add with `skip_duplicates`, the CSV preview's "duplicate" rows).
 *
 * Candidates are the same for both: live entries of the portfolio, never a payout fee or add-back row (they aren't on
 * any bank statement). A same external id is a separate, exact check each import makes first.
 */
import { and, eq, gte, inArray, isNull, lte, notInArray, type SQL } from "drizzle-orm";
import type { DB } from "../db.ts";
import { categories, transactions as t } from "../db/schema.ts";
import { owned } from "../ownership.ts";
import { propertyScope } from "../portfolio.ts";
import { POSSIBLE_DUPLICATE_DAYS } from "./duplicate-window.ts";
import { notFeeImport } from "./fee-sources.ts";

/** A bank reference as compared: case, surrounding and repeated spaces don't count. */
export const normReference = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
export const sameReference = (a: string, b: string) => normReference(a) === normReference(b);
/** A missing reference on either side never disagrees. */
export const referencesAgree = (a: string | null | undefined, b: string | null | undefined) =>
  !a?.trim() || !b?.trim() || sameReference(a, b);

export interface Line {
  propertyId: number;
  date: string;
  amountCents: number;
  reference?: string | null;
}

/** Same property, date and signed amount, and references that don't disagree. */
export const isSameBankLine = (a: Line, b: Line) =>
  a.propertyId === b.propertyId &&
  a.date === b.date &&
  a.amountCents === b.amountCents &&
  referencesAgree(a.reference, b.reference);

const dayNumber = (iso: string) => Math.round(Date.parse(iso + "T00:00:00Z") / 86_400_000);
/** Days between two ISO dates, either order. */
export const daysApart = (a: string, b: string) => Math.abs(dayNumber(a) - dayNumber(b));
export const shiftDate = (iso: string, days: number) =>
  new Date((dayNumber(iso) + days) * 86_400_000).toISOString().slice(0, 10);

export interface CandidateQuery {
  /** one property, or every property of the portfolio when left out */
  propertyId?: number;
  /** several properties (an import's rows) */
  propertyIds?: number[];
  from?: string;
  to?: string;
  amountCents?: number;
  /** entries already spoken for */
  excludeIds?: number[];
}

/** The filter every lookup starts from: live entries of this portfolio, payout fee rows left out, then `q`. */
export function candidateWhere(db: DB, q: CandidateQuery = {}): SQL {
  return and(
    isNull(t.deletedAt),
    owned(db, t),
    notFeeImport,
    propertyScope(db, t.propertyId, q.propertyId),
    q.propertyIds ? inArray(t.propertyId, q.propertyIds) : undefined,
    q.from ? gte(t.date, q.from) : undefined,
    q.to ? lte(t.date, q.to) : undefined,
    q.amountCents != null ? eq(t.amountCents, q.amountCents) : undefined,
    q.excludeIds?.length ? notInArray(t.id, q.excludeIds) : undefined,
  )!;
}

/** What the matchers and the CSV preview show of a candidate. */
export const candidateCols = {
  id: t.id,
  property_id: t.propertyId,
  date: t.date,
  amount_cents: t.amountCents,
  category: categories.name,
  vendor: t.vendor,
  reference: t.reference,
  description: t.description,
};

/** The candidate entries themselves. */
export function candidates(db: DB, q: CandidateQuery) {
  return db
    .select(candidateCols)
    .from(t)
    .innerJoin(categories, eq(categories.id, t.categoryId))
    .where(candidateWhere(db, q))
    .all();
}

/** Saved entries that are the same bank line as `line`. */
export function sameBankLines(db: DB, line: Line): number[] {
  return db
    .select({ id: t.id, reference: t.reference })
    .from(t)
    .where(
      candidateWhere(db, {
        propertyId: line.propertyId,
        from: line.date,
        to: line.date,
        amountCents: line.amountCents,
      }),
    )
    .all()
    .filter((c) => referencesAgree(c.reference, line.reference))
    .map((c) => c.id);
}

/**
 * Possible duplicates of an entry about to be added: same property and signed amount within the window, nearest date
 * first. `excludeIds` are entries already spoken for (the Manager review's matches). A zero amount has none.
 */
export function possibleDuplicates(
  db: DB,
  q: { propertyId: number; date: string; amountCents: number; excludeIds?: number[] },
): number[] {
  if (!q.amountCents) return [];
  const rows = db
    .select({ id: t.id, date: t.date })
    .from(t)
    .where(
      candidateWhere(db, {
        propertyId: q.propertyId,
        from: shiftDate(q.date, -POSSIBLE_DUPLICATE_DAYS),
        to: shiftDate(q.date, POSSIBLE_DUPLICATE_DAYS),
        amountCents: q.amountCents,
        excludeIds: q.excludeIds,
      }),
    )
    .all();
  return rows.sort((a, b) => daysApart(a.date, q.date) - daysApart(b.date, q.date) || a.id - b.id).map((r) => r.id);
}
