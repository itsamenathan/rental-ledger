/**
 * Categories, their subcategories and the category tree: creating and editing categories, saved subcategories,
 * renaming/merging, removing, and deleting a category by moving its transactions elsewhere. Subcategories live as
 * text on transactions (the Grist layout); the subcategories table only remembers names so they can be offered before
 * first use.
 */
import { and, count, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { tx, type DB } from "../db.ts";
import { categories, subcategories, transactions } from "../db/schema.ts";
import {
  audit,
  badRequest,
  cents,
  diff,
  dollars,
  notFound,
  requireAdminWrite,
  requireWrite,
  type Actor,
} from "../context.ts";
import { owned, ownedId, ownedIds } from "../ownership.ts";
import { currentPortfolioId } from "../portfolio.ts";
import { allocation, byName, money } from "./fields.ts";
import { txInPortfolio } from "./ledger.ts";
import { parsePatch } from "./patch.ts";
import { defaultReceiptPolicy, RECEIPT_POLICIES, type ReceiptPolicy } from "./receipts.ts";
import { putBack, type Audits } from "./reversal.ts";

const t = transactions;
const ref = z.union([z.number().int(), z.string().min(1)]);
const subName = z.string().trim().min(1, "Name is required").max(60);
const lower = (s: string) => s.trim().toLowerCase();
const sameSub = (name: string) => eq(sql`lower(${t.subcategory})`, lower(name));

export interface SubcategoryInfo {
  category_id: number;
  name: string;
  count: number;
  saved: boolean;
  /** own receipt rule; null = same as the category */
  receipt_policy: ReceiptPolicy | null;
  /** dollars, for 'threshold'; null = the category's amount */
  receipt_min: number | null;
}

/** Every subcategory per category: saved ones plus any used on transactions, with transaction counts and rules. */
export function listSubcategories(db: DB): SubcategoryInfo[] {
  const used = db
    .select({ category_id: t.categoryId, name: t.subcategory, count: count() })
    .from(t)
    .where(and(sql`${t.deletedAt} IS NULL`, sql`${t.subcategory} <> ''`, txInPortfolio(db)))
    .groupBy(t.categoryId, t.subcategory)
    .all();
  const saved = db
    .select({
      categoryId: subcategories.categoryId,
      name: subcategories.name,
      receiptPolicy: subcategories.receiptPolicy,
      receiptMinCents: subcategories.receiptMinCents,
    })
    .from(subcategories)
    .innerJoin(categories, eq(categories.id, subcategories.categoryId))
    .where(categoriesInPortfolio(db))
    .all();
  const out = new Map<string, SubcategoryInfo>();
  const none = { saved: false, receipt_policy: null, receipt_min: null };
  for (const u of used) {
    const k = `${u.category_id}|${lower(u.name)}`;
    const prev = out.get(k);
    // differently-cased variants: keep the most used spelling, add up counts
    if (prev) out.set(k, { ...prev, name: u.count > prev.count ? u.name : prev.name, count: prev.count + u.count });
    else out.set(k, { category_id: u.category_id, name: u.name, count: u.count, ...none });
  }
  for (const s of saved) {
    const k = `${s.categoryId}|${lower(s.name)}`;
    const prev = out.get(k);
    const rule = { saved: true, receipt_policy: s.receiptPolicy, receipt_min: dollars(s.receiptMinCents) };
    out.set(k, prev ? { ...prev, ...rule } : { category_id: s.categoryId, name: s.name, count: 0, ...rule });
  }
  return [...out.values()].sort(
    (a, b) => a.category_id - b.category_id || b.count - a.count || a.name.localeCompare(b.name),
  );
}

/** Transaction counts per category (live transactions only). */
export function categoryUsage(db: DB) {
  return db
    .select({ category_id: t.categoryId, count: count() })
    .from(t)
    .where(and(sql`${t.deletedAt} IS NULL`, txInPortfolio(db)))
    .groupBy(t.categoryId)
    .all();
}

function savedRow(db: DB, categoryId: number, name: string) {
  return db
    .select()
    .from(subcategories)
    .where(and(eq(subcategories.categoryId, categoryId), eq(sql`lower(${subcategories.name})`, lower(name))))
    .get();
}

/** A saved subcategory as it was, in rename and removal audit entries, so their undo can put it back. */
interface SavedSubcategory {
  name: string;
  receipt_policy: string | null;
  /** dollars */
  receipt_min: number | null;
}
const savedState = (row: typeof subcategories.$inferSelect | undefined): SavedSubcategory | null =>
  row ? { name: row.name, receipt_policy: row.receiptPolicy, receipt_min: dollars(row.receiptMinCents) } : null;

function touch(actor: Actor) {
  return { updatedAt: sql`strftime('%Y-%m-%dT%H:%M:%fZ','now')`, updatedBy: actor.user.id };
}

// ---------- categories ----------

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
/** Categories of the current portfolio (`ownership.ts`). */
export const categoriesInPortfolio = (db: DB) => owned(db, categories);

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
    .where(ownedId(db, categories, id))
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
  if (Object.keys(c).length)
    db.update(categories)
      .set(categoryValues(c))
      .where(ownedId(db, categories, id))
      .run();
  const after = getCategory(db, id);
  audit(db, actor, "update", "category", id, diff(before as never, after as never));
  return after;
}

export function deleteCategory(db: DB, actor: Actor, id: number) {
  requireAdminWrite(actor);
  const before = getCategory(db, id);
  if (usageCount(db, id, true)) throw badRequest("Category has transactions; archive it instead");
  db.delete(categories)
    .where(ownedId(db, categories, id))
    .run();
  audit(db, actor, "delete", "category", id, before);
}

export function resolveCategory(db: DB, ref: number | string): Category {
  const row = db
    .select(categoryCols)
    .from(categories)
    .where(
      typeof ref === "number" || /^\d+$/.test(ref)
        ? ownedId(db, categories, Number(ref))
        : and(byName(categories.name, ref), owned(db, categories)),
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

// ---------- subcategories ----------

/** Saved subcategory names with their category's name, for quick entry's suggestions. */
export function savedSubcategories(db: DB) {
  return db
    .select({ category: categories.name, subcategory: subcategories.name })
    .from(subcategories)
    .innerJoin(categories, eq(categories.id, subcategories.categoryId))
    .where(categoriesInPortfolio(db))
    .all();
}

export const addSubcategoryInput = z.object({ category: ref, name: subName });

export function addSubcategory(db: DB, actor: Actor, raw: unknown) {
  requireWrite(actor);
  const p = addSubcategoryInput.parse(raw);
  const cat = resolveCategory(db, p.category);
  const existing = savedRow(db, cat.id, p.name);
  if (existing) return { category_id: cat.id, name: existing.name };
  db.insert(subcategories).values({ categoryId: cat.id, name: p.name }).run();
  audit(db, actor, "create", "subcategory", cat.id, { category: cat.name, name: p.name });
  return { category_id: cat.id, name: p.name };
}

export const renameSubcategoryInput = z.object({ category: ref, from: subName, to: subName });

/** Rename a subcategory on every transaction in the category. Renaming onto an existing name merges them. */
export function renameSubcategory(db: DB, actor: Actor, raw: unknown) {
  requireWrite(actor);
  const p = renameSubcategoryInput.parse(raw);
  const cat = resolveCategory(db, p.category);
  return tx(db, () => {
    const ids = db
      .update(t)
      .set({ subcategory: p.to, ...touch(actor) })
      .where(and(eq(t.categoryId, cat.id), sameSub(p.from)))
      .returning({ id: t.id })
      .all()
      .map((r) => r.id);
    const src = savedRow(db, cat.id, p.from);
    const sameName = lower(p.from) === lower(p.to);
    const dst = sameName ? undefined : savedRow(db, cat.id, p.to);
    // both names' saved rows as they were; a case-only rename has one
    const saved = { from: savedState(src), ...(sameName ? {} : { to: savedState(dst) }) };
    if (src && dst)
      db.delete(subcategories)
        .where(ownedId(db, subcategories, src.id))
        .run();
    else if (src)
      db.update(subcategories)
        .set({ name: p.to })
        .where(ownedId(db, subcategories, src.id))
        .run();
    if (!src && !ids.length) throw badRequest(`No subcategory "${p.from}" in ${cat.name}`);
    audit(db, actor, "rename", "subcategory", cat.id, {
      category: cat.name,
      from: p.from,
      to: p.to,
      transactions: ids,
      saved,
    });
    return { category: cat.name, from: p.from, to: p.to, updated: ids.length };
  });
}

export const removeSubcategoryInput = z.object({
  category: ref,
  name: subName,
  move_to: z.string().trim().max(60).default("").describe("Subcategory to move its transactions to; empty = none"),
});

/** Remove a subcategory: its transactions are moved to another subcategory, or left with none. */
export function removeSubcategory(db: DB, actor: Actor, raw: unknown) {
  requireWrite(actor);
  const p = removeSubcategoryInput.parse(raw);
  if (p.move_to && lower(p.move_to) === lower(p.name)) throw badRequest("Pick a different subcategory to move to");
  const cat = resolveCategory(db, p.category);
  return tx(db, () => {
    const ids = db
      .update(t)
      .set({ subcategory: p.move_to, ...touch(actor) })
      .where(and(eq(t.categoryId, cat.id), sameSub(p.name)))
      .returning({ id: t.id })
      .all()
      .map((r) => r.id);
    const saved = savedState(savedRow(db, cat.id, p.name));
    db.delete(subcategories)
      .where(and(eq(subcategories.categoryId, cat.id), eq(sql`lower(${subcategories.name})`, lower(p.name))))
      .run();
    audit(db, actor, "delete", "subcategory", cat.id, {
      category: cat.name,
      name: p.name,
      moved_to: p.move_to || null,
      transactions: ids,
      saved,
    });
    return { category: cat.name, removed: p.name, moved_to: p.move_to || null, updated: ids.length };
  });
}

export const subcategoryReceiptRuleInput = z.object({
  category: ref,
  name: subName,
  receipt_policy: z
    .enum([...RECEIPT_POLICIES, "inherit"])
    .describe("always | threshold | never, or inherit = same as the category"),
  receipt_min: z
    .number()
    .finite()
    .positive()
    .max(1e9)
    .nullable()
    .optional()
    .describe("Dollar threshold for 'threshold'; null = the category's"),
});

/**
 * Give a subcategory its own receipt rule, or put it back to the category's ("inherit"). A subcategory that's only
 * used on transactions is saved first, so the rule has somewhere to live.
 */
export function setSubcategoryReceiptRule(db: DB, actor: Actor, raw: unknown) {
  requireWrite(actor);
  const p = subcategoryReceiptRuleInput.parse(raw);
  const cat = resolveCategory(db, p.category);
  if (cat.kind !== "expense") throw badRequest("Receipt rules are for expense categories");
  const policy = p.receipt_policy === "inherit" ? null : p.receipt_policy;
  const minCents = policy === "threshold" && p.receipt_min != null ? cents(p.receipt_min) : null;
  return tx(db, () => {
    let row = savedRow(db, cat.id, p.name);
    if (!row) {
      // keep the spelling used on transactions
      const used = listSubcategories(db).find((x) => x.category_id === cat.id && lower(x.name) === lower(p.name));
      row = db
        .insert(subcategories)
        .values({ categoryId: cat.id, name: used?.name ?? p.name })
        .returning()
        .get();
    }
    const before = { receipt_policy: row.receiptPolicy, receipt_min: dollars(row.receiptMinCents) };
    db.update(subcategories)
      .set({ receiptPolicy: policy, receiptMinCents: minCents })
      .where(ownedId(db, subcategories, row.id))
      .run();
    const after = { receipt_policy: policy, receipt_min: dollars(minCents) };
    audit(db, actor, "update", "subcategory", cat.id, {
      category: cat.name,
      name: row.name,
      receipt_policy: [before.receipt_policy, after.receipt_policy],
      receipt_min: [before.receipt_min, after.receipt_min],
    });
    return { category_id: cat.id, category: cat.name, name: row.name, ...after };
  });
}

// ---------- deleting and merging ----------

export const deleteCategoryInput = z.object({
  move_to: ref.optional().describe("Category to move this category's transactions (and subcategories) to"),
});

/** Delete a category. If it has transactions, `move_to` names the category that takes them over (a merge). */
export function deleteCategoryMoving(db: DB, actor: Actor, id: number, raw: unknown = {}) {
  requireAdminWrite(actor);
  const p = deleteCategoryInput.parse(raw ?? {});
  const from = getCategory(db, id);
  if (p.move_to == null) {
    deleteCategory(db, actor, id);
    return { deleted: from.name, moved: 0 };
  }
  const to = resolveCategory(db, p.move_to);
  if (to.id === from.id) throw badRequest("Pick a different category to move to");
  if (to.kind !== from.kind) throw badRequest(`Can't move ${from.kind} transactions into an ${to.kind} category`);
  return tx(db, () => {
    const ids = db
      .update(t)
      .set({ categoryId: to.id, ...touch(actor) })
      .where(eq(t.categoryId, from.id))
      .returning({ id: t.id })
      .all()
      .map((r) => r.id);
    // Subcategories (and their receipt rules) come along, unless the target already has one by that name.
    for (const s of db.select().from(subcategories).where(eq(subcategories.categoryId, from.id)).all())
      if (!savedRow(db, to.id, s.name))
        db.insert(subcategories)
          .values({
            categoryId: to.id,
            name: s.name,
            receiptPolicy: s.receiptPolicy,
            receiptMinCents: s.receiptMinCents,
          })
          .run();
    audit(db, actor, "update", "transaction", null, { category: [from.name, to.name], transactions: ids });
    deleteCategory(db, actor, from.id);
    return { deleted: from.name, moved_to: to.name, moved: ids.length };
  });
}

/** Categories with their transaction counts and subcategories, for the settings screen. */
export function categoryTree(db: DB) {
  const usage = new Map(categoryUsage(db).map((u) => [u.category_id, u.count]));
  const subs = listSubcategories(db);
  return db
    .select({ id: categories.id })
    .from(categories)
    .where(categoriesInPortfolio(db))
    .all()
    .map((c) => ({
      category_id: c.id,
      count: usage.get(c.id) ?? 0,
      subcategories: subs.filter((s) => s.category_id === c.id).map(({ category_id: _c, ...s }) => s),
    }));
}

/** Categories with how many entries use each and their subcategories (list_categories, GET /api/categories). */
export function categoriesWithUse(db: DB, includeArchived: boolean) {
  const tree = new Map(categoryTree(db).map((c) => [c.category_id, c]));
  return listCategories(db, includeArchived).map((c) => ({
    ...c,
    transactions: tree.get(c.id)?.count ?? 0,
    subcategories: tree.get(c.id)?.subcategories ?? [],
  }));
}

// ---------- undo (reversal.ts) ----------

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

/**
 * Put a name's saved subcategory back as it was: its spelling and receipt rule, or, if it wasn't saved, no saved row.
 * A name still used on entries keeps its row, with the category's rule, as if it hadn't been saved.
 */
function putSavedBack(db: DB, categoryId: number, name: string, before: SavedSubcategory | null) {
  const row = savedRow(db, categoryId, name);
  if (before) {
    const values = {
      name: before.name,
      receiptPolicy: before.receipt_policy as ReceiptPolicy | null,
      receiptMinCents: before.receipt_min == null ? null : cents(before.receipt_min),
    };
    if (row)
      db.update(subcategories)
        .set(values)
        .where(ownedId(db, subcategories, row.id))
        .run();
    else
      db.insert(subcategories)
        .values({ categoryId, ...values })
        .run();
    return;
  }
  if (!row) return;
  const used = db
    .select({ id: t.id })
    .from(t)
    .where(and(eq(t.categoryId, categoryId), sameSub(name), isNull(t.deletedAt), txInPortfolio(db)))
    .get();
  if (used)
    db.update(subcategories)
      .set({ receiptPolicy: null, receiptMinCents: null })
      .where(ownedId(db, subcategories, row.id))
      .run();
  else
    db.delete(subcategories)
      .where(ownedId(db, subcategories, row.id))
      .run();
}

/**
 * Put a renamed or removed subcategory's name back on the entries it was on, and the saved subcategories of the names
 * involved back as they were. Entries written before the audit recorded them (`saved` missing) only save the old name.
 */
function restoreSubcategory(
  db: DB,
  actor: Actor,
  categoryId: number,
  name: string,
  ids: number[],
  saved: [string, SavedSubcategory | null][] | undefined,
) {
  requireWrite(actor);
  if (ids.length)
    db.update(t)
      .set({ subcategory: name, ...touch(actor) })
      .where(ownedIds(db, t, ids))
      .run();
  if (saved) for (const [n, before] of saved) putSavedBack(db, categoryId, n, before);
  else if (!savedRow(db, categoryId, name)) db.insert(subcategories).values({ categoryId, name }).run();
  audit(db, actor, "update", "transaction", null, { subcategory: name, transactions: ids });
}

const savedOrNull = (v: unknown) => (v && typeof v === "object" ? (v as SavedSubcategory) : null);

/**
 * The reversal of a rename or a removal: both record the entries that had the old name and, since #90, the saved
 * rows as they were (`saved`): a rename `{from, to?}`, a removal the row or null.
 */
function restoreOldName(categoryId: number | null, changes: Record<string, unknown>, rename: boolean) {
  const name = rename ? changes.from : changes.name;
  const ids = changes.transactions;
  if (typeof name !== "string" || !name || !categoryId || !Array.isArray(ids)) return null;
  let saved: [string, SavedSubcategory | null][] | undefined;
  if ("saved" in changes) {
    const s = changes.saved as Record<string, unknown> | null;
    // the new name first: a rename may have moved the old name's row onto it
    saved =
      rename && s
        ? [
            ...("to" in s && typeof changes.to === "string"
              ? [[changes.to, savedOrNull(s.to)] as [string, SavedSubcategory | null]]
              : []),
            [name, savedOrNull(s.from)],
          ]
        : [[name, savedOrNull(s)]];
  }
  return {
    describe: `Set ${ids.length} transaction(s) back to subcategory "${name}"`,
    run: (db: DB, actor: Actor) => restoreSubcategory(db, actor, categoryId, name, ids as number[], saved),
  };
}

export const categoryAudits = {
  "category:create": ({ entityId: id }) =>
    id ? { describe: "Delete the category (only if unused)", run: (db, a) => deleteCategory(db, a, id) } : null,
  "category:update": ({ entityId: id, changes }) =>
    id
      ? putBack(changes, RESTORABLE_CATEGORY_FIELDS, "on the category", (db, a, patch) =>
          updateCategory(db, a, id, patch),
        )
      : null,
  "category:delete": null,

  "subcategory:create": ({ entityId: id, changes: { name } }) =>
    id && typeof name === "string"
      ? {
          describe: `Remove saved subcategory "${name}"`,
          run: (db, a) => {
            requireWrite(a);
            db.delete(subcategories)
              .where(and(eq(subcategories.categoryId, id), eq(subcategories.name, name)))
              .run();
            audit(db, a, "delete", "subcategory", id, { name });
          },
        }
      : null,
  "subcategory:rename": ({ entityId, changes }) => restoreOldName(entityId, changes, true),
  "subcategory:delete": ({ entityId, changes }) => restoreOldName(entityId, changes, false),
  // a receipt rule change: {name, receipt_policy: [before, after], receipt_min: [before, after]}
  "subcategory:update": ({ entityId: id, changes }) => {
    const { name } = changes;
    if (!id || typeof name !== "string" || !Array.isArray(changes.receipt_policy)) return null;
    const [policy] = changes.receipt_policy as [string | null, string | null];
    const [min] = (changes.receipt_min ?? [null, null]) as [number | null, number | null];
    return {
      describe: `Put back the receipt rule on ${name}`,
      run: (db, a) =>
        setSubcategoryReceiptRule(db, a, {
          category: id,
          name,
          receipt_policy: policy ?? "inherit",
          receipt_min: min,
        }),
    };
  },
} satisfies Audits;
