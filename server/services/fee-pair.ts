/**
 * A payout's fee pair: the fee (an expense) and its add-back (the same amount as income), made by the Stripe and
 * Airbnb imports (`payout-fees.ts`) and linked to the deposit the payout came in as (`linked_to`). The deposit and its
 * pair move together; this module is the one place that knows how:
 *
 * - the rows of a new pair and their external ids (`<source>:<payout>:fee` / `:gross`),
 * - which rows a delete or restore of any of the three takes along,
 * - what an edit of one of them changes on the others.
 *
 * The Entry code (`ledger.ts`) asks it and does the writing and auditing; nobody else tracks partner ids.
 * Behaviour: docs/features/payout-fees.md.
 */
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import type { DB } from "../db.ts";
import { categories, transactions as t } from "../db/schema.ts";
import { badRequest } from "../context.ts";
import { currentPortfolioId } from "../portfolio.ts";
import { FEE_SOURCES, isFeeSource, type FeeSource } from "./fee-sources.ts";

type Half = "fee" | "gross";

const inPortfolio = (db: DB) => eq(t.portfolioId, currentPortfolioId(db));
const liveOrDeleted = (deleted: boolean) => (deleted ? isNotNull(t.deletedAt) : isNull(t.deletedAt));

/** A payout's two external ids. */
export const pairExternalIds = (source: FeeSource, payoutId: string): Record<Half, string> => ({
  fee: `${source}:${payoutId}:fee`,
  gross: `${source}:${payoutId}:gross`,
});

/** The other half's external id, or undefined for one that isn't a fee pair's. */
export function otherHalfId(externalId: string): string | undefined {
  const m = /^(.*):(fee|gross)$/.exec(externalId);
  return m ? `${m[1]}:${m[2] === "fee" ? "gross" : "fee"}` : undefined;
}

export interface PairPayout {
  source: FeeSource;
  payoutId: string;
  propertyId: number;
  /** what the payout's fees came to, positive */
  fees: number;
  /** the fee's expense category */
  feeCategoryId: number;
  deposit: { id: number; date: string; category: string };
  /** added to both descriptions, e.g. " (after a refund)" */
  note?: string;
}

/**
 * A payout's two new rows, for `bulkCreate` with `{ source }`: on the deposit's date and property, the add-back in the
 * deposit's category. Link them to the deposit with `linkToDeposits` once they exist.
 */
export function pairRows(p: PairPayout) {
  const name = FEE_SOURCES[p.source];
  const ids = pairExternalIds(p.source, p.payoutId);
  const base = { property_id: p.propertyId, date: p.deposit.date, reference: p.payoutId };
  const note = p.note ?? "";
  return [
    {
      ...base,
      amount: -p.fees,
      category_id: p.feeCategoryId,
      subcategory: name,
      // Short on purpose: both are linked to the deposit (linked_to), which the lists show.
      description: `${name} fee${note}`,
      external_id: ids.fee,
    },
    {
      ...base,
      amount: p.fees,
      category: p.deposit.category,
      subcategory: `${name} fees`,
      description: `${name} fee added back${note}`,
      external_id: ids.gross,
    },
  ];
}

/** Link created pair rows to their deposit: `[row id, deposit id]`. */
export function linkToDeposits(db: DB, links: [number, number][]) {
  for (const [id, depositId] of links)
    db.update(t)
      .set({ linkedTo: depositId })
      .where(and(eq(t.id, id), inPortfolio(db)))
      .run();
}

/**
 * External ids stay unique on deleted rows too. Importing a payout again whose earlier rows were deleted frees their ids,
 * which also marks those rows as replaced: restoring one would count the fee twice.
 */
export function releaseDeletedRows(db: DB, ids: number[]) {
  if (ids.length)
    db.update(t)
      .set({ externalId: null })
      .where(and(inArray(t.id, ids), isNotNull(t.deletedAt), inPortfolio(db)))
      .run();
}

/** The other half of a pair, live or deleted. */
function partnerOf(db: DB, id: number, deleted: boolean) {
  const row = db
    .select({ source: t.source, ext: t.externalId })
    .from(t)
    .where(and(eq(t.id, id), inPortfolio(db)))
    .get();
  const other = row?.ext && isFeeSource(row.source) ? otherHalfId(row.ext) : undefined;
  if (!other) return undefined;
  return db
    .select({ id: t.id })
    .from(t)
    .where(and(eq(t.externalId, other), liveOrDeleted(deleted), inPortfolio(db)))
    .get()?.id;
}

/** A deposit's pair rows, live or deleted. */
function pairRowsOf(db: DB, depositId: number, deleted: boolean) {
  return db
    .select({ id: t.id, source: t.source, ext: t.externalId, deletedAt: t.deletedAt })
    .from(t)
    .where(and(eq(t.linkedTo, depositId), liveOrDeleted(deleted), inPortfolio(db)))
    .all()
    .filter((r) => isFeeSource(r.source));
}

export interface Along {
  /** the other half, when `id` is a fee or an add-back */
  partner?: number;
  /** the pair rows, when `id` is a deposit */
  linked: number[];
  /** `id` first, then everything that goes with it */
  ids: number[];
}

/**
 * What deleting entry `id` takes along: a fee its add-back (and the other way round), a deposit its pair rows, so a
 * payout never counts only some of them. Delete them all with one deleted_at: restoring the deposit finds them by it.
 */
export function deletedWith(db: DB, id: number): Along {
  const partner = partnerOf(db, id, false);
  const linked = pairRowsOf(db, id, false).map((r) => r.id);
  return { partner, linked, ids: [id, ...(partner ? [partner] : []), ...linked] };
}

/**
 * What restoring deleted entry `id` (deleted at `deletedAt`) brings back: the other half, and a deposit's pair rows
 * deleted along with it, unless a new import replaced them. A replaced row itself can't come back.
 */
export function restoredWith(
  db: DB,
  id: number,
  row: { source: string | null; externalId: string | null; deletedAt: string },
) {
  if (isFeeSource(row.source) && !row.externalId)
    throw badRequest(
      "This fee entry was replaced when its payout was imported again, so restoring it would count the fee twice.",
    );
  const partner = partnerOf(db, id, true);
  const linked = pairRowsOf(db, id, true)
    .filter((r) => r.deletedAt === row.deletedAt && r.ext)
    .map((r) => r.id);
  return { partner, linked, ids: [id, ...(partner ? [partner] : []), ...linked] };
}

/** A change an edit carries over to another row of the pair. */
export interface Follow {
  id: number;
  set: { propertyId: number; date: string; amountCents?: number };
}

/**
 * After entry `id` was edited to `row`: the pair still sits on its deposit's date and property and cancels out. A
 * deposit moved to another date or property takes its pair along; changing one half changes the other to match (the
 * add-back is always the fee, positive). Returns only rows that differ; refuses a change that flips a half's sign.
 */
export function followEdit(db: DB, id: number, row: { property_id: number; date: string; amount: number }): Follow[] {
  const want = new Map<number, Follow["set"]>();
  for (const r of pairRowsOf(db, id, false)) want.set(r.id, { propertyId: row.property_id, date: row.date });
  const partner = partnerOf(db, id, false);
  if (partner != null)
    want.set(partner, { propertyId: row.property_id, date: row.date, amountCents: -Math.round(row.amount * 100) });
  if (!want.size) return [];
  const current = db
    .select({ id: t.id, propertyId: t.propertyId, date: t.date, amountCents: t.amountCents, kind: categories.kind })
    .from(t)
    .innerJoin(categories, eq(categories.id, t.categoryId))
    .where(and(inArray(t.id, [...want.keys()]), inPortfolio(db)))
    .all();
  const out: Follow[] = [];
  // in the order wanted (pair rows, then the other half), which is the order their audit entries are written
  for (const [rowId, set] of want) {
    const c = current.find((x) => x.id === rowId);
    if (!c) continue;
    if (
      c.propertyId === set.propertyId &&
      c.date === set.date &&
      (set.amountCents == null || c.amountCents === set.amountCents)
    )
      continue;
    // The fee stays an expense and the add-back income (not even refund=true turns them around): otherwise the pair
    // would still cancel out but both would be on the wrong side of the books.
    if (
      set.amountCents != null &&
      set.amountCents !== 0 &&
      Math.sign(set.amountCents) !== (c.kind === "income" ? 1 : -1)
    )
      throw badRequest(
        "A payout fee is negative and its add-back positive, the same amount. Change the amount, not its sign; delete both if the fee shouldn't be there.",
      );
    out.push({ id: c.id, set });
  }
  return out;
}
