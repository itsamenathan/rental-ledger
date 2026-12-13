import { clearMortgageLink, restoreMortgageLink } from "./mortgage.ts";
import { clearUtilityLinks, restoreUtilityLinks } from "./utilities.ts";
import { and, asc, count, desc, eq, exists, gte, inArray, isNull, lte, ne, not, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { AnyColumn } from "drizzle-orm";
import { z } from "zod";
import { tx, type DB } from "../db.ts";
import { attachments, auditLog, categories, properties, transactions, users } from "../db/schema.ts";
import { POSSIBLE_DUPLICATE_DAYS } from "./duplicate-window.ts";
import { isSameBankLine, possibleDuplicates, sameBankLines } from "./existing-entries.ts";
import { deletedWith, followEdit, restoredWith } from "./fee-pair.ts";
import { AppError, audit, badRequest, cents, diff, notFound, requireWrite, type Actor } from "../context.ts";
import { missingReceiptIds, needsReceipt } from "./receipts.ts";
import { owned, ownedId, ownedIds } from "../ownership.ts";
import { currentPortfolioId, ownPropertyId } from "../portfolio.ts";
import { claimUploads, uploadIds } from "./uploads.ts";
import { assertSeriesFits, autoLinkEntry, trackInput, trackSeries } from "./recurring.ts";
import { putBack, type Audits } from "./reversal.ts";
import { getCategory, resolveCategory, savedSubcategories, type Category } from "./categories.ts";
import { resolvePropertyId } from "./properties.ts";
import { allocation, isoDate, money } from "./fields.ts";

// ======================= transactions =======================

/** Transaction input fields, shared with the MCP tool schemas. */
export const txFields = {
  property: z
    .union([z.number().int(), z.string()])
    .optional()
    .describe("Property id or name; defaults to the only property"),
  property_id: z.number().int().optional(),
  date: isoDate.describe("Date paid/received, YYYY-MM-DD"),
  amount: money.describe("Signed dollars: income positive, expenses NEGATIVE"),
  category: z.union([z.number().int(), z.string()]).optional().describe("Category name or id (see list_categories)"),
  category_id: z.number().int().optional(),
  subcategory: z.string().trim().max(100).default(""),
  vendor: z.string().trim().max(200).default("").describe("Payee for expenses, payer for income (e.g. Airbnb, VRBO)"),
  allocation: allocation.optional().describe("direct | indirect (expenses). Defaults from category"),
  possible_depreciation: z
    .boolean()
    .default(false)
    .describe("Flag an expense for the preparer to decide whether to depreciate it. Doesn't change the totals"),
  depreciation_note: z.string().trim().max(500).default("").describe("Why it's flagged, for the preparer"),
  description: z.string().max(2000).default(""),
  account: z.string().trim().max(100).default("").describe("Payment account, e.g. 'Checking', 'Amex'"),
  reference: z.string().max(500).default("").describe("Bank memo / external reference, used for de-duplication"),
  needs_review: z.boolean().default(false),
  review_note: z.string().max(2000).default(""),
  external_id: z
    .string()
    .max(200)
    .nullable()
    .optional()
    .describe("Stable id from the source system; duplicates are rejected"),
  recurring_id: z
    .number()
    .int()
    .nullable()
    .optional()
    .describe(
      "The recurring transaction this is a payment of (get_recurring); left out, it joins the one it matches, if any",
    ),
  client_id: z
    .string()
    .trim()
    .min(8)
    .max(100)
    .nullable()
    .optional()
    .describe("Idempotency key from the client; sending the same client_id again returns the entry already saved"),
  refund: z
    .boolean()
    .default(false)
    .describe("Set true when the sign intentionally differs from the category kind (refund/reimbursement)"),
};

export const transactionInput = z.object(txFields).refine((t) => t.category != null || t.category_id != null, {
  message: "category (name or id) is required",
  path: ["category"],
});

export const transactionPatch = z.object({
  property: txFields.property,
  property_id: txFields.property_id,
  date: isoDate.optional(),
  amount: txFields.amount.optional(),
  category: txFields.category,
  category_id: txFields.category_id,
  subcategory: z.string().trim().max(100).optional(),
  vendor: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe(txFields.vendor.description ?? ""),
  allocation: allocation.optional(),
  possible_depreciation: z.boolean().optional(),
  depreciation_note: z.string().trim().max(500).optional(),
  description: z.string().max(2000).optional(),
  account: z.string().trim().max(100).optional(),
  reference: z.string().max(500).optional(),
  needs_review: z.boolean().optional(),
  review_note: z.string().max(2000).optional(),
  recurring_id: txFields.recurring_id.describe(
    "The recurring transaction this is a payment of; null takes it out of it",
  ),
  refund: z
    .boolean()
    .default(false)
    .describe(txFields.refund.description ?? ""),
  expected_updated_at: z
    .string()
    .optional()
    .describe("The entry's updated_at when it was read; if it has changed since, the update is refused (409)"),
});

// Starting a schedule belongs to a single form edit, never to a bulk patch.
export const singleTransactionPatch = transactionPatch.extend({ start_cadence: trackInput.shape.cadence });

/** Refuse a change made against an older copy of the entry (409 with the current entry as `details.current`). */
function assertUnchanged(current: Transaction, expected: string | null | undefined) {
  if (expected && current.updated_at !== expected) {
    throw new AppError(409, "This transaction was changed since it was opened", { current });
  }
}

const createdByUser = alias(users, "created_by_user");
const updatedByUser = alias(users, "updated_by_user");
const attachmentCount = sql<number>`(SELECT count(*) FROM ${attachments} WHERE ${attachments.transactionId} = ${transactions.id})`;

/** Joined transaction row in the API's (snake_case) shape. */
function selectTx(db: DB) {
  return db
    .select({
      id: transactions.id,
      property_id: transactions.propertyId,
      property: properties.name,
      date: transactions.date,
      amount: sql<number>`${transactions.amountCents} / 100.0`,
      category_id: transactions.categoryId,
      category: categories.name,
      kind: categories.kind,
      subcategory: transactions.subcategory,
      vendor: transactions.vendor,
      allocation: transactions.allocation,
      possible_depreciation: transactions.possibleDepreciation,
      depreciation_note: transactions.depreciationNote,
      description: transactions.description,
      account: transactions.account,
      reference: transactions.reference,
      needs_review: transactions.needsReview,
      review_note: transactions.reviewNote,
      source: transactions.source,
      external_id: transactions.externalId,
      linked_to: transactions.linkedTo,
      recurring_id: transactions.recurringId,
      attachment_count: attachmentCount,
      created_at: transactions.createdAt,
      created_by: createdByUser.email,
      updated_at: transactions.updatedAt,
      updated_by: updatedByUser.email,
    })
    .from(transactions)
    .innerJoin(properties, eq(properties.id, transactions.propertyId))
    .innerJoin(categories, eq(categories.id, transactions.categoryId))
    .leftJoin(createdByUser, eq(createdByUser.id, transactions.createdBy))
    .leftJoin(updatedByUser, eq(updatedByUser.id, transactions.updatedBy));
}
export type Transaction = NonNullable<ReturnType<ReturnType<typeof selectTx>["get"]>>;

/** Entries of the current portfolio. */
/** Entries of the current portfolio (`ownership.ts`). */
export const txInPortfolio = (db: DB) => owned(db, transactions);

export function getTransaction(db: DB, id: number): Transaction {
  const r = selectTx(db)
    .where(and(ownedId(db, transactions, id), isNull(transactions.deletedAt)))
    .get();
  if (!r) throw notFound(`Transaction ${id}`);
  return r;
}

export const transactionQuery = z.object({
  year: z.coerce.number().int().optional(),
  month: z
    .string()
    .regex(/^\d{4}-\d{2}$/)
    .optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  property_id: z.coerce.number().int().optional(),
  ids: z
    .preprocess(
      (v) => (typeof v === "string" ? v.split(",").filter(Boolean) : v),
      z.array(z.coerce.number().int().positive()).max(500),
    )
    .optional()
    .describe('Only these entries ("12,15,40" or an array)'),
  import_audit_id: z.coerce.number().int().positive().optional(),
  category: z.union([z.coerce.number().int(), z.string()]).optional(),
  kind: z.enum(["income", "expense"]).optional(),
  allocation: z.enum(["direct", "indirect", "none"]).optional(),
  vendor: z.string().optional(),
  q: z.string().optional().describe("Search description, payee, subcategory, reference"),
  needs_review: z.preprocess((v) => (v === "true" ? true : v === "false" ? false : v), z.boolean()).optional(),
  possible_depreciation: z
    .preprocess((v) => (v === "true" ? true : v === "false" ? false : v), z.boolean())
    .optional()
    .describe("true = expenses flagged as possibly depreciable"),
  has_attachment: z.preprocess((v) => (v === "true" ? true : v === "false" ? false : v), z.boolean()).optional(),
  needs_receipt: z
    .preprocess((v) => (v === "true" ? true : v === "false" ? false : v), z.boolean())
    .optional()
    .describe("true = expenses that should have a receipt and don't (per category policy and never-ask names)"),
  amount: z
    .string()
    .optional()
    .describe('Amount search (sign ignored): "69.95" exact, "70" = 70.00–70.99, "50-100", ">500", "<20", "~70" (±10%)'),
  min_amount: z.coerce.number().optional().describe("Minimum absolute amount"),
  max_amount: z.coerce.number().optional().describe("Maximum absolute amount"),
  sort: z.enum(["date_desc", "date_asc", "amount_desc", "amount_asc", "updated_desc"]).default("date_desc"),
  counts: z
    .preprocess((v) => (v === "true" ? true : v === "false" ? false : v), z.boolean())
    .optional()
    .describe(
      "true = also return `counts`: how many entries match the other filters as all / income / expense / needs_review / needs_receipt (kind, needs_review and needs_receipt are left out of them)",
    ),
  limit: z.coerce.number().int().min(1).max(5000).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});
export type TransactionQuery = z.infer<typeof transactionQuery>;

const t = transactions;

/** Parse an amount search into an inclusive [min, max] range of absolute cents. */
export function parseAmountSearch(raw: string): { min?: number; max?: number } | null {
  const s = raw.replace(/[$,\s]/g, "");
  const num = "(\\d+(?:\\.\\d{1,2})?|\\.\\d{1,2})";
  let m: RegExpMatchArray | null;
  const c = (x: string) => cents(Number(x));
  if ((m = s.match(new RegExp(`^${num}(?:-|\\.\\.|to)${num}$`, "i")))) {
    const [a, b] = [c(m[1]!), c(m[2]!)].sort((x, y) => x - y);
    return { min: a, max: b };
  }
  if ((m = s.match(new RegExp(`^(>=?|<=?)${num}$`)))) {
    const v = c(m[2]!);
    if (m[1] === ">") return { min: v + 1 };
    if (m[1] === ">=") return { min: v };
    if (m[1] === "<") return { max: v - 1 };
    return { max: v };
  }
  if ((m = s.match(new RegExp(`^~${num}$`)))) {
    const v = c(m[1]!);
    return { min: Math.floor(v * 0.9), max: Math.ceil(v * 1.1) };
  }
  if ((m = s.match(new RegExp(`^${num}$`)))) {
    const v = c(m[1]!);
    return m[1]!.includes(".") ? { min: v, max: v } : { min: v, max: v + 99 };
  }
  return null;
}

const absAmountIn = (r: { min?: number; max?: number }) =>
  and(
    r.min != null ? gte(sql`abs(${t.amountCents})`, r.min) : undefined,
    r.max != null ? lte(sql`abs(${t.amountCents})`, r.max) : undefined,
  );

function transactionFilters(db: DB, q: TransactionQuery): SQL | undefined {
  const where: (SQL | undefined)[] = [isNull(t.deletedAt), txInPortfolio(db)];
  if (q.year) where.push(gte(t.date, `${q.year}-01-01`), lte(t.date, `${q.year}-12-31`));
  if (q.month) where.push(eq(sql`substr(${t.date}, 1, 7)`, q.month));
  if (q.from) where.push(gte(t.date, q.from));
  if (q.to) where.push(lte(t.date, q.to));
  if (q.property_id) where.push(eq(t.propertyId, q.property_id));
  if (q.ids) where.push(q.ids.length ? ownedIds(db, t, q.ids) : sql`0`);
  if (q.import_audit_id != null) {
    where.push(sql`${t.id} in (
      select cast(case when ${auditLog.action} = 'bulk_create' then entry.value else entry.key end as integer)
      from ${auditLog},
        json_each(${auditLog.changes}, case when ${auditLog.action} = 'bulk_create' then '$.ids' else '$.links' end) as entry
      where ${auditLog.id} = ${q.import_audit_id}
        and ${auditLog.portfolioId} = ${currentPortfolioId(db)}
        and ${auditLog.entity} = 'transaction'
        and ${auditLog.action} in ('bulk_create', 'stripe_import', 'airbnb_import')
    )`);
  }
  if (q.category != null && q.category !== "") where.push(eq(t.categoryId, resolveCategory(db, q.category).id));
  if (q.kind) where.push(eq(categories.kind, q.kind));
  if (q.allocation === "none") where.push(isNull(t.allocation));
  else if (q.allocation) where.push(eq(t.allocation, q.allocation));
  if (q.vendor) where.push(eq(sql`lower(${t.vendor})`, q.vendor.toLowerCase()));
  if (q.q) {
    const like = `%${q.q.replace(/[%_\\]/g, (m) => "\\" + m)}%`;
    // "$42", "42.50", "1,200" in the search box also match amounts
    const asAmount = /^\$?[\d,]*\.?\d+$/.test(q.q.trim()) ? parseAmountSearch(q.q) : null;
    const m = (col: AnyColumn) => sql`${col} LIKE ${like} ESCAPE '\\'`;
    where.push(
      or(
        m(t.description),
        m(t.vendor),
        m(t.subcategory),
        m(t.reference),
        m(categories.name),
        eq(sql`CAST(${t.id} AS TEXT)`, q.q),
        asAmount ? absAmountIn(asAmount) : undefined,
      ),
    );
  }
  if (q.needs_review != null) where.push(eq(t.needsReview, q.needs_review));
  if (q.possible_depreciation != null) where.push(eq(t.possibleDepreciation, q.possible_depreciation));
  if (q.has_attachment != null) {
    const has = exists(
      db
        .select({ x: sql`1` })
        .from(attachments)
        .where(eq(attachments.transactionId, t.id)),
    );
    where.push(q.has_attachment ? has : not(has));
  }
  if (q.needs_receipt != null) where.push(q.needs_receipt ? needsReceipt() : not(needsReceipt()));
  if (q.amount) {
    const r = parseAmountSearch(q.amount);
    if (!r) throw badRequest("Amount search: use 69.95, 50-100, >500, <20 or ~70");
    where.push(absAmountIn(r));
  }
  if (q.min_amount != null) where.push(gte(sql`abs(${t.amountCents})`, cents(q.min_amount)));
  if (q.max_amount != null) where.push(lte(sql`abs(${t.amountCents})`, cents(q.max_amount)));
  return and(...where);
}

/** Counts use the same filters as the list without loading a sample row or computing balances. */
export function countTransactions(db: DB, raw: unknown) {
  return db
    .select({ total: count() })
    .from(t)
    .innerJoin(categories, eq(categories.id, t.categoryId))
    .where(transactionFilters(db, transactionQuery.parse(raw)))
    .get()!.total;
}

function orderedTransactions(db: DB, q: TransactionQuery, where: SQL | undefined) {
  const order = {
    date_desc: [desc(t.date), desc(t.id)],
    date_asc: [asc(t.date), asc(t.id)],
    // the id breaks ties, so paging through equal amounts or times neither repeats nor skips entries
    amount_desc: [desc(t.amountCents), desc(t.id)],
    amount_asc: [asc(t.amountCents), asc(t.id)],
    updated_desc: [desc(t.updatedAt), desc(t.id)],
  }[q.sort];
  return selectTx(db)
    .where(where)
    .orderBy(...order);
}

export function listTransactions(db: DB, raw: unknown) {
  const q = transactionQuery.parse(raw);
  const where = transactionFilters(db, q);
  const agg = db
    .select({
      total: count(),
      net: sql<number>`coalesce(sum(${t.amountCents}), 0)`,
      income: sql<number>`coalesce(sum(CASE WHEN ${categories.kind} = 'income' THEN ${t.amountCents} END), 0)`,
      expense: sql<number>`coalesce(sum(CASE WHEN ${categories.kind} = 'expense' THEN ${t.amountCents} END), 0)`,
    })
    .from(t)
    .innerJoin(categories, eq(categories.id, t.categoryId))
    .where(where)
    .get()!;
  const items = orderedTransactions(db, q, where).limit(q.limit).offset(q.offset).all();
  // which of these entries still need a receipt (decided only by needsReceipt(), same as To do and Files)
  const missing = new Set(
    items.length
      ? missingReceiptIds(
          db,
          inArray(
            t.id,
            items.map((i) => i.id),
          ),
        )
      : [],
  );
  const linked = linksFor(db, items);
  return {
    items: items.map((i) => ({ ...i, needs_receipt: missing.has(i.id), links: linked.get(i.id) ?? [] })),
    total: agg.total,
    totals: { net: agg.net / 100, income: agg.income / 100, expense: agg.expense / 100 },
    ...(q.counts ? { counts: transactionCounts(db, q) } : {}),
    limit: q.limit,
    offset: q.offset,
  };
}

/** CSV needs every matching row in list order, without pagination, totals, receipt flags or links. */
export function listAllTransactions(db: DB, raw: Record<string, unknown>) {
  const q = transactionQuery.parse({ ...raw, limit: undefined, offset: undefined, counts: undefined });
  return orderedTransactions(db, q, transactionFilters(db, q)).all();
}

export interface TxLink {
  id: number;
  date: string;
  amount: number;
  category: string;
  subcategory: string;
  vendor: string;
  description: string;
  /** e.g. "stripe" for the Stripe import's fee and add-back */
  source: string;
  /** parent: the entry this one belongs with; child: one that belongs with this; sibling: another child of its parent */
  relation: "parent" | "child" | "sibling";
}

/**
 * The live entries linked to each of these (`linked_to`: e.g. a Stripe fee and its add-back point at their deposit),
 * so a deposit shows its fees and a fee shows its deposit and the add-back.
 */
export function linksFor(db: DB, items: { id: number; linked_to: number | null }[]): Map<number, TxLink[]> {
  const out = new Map<number, TxLink[]>();
  const roots = [...new Set(items.map((i) => i.linked_to ?? i.id))];
  if (!roots.length) return out;
  const members = db
    .select({
      id: t.id,
      linked_to: t.linkedTo,
      date: t.date,
      amount: sql<number>`${t.amountCents} / 100.0`,
      category: categories.name,
      subcategory: t.subcategory,
      vendor: t.vendor,
      description: t.description,
      source: t.source,
    })
    .from(t)
    .innerJoin(categories, eq(categories.id, t.categoryId))
    .where(and(isNull(t.deletedAt), owned(db, t), or(ownedIds(db, t, roots), inArray(t.linkedTo, roots))))
    .orderBy(t.id)
    .all();
  for (const i of items) {
    const root = i.linked_to ?? i.id;
    const links = members
      .filter((m) => m.id !== i.id && (m.id === root || m.linked_to === root))
      .map(({ linked_to: _l, ...m }) => ({
        ...m,
        relation: (m.id === root ? "parent" : i.linked_to == null ? "child" : "sibling") as TxLink["relation"],
      }));
    // an entry with no link either way has none; one whose parent is gone keeps its siblings
    if (links.length) out.set(i.id, links);
  }
  return out;
}

/**
 * How many entries each quick filter would show (the Transactions page's chips): the other filters apply, but not
 * kind / needs_review / needs_receipt, so every chip's number stays put while another chip is picked.
 */
function transactionCounts(db: DB, q: TransactionQuery) {
  const where = transactionFilters(db, { ...q, kind: undefined, needs_review: undefined, needs_receipt: undefined });
  const n = (cond: SQL) => sql<number>`coalesce(sum(CASE WHEN ${cond} THEN 1 ELSE 0 END), 0)`;
  return db
    .select({
      all: count(),
      income: n(sql`${categories.kind} = 'income'`),
      expense: n(sql`${categories.kind} = 'expense'`),
      needs_review: n(sql`${t.needsReview} = 1`),
      needs_receipt: n(needsReceipt()),
    })
    .from(t)
    .innerJoin(categories, eq(categories.id, t.categoryId))
    .where(where)
    .get()!;
}

/** Only expenses can be flagged: a depreciation flag on income means nothing. */
function assertFlagOk(kind: Category["kind"], flagged: boolean | undefined) {
  if (flagged && kind === "income") throw badRequest("Only an expense can be flagged for depreciation");
}

function checkSign(category: Category, amountCents: number, refund: boolean) {
  if (amountCents === 0 || refund) return;
  const expected = category.kind === "income" ? 1 : -1;
  if (Math.sign(amountCents) !== expected) {
    throw badRequest(
      category.kind === "expense"
        ? `Expenses are stored as negative amounts (got ${amountCents / 100} for "${category.name}"). Use a negative amount, or set refund=true if this is money returned to you.`
        : `Income is stored as a positive amount (got ${amountCents / 100} for "${category.name}"). Use a positive amount, or set refund=true for a reversal/chargeback.`,
    );
  }
}

export interface CreateOptions {
  source?: string;
  /** Skip the income/expense sign check (trusted imports). */
  trustSign?: boolean;
}

/** Normalize and validate a create payload into a DB row. */
function prepareRow(db: DB, raw: unknown, opts: CreateOptions) {
  const v = transactionInput.parse(raw);
  const category = resolveCategory(db, (v.category_id ?? v.category)!);
  const amountCents = cents(v.amount);
  if (!opts.trustSign) checkSign(category, amountCents, v.refund);
  assertFlagOk(category.kind, v.possible_depreciation);
  const alloc =
    v.allocation !== undefined ? v.allocation : category.kind === "expense" ? category.default_allocation : null;
  const propertyId = resolvePropertyId(db, v.property_id ?? v.property);
  if (v.recurring_id != null) assertSeriesFits(db, v.recurring_id, propertyId);
  return {
    portfolioId: currentPortfolioId(db),
    propertyId,
    recurringId: v.recurring_id ?? null,
    date: v.date,
    amountCents,
    categoryId: category.id,
    subcategory: v.subcategory,
    vendor: v.vendor,
    allocation: category.kind === "income" ? null : alloc,
    possibleDepreciation: v.possible_depreciation,
    depreciationNote: v.possible_depreciation ? v.depreciation_note : "",
    description: v.description,
    account: v.account,
    reference: v.reference,
    needsReview: v.needs_review,
    reviewNote: v.review_note,
    externalId: v.external_id ?? null,
    clientId: v.client_id ?? null,
  } satisfies Partial<typeof transactions.$inferInsert>;
}
type PreparedRow = ReturnType<typeof prepareRow>;

function insertRow(db: DB, actor: Actor | null, row: PreparedRow, source: string): number {
  const userId = actor?.user.id ?? null;
  const id = db
    .insert(transactions)
    .values({ ...row, source, createdBy: userId, updatedBy: userId })
    .returning({ id: transactions.id })
    .get().id;
  // Not part of a bill the caller named: it joins the recurring bill it matches, if there is exactly one.
  if (row.recurringId == null) autoLinkEntry(db, id);
  return id;
}

const nowIso = sql`strftime('%Y-%m-%dT%H:%M:%fZ','now')`;

/** The entry with this external_id in the current portfolio (unique per portfolio, deleted ones included). */
const withExternalId = (db: DB, externalId: string) =>
  db
    .select({ id: t.id })
    .from(t)
    .where(and(eq(t.externalId, externalId), txInPortfolio(db)))
    .get();

/**
 * Receipts uploaded from the entry form before saving (`upload_ids`), attached in the same database transaction as the
 * save. Read from the raw body like `client_id`, so bulk imports and other schemas don't take it.
 */
function uploadsOf(raw: unknown): number[] {
  const ids = (raw as { upload_ids?: unknown } | null)?.upload_ids;
  return ids == null ? [] : uploadIds.parse(ids);
}

export const similarQuery = z.object({
  property_id: z.number().int(),
  date: isoDate,
  amount: z.number().describe("Signed: expenses negative, income positive (a refund is the other way round)"),
  exclude: z
    .preprocess(
      (v) => (typeof v === "string" ? v.split(",").filter(Boolean) : v),
      z.array(z.coerce.number().int().positive()).max(500),
    )
    .optional()
    .describe("Entry ids to leave out"),
});

/**
 * The entry form's lookup (and the MCP tool's): the possible duplicates of an entry with this property, date and
 * signed amount, as the list's rows (nearest date first, at most 20; `total` counts them all). Reads only.
 */
export function similarTransactions(db: DB, raw: unknown) {
  const q = similarQuery.parse(raw);
  return possibleDuplicateRows(db, {
    propertyId: ownPropertyId(db, q.property_id),
    date: q.date,
    amountCents: cents(q.amount),
    excludeIds: q.exclude,
  });
}

/** `possibleDuplicates` as the list's rows, nearest date first: `limit` of them, and `total` counts every match. */
export function possibleDuplicateRows(
  db: DB,
  q: { propertyId: number; date: string; amountCents: number; excludeIds?: number[] },
  limit = 20,
) {
  const ids = possibleDuplicates(db, q);
  const shown = ids.slice(0, limit);
  const byId = new Map(
    (shown.length ? listTransactions(db, { ids: shown, limit: shown.length }).items : []).map((i) => [i.id, i]),
  );
  return {
    days: POSSIBLE_DUPLICATE_DAYS,
    total: ids.length,
    items: shown.flatMap((id) => byId.get(id) ?? []),
  };
}

/** "Possible duplicate of Mar 3 · Home Depot · $48.12" for the entry an offline replay was flagged for. */
function duplicateNote(db: DB, ids: number[]) {
  const shown = ids.slice(0, 3).map((id) => {
    const e = getTransaction(db, id);
    const day = new Date(e.date + "T00:00:00Z").toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    });
    const vendor = e.vendor.trim();
    const name = vendor ? [vendor, e.subcategory.trim()].filter(Boolean).join(" · ") : e.category;
    const amount = `$${Math.abs(e.amount).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    return `${day} · ${name} · ${amount}`;
  });
  const more = ids.length > shown.length ? ` and ${ids.length - shown.length} more` : "";
  return `Possible duplicate of ${shown.join("; ")}${more}. Saved while offline, so it wasn't checked when you added it.`;
}

export function createTransaction(db: DB, actor: Actor | null, raw: unknown, opts: CreateOptions = {}): Transaction {
  if (actor) requireWrite(actor);
  // A retried save (offline outbox, lost response) returns the entry the first attempt created. Checked before
  // validation so a replay still succeeds if, say, the category was archived in between.
  const clientId = (raw as { client_id?: unknown } | null)?.client_id;
  if (typeof clientId === "string" && clientId.trim()) {
    const prior = db
      .select({ id: t.id })
      .from(t)
      .where(and(eq(t.clientId, clientId.trim()), txInPortfolio(db)))
      .get();
    if (prior) {
      const row = selectTx(db)
        .where(ownedId(db, transactions, prior.id))
        .get();
      if (row) return row;
    }
  }
  const row = prepareRow(db, raw, opts);
  if (row.externalId && withExternalId(db, row.externalId)) {
    throw badRequest(`A transaction with external_id ${row.externalId} already exists`);
  }
  const uploads = uploadsOf(raw);
  if (uploads.length && !actor) throw badRequest("upload_ids need a signed-in user");
  // An entry saved offline was never shown the form's warning (REST only, read from the raw body like `client_id`):
  // the replay flags it for review when it looks like one already in the ledger. A retry returned above, unflagged.
  const unchecked = (raw as { flag_if_duplicate?: unknown } | null)?.flag_if_duplicate === true;
  return tx(db, () => {
    const dupes = unchecked
      ? possibleDuplicates(db, { propertyId: row.propertyId, date: row.date, amountCents: row.amountCents })
      : [];
    if (dupes.length) {
      const note = duplicateNote(db, dupes);
      row.needsReview = true;
      row.reviewNote = row.reviewNote.trim() ? `${row.reviewNote.trim()} ${note}` : note;
    }
    const id = insertRow(db, actor, row, opts.source ?? actor?.via ?? "cli");
    if (uploads.length) claimUploads(db, actor!, id, uploads);
    const created = getTransaction(db, id);
    audit(db, actor, "create", "transaction", id, created);
    return created;
  });
}

export function updateTransaction(db: DB, actor: Actor, id: number, raw: unknown): Transaction {
  requireWrite(actor);
  const p = singleTransactionPatch.parse(raw);
  const before = getTransaction(db, id);
  assertUnchanged(before, p.expected_updated_at);
  const category =
    p.category_id != null || p.category != null
      ? resolveCategory(db, (p.category_id ?? p.category)!)
      : getCategory(db, before.category_id);
  const beforeCents = Math.round(before.amount * 100);
  const amountCents = p.amount != null ? cents(p.amount) : beforeCents;
  // Only re-check the sign when it could have become wrong; existing refunds can be re-categorized freely.
  if (amountCents !== beforeCents || category.kind !== before.kind) {
    checkSign(category, amountCents, p.refund);
  }
  let alloc = p.allocation !== undefined ? p.allocation : before.allocation;
  if (category.kind === "income") alloc = null;
  else if (category.id !== before.category_id && p.allocation === undefined && alloc == null)
    alloc = category.default_allocation;
  const flagged = p.possible_depreciation ?? before.possible_depreciation;
  assertFlagOk(category.kind, flagged);
  const propertyId =
    p.property_id != null || p.property != null ? resolvePropertyId(db, p.property_id ?? p.property) : undefined;
  // Renaming a vendor or subcategory keeps an entry in its recurring bill; moving it to another property or category
  // takes it out (the bill is that property's, and the entry is a different kind of payment now).
  if (p.start_cadence && p.recurring_id != null) throw badRequest("Choose an existing schedule or start a new one");
  let recurringId = p.start_cadence ? null : p.recurring_id;
  if (recurringId != null) assertSeriesFits(db, recurringId, propertyId ?? before.property_id);
  const moved = (propertyId ?? before.property_id) !== before.property_id || category.id !== before.category_id;
  if (recurringId === undefined && moved && before.recurring_id != null) recurringId = null;

  return tx(db, () => {
    const statementId = propertyId != null && propertyId !== before.property_id ? clearMortgageLink(db, id) : undefined;
    const utilityAmountIds = propertyId != null && propertyId !== before.property_id ? clearUtilityLinks(db, id) : [];
    db.update(t)
      .set({
        propertyId,
        recurringId,
        date: p.date,
        amountCents,
        categoryId: category.id,
        subcategory: p.subcategory,
        vendor: p.vendor,
        allocation: alloc,
        possibleDepreciation: p.possible_depreciation,
        depreciationNote: p.depreciation_note ?? (p.possible_depreciation === false ? "" : undefined),
        description: p.description,
        account: p.account,
        reference: p.reference,
        needsReview: p.needs_review,
        reviewNote: p.review_note ?? (p.needs_review === false ? "" : undefined),
        updatedBy: actor.user.id,
        updatedAt: nowIso,
      })
      .where(ownedId(db, t, id))
      .run();
    claimUploads(db, actor, id, uploadsOf(raw));
    // An entry that wasn't in a bill (or was just taken out of one by a move) may now match one.
    // (the entry form sends every field, so compare with what was there)
    const norm = (x: string) => x.trim().toLowerCase();
    const renamed =
      (p.vendor !== undefined && norm(p.vendor) !== norm(before.vendor)) ||
      (p.subcategory !== undefined && norm(p.subcategory) !== norm(before.subcategory));
    if (
      !p.start_cadence &&
      p.recurring_id === undefined &&
      ((before.recurring_id == null && (renamed || moved)) || recurringId === null)
    )
      autoLinkEntry(db, id);
    const after = getTransaction(db, id);
    const { updated_at: _a, updated_by: _b, ...b } = before;
    const { updated_at: _c, updated_by: _d, ...a } = after;
    const changes = diff(b, a);
    if (statementId) changes.mortgage_statement = [statementId, null];
    if (utilityAmountIds.length) changes.utility_amounts = [utilityAmountIds, []];
    audit(db, actor, "update", "transaction", id, changes);
    syncFeeRows(db, actor, id, after);
    if (p.start_cadence) {
      trackSeries(db, actor, { transaction_id: id, cadence: p.start_cadence });
      return getTransaction(db, id);
    }
    return after;
  });
}

/** Carry an edit over to the rest of its payout fee pair (`fee-pair.ts`), auditing each row it changes. */
function syncFeeRows(db: DB, actor: Actor, id: number, row: Transaction) {
  for (const { id: otherId, set } of followEdit(db, id, row)) {
    const before = getTransaction(db, otherId);
    db.update(t)
      .set({ ...set, updatedBy: actor.user.id, updatedAt: nowIso })
      .where(ownedId(db, t, otherId))
      .run();
    const after = getTransaction(db, otherId);
    const { updated_at: _a, updated_by: _b, ...b } = before;
    const { updated_at: _c, updated_by: _d, ...a } = after;
    audit(db, actor, "update", "transaction", otherId, diff(b, a));
  }
}

/** Delete an entry and what goes with it (`deletedWith`), all with one deleted_at; returns which went. */
function deleteEntry(db: DB, actor: Actor, id: number, expectedUpdatedAt?: string | null) {
  const before = getTransaction(db, id);
  assertUnchanged(before, expectedUpdatedAt);
  const along = deletedWith(db, id);
  const stamp = new Date().toISOString();
  for (const rowId of along.ids) {
    const row = rowId === id ? before : getTransaction(db, rowId);
    const statementId = clearMortgageLink(db, rowId);
    const utilityAmountIds = clearUtilityLinks(db, rowId);
    db.update(t)
      .set({ deletedAt: stamp, updatedBy: actor.user.id })
      .where(ownedId(db, t, rowId))
      .run();
    audit(db, actor, "delete", "transaction", rowId, {
      ...row,
      ...(utilityAmountIds.length ? { utility_amounts: utilityAmountIds } : {}),
      ...(statementId ? { mortgage_statement: statementId } : {}),
    });
  }
  return along;
}

/**
 * Delete an entry. A payout fee goes with its add-back, and a deposit takes its fee and add-back along: without the
 * deposit they'd make the income look like the gross of a payout that isn't there (`fee-pair.ts`).
 */
export function deleteTransaction(db: DB, actor: Actor, id: number, expectedUpdatedAt?: string | null) {
  requireWrite(actor);
  return tx(db, () => {
    const { partner, linked } = deleteEntry(db, actor, id, expectedUpdatedAt);
    return {
      id,
      deleted: true,
      ...(partner ? { partner_id: partner } : {}),
      ...(linked.length ? { linked_ids: linked } : {}),
    };
  });
}

/** Restoring an entry that is already live does nothing (e.g. undoing the delete of a fee pair's second half). */
export function restoreTransaction(db: DB, actor: Actor, id: number) {
  requireWrite(actor);
  return tx(db, () => {
    const row = db
      .select({ deletedAt: t.deletedAt, source: t.source, externalId: t.externalId })
      .from(t)
      .where(ownedId(db, t, id))
      .get();
    if (!row) throw notFound(`Deleted transaction ${id}`);
    if (row.deletedAt == null) return getTransaction(db, id);
    for (const rowId of restoredWith(db, id, { ...row, deletedAt: row.deletedAt }).ids) {
      db.update(t)
        .set({ deletedAt: null, updatedBy: actor.user.id })
        .where(ownedId(db, t, rowId))
        .run();
      const deletion = db
        .select({ changes: auditLog.changes })
        .from(auditLog)
        .where(
          and(
            owned(db, auditLog),
            eq(auditLog.entity, "transaction"),
            eq(auditLog.entityId, rowId),
            eq(auditLog.action, "delete"),
          ),
        )
        .orderBy(desc(auditLog.id))
        .get();
      restoreMortgageLink(
        db,
        rowId,
        (deletion?.changes as { mortgage_statement?: unknown } | null)?.mortgage_statement,
      );
      restoreUtilityLinks(db, rowId, (deletion?.changes as { utility_amounts?: unknown } | null)?.utility_amounts);
      audit(db, actor, "restore", "transaction", rowId);
    }
    return getTransaction(db, id);
  });
}

// ---------- bulk ----------

export const bulkInput = z.object({
  transactions: z.array(z.unknown()).min(1).max(5000),
  dry_run: z.boolean().default(false),
  skip_duplicates: z
    .boolean()
    .default(true)
    .describe("Skip rows that are the same bank line as an existing transaction"),
  needs_review: z.boolean().optional().describe("Force needs_review on every row (e.g. for agent-categorized imports)"),
});

export interface BulkRowResult {
  index: number;
  status: "created" | "would_create" | "duplicate" | "error";
  id?: number;
  duplicate_of?: number[];
  error?: string;
}

/** Saved entries this row repeats: the one with its external_id, else the same bank line (existing-entries.ts). */
function findDuplicates(db: DB, row: PreparedRow): number[] {
  if (row.externalId) {
    const r = withExternalId(db, row.externalId);
    if (r) return [r.id];
  }
  return sameBankLines(db, row);
}

export function bulkCreate(db: DB, actor: Actor | null, raw: unknown, opts: CreateOptions = {}) {
  if (actor) requireWrite(actor);
  const input = bulkInput.parse(raw);
  const results: BulkRowResult[] = [];
  const seen: PreparedRow[] = [];
  const run = () => {
    input.transactions.forEach((item, index) => {
      try {
        const obj = { ...(item as object) } as Record<string, unknown>;
        if (input.needs_review != null) obj.needs_review = input.needs_review;
        const row = prepareRow(db, obj, opts);
        const dupes = findDuplicates(db, row);
        // duplicates within this same batch
        const inBatch = seen.some(
          (s) =>
            isSameBankLine(s, row) &&
            (s.externalId == null || row.externalId == null || s.externalId === row.externalId),
        );
        // A repeated external_id is always refused (it's unique); look-alikes only when skipping duplicates.
        const sameId =
          row.externalId != null &&
          (seen.some((s) => s.externalId === row.externalId) || withExternalId(db, row.externalId) != null);
        if (sameId || (dupes.length && input.skip_duplicates)) {
          results.push({ index, status: "duplicate", duplicate_of: dupes });
          return;
        }
        if (inBatch && input.skip_duplicates && !row.externalId) {
          results.push({
            index,
            status: "duplicate",
            duplicate_of: [],
            error: "Duplicate of an earlier row in this batch",
          });
          return;
        }
        seen.push(row);
        if (input.dry_run) {
          results.push({ index, status: "would_create", duplicate_of: dupes.length ? dupes : undefined });
          return;
        }
        const id = insertRow(db, actor, row, opts.source ?? actor?.via ?? "cli");
        results.push({ index, status: "created", id, duplicate_of: dupes.length ? dupes : undefined });
      } catch (e) {
        const msg = e instanceof z.ZodError ? z.prettifyError(e) : (e as Error).message;
        results.push({ index, status: "error", error: msg });
      }
    });
  };
  /** the bulk_create audit entry, whose undo removes the rows */
  let auditId: number | null = null;
  if (input.dry_run) run();
  else
    tx(db, () => {
      run();
      const created = results.filter((r) => r.status === "created").map((r) => r.id);
      if (created.length) auditId = audit(db, actor, "bulk_create", "transaction", null, { ids: created });
    });
  const count = (s: BulkRowResult["status"]) => results.filter((r) => r.status === s).length;
  return {
    dry_run: input.dry_run,
    audit_id: auditId,
    created: count("created"),
    would_create: count("would_create"),
    duplicates: count("duplicate"),
    errors: count("error"),
    results,
  };
}

export const bulkUpdateInput = z.union([
  z.object({
    ids: z.array(z.number().int()).min(1).max(5000),
    patch: transactionPatch,
  }),
  z.object({
    /** a different patch per entry: how the app's Undo puts each entry back as it was */
    changes: z
      .array(z.object({ id: z.number().int(), patch: transactionPatch }))
      .min(1)
      .max(5000),
  }),
]);

/** An entry as it was before a bulk change: every field change history can put back, so the app's Undo can too. */
type Snapshot = Pick<Transaction, (typeof RESTORABLE_ENTRY_FIELDS)[number]> & {
  id: number;
  expected_updated_at: string;
  /** skips the sign check, as change history's undo does: these values were valid before (a refund's included) */
  refund: true;
};
/**
 * The same change to many entries (`ids` + `patch`), or a change per entry (`changes`). All or nothing: when any entry
 * can't take it, nothing is saved and the 400's `details.failures` names each one (`{id, error}`), so the app can say
 * which and offer to leave them out. Returns `before`, each entry's `RESTORABLE_ENTRY_FIELDS` as they were, with
 * `refund: true` (so a refund goes back past the sign check) and the `updated_at` they now have as `expected_updated_at`
 * (so an Undo after someone else's edit is refused, not lost).
 */
export function bulkUpdate(db: DB, actor: Actor, raw: unknown) {
  requireWrite(actor);
  const input = bulkUpdateInput.parse(raw);
  const changes = "changes" in input ? input.changes : input.ids.map((id) => ({ id, patch: input.patch }));
  return tx(db, () => {
    // An Undo checks every entry first: putting one back can move its fee partner, which is on the list too.
    for (const { id, patch } of changes) assertUnchanged(getTransaction(db, id), patch.expected_updated_at);
    const before = changes.map(({ id }) => {
      const row = getTransaction(db, id);
      const fields = Object.fromEntries(RESTORABLE_ENTRY_FIELDS.map((k) => [k, row[k]]));
      return { id, ...fields, refund: true } as Snapshot;
    });
    const failures: { id: number; error: string }[] = [];
    for (const { id, patch } of changes) {
      try {
        updateTransaction(db, actor, id, { ...patch, expected_updated_at: undefined });
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
        failures.push({ id, error: e.message });
      }
    }
    if (failures.length) {
      const n = failures.length;
      throw new AppError(
        400,
        `${n} ${n === 1 ? "transaction" : "transactions"} can't take this change: ${failures[0]!.error}`,
        {
          failures,
        },
      );
    }
    for (const b of before) b.expected_updated_at = getTransaction(db, b.id).updated_at;
    return { updated: changes.map((c) => c.id), before };
  });
}

export function bulkDelete(db: DB, actor: Actor, ids: number[]) {
  requireWrite(actor);
  return tx(db, () => {
    // An entry takes its payout fee pair along, which may be on the list too.
    const gone = new Set<number>();
    for (const id of ids) if (!gone.has(id)) for (const went of deleteEntry(db, actor, id).ids) gone.add(went);
    return { deleted: [...gone] };
  });
}

// ---------- autocomplete ----------

/** Vendors with their most recent categorization, to auto-fill quick entry. */
export function suggestions(db: DB) {
  const mine = txInPortfolio(db);
  const live = and(isNull(t.deletedAt), ne(t.vendor, ""), mine);
  const latest = db
    .select({
      vendor: t.vendor,
      category: categories.name,
      subcategory: t.subcategory,
      allocation: t.allocation,
      // row_number picks the most recent transaction per vendor
      rn: sql<number>`row_number() OVER (PARTITION BY lower(${t.vendor}) ORDER BY ${t.date} DESC, ${t.id} DESC)`.as(
        "rn",
      ),
      uses: sql<number>`count(*) OVER (PARTITION BY lower(${t.vendor}))`.as("uses"),
    })
    .from(t)
    .innerJoin(categories, eq(categories.id, t.categoryId))
    .where(live)
    .as("latest");
  const vendors = db
    .select({
      vendor: latest.vendor,
      category: latest.category,
      subcategory: latest.subcategory,
      allocation: latest.allocation,
      uses: latest.uses,
    })
    .from(latest)
    .where(eq(latest.rn, 1))
    .orderBy(desc(latest.uses), latest.vendor)
    .all();
  const subcategories = db
    .select({ category: categories.name, subcategory: t.subcategory, uses: count() })
    .from(t)
    .innerJoin(categories, eq(categories.id, t.categoryId))
    .where(and(isNull(t.deletedAt), ne(t.subcategory, ""), mine))
    .groupBy(categories.name, t.subcategory)
    .orderBy(desc(count()))
    .all();
  const accounts = db
    .select({ account: t.account, uses: count() })
    .from(t)
    .where(and(isNull(t.deletedAt), ne(t.account, ""), mine))
    .groupBy(t.account)
    .orderBy(desc(count()))
    .all();
  const categoryUse = db
    .select({ category_id: t.categoryId, uses: count() })
    .from(t)
    .where(and(isNull(t.deletedAt), gte(t.date, sql`date('now', '-365 days')`), mine))
    .groupBy(t.categoryId)
    .orderBy(desc(count()))
    .all();
  // Saved-but-unused subcategories (Settings → Categories) are offered too, after the used ones.
  const saved = savedSubcategories(db)
    .filter(
      (s) =>
        !subcategories.some(
          (u) => u.category === s.category && u.subcategory.toLowerCase() === s.subcategory.toLowerCase(),
        ),
    )
    .map((s) => ({ ...s, uses: 0 }));
  return { vendors, subcategories: [...subcategories, ...saved], accounts, category_use: categoryUse };
}

// ======================= undo (reversal.ts) =======================

export const RESTORABLE_ENTRY_FIELDS = [
  "property_id",
  "date",
  "amount",
  "category_id",
  "subcategory",
  "vendor",
  "allocation",
  "description",
  "account",
  "reference",
  "needs_review",
  "review_note",
  "possible_depreciation",
  "depreciation_note",
  "recurring_id",
] as const satisfies readonly (keyof z.output<typeof transactionPatch>)[];
export const ENTRY_FIELDS_NOT_RESTORED = [
  // names for property_id and category_id
  "property",
  "category",
  // how to write, not what was written
  "refund",
  "expected_updated_at",
] as const satisfies readonly (keyof z.output<typeof transactionPatch>)[];

export const ledgerAudits = {
  "transaction:create": ({ entityId: id }) =>
    id ? { describe: `Delete transaction #${id}`, run: (db, a) => deleteTransaction(db, a, id) } : null,
  // no id: a category merge names no single entry
  "transaction:update": ({ entityId: id, changes }) =>
    id
      ? putBack(changes, RESTORABLE_ENTRY_FIELDS, `on transaction #${id}`, (db, a, patch) => {
          // refund:true skips the sign check: we're restoring values that were valid before
          updateTransaction(db, a, id, { ...patch, refund: true });
          if (Array.isArray(changes.mortgage_statement)) restoreMortgageLink(db, id, changes.mortgage_statement[0]);
          if (Array.isArray(changes.utility_amounts)) restoreUtilityLinks(db, id, changes.utility_amounts[0]);
        })
      : null,
  "transaction:delete": ({ entityId: id }) =>
    id ? { describe: `Restore transaction #${id}`, run: (db, a) => restoreTransaction(db, a, id) } : null,
  "transaction:restore": ({ entityId: id }) =>
    id ? { describe: `Delete transaction #${id} again`, run: (db, a) => deleteTransaction(db, a, id) } : null,
  "transaction:bulk_create": ({ changes }) => {
    const ids = (changes.ids ?? changes.transactions) as number[] | undefined;
    if (!ids?.length) return null;
    return {
      describe: `Delete the ${ids.length} transaction(s) that were added`,
      run: (db, a) => {
        const live = db
          .select({ id: t.id })
          .from(t)
          .where(and(ownedIds(db, t, ids), isNull(t.deletedAt)))
          .all();
        bulkDelete(
          db,
          a,
          live.map((r) => r.id),
        );
      },
    };
  },
} satisfies Audits;
