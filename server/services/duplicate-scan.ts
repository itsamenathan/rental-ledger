/**
 * Possible duplicates among entries already saved (To do → "Possible duplicates"). The same rule as the entry form's
 * warning (`possibleDuplicates` in ledger.ts): live entries of one property with exactly the same signed amount within
 * `POSSIBLE_DUPLICATE_DAYS` of each other, payout fee rows left out, whatever the vendor or category. Entries that chain
 * (day 1, 4 and 7) are one group, and each group is one To do row.
 *
 * Reads only: nothing is flagged for review. "Not a duplicate" (`dismissPossibleDuplicates`) stores the pairs inside
 * the group in `possible_duplicate_dismissals`, so an edit that makes the entries match again later, or a new entry
 * that joins them, still shows up, while the same entries don't come back. A group a recurring bill's own duplicate
 * alert already reports is left to that alert (`recurring().duplicate_alert_ids`, dismissed alerts included).
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { tx, type DB } from "../db.ts";
import { possibleDuplicateDismissals, transactions as t } from "../db/schema.ts";
import { audit, badRequest, notFound, requireWrite, type Actor } from "../context.ts";
import { currentPortfolioId, propertyScope } from "../portfolio.ts";
import { POSSIBLE_DUPLICATE_DAYS } from "./duplicate-window.ts";
import { notFeeImport } from "./fee-sources.ts";
import { listTransactions, txInPortfolio } from "./ledger.ts";
import { recurring } from "./recurring.ts";
import type { Audits } from "./reversal.ts";

export interface DuplicateGroup {
  /** the entries, oldest first */
  ids: number[];
  property_id: number;
  /** signed dollars: expenses negative */
  amount: number;
  first_date: string;
  last_date: string;
}

const dayNumber = (iso: string) => Math.round(Date.parse(iso + "T00:00:00Z") / 86_400_000);

interface Row {
  id: number;
  propertyId: number;
  date: string;
  amountCents: number;
}

/** Entry pairs (lower id first) that match the rule, among rows already known to share a property and amount. */
function matchingPairs(rows: Row[]): [number, number][] {
  const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  const pairs: [number, number][] = [];
  for (let i = 0; i < sorted.length; i++)
    for (let j = i + 1; j < sorted.length; j++) {
      if (dayNumber(sorted[j]!.date) - dayNumber(sorted[i]!.date) > POSSIBLE_DUPLICATE_DAYS) break;
      pairs.push([Math.min(sorted[i]!.id, sorted[j]!.id), Math.max(sorted[i]!.id, sorted[j]!.id)]);
    }
  return pairs;
}

const pairKey = (a: number, b: number) => `${a}:${b}`;

/**
 * Every group of possible duplicates in the portfolio (or one property), newest first. `coveredBy` is the entry ids
 * of each recurring-bill duplicate alert; it's looked up when not given.
 */
export function possibleDuplicateGroups(
  db: DB,
  opts: { propertyId?: number; today?: string; coveredBy?: number[][] } = {},
): DuplicateGroup[] {
  const rows: Row[] = db
    .select({ id: t.id, propertyId: t.propertyId, date: t.date, amountCents: t.amountCents })
    .from(t)
    .where(and(isNull(t.deletedAt), txInPortfolio(db), propertyScope(db, t.propertyId, opts.propertyId), notFeeImport))
    .all()
    .filter((r) => r.amountCents !== 0);

  const byKey = new Map<string, Row[]>();
  for (const r of rows) {
    const k = `${r.propertyId}:${r.amountCents}`;
    byKey.set(k, [...(byKey.get(k) ?? []), r]);
  }

  const dismissed = new Set(
    db
      .select({ low: possibleDuplicateDismissals.lowId, high: possibleDuplicateDismissals.highId })
      .from(possibleDuplicateDismissals)
      .where(eq(possibleDuplicateDismissals.portfolioId, currentPortfolioId(db)))
      .all()
      .map((d) => pairKey(d.low, d.high)),
  );
  const covered = (opts.coveredBy ?? recurring(db, opts).duplicate_alert_ids).map((ids) => new Set(ids));

  const groups: DuplicateGroup[] = [];
  for (const same of byKey.values()) {
    if (same.length < 2) continue;
    // connected components over the pairs nobody dismissed
    const parent = new Map<number, number>();
    const find = (x: number): number => {
      let r = x;
      while (parent.get(r) !== r) r = parent.get(r)!;
      parent.set(x, r);
      return r;
    };
    for (const [a, b] of matchingPairs(same)) {
      if (dismissed.has(pairKey(a, b))) continue;
      for (const x of [a, b]) if (!parent.has(x)) parent.set(x, x);
      parent.set(find(a), find(b));
    }
    const members = new Map<number, Row[]>();
    for (const r of same) {
      if (!parent.has(r.id)) continue;
      const root = find(r.id);
      members.set(root, [...(members.get(root) ?? []), r]);
    }
    for (const g of members.values()) {
      const ids = g.map((r) => r.id);
      if (covered.some((c) => ids.every((id) => c.has(id)))) continue;
      const ordered = g.sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
      groups.push({
        ids: ordered.map((r) => r.id),
        property_id: ordered[0]!.propertyId,
        amount: ordered[0]!.amountCents / 100,
        first_date: ordered[0]!.date,
        last_date: ordered[ordered.length - 1]!.date,
      });
    }
  }
  return groups.sort((a, b) => b.last_date.localeCompare(a.last_date) || b.ids[0]! - a.ids[0]!);
}

/** The request's own parameters; the property comes from the route's scope (`property_id` may be "all"). */
export const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(20).describe("Most groups to return, newest first"),
});

/** The groups with their entries as the transaction list returns them (`total` counts every group). */
export function listPossibleDuplicates(db: DB, opts: { propertyId?: number; limit?: number; coveredBy?: number[][] }) {
  const all = possibleDuplicateGroups(db, opts);
  return { total: all.length, groups: withEntries(db, all.slice(0, opts.limit ?? 20)) };
}

/** Each group with its entries as the transaction list returns them. */
export function withEntries(db: DB, groups: DuplicateGroup[]) {
  const ids = groups.flatMap((g) => g.ids);
  // the list's `ids` filter takes at most 500 at a time
  const rows = new Map<number, ReturnType<typeof listTransactions>["items"][number]>();
  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    for (const item of listTransactions(db, { ids: chunk, limit: chunk.length }).items) rows.set(item.id, item);
  }
  return groups.map((g) => ({ ...g, entries: g.ids.flatMap((id) => (rows.has(id) ? [rows.get(id)!] : [])) }));
}

export const dismissInput = z.object({
  ids: z
    .array(z.number().int().positive())
    .min(2)
    .max(5000)
    .describe("The entry ids of one group, as list_possible_duplicates returns them"),
});

/** The pairs of these entries that match the rule (they must all be live entries of this portfolio and property). */
function pairsAmong(db: DB, ids: number[]) {
  const rows = db
    .select({ id: t.id, propertyId: t.propertyId, date: t.date, amountCents: t.amountCents })
    .from(t)
    .where(and(inArray(t.id, ids), isNull(t.deletedAt), txInPortfolio(db)))
    .all();
  if (rows.length !== new Set(ids).size) throw notFound("Entry");
  const byKey = new Map<string, Row[]>();
  for (const r of rows)
    byKey.set(`${r.propertyId}:${r.amountCents}`, [...(byKey.get(`${r.propertyId}:${r.amountCents}`) ?? []), r]);
  return [...byKey.values()].flatMap(matchingPairs);
}

/**
 * "Not a duplicate": remember every matching pair among a group's entries. Changes no entry. Returns how many pairs
 * were stored; saying it again is harmless.
 */
export function dismissPossibleDuplicates(db: DB, actor: Actor, raw: unknown) {
  requireWrite(actor);
  const { ids } = dismissInput.parse(raw);
  return tx(db, () => {
    const pairs = pairsAmong(db, ids);
    if (!pairs.length) throw badRequest("None of these entries match each other, so there's nothing to dismiss.");
    const portfolioId = currentPortfolioId(db);
    const stored: [number, number][] = [];
    for (const [low, high] of pairs) {
      const { changes } = db
        .insert(possibleDuplicateDismissals)
        .values({ portfolioId, lowId: low, highId: high, createdBy: actor.user.id })
        .onConflictDoNothing()
        .run();
      if (changes) stored.push([low, high]);
    }
    if (stored.length) audit(db, actor, "create", "possible_duplicate_dismissal", null, { ids, pairs: stored });
    return { dismissed: stored.length };
  });
}

/** Undo of "Not a duplicate": forget every stored pair among these entries, so the group shows again. */
export function restorePossibleDuplicates(db: DB, actor: Actor, raw: unknown) {
  requireWrite(actor);
  const { ids } = dismissInput.parse(raw);
  return tx(db, () => {
    const removed = db
      .delete(possibleDuplicateDismissals)
      .where(
        and(
          eq(possibleDuplicateDismissals.portfolioId, currentPortfolioId(db)),
          inArray(possibleDuplicateDismissals.lowId, ids),
          inArray(possibleDuplicateDismissals.highId, ids),
        ),
      )
      .run().changes;
    if (removed) audit(db, actor, "delete", "possible_duplicate_dismissal", null, { ids, removed });
    return { restored: removed };
  });
}

// ======================= undo (reversal.ts) =======================

export const duplicateScanAudits = {
  "possible_duplicate_dismissal:create": ({ changes: { ids } }) =>
    Array.isArray(ids)
      ? { describe: "Show it as a possible duplicate again", run: (db, a) => restorePossibleDuplicates(db, a, { ids }) }
      : null,
  "possible_duplicate_dismissal:delete": ({ changes: { ids } }) =>
    Array.isArray(ids)
      ? { describe: "Mark it as not a duplicate again", run: (db, a) => dismissPossibleDuplicates(db, a, { ids }) }
      : null,
} satisfies Audits;
