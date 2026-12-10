/**
 * Payout fees, shared by the Stripe (`stripe-import.ts`) and Airbnb (`airbnb-import.ts`) exports.
 *
 * Both pay out what the guest paid minus their fees, so the deposits in the ledger (Rental Income, from the bank) are
 * net. For the preparer the fees are an expense and the income is the gross. The deposit rows are never changed:
 * manager reconciliation, the bank-CSV duplicate check and the state tax figures all match deposits by their exact
 * amount. Instead each payout that matches a deposit gets two rows on the deposit's date:
 *  - the fees as an expense (default category "Commissions", subcategory = the provider's name), and
 *  - the same amount back as income in the deposit's category ("<provider> fees"),
 * so deposit + add-back = the gross, and the net is unchanged. Both carry `source` = the provider (`FEE_SOURCES`),
 * `linked_to` = the deposit and an external id per payout (`<source>:<payout>:fee` / `:gross`), so importing the same
 * file again adds nothing, and the amount matchers (manager statements, bank CSV, recurring bills) leave them out
 * (`notFeeImport`). The first import into a fee subcategory with no receipt rule of its own sets it to never ask
 * (the export is the record; dozens of fee rows would otherwise each "need a receipt"); it can be changed in
 * Categories afterwards.
 *
 * A payout matches an unclaimed income row (no fee rows linked to it yet) of the property with exactly its net amount,
 * closest to the payout's date (on or after it first; hand-entered dates can be weeks off, hence the wide window and a
 * note). With none, one smaller by refunds can match (`PayoutRefund`), dated only just after the payout; deposit +
 * add-back is then the gross less the refunds.
 */
import { and, eq, gte, inArray, isNotNull, isNull, lt, lte, sql } from "drizzle-orm";
import { z } from "zod";
import type { DB } from "../db.ts";
import { tx } from "../db.ts";
import { auditLog, categories, subcategories, transactions as t } from "../db/schema.ts";
import { currentPortfolioId } from "../portfolio.ts";
import { audit, badRequest, cents, requireWrite, type Actor } from "../context.ts";
import { resolveCategory, setSubcategoryReceiptRule } from "./categories.ts";
import * as ledger from "./ledger.ts";
import { FEE_SOURCES, notFeeImport, type FeeSource } from "./fee-sources.ts";
import type { Audits } from "./reversal.ts";
import { withSpan } from "../telemetry.ts";

export const DEFAULT_FEE_CATEGORY = "Commissions";
/** Ends the fee rows' description when refunds came out of their payout; src/month-view.ts reads it. */
const REFUNDED_MARK = " (after a refund)";
/** How far a deposit may be dated from its payout (hand-entered dates can be weeks off). */
const WINDOW_DAYS = 35;

export interface FeeProvider {
  source: FeeSource;
  /** Words for the deposit's date when it's unusually far from the payout's (`gap` days, negative = before). */
  dateNote(gap: number): string;
}

export type PayoutStatus = "ready" | "imported" | "unmatched" | "pending" | "refunded";

/** Money given back to a guest (Stripe). It comes out of a payout made around then, or out of the bank account. */
export interface PayoutRefund {
  amount: number;
  /** The day it was refunded; null when the export doesn't say (then it can only be its own charge's payout) */
  date: string | null;
  /** The day of the refunded charge */
  charged: string;
  /** The payout of the refunded charge */
  payout_id: string | null;
  guest: string;
}

export interface FeePayout {
  /** The provider's payout id (Stripe po_…, Airbnb's reference code); null for charges not paid out yet */
  payout_id: string | null;
  status: PayoutStatus;
  /** The day the payout was made (Stripe: its last charge); the deposit follows a few days later */
  date: string;
  /** Before fees: what guests paid (Stripe) or the gross earnings (Airbnb) */
  gross: number;
  fees: number;
  net: number;
  guests: string[];
  deposit: { id: number; date: string; amount: number; category: string } | null;
  /** The fee and add-back entries when already imported */
  imported_ids: number[];
  /** Only deposits dated on or after this day may match (Airbnb: a payout still on its way) */
  min_deposit_date?: string;
  /** Refunds taken out of this payout: its deposit is that much smaller than `net` */
  refunded?: number;
  /** Deleted entries from an earlier import of this payout (their external ids are freed when it's added again) */
  deleted_ids?: number[];
  notes: string[];
}

export const feePreviewInput = z.object({
  text: z.string().min(1).max(5_000_000).describe("The export (CSV text)"),
  property: z.union([z.number().int(), z.string()]).optional().describe("Property id or name"),
});

export const feeCommitInput = feePreviewInput.extend({
  payouts: z.array(z.string().min(1)).min(1).max(5000).describe("Payout ids to add fee entries for"),
  category: z
    .union([z.number().int(), z.string()])
    .default(DEFAULT_FEE_CATEGORY)
    .describe("Expense category for the fees (default Commissions)"),
});

const dayNumber = (d: string) => Date.parse(`${d}T00:00:00Z`) / 86_400_000;
const shift = (d: string, n: number) => new Date((dayNumber(d) + n) * 86_400_000).toISOString().slice(0, 10);
export const r2 = (n: number) => Math.round(n * 100) / 100;
export const usd = (n: number) =>
  `$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

const externalIds = (source: FeeSource, payoutId: string) => ({
  fee: `${source}:${payoutId}:fee`,
  gross: `${source}:${payoutId}:gross`,
});

/** How long before a payout's date (its last charge) a refund taken out of it can have been made, and how long after. */
const REFUND_BEFORE_DAYS = 35;
const REFUND_AFTER_DAYS = 7;
/** A smaller deposit is a guess, so it has to be dated this soon after the payout. */
const REDUCED_DEPOSIT_DAYS = 14;

const totalOf = (refunds: PayoutRefund[]) => r2(refunds.reduce((a, r) => a + r.amount, 0));

const canComeOutOf = (r: PayoutRefund, p: FeePayout) => {
  if (!r.date) return r.payout_id === p.payout_id;
  const gap = dayNumber(r.date) - dayNumber(p.date);
  return gap >= -REFUND_BEFORE_DAYS && gap <= REFUND_AFTER_DAYS;
};

/**
 * The refunds that add up to exactly `short` cents, out of those that could have come out of `p`: its own charges'
 * first, then as few as possible. Null when none do.
 */
function refundsAddingUpTo(refunds: PayoutRefund[], p: FeePayout, short: number): PayoutRefund[] | null {
  const own = (r: PayoutRefund) => r.payout_id === p.payout_id;
  // Capped: every combination is tried, and a few weeks hold only a handful of refunds.
  const eligible = refunds
    .filter((r) => canComeOutOf(r, p) && cents(r.amount) <= short)
    .sort((a, b) => Number(own(b)) - Number(own(a)))
    .slice(0, 12);
  let best: { set: PayoutRefund[]; rank: number } | null = null;
  for (let mask = 1; mask < 1 << eligible.length; mask++) {
    const set = eligible.filter((_, i) => mask & (1 << i));
    if (set.reduce((a, r) => a + cents(r.amount), 0) !== short) continue;
    // Another charge's refund weighs more than any number of its own.
    const rank = set.filter((r) => !own(r)).length * 100 + set.length;
    if (!best || rank < best.rank) best = { set, rank };
  }
  return best?.set ?? null;
}

/** Marks `p`'s deposit as smaller by these refunds. */
function takeRefunds(p: FeePayout, taken: PayoutRefund[]) {
  p.refunded = totalOf(taken);
  const guests = [...new Set(taken.map((r) => r.guest).filter(Boolean))].join(", ");
  p.notes.push(
    `${usd(p.refunded)} refund${taken.length > 1 ? "s" : ""}${guests ? ` (${guests})` : ""} came out of this deposit: don't enter it again.`,
  );
}

/**
 * Refunds the payouts and the ledger don't account for, ones the ledger seems to count twice, and ones with an entry
 * though the money never reached the bank (their whole payout was given back first).
 */
export interface RefundCheck {
  open: PayoutRefund[];
  doubled: { refunds: PayoutRefund[]; entry: { date: string; amount: number } }[];
  neverPaid: RefundCheck["doubled"];
}

/**
 * Negative income entries are refunds that went out on their own (or were typed in by hand). One accounts for a refund
 * of the same amount, or for all of one day's refunds together. A refund already taken out of a deposit that has such
 * an entry too is counted twice.
 */
function checkRefundEntries(
  db: DB,
  propertyId: number,
  refunds: PayoutRefund[],
  taken: Set<PayoutRefund>,
  returned: Set<PayoutRefund>,
): RefundCheck {
  const entries = refunds.length
    ? db
        .select({ id: t.id, date: t.date, amountCents: t.amountCents })
        .from(t)
        .innerJoin(categories, eq(categories.id, t.categoryId))
        .where(
          and(
            isNull(t.deletedAt),
            eq(t.portfolioId, currentPortfolioId(db)),
            eq(t.propertyId, propertyId),
            eq(categories.kind, "income"),
            lt(t.amountCents, 0),
            notFeeImport,
          ),
        )
        .all()
    : [];
  const used = new Set<number>();
  // The bank's date or one typed in by hand: a little before the refund, or up to the window after it. Without a
  // refund date, any time since the charge.
  const entryFor = (amount: number, { date, charged }: PayoutRefund) => {
    const from = dayNumber(date ?? charged);
    const gap = (d: string) => dayNumber(d) - from;
    const found = entries
      .filter((e) => !used.has(e.id) && e.amountCents === -cents(amount))
      .filter((e) => gap(e.date) >= -REFUND_AFTER_DAYS && (!date || gap(e.date) <= WINDOW_DAYS))
      .sort((a, b) => Math.abs(gap(a.date)) - Math.abs(gap(b.date)))[0];
    if (found) used.add(found.id);
    return found;
  };
  /** Pairs refunds with entries: one each first, then one entry for all of a day's refunds together. */
  const settle = (list: PayoutRefund[]) => {
    const entered: RefundCheck["doubled"] = [];
    let rest = list;
    const pair = (group: PayoutRefund[]) => {
      const e = entryFor(totalOf(group), group[0]!);
      if (!e) return;
      entered.push({ refunds: group, entry: { date: e.date, amount: e.amountCents / 100 } });
      rest = rest.filter((r) => !group.includes(r));
    };
    for (const r of list) pair([r]);
    for (const date of new Set(rest.map((r) => r.date))) {
      const day = rest.filter((r) => r.date === date);
      if (date && day.length > 1) pair(day);
    }
    return { rest, entered };
  };

  const open = settle(refunds.filter((r) => !taken.has(r) && !returned.has(r))).rest;
  return { open, doubled: settle([...taken]).entered, neverPaid: settle([...returned]).entered };
}

/**
 * Sets each payout's status: imported (live fee rows exist), ready (a deposit matched) or unmatched with a note.
 * `payouts` come in "unmatched"; ones already "pending" are left alone. A payout with no deposit of its exact net can
 * match one smaller by `refunds` made around then. Span `import.match_payouts`.
 */
export function matchPayouts(
  db: DB,
  provider: FeeProvider,
  propertyId: number,
  payouts: FeePayout[],
  refunds: PayoutRefund[] = [],
): RefundCheck {
  return withSpan(
    "import.match_payouts",
    { "app.import.source": provider.source, "app.property.id": propertyId, "app.rows": payouts.length },
    () => setPayoutStatuses(db, provider, propertyId, payouts, refunds),
  );
}

function setPayoutStatuses(
  db: DB,
  provider: FeeProvider,
  propertyId: number,
  payouts: FeePayout[],
  refunds: PayoutRefund[],
): RefundCheck {
  const portfolio = currentPortfolioId(db);
  const withId = payouts.filter((p) => p.payout_id != null && p.status === "unmatched");

  // Already imported: a live row with one of the payout's external ids. Rows deleted since (e.g. the import was
  // undone) don't count; adding the payout again frees their ids (`commitPayoutFees`).
  const allIds = withId.flatMap((p) => Object.values(externalIds(provider.source, p.payout_id!)));
  const existing = new Map<string, { id: number; deleted: boolean; linkedTo: number | null }>();
  for (let i = 0; i < allIds.length; i += 500)
    for (const r of db
      .select({ id: t.id, ext: t.externalId, deletedAt: t.deletedAt, linkedTo: t.linkedTo })
      .from(t)
      .where(and(inArray(t.externalId, allIds.slice(i, i + 500)), eq(t.portfolioId, portfolio)))
      .all())
      existing.set(r.ext!, { id: r.id, deleted: r.deletedAt != null, linkedTo: r.linkedTo });
  // The deposits imported payouts belong with, so their year is the deposit's (as before importing), not the payout's.
  const depositIds = [...existing.values()].flatMap((r) => (!r.deleted && r.linkedTo != null ? [r.linkedTo] : []));
  const deposits = new Map<number, NonNullable<FeePayout["deposit"]>>();
  for (let i = 0; i < depositIds.length; i += 500)
    for (const d of db
      .select({ id: t.id, date: t.date, amountCents: t.amountCents, category: categories.name })
      .from(t)
      .innerJoin(categories, eq(categories.id, t.categoryId))
      .where(and(inArray(t.id, depositIds.slice(i, i + 500)), isNull(t.deletedAt), eq(t.portfolioId, portfolio)))
      .all())
      deposits.set(d.id, { id: d.id, date: d.date, amount: d.amountCents / 100, category: d.category });
  for (const p of withId) {
    const ids = externalIds(provider.source, p.payout_id!);
    const rows = [existing.get(ids.fee), existing.get(ids.gross)].filter((x) => x != null);
    const live = rows.filter((r) => !r.deleted);
    if (live.length) {
      p.status = "imported";
      p.imported_ids = live.map((r) => r.id);
      const linked = live.find((r) => r.linkedTo != null && deposits.has(r.linkedTo));
      if (linked) p.deposit = deposits.get(linked.linkedTo!)!;
    } else if (rows.length) {
      p.deleted_ids = rows.map((r) => r.id);
      p.notes.push("Added before and then deleted; adding it again makes new entries.");
    }
  }

  // Refunds are used once. Imported payouts first: their deposit is already known.
  const taken = new Set<PayoutRefund>();
  const returned = new Set<PayoutRefund>();
  const explainShortfall = (p: FeePayout, deposit: number, ownOnly: boolean) => {
    const short = cents(p.net) - cents(deposit);
    if (short <= 0) return false;
    const unused = refunds.filter((r) => !taken.has(r) && (!ownOnly || r.payout_id === p.payout_id));
    const found = refundsAddingUpTo(unused, p, short);
    if (!found) return false;
    for (const r of found) taken.add(r);
    takeRefunds(p, found);
    return true;
  };
  // Every payout gets to explain itself by its own refunds before any takes another's.
  const ownFirst = [true, false];
  const rankOf = (p: FeePayout, date: string) => {
    const gap = dayNumber(date) - dayNumber(p.date);
    return Math.abs(gap) * 2 + (gap < 0 ? 1 : 0);
  };
  // In the order they were matched in (nearest deposit first), so each reads its refunds the same way again.
  const known = withId
    .filter((p) => p.status === "imported" && p.deposit)
    .sort((a, b) => rankOf(a, a.deposit!.date) - rankOf(b, b.deposit!.date));
  for (const ownOnly of ownFirst)
    for (const p of known) if (p.refunded == null) explainShortfall(p, p.deposit!.amount, ownOnly);

  // Match the rest to deposits: same property, exact net, closest date in the window; one deposit per payout.
  const open = withId.filter((p) => p.status === "unmatched").sort((a, b) => a.date.localeCompare(b.date));
  if (open.length) {
    const cands = db
      .select({ id: t.id, date: t.date, amountCents: t.amountCents, category: categories.name })
      .from(t)
      .innerJoin(categories, eq(categories.id, t.categoryId))
      .where(
        and(
          isNull(t.deletedAt),
          eq(t.portfolioId, portfolio),
          eq(t.propertyId, propertyId),
          eq(categories.kind, "income"),
          notFeeImport,
          // Not a deposit that already has fee rows (from an earlier import, or the other provider's).
          sql`not exists (select 1 from transactions c where c.linked_to = ${t.id} and c.deleted_at is null)`,
          gte(t.date, shift(open[0]!.date, -WINDOW_DAYS)),
          lte(t.date, shift(open.at(-1)!.date, WINDOW_DAYS)),
        ),
      )
      .all();
    // Every (payout, deposit) pair by distance; a deposit on or after the payout beats one the same distance before.
    const claimed = new Set<number>();
    const claim = (
      fits: (p: FeePayout, c: (typeof cands)[number]) => boolean,
      accept: (p: FeePayout, c: (typeof cands)[number]) => boolean,
    ) => {
      const pairs = open
        .filter((p) => p.status === "unmatched")
        .flatMap((p) =>
          cands
            .filter((c) => fits(p, c) && (!p.min_deposit_date || c.date >= p.min_deposit_date))
            .map((c) => ({ p, c, gap: dayNumber(c.date) - dayNumber(p.date), rank: rankOf(p, c.date) }))
            .filter((x) => Math.abs(x.gap) <= WINDOW_DAYS),
        );
      pairs.sort((a, b) => a.rank - b.rank || a.c.id - b.c.id);
      for (const { p, c, gap } of pairs) {
        if (p.deposit || claimed.has(c.id) || !accept(p, c)) continue;
        claimed.add(c.id);
        p.deposit = { id: c.id, date: c.date, amount: c.amountCents / 100, category: c.category };
        p.status = "ready";
        if (gap < 0 || gap > 10) p.notes.push(provider.dateNote(gap));
      }
    };
    // Exact amounts for every payout first, so a refund never explains away a deposit that is another payout's own.
    claim(
      (p, c) => c.amountCents === cents(p.net),
      () => true,
    );
    // Given back in full before Stripe paid it out: nothing is coming, and adding a deposit would invent income.
    for (const p of open) {
      if (p.deposit) continue;
      const own = refunds.filter(
        (r) => !taken.has(r) && r.payout_id === p.payout_id && r.date && dayNumber(r.date) - dayNumber(p.date) <= 1,
      );
      if (!own.length || cents(totalOf(own)) < cents(p.net)) continue;
      for (const r of own) returned.add(r);
      p.status = "refunded";
      p.notes.push(
        `Refunded before payout, so no deposit is coming: don't add one.${p.fees > 0 ? ` If your bank shows a ${usd(p.fees)} fee, add it under ${DEFAULT_FEE_CATEGORY}.` : ""}`,
      );
    }
    const smaller = (p: FeePayout, c: (typeof cands)[number]) => {
      const gap = dayNumber(c.date) - dayNumber(p.date);
      return c.amountCents > 0 && c.amountCents < cents(p.net) && gap >= 0 && gap <= REDUCED_DEPOSIT_DAYS;
    };
    if (refunds.length)
      for (const ownOnly of ownFirst) claim(smaller, (p, c) => explainShortfall(p, c.amountCents / 100, ownOnly));
  }
  const first = db
    .select({ date: sql<string>`min(${t.date})` })
    .from(t)
    .where(and(isNull(t.deletedAt), eq(t.portfolioId, portfolio), eq(t.propertyId, propertyId)))
    .get()?.date;
  for (const p of withId)
    if (p.status === "unmatched")
      p.notes.push(
        first && p.date < first
          ? "Before this property's ledger starts."
          : `Expected ${usd(p.net)}. If it's missing, add it as Rental Income and import again.`,
      );
  return checkRefundEntries(db, propertyId, refunds, taken, returned);
}

/** Per year (of the deposit, else the payout): the gross, the fees, what was deposited. Newest first. */
export function yearTotals(payouts: FeePayout[]) {
  const years = new Map<
    string,
    { gross: number; fees: number; net: number; imported_fees: number; ready_fees: number }
  >();
  for (const p of payouts) {
    if (p.payout_id == null) continue;
    const y = (p.deposit?.date ?? p.date).slice(0, 4);
    const s = years.get(y) ?? { gross: 0, fees: 0, net: 0, imported_fees: 0, ready_fees: 0 };
    s.gross = r2(s.gross + p.gross);
    s.fees = r2(s.fees + p.fees);
    // What reached the bank, once that's known: a refund can have come out of it, or all of it.
    s.net = r2(s.net + (p.status === "refunded" ? 0 : (p.deposit?.amount ?? p.net)));
    if (p.status === "imported") s.imported_fees = r2(s.imported_fees + p.fees);
    if (p.status === "ready") s.ready_fees = r2(s.ready_fees + p.fees);
    years.set(y, s);
  }
  return [...years].sort(([a], [b]) => b.localeCompare(a)).map(([year, s]) => ({ year: Number(year), ...s }));
}

export function statusCounts(payouts: FeePayout[]) {
  const count = (s: PayoutStatus) => payouts.filter((p) => p.status === s && p.payout_id != null).length;
  return { ready: count("ready"), imported: count("imported"), unmatched: count("unmatched") };
}

/** Add the fee expense and the matching income add-back for each chosen payout that is ready. */
export function commitPayoutFees(
  db: DB,
  actor: Actor,
  provider: FeeProvider,
  raw: unknown,
  preview: (input: z.infer<typeof feePreviewInput>) => { property_id: number; payouts: FeePayout[] },
) {
  requireWrite(actor);
  const input = feeCommitInput.parse(raw);
  const name = FEE_SOURCES[provider.source];
  const feeCategory = resolveCategory(db, input.category);
  if (feeCategory.kind !== "expense")
    throw badRequest(`${feeCategory.name} is an income category; pick an expense category for the fees`);
  return tx(db, () => {
    const pv = preview(input);
    const wanted = new Set(input.payouts);
    const chosen = pv.payouts.filter((p) => p.payout_id && wanted.has(p.payout_id));
    const ready = chosen.filter((p) => p.status === "ready");
    const adding = ready.filter((p) => p.fees > 0);
    const unknown = input.payouts.filter((id) => !pv.payouts.some((p) => p.payout_id === id));
    const rows = adding.flatMap((p) => {
      const d = p.deposit!;
      const ids = externalIds(provider.source, p.payout_id!);
      const base = { property_id: pv.property_id, date: d.date, reference: p.payout_id! };
      // The lists read this (`feePayout`): deposit + fee is then less than what the guests paid.
      const after = p.refunded ? REFUNDED_MARK : "";
      return [
        {
          ...base,
          amount: -p.fees,
          category_id: feeCategory.id,
          subcategory: name,
          // Short on purpose: both are linked to the deposit (linked_to), which the lists show.
          description: `${name} fee${after}`,
          external_id: ids.fee,
        },
        {
          ...base,
          amount: p.fees,
          category: d.category,
          subcategory: `${name} fees`,
          description: `${name} fee added back${after}`,
          external_id: ids.gross,
        },
      ];
    });
    // External ids stay unique on deleted rows too; free those of an earlier, deleted import of these payouts.
    const released = ready.flatMap((p) => p.deleted_ids ?? []);
    if (released.length)
      db.update(t)
        .set({ externalId: null })
        .where(and(inArray(t.id, released), isNotNull(t.deletedAt)))
        .run();
    const depositOf = adding.flatMap((p) => [p.deposit!.id, p.deposit!.id]);
    const r = rows.length
      ? ledger.bulkCreate(db, actor, { transactions: rows, skip_duplicates: false }, { source: provider.source })
      : { created: 0, duplicates: 0, errors: 0, results: [] };
    const errors = r.results.filter((x) => x.status === "error");
    if (errors.length) throw badRequest(`Couldn't add the fee entries: ${errors.map((e) => e.error).join("; ")}`);
    // Both rows of a payout belong with its deposit (the lists show them together; the deposit itself is untouched).
    for (const res of r.results)
      if (res.status === "created" && res.id != null)
        db.update(t).set({ linkedTo: depositOf[res.index] }).where(eq(t.id, res.id)).run();
    const entry = r.created
      ? db
          .select({ id: auditLog.id })
          .from(auditLog)
          .where(
            and(
              eq(auditLog.action, "bulk_create"),
              eq(auditLog.entity, "transaction"),
              eq(auditLog.portfolioId, currentPortfolioId(db)),
            ),
          )
          .orderBy(sql`${auditLog.id} desc`)
          .get()
      : undefined;
    // The export is the record for these fees: unless the subcategory has its own rule already, never ask for receipts.
    let receiptRuleSet = false;
    if (r.created) {
      const sub = db
        .select({ policy: subcategories.receiptPolicy })
        .from(subcategories)
        .where(
          and(eq(subcategories.categoryId, feeCategory.id), eq(sql`lower(${subcategories.name})`, name.toLowerCase())),
        )
        .get();
      if (!sub?.policy) {
        setSubcategoryReceiptRule(db, actor, { category: feeCategory.id, name, receipt_policy: "never" });
        receiptRuleSet = true;
      }
    }
    const fees = r2(adding.reduce((a, p) => a + p.fees, 0));
    if (r.created)
      audit(db, actor, `${provider.source}_import`, "transaction", null, {
        payouts: adding.map((p) => p.payout_id),
        fees,
        category: feeCategory.name,
        released_deleted: released,
        // entry id → the deposit it belongs with (`linked_to`)
        links: Object.fromEntries(
          r.results.filter((x) => x.status === "created" && x.id != null).map((x) => [x.id, depositOf[x.index]]),
        ),
      });
    return {
      created: r.created,
      payouts: adding.length,
      fees,
      skipped: [
        ...chosen.filter((p) => p.status !== "ready").map((p) => ({ payout_id: p.payout_id, reason: p.status })),
        ...ready.filter((p) => p.fees <= 0).map((p) => ({ payout_id: p.payout_id, reason: "no fees" })),
        ...unknown.map((id) => ({ payout_id: id, reason: "not in this file" })),
      ],
      audit_id: entry?.id ?? null,
      /** True when this import set "<category> › <provider>" to never need a receipt */
      receipt_rule_set: receiptRuleSet,
    };
  });
}

/** The import's summary entry. Its rows are removed by undoing the `bulk_create` it writes alongside. */
export const payoutFeeAudits = {
  "transaction:stripe_import": null,
  "transaction:airbnb_import": null,
} satisfies Audits;
