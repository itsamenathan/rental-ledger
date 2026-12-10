import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  not,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { AnyColumn } from "drizzle-orm";
import { z } from "zod";
import { tx, type DB } from "../db.ts";
import { RESERVED_PROPERTY_SLUGS, slugProblem, uniqueSlug } from "../slugs.ts";
import { PROPERTY_TYPES } from "../worksheet.ts";
import {
  attachments,
  auditLog,
  categories,
  properties,
  subcategories as subcategoriesTable,
  transactions,
  users,
} from "../db/schema.ts";
import { POSSIBLE_DUPLICATE_DAYS } from "./duplicate-window.ts";
import { isFeeSource, notFeeImport } from "./fee-sources.ts";
import {
  AppError,
  audit,
  badRequest,
  cents,
  diff,
  notFound,
  requireAdminWrite,
  requireWrite,
  type Actor,
} from "../context.ts";
import {
  defaultReceiptPolicy,
  missingReceiptIds,
  needsReceipt,
  RECEIPT_POLICIES,
  type ReceiptPolicy,
} from "./receipts.ts";
import { currentPortfolioId, ownPropertyId } from "../portfolio.ts";
import { claimUploads, uploadIds } from "./uploads.ts";
import { assertSeriesFits, autoLinkEntry } from "./recurring.ts";
import { valuesBefore, type Audits } from "./reversal.ts";

// ======================= shared schema bits =======================

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .refine((s) => !Number.isNaN(Date.parse(s + "T00:00:00Z")), "Invalid date");
const money = z
  .number()
  .finite()
  .refine((n) => Math.abs(n) < 1e9, "Amount too large");
const allocation = z.enum(["direct", "indirect"]).nullable();

/**
 * Parse a PATCH body. zod 4 still fills in `.default()` values inside `.partial()`, which would reset every field
 * that wasn't sent (e.g. a receipt-rule change clearing a category's default allocation), so keep only sent keys.
 */
function parsePatch<T extends z.ZodObject>(schema: T, raw: unknown): Partial<z.output<T>> {
  const parsed = schema.partial().parse(raw) as Record<string, unknown>;
  const sent = raw && typeof raw === "object" ? raw : {};
  return Object.fromEntries(Object.entries(parsed).filter(([k]) => k in sent)) as Partial<z.output<T>>;
}

// ======================= properties =======================

/**
 * What the tax worksheet asks about a property beyond its name and street address. All optional; stored
 * together in `properties.worksheet_details`, sent and returned as plain property fields.
 */
const worksheetDetails = {
  city: z.string().trim().max(100).default(""),
  state: z.string().trim().max(50).default(""),
  zip: z.string().trim().max(20).default(""),
  property_type: z
    .number()
    .int()
    .refine((n) => n in PROPERTY_TYPES, "Unknown property type")
    .nullable()
    .default(null)
    .describe(
      `Tax worksheet property type: ${Object.entries(PROPERTY_TYPES)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ")}`,
    ),
};
const detailsSchema = z.object(worksheetDetails);
type WorksheetDetails = z.output<typeof detailsSchema>;
const NO_DETAILS = detailsSchema.parse({});
const DETAIL_KEYS = Object.keys(worksheetDetails) as (keyof WorksheetDetails)[];

export const propertyInput = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    // "all" means every property in API/MCP filters, and a bare number would be read as an id
    .refine((n) => n.toLowerCase() !== "all" && !/^\d+$/.test(n), 'Pick another name (not "all" or a number)'),
  /** Web address within the portfolio (/<portfolio>/<slug>/…); made from the name when left out, kept on rename */
  slug: z.string().trim().toLowerCase().max(64).optional(),
  address: z.string().trim().max(300).default("").describe("Street address"),
  ...worksheetDetails,
  notes: z.string().max(5000).default(""),
  archived: z.boolean().default(false),
  state_tax_location_id: z
    .string()
    .trim()
    .max(50)
    .default("")
    .describe("The state sales-tax Location ID this property's quarterly return is filed under"),
});

type PropertyRow = typeof properties.$inferSelect;

const toProperty = (r: PropertyRow) => ({
  id: r.id,
  name: r.name,
  slug: r.slug,
  address: r.address,
  ...NO_DETAILS,
  ...(r.worksheetDetails as Partial<WorksheetDetails>),
  notes: r.notes,
  archived: r.archived,
  state_tax_location_id: r.stateTaxLocationId,
});
export type Property = ReturnType<typeof toProperty>;

/** The details to store when any was sent: the stored ones with the sent ones over them, blanks left out. */
function detailValues(p: Partial<WorksheetDetails>, current: Partial<WorksheetDetails>) {
  if (!DETAIL_KEYS.some((k) => p[k] !== undefined)) return undefined;
  return Object.fromEntries(
    DETAIL_KEYS.map((k) => [k, p[k] !== undefined ? p[k] : current[k]] as const).filter(
      ([k, v]) => v !== undefined && v !== NO_DETAILS[k],
    ),
  );
}

const propertyValues = (p: Partial<z.infer<typeof propertyInput>>, current: Partial<WorksheetDetails> = {}) => ({
  worksheetDetails: detailValues(p, current),
  name: p.name,
  slug: p.slug,
  address: p.address,
  notes: p.notes,
  archived: p.archived,
  stateTaxLocationId: p.state_tax_location_id,
});

const byName = (col: typeof properties.name | typeof categories.name, name: string) =>
  eq(sql`lower(${col})`, name.trim().toLowerCase());

/** Properties of the current portfolio. */
const inPortfolio = (db: DB) => eq(properties.portfolioId, currentPortfolioId(db));

const propertyBySlug = (db: DB, slug: string) =>
  db
    .select({ id: properties.id })
    .from(properties)
    .where(and(eq(properties.slug, slug), inPortfolio(db)))
    .get();

/** A typed web address for property `id` (null = new): well formed, not a portfolio page, not another property's. */
function checkPropertySlug(db: DB, id: number | null, slug: string) {
  const why = slugProblem(slug, RESERVED_PROPERTY_SLUGS);
  if (why) throw badRequest(why);
  const other = propertyBySlug(db, slug);
  if (other && other.id !== id) throw badRequest("Another property already uses that web address");
}

export function listProperties(db: DB) {
  return db
    .select()
    .from(properties)
    .where(inPortfolio(db))
    .orderBy(properties.archived, properties.name)
    .all()
    .map(toProperty);
}

export function getProperty(db: DB, id: number) {
  const r = db
    .select()
    .from(properties)
    .where(and(eq(properties.id, id), inPortfolio(db)))
    .get();
  if (!r) throw notFound("Property");
  return toProperty(r);
}

export function createProperty(db: DB, actor: Actor | null, raw: unknown) {
  if (actor) requireWrite(actor);
  const p = propertyInput.parse(raw);
  if (
    db
      .select({ id: properties.id })
      .from(properties)
      .where(and(byName(properties.name, p.name), inPortfolio(db)))
      .get()
  )
    throw badRequest("A property with that name already exists");
  if (p.slug != null) checkPropertySlug(db, null, p.slug);
  const slug = p.slug ?? uniqueSlug(p.name, RESERVED_PROPERTY_SLUGS, (s) => !!propertyBySlug(db, s), "property");
  const { id } = db
    .insert(properties)
    .values({ ...propertyValues(p), name: p.name, slug, portfolioId: currentPortfolioId(db) })
    .returning({ id: properties.id })
    .get();
  audit(db, actor, "create", "property", id, p);
  return getProperty(db, id);
}

export function updateProperty(db: DB, actor: Actor, id: number, raw: unknown) {
  requireWrite(actor);
  const before = getProperty(db, id);
  const p = parsePatch(propertyInput, raw);
  if (p.slug != null) checkPropertySlug(db, id, p.slug);
  if (Object.keys(p).length) db.update(properties).set(propertyValues(p, before)).where(eq(properties.id, id)).run();
  const after = getProperty(db, id);
  audit(db, actor, "update", "property", id, diff(before, after));
  return after;
}

/** The word that asks a read for every property added up (`property=all`). */
export const ALL_PROPERTIES = "all";

const isAll = (ref: unknown) => typeof ref === "string" && ref.trim().toLowerCase() === ALL_PROPERTIES;

/**
 * One property, from a numeric id or a (case-insensitive) name. When none is given and only one active property
 * exists, that one is used; with several, the caller must say which (400). Every write and every per-property read
 * (calendar, occupancy, tax year, manager paperwork, tax report) goes through this.
 */
export function resolvePropertyId(db: DB, ref: number | string | null | undefined): number {
  if (ref == null || ref === "") {
    const rows = db
      .select({ id: properties.id })
      .from(properties)
      .where(and(eq(properties.archived, false), inPortfolio(db)))
      .orderBy(properties.id)
      .all();
    if (rows.length === 1) return rows[0]!.id;
    if (rows.length === 0) throw badRequest("No properties exist yet; create one first");
    throw badRequest("Several properties exist; pass property (name or id). See get_overview / GET /api/properties");
  }
  if (isAll(ref)) throw badRequest('This works on one property at a time; pass a property name or id, not "all"');
  const row = db
    .select({ id: properties.id })
    .from(properties)
    .where(
      and(
        typeof ref === "number" || /^\d+$/.test(ref) ? eq(properties.id, Number(ref)) : byName(properties.name, ref),
        inPortfolio(db),
      ),
    )
    .get();
  if (!row) throw badRequest(`Unknown property: ${ref}`);
  return row.id;
}

/**
 * Scope for reads that can add up every property (totals, transaction lists, To do, recurring, files): a property
 * id, or undefined for all of them, which must be asked for with "all". Missing works like resolvePropertyId (the
 * sole active property, else 400), so nothing is summed across properties by accident.
 */
export function resolvePropertyScope(db: DB, ref: number | string | null | undefined): number | undefined {
  return isAll(ref) ? undefined : resolvePropertyId(db, ref);
}

// ======================= categories =======================

export const categoryInput = z.object({
  name: z.string().trim().min(1).max(60),
  kind: z.enum(["income", "expense"]),
  default_allocation: allocation.default(null),
  description: z.string().max(1000).default(""),
  sort_order: z.number().int().default(0),
  archived: z.boolean().default(false),
  // No zod defaults on these two: createCategory picks the default.
  receipt_policy: z
    .enum(RECEIPT_POLICIES)
    .optional()
    .describe("When to ask for a receipt: always (any amount), threshold (default) or never"),
  receipt_min: money
    .positive()
    .nullable()
    .optional()
    .describe("Dollar threshold for receipt_policy 'threshold'; null = the app default ($75)"),
});

export interface Category {
  id: number;
  name: string;
  kind: "income" | "expense";
  default_allocation: "direct" | "indirect" | null;
  description: string;
  sort_order: number;
  archived: boolean;
  receipt_policy: ReceiptPolicy;
  /** dollars; null = the app default */
  receipt_min: number | null;
}

const categoryCols = {
  id: categories.id,
  name: categories.name,
  kind: categories.kind,
  default_allocation: categories.defaultAllocation,
  description: categories.description,
  sort_order: categories.sortOrder,
  archived: categories.archived,
  receipt_policy: categories.receiptPolicy,
  receipt_min: sql<number | null>`${categories.receiptMinCents} / 100.0`,
};

const categoryValues = (c: Partial<z.infer<typeof categoryInput>>) => ({
  name: c.name,
  kind: c.kind,
  defaultAllocation: c.default_allocation,
  description: c.description,
  sortOrder: c.sort_order,
  archived: c.archived,
  receiptPolicy: c.receipt_policy,
  receiptMinCents: c.receipt_min === undefined ? undefined : c.receipt_min == null ? null : cents(c.receipt_min),
});

/** Categories of the current portfolio. */
export const categoriesInPortfolio = (db: DB) => eq(categories.portfolioId, currentPortfolioId(db));

export function listCategories(db: DB, includeArchived = true): Category[] {
  return db
    .select(categoryCols)
    .from(categories)
    .where(and(categoriesInPortfolio(db), includeArchived ? undefined : eq(categories.archived, false)))
    .orderBy(desc(categories.kind), categories.sortOrder, categories.name)
    .all();
}

export function getCategory(db: DB, id: number): Category {
  const r = db
    .select(categoryCols)
    .from(categories)
    .where(and(eq(categories.id, id), categoriesInPortfolio(db)))
    .get();
  if (!r) throw notFound("Category");
  return r;
}

export function createCategory(db: DB, actor: Actor | null, raw: unknown) {
  if (actor) requireWrite(actor);
  const c = categoryInput.parse(raw);
  if (
    db
      .select({ id: categories.id })
      .from(categories)
      .where(and(byName(categories.name, c.name), categoriesInPortfolio(db)))
      .get()
  )
    throw badRequest("Category already exists");
  const { id } = db
    .insert(categories)
    .values({
      ...categoryValues(c),
      portfolioId: currentPortfolioId(db),
      name: c.name,
      kind: c.kind,
      receiptPolicy: c.receipt_policy ?? defaultReceiptPolicy(c.name),
    })
    .returning({ id: categories.id })
    .get();
  audit(db, actor, "create", "category", id, c);
  return getCategory(db, id);
}

function usageCount(db: DB, categoryId: number, includeDeleted: boolean) {
  return db
    .select({ n: count() })
    .from(transactions)
    .where(and(eq(transactions.categoryId, categoryId), includeDeleted ? undefined : isNull(transactions.deletedAt)))
    .get()!.n;
}

export function updateCategory(db: DB, actor: Actor, id: number, raw: unknown) {
  requireWrite(actor);
  const before = getCategory(db, id);
  const c = parsePatch(categoryInput, raw);
  if (c.kind && c.kind !== before.kind && usageCount(db, id, false)) {
    throw badRequest("Cannot change income/expense kind of a category that has transactions");
  }
  if (Object.keys(c).length) db.update(categories).set(categoryValues(c)).where(eq(categories.id, id)).run();
  const after = getCategory(db, id);
  audit(db, actor, "update", "category", id, diff(before as never, after as never));
  return after;
}

export function deleteCategory(db: DB, actor: Actor, id: number) {
  requireAdminWrite(actor);
  const before = getCategory(db, id);
  if (usageCount(db, id, true)) throw badRequest("Category has transactions; archive it instead");
  db.delete(categories).where(eq(categories.id, id)).run();
  audit(db, actor, "delete", "category", id, before);
}

export function resolveCategory(db: DB, ref: number | string): Category {
  const row = db
    .select(categoryCols)
    .from(categories)
    .where(
      and(
        typeof ref === "number" || /^\d+$/.test(ref) ? eq(categories.id, Number(ref)) : byName(categories.name, ref),
        categoriesInPortfolio(db),
      ),
    )
    .get();
  if (!row) {
    const names = listCategories(db, false)
      .map((c) => c.name)
      .join(", ");
    throw badRequest(`Unknown category "${ref}". Valid categories: ${names}`);
  }
  return row;
}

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
    .describe("The recurring bill this is a payment of (get_recurring); left out, it joins the one it matches, if any"),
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
    "The recurring bill this is a payment of; null takes it out of its bill",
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

/** Refuse a change made against an older copy of the entry (409 with the current entry as `details.current`). */
function assertUnchanged(current: Transaction, expected: string | null | undefined) {
  if (expected && current.updated_at !== expected) {
    throw new AppError(409, "This entry was changed since it was opened", { current });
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
export const txInPortfolio = (db: DB) => eq(transactions.portfolioId, currentPortfolioId(db));

export function getTransaction(db: DB, id: number): Transaction {
  const r = selectTx(db)
    .where(and(eq(transactions.id, id), isNull(transactions.deletedAt), txInPortfolio(db)))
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
  q: z.string().optional().describe("Search description, vendor, subcategory, reference"),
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
  if (q.ids) where.push(q.ids.length ? inArray(t.id, q.ids) : sql`0`);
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

export function listTransactions(db: DB, raw: unknown) {
  const q = transactionQuery.parse(raw);
  const where = transactionFilters(db, q);
  const order = {
    date_desc: [desc(t.date), desc(t.id)],
    date_asc: [asc(t.date), asc(t.id)],
    // the id breaks ties, so paging through equal amounts or times neither repeats nor skips entries
    amount_desc: [desc(t.amountCents), desc(t.id)],
    amount_asc: [asc(t.amountCents), asc(t.id)],
    updated_desc: [desc(t.updatedAt), desc(t.id)],
  }[q.sort];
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
  const items = selectTx(db)
    .where(where)
    .orderBy(...order)
    .limit(q.limit)
    .offset(q.offset)
    .all();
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

/** Every entry the query matches, read a page at a time (one list call stops at 5000): for exports. */
export function listAllTransactions(db: DB, raw: Record<string, unknown>) {
  const out: ReturnType<typeof listTransactions>["items"] = [];
  const PAGE = 5000;
  for (let offset = 0; ; offset += PAGE) {
    const { items } = listTransactions(db, { ...raw, counts: false, limit: PAGE, offset });
    out.push(...items);
    if (items.length < PAGE) return out;
  }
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
    .where(and(isNull(t.deletedAt), txInPortfolio(db), or(inArray(t.id, roots), inArray(t.linkedTo, roots))))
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

const shiftDate = (iso: string, days: number) =>
  new Date(Date.parse(iso + "T00:00:00Z") + days * 86_400_000).toISOString().slice(0, 10);

/**
 * Possible duplicates of an entry about to be added (the glossary's definition): live entries of the same property
 * with exactly this signed amount, dated within `POSSIBLE_DUPLICATE_DAYS` either side. Payout fee rows never count.
 * `excludeIds` are entries already spoken for (the Manager review's matches). Nearest date first.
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
      and(
        isNull(t.deletedAt),
        txInPortfolio(db),
        eq(t.propertyId, q.propertyId),
        eq(t.amountCents, q.amountCents),
        gte(t.date, shiftDate(q.date, -POSSIBLE_DUPLICATE_DAYS)),
        lte(t.date, shiftDate(q.date, POSSIBLE_DUPLICATE_DAYS)),
        notFeeImport,
        q.excludeIds?.length ? notInArray(t.id, q.excludeIds) : undefined,
      ),
    )
    .all();
  const gap = (d: string) => Math.abs(Date.parse(d + "T00:00:00Z") - Date.parse(q.date + "T00:00:00Z"));
  return rows.sort((a, b) => gap(a.date) - gap(b.date) || a.id - b.id).map((r) => r.id);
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
      const row = selectTx(db).where(eq(transactions.id, prior.id)).get();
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
  const p = transactionPatch.parse(raw);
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
  let recurringId = p.recurring_id;
  if (recurringId != null) assertSeriesFits(db, recurringId, propertyId ?? before.property_id);
  const moved = (propertyId ?? before.property_id) !== before.property_id || category.id !== before.category_id;
  if (recurringId === undefined && moved && before.recurring_id != null) recurringId = null;

  return tx(db, () => {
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
      .where(eq(t.id, id))
      .run();
    claimUploads(db, actor, id, uploadsOf(raw));
    // An entry that wasn't in a bill (or was just taken out of one by a move) may now match one.
    // (the entry form sends every field, so compare with what was there)
    const norm = (x: string) => x.trim().toLowerCase();
    const renamed =
      (p.vendor !== undefined && norm(p.vendor) !== norm(before.vendor)) ||
      (p.subcategory !== undefined && norm(p.subcategory) !== norm(before.subcategory));
    if (p.recurring_id === undefined && ((before.recurring_id == null && (renamed || moved)) || recurringId === null))
      autoLinkEntry(db, id);
    const after = getTransaction(db, id);
    const { updated_at: _a, updated_by: _b, ...b } = before;
    const { updated_at: _c, updated_by: _d, ...a } = after;
    audit(db, actor, "update", "transaction", id, diff(b, a));
    syncFeeRows(db, actor, id, after);
    return after;
  });
}

/**
 * A payout's fee and its add-back (`payout-fees.ts`) sit on their deposit's date and property and cancel out. After an
 * edit, keep it that way: a deposit moved to another date or property takes its fee rows along, and changing one half
 * of a pair changes the other to match (the add-back is always the fee, positive).
 */
function syncFeeRows(db: DB, actor: Actor, id: number, row: Transaction) {
  const rowCents = Math.round(row.amount * 100);
  const want = new Map<number, { propertyId: number; date: string; amountCents?: number }>();
  for (const child of db
    .select({ id: t.id, source: t.source })
    .from(t)
    .where(and(eq(t.linkedTo, id), isNull(t.deletedAt), txInPortfolio(db)))
    .all())
    if (isFeeSource(child.source)) want.set(child.id, { propertyId: row.property_id, date: row.date });
  const partner = feePartner(db, id, false);
  if (partner != null) want.set(partner, { propertyId: row.property_id, date: row.date, amountCents: -rowCents });
  for (const [otherId, set] of want) {
    const before = getTransaction(db, otherId);
    const beforeCents = Math.round(before.amount * 100);
    if (
      before.property_id === set.propertyId &&
      before.date === set.date &&
      (set.amountCents == null || beforeCents === set.amountCents)
    )
      continue;
    // The fee stays an expense and the add-back income (not even refund=true turns them around): otherwise the pair
    // would still cancel out but both would be on the wrong side of the books.
    if (
      set.amountCents != null &&
      set.amountCents !== 0 &&
      Math.sign(set.amountCents) !== (before.kind === "income" ? 1 : -1)
    )
      throw badRequest(
        "A payout fee is negative and its add-back positive, the same amount. Change the amount, not its sign; delete both if the fee shouldn't be there.",
      );
    db.update(t)
      .set({ ...set, updatedBy: actor.user.id, updatedAt: nowIso })
      .where(eq(t.id, otherId))
      .run();
    const after = getTransaction(db, otherId);
    const { updated_at: _a, updated_by: _b, ...b } = before;
    const { updated_at: _c, updated_by: _d, ...a } = after;
    audit(db, actor, "update", "transaction", otherId, diff(b, a));
  }
}

/**
 * The other half of a payout-fee pair (`payout-fees.ts`: the fee expense and its income add-back), live or deleted.
 * The two are deleted and restored together, so a payout never counts only one of them.
 */
function feePartner(db: DB, id: number, deleted: boolean) {
  const row = db
    .select({ source: t.source, ext: t.externalId, linkedTo: t.linkedTo })
    .from(t)
    .where(and(eq(t.id, id), txInPortfolio(db)))
    .get();
  if (!row?.ext || !isFeeSource(row.source)) return undefined;
  const m = /^(.*):(fee|gross)$/.exec(row.ext);
  if (!m) return undefined;
  return db
    .select({ id: t.id })
    .from(t)
    .where(
      and(
        eq(t.externalId, `${m[1]}:${m[2] === "fee" ? "gross" : "fee"}`),
        deleted ? isNotNull(t.deletedAt) : isNull(t.deletedAt),
        txInPortfolio(db),
      ),
    )
    .get()?.id;
}

/** Payout fee rows (`payout-fees.ts`) that belong with this deposit, live or deleted. */
function feeChildren(db: DB, id: number, deleted: boolean) {
  return db
    .select({ id: t.id, source: t.source, ext: t.externalId, deletedAt: t.deletedAt })
    .from(t)
    .where(and(eq(t.linkedTo, id), deleted ? isNotNull(t.deletedAt) : isNull(t.deletedAt), txInPortfolio(db)))
    .all()
    .filter((r) => isFeeSource(r.source));
}

/**
 * Delete an entry. A payout fee goes with its add-back, and a deposit takes its fee and add-back along: without the
 * deposit they'd make the income look like the gross of a payout that isn't there. All of them share one deleted_at,
 * which is how restoring the deposit finds them again.
 */
export function deleteTransaction(db: DB, actor: Actor, id: number, expectedUpdatedAt?: string | null) {
  requireWrite(actor);
  return tx(db, () => {
    const before = getTransaction(db, id);
    assertUnchanged(before, expectedUpdatedAt);
    const partner = feePartner(db, id, false);
    const linked = feeChildren(db, id, false).map((r) => r.id);
    const stamp = new Date().toISOString();
    for (const rowId of [id, ...(partner ? [partner] : []), ...linked]) {
      const row = rowId === id ? before : getTransaction(db, rowId);
      db.update(t).set({ deletedAt: stamp, updatedBy: actor.user.id }).where(eq(t.id, rowId)).run();
      audit(db, actor, "delete", "transaction", rowId, row);
    }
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
      .select({ deletedAt: t.deletedAt, source: t.source, ext: t.externalId })
      .from(t)
      .where(and(eq(t.id, id), txInPortfolio(db)))
      .get();
    if (!row) throw notFound(`Deleted transaction ${id}`);
    if (row.deletedAt == null) return getTransaction(db, id);
    // Adding a payout's fees again frees the old rows' external ids (`commitPayoutFees`): new rows replaced them.
    if (isFeeSource(row.source) && !row.ext)
      throw badRequest(
        "This fee entry was replaced when its payout was imported again, so restoring it would count the fee twice.",
      );
    const partner = feePartner(db, id, true);
    // A deposit's fee rows deleted along with it (same deleted_at) come back too, unless a new import replaced them.
    const linked = feeChildren(db, id, true)
      .filter((r) => r.deletedAt === row.deletedAt && r.ext)
      .map((r) => r.id);
    for (const rowId of [id, ...(partner ? [partner] : []), ...linked]) {
      db.update(t).set({ deletedAt: null, updatedBy: actor.user.id }).where(eq(t.id, rowId)).run();
      audit(db, actor, "restore", "transaction", rowId);
    }
    return getTransaction(db, id);
  });
}

// ---------- bulk ----------

export const bulkInput = z.object({
  transactions: z.array(z.unknown()).min(1).max(5000),
  dry_run: z.boolean().default(false),
  skip_duplicates: z.boolean().default(true).describe("Skip rows that look like existing transactions"),
  needs_review: z.boolean().optional().describe("Force needs_review on every row (e.g. for agent-categorized imports)"),
});

export interface BulkRowResult {
  index: number;
  status: "created" | "would_create" | "duplicate" | "error";
  id?: number;
  duplicate_of?: number[];
  error?: string;
}

/** Find likely duplicates: same external_id, or same property+date+amount (and same reference when both have one). */
function findDuplicates(db: DB, row: PreparedRow): number[] {
  if (row.externalId) {
    const r = withExternalId(db, row.externalId);
    if (r) return [r.id];
  }
  return db
    .select({ id: t.id, reference: t.reference })
    .from(t)
    .where(
      and(
        isNull(t.deletedAt),
        eq(t.propertyId, row.propertyId),
        eq(t.date, row.date),
        eq(t.amountCents, row.amountCents),
        // A payout's fee and add-back aren't bank lines: a real entry of the same amount isn't their duplicate.
        notFeeImport,
      ),
    )
    .all()
    .filter((r) => !row.reference || !r.reference || r.reference === row.reference)
    .map((r) => r.id);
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
            s.date === row.date &&
            s.amountCents === row.amountCents &&
            s.propertyId === row.propertyId &&
            (!s.reference || !row.reference || s.reference === row.reference) &&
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
  if (input.dry_run) run();
  else
    tx(db, () => {
      run();
      const created = results.filter((r) => r.status === "created").map((r) => r.id);
      if (created.length) audit(db, actor, "bulk_create", "transaction", null, { ids: created });
    });
  const count = (s: BulkRowResult["status"]) => results.filter((r) => r.status === s).length;
  return {
    dry_run: input.dry_run,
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

/** What a bulk change can touch, as it was before: the app's Undo sends these back through `changes`. */
const SNAPSHOT_KEYS = [
  "property_id",
  "category_id",
  "subcategory",
  "vendor",
  "allocation",
  "needs_review",
  "review_note",
  "possible_depreciation",
  "depreciation_note",
  "recurring_id",
] as const;
type Snapshot = Pick<Transaction, (typeof SNAPSHOT_KEYS)[number]> & { id: number; expected_updated_at: string };

/**
 * The same change to many entries (`ids` + `patch`), or a change per entry (`changes`). All or nothing: when any entry
 * can't take it, nothing is saved and the 400's `details.failures` names each one (`{id, error}`), so the app can say
 * which and offer to leave them out. Returns `before`, each entry's editable fields as they were (with the
 * `updated_at` they now have as `expected_updated_at`, so an Undo after someone else's edit is refused, not lost).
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
      return Object.fromEntries([["id", id], ...SNAPSHOT_KEYS.map((k) => [k, row[k]])]) as Snapshot;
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
      throw new AppError(400, `${n} ${n === 1 ? "entry" : "entries"} can't take this change: ${failures[0]!.error}`, {
        failures,
      });
    }
    for (const b of before) b.expected_updated_at = getTransaction(db, b.id).updated_at;
    return { updated: changes.map((c) => c.id), before };
  });
}

export function bulkDelete(db: DB, actor: Actor, ids: number[]) {
  requireWrite(actor);
  return tx(db, () => {
    // A fee pair goes together, and with its deposit: they may be on the list too.
    const gone = new Set<number>();
    for (const id of ids) {
      if (gone.has(id)) continue;
      const r = deleteTransaction(db, actor, id);
      gone.add(id);
      if (r.partner_id) gone.add(r.partner_id);
      for (const linked of r.linked_ids ?? []) gone.add(linked);
    }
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
  const saved = db
    .select({ category: categories.name, subcategory: subcategoriesTable.name })
    .from(subcategoriesTable)
    .innerJoin(categories, eq(categories.id, subcategoriesTable.categoryId))
    .where(categoriesInPortfolio(db))
    .all()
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

export const RESTORABLE_CATEGORY_FIELDS = [
  "name",
  "kind",
  "default_allocation",
  "description",
  "sort_order",
  "archived",
  "receipt_policy",
  "receipt_min",
] as const satisfies readonly (keyof z.output<typeof categoryInput>)[];

export const RESTORABLE_PROPERTY_FIELDS = [
  "name",
  "address",
  "city",
  "state",
  "zip",
  "property_type",
  "notes",
  "archived",
  "state_tax_location_id",
] as const satisfies readonly (keyof z.output<typeof propertyInput>)[];
/** The web address isn't put back (#90). */
export const PROPERTY_FIELDS_NOT_RESTORED = ["slug"] as const satisfies readonly (keyof z.output<
  typeof propertyInput
>)[];

export const ledgerAudits = {
  "transaction:create": ({ entityId: id }) =>
    id ? { describe: `Delete transaction #${id}`, run: (db, a) => deleteTransaction(db, a, id) } : null,
  "transaction:update": ({ entityId: id, changes }) => {
    // a category merge names no single entry
    if (!id) return null;
    const patch = valuesBefore(changes, RESTORABLE_ENTRY_FIELDS);
    if (!Object.keys(patch).length) return null;
    return {
      describe: `Put back ${Object.keys(patch).join(", ")} on transaction #${id}`,
      // refund:true skips the sign check: we're restoring values that were valid before
      run: (db, a) => updateTransaction(db, a, id, { ...patch, refund: true }),
    };
  },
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
          .where(and(inArray(t.id, ids), isNull(t.deletedAt)))
          .all();
        bulkDelete(
          db,
          a,
          live.map((r) => r.id),
        );
      },
    };
  },

  "category:create": ({ entityId: id }) =>
    id ? { describe: "Delete the category (only if unused)", run: (db, a) => deleteCategory(db, a, id) } : null,
  "category:update": ({ entityId: id, changes }) => {
    if (!id) return null;
    const patch = valuesBefore(changes, RESTORABLE_CATEGORY_FIELDS);
    return Object.keys(patch).length
      ? {
          describe: `Put back ${Object.keys(patch).join(", ")} on the category`,
          run: (db, a) => updateCategory(db, a, id, patch),
        }
      : null;
  },
  "category:delete": null,

  "property:create": null,
  "property:update": ({ entityId: id, changes }) => {
    if (!id) return null;
    const patch = valuesBefore(changes, RESTORABLE_PROPERTY_FIELDS);
    return Object.keys(patch).length
      ? {
          describe: `Put back ${Object.keys(patch).join(", ")} on the property`,
          run: (db, a) => updateProperty(db, a, id, patch),
        }
      : null;
  },
} satisfies Audits;
