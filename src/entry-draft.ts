/**
 * The entry form's draft (`src/components/TxForm.tsx`, used by Add, the edit dialog and the offline outbox): how it
 * starts, how picks change it, and what a save creates or patches. No React here: every function takes a draft and
 * returns the next one, and the form only renders it.
 *
 * A new field of an entry is added here, in this file only: `Seed` (what the form edits), `seedFromPayload` (reading
 * one back from the outbox), `PATCH_KEYS` (what an offline edit compares), `Draft`, `startDraft`, `EntryPayload` and
 * `toSave`.
 */
import type { Allocation, Category, Transaction } from "./api.ts";
import { asText } from "./outbox.ts";

export type Kind = "expense" | "income";

/** Starting values for a new entry (ignored when editing). */
export interface TxPrefill {
  kind?: Kind;
  amount?: number;
  date?: string;
  category_id?: number;
  vendor?: string;
  subcategory?: string;
  allocation?: Allocation;
  description?: string;
  /** The recurring bill the new entry is a payment of (from a missing bill's "Add it") */
  recurring_id?: number;
}

/** What a known payee's last entry says (the `vendors` of `GET /api/suggestions`). */
export interface PayeeHistory {
  vendor: string;
  category: string;
  subcategory: string;
  allocation: Allocation;
}

/** What the rules look up: the portfolio's categories and the payees seen before. */
export interface DraftContext {
  categories: Pick<Category, "id" | "name" | "kind" | "default_allocation">[];
  vendors: PayeeHistory[];
}

/** Fields the form edits, as sent to the server (also what an offline edit compares against). */
export type Seed = Pick<
  Transaction,
  | "kind"
  | "amount"
  | "date"
  | "category_id"
  | "vendor"
  | "subcategory"
  | "allocation"
  | "description"
  | "account"
  | "property_id"
  | "needs_review"
  | "review_note"
  | "possible_depreciation"
  | "depreciation_note"
  | "recurring_id"
>;

/** A waiting entry's saved payload, in the shape the form starts from. */
export function seedFromPayload(p: Record<string, unknown>, kindOf: (categoryId: number) => Kind): Seed {
  return {
    kind: kindOf(Number(p.category_id)),
    amount: Number(p.amount),
    date: asText(p.date),
    category_id: Number(p.category_id),
    vendor: asText(p.vendor),
    subcategory: asText(p.subcategory),
    allocation: (p.allocation ?? null) as Allocation,
    description: asText(p.description),
    account: asText(p.account),
    property_id: Number(p.property_id),
    needs_review: !!p.needs_review,
    review_note: asText(p.review_note),
    possible_depreciation: !!p.possible_depreciation,
    depreciation_note: asText(p.depreciation_note),
    recurring_id: typeof p.recurring_id === "number" ? p.recurring_id : null,
  };
}

export const PATCH_KEYS = [
  "property_id",
  "date",
  "amount",
  "category_id",
  "vendor",
  "subcategory",
  "allocation",
  "description",
  "account",
  "needs_review",
  "review_note",
  "possible_depreciation",
  "depreciation_note",
  "recurring_id",
] as const;

/** Only the fields that differ from the entry as loaded, so a later "keep mine" can't undo other changes. */
export function changedFields(before: Seed, payload: Record<string, unknown>) {
  const patch: Record<string, unknown> = {};
  for (const k of PATCH_KEYS) {
    if (k === "recurring_id" && !(k in payload)) continue; // sent only when picked in the form
    const was = before[k];
    const now = payload[k];
    const same = k === "amount" ? Math.round(Number(was) * 100) === Math.round(Number(now) * 100) : was === now;
    if (!same) patch[k] = now;
  }
  if ("amount" in patch || "category_id" in patch) patch.refund = payload.refund;
  if (payload.start_cadence != null) patch.start_cadence = payload.start_cadence;
  return patch;
}

/** The form's state for one entry. */
export interface Draft {
  /** An entry already saved, or one waiting in the outbox (not a new one). */
  editing: boolean;
  kind: Kind;
  /** As typed, unsigned. */
  amount: string;
  date: string;
  categoryId: number | null;
  vendor: string;
  subcategory: string;
  allocation: Allocation;
  /** Direct/indirect was chosen for this entry. Until it is, it follows the category's default. */
  allocTouched: boolean;
  description: string;
  account: string;
  propertyId: number;
  refund: boolean;
  needsReview: boolean;
  reviewNote: string;
  /** Possibly depreciable */
  flagged: boolean;
  depNote: string;
  /** The recurring bill picked in the form; undefined = left as it is */
  recurringId: number | null | undefined;
  /** The subcategory a known payee filled in: it goes again if another category is picked. */
  filledSub: string;
  /**
   * After "Save & add another": the saved entry's payee, while its category is only carried over (not chosen for the
   * new entry). A different payee then replaces the category.
   */
  carried: string | null;
  /** A date given by the caller (e.g. a bill) or typed is kept: a scanned receipt doesn't change it. */
  dateTouched: boolean;
}

/** The direct/indirect an expense in this category starts with. */
function defaultAllocation(ctx: DraftContext, id: number | null | undefined): Allocation {
  const c = ctx.categories.find((x) => x.id === id);
  return c?.kind === "expense" ? c.default_allocation : null;
}

/** The kind of a category (an outbox payload only has the category). */
const kindOf = (ctx: DraftContext, id: number): Kind => ctx.categories.find((c) => c.id === id)?.kind ?? "expense";

/** The draft for an entry: a saved one (`existing`), one waiting in the outbox (`queued`), or a new one (`prefill`). */
export function startDraft(
  ctx: DraftContext,
  opts: {
    existing?: Seed;
    queued?: Record<string, unknown>;
    prefill?: TxPrefill;
    /** The property being looked at (a new entry's) */
    propertyId: number;
    today: string;
  },
): Draft {
  const prefill = opts.prefill ?? {};
  const seed = opts.existing ?? (opts.queued ? seedFromPayload(opts.queued, (id) => kindOf(ctx, id)) : undefined);
  if (seed)
    return {
      editing: true,
      kind: seed.kind,
      amount: Math.abs(seed.amount).toFixed(2),
      date: seed.date,
      categoryId: seed.category_id,
      vendor: seed.vendor,
      subcategory: seed.subcategory,
      allocation: seed.allocation,
      allocTouched: seed.allocation !== null && seed.allocation !== defaultAllocation(ctx, seed.category_id),
      description: seed.description,
      account: seed.account,
      propertyId: seed.property_id,
      refund: seed.kind === "expense" ? seed.amount > 0 : seed.amount < 0,
      needsReview: seed.needs_review,
      reviewNote: seed.review_note,
      flagged: seed.possible_depreciation,
      depNote: seed.depreciation_note,
      recurringId: undefined,
      filledSub: "",
      carried: null,
      dateTouched: false,
    };
  const usual = defaultAllocation(ctx, prefill.category_id);
  return {
    editing: false,
    kind: prefill.kind ?? "expense",
    amount: prefill.amount ? Math.abs(prefill.amount).toFixed(2) : "",
    date: prefill.date ?? opts.today,
    categoryId: prefill.category_id ?? null,
    vendor: prefill.vendor ?? "",
    subcategory: prefill.subcategory ?? "",
    allocation: prefill.allocation !== undefined ? prefill.allocation : usual,
    allocTouched: prefill.allocation !== undefined && prefill.allocation !== usual,
    description: prefill.description ?? "",
    account: "",
    propertyId: opts.propertyId,
    refund: false,
    needsReview: false,
    reviewNote: "",
    flagged: false,
    depNote: "",
    recurringId: prefill.recurring_id,
    filledSub: "",
    carried: null,
    dateTouched: !!prefill.date,
  };
}

/** The typed amount as a number (NaN when it isn't one). */
export const parseAmount = (text: string) => Number(text.replace(/[$,\s]/g, ""));

/** An expense is negative and income positive; a refund (or reversal) turns it the other way. */
const signOf = (kind: Kind, refund: boolean) => (kind === "expense" ? -1 : 1) * (refund ? -1 : 1);

/** The amount as it will be saved, signed (0 while nothing readable is typed). */
export const signedAmount = (d: Pick<Draft, "kind" | "refund" | "amount">) =>
  signOf(d.kind, d.refund) * (parseAmount(d.amount) || 0) || 0;

export function switchKind(ctx: DraftContext, d: Draft, kind: Kind): Draft {
  const next = { ...d, kind };
  const category = ctx.categories.find((c) => c.id === d.categoryId);
  if (category && category.kind !== kind) Object.assign(next, { carried: null, categoryId: null });
  if (kind === "income") Object.assign(next, { allocation: null, allocTouched: false });
  return next;
}

export function pickCategory(ctx: DraftContext, d: Draft, id: number): Draft {
  return {
    ...d,
    carried: null,
    categoryId: id,
    subcategory: id !== d.categoryId && d.subcategory && d.subcategory === d.filledSub ? "" : d.subcategory,
    allocation: d.allocTouched ? d.allocation : defaultAllocation(ctx, id),
  };
}

/** A subcategory typed or picked. */
export const pickSubcategory = (d: Draft, subcategory: string): Draft => ({ ...d, carried: null, subcategory });

/** Direct or indirect picked: it stays with this entry unless it's the category's default. */
export function chooseAllocation(ctx: DraftContext, d: Draft, allocation: "direct" | "indirect"): Draft {
  return { ...d, carried: null, allocation, allocTouched: allocation !== defaultAllocation(ctx, d.categoryId) };
}

/** A date typed or picked in the form. */
export const pickDate = (d: Draft, date: string): Draft => ({ ...d, date, dateTouched: true });

/** What a known payee's last entry says, if its category fits the Expense/Income side being entered. */
function payeeHistory(ctx: DraftContext, d: Draft, vendor: string) {
  const hit = ctx.vendors.find((x) => x.vendor.toLowerCase() === vendor.trim().toLowerCase());
  const c = hit && ctx.categories.find((x) => x.name === hit.category);
  return hit && c && c.kind === d.kind ? { hit, category: c } : null;
}

/**
 * The payee typed or picked. A known one fills in its category, direct/indirect and subcategory on a new entry with no
 * category yet, or replaces a category carried over from the entry saved before.
 */
export function pickVendor(ctx: DraftContext, d: Draft, vendor: string): Draft {
  const next = { ...d, vendor };
  const known = payeeHistory(ctx, d, vendor);
  const replace = d.carried !== null;
  if (!known || d.editing || (d.categoryId != null && !replace)) return next;
  const { hit, category } = known;
  next.categoryId = category.id;
  if (replace) next.allocTouched = false;
  if (replace || !d.allocTouched) next.allocation = hit.allocation ?? defaultAllocation(ctx, category.id);
  if (replace || !d.subcategory) {
    next.filledSub = hit.subcategory;
    next.subcategory = hit.subcategory;
  }
  return next;
}

/**
 * Done typing the payee: if it's a different one from the entry just saved and nothing is known about it, the
 * carried-over category goes (`dropped`).
 */
export function settlePayee(ctx: DraftContext, d: Draft): { draft: Draft; dropped: boolean } {
  const was = d.carried;
  const now = d.vendor.trim().toLowerCase();
  if (was === null || !now || now === was.trim().toLowerCase()) return { draft: d, dropped: false };
  if (payeeHistory(ctx, d, d.vendor)) return { draft: { ...d, carried: null }, dropped: false }; // filled in as typed
  return {
    draft: { ...d, carried: null, categoryId: null, subcategory: "", allocation: null, allocTouched: false },
    dropped: true,
  };
}

/**
 * What reading a scanned receipt found: it fills the amount only while none is typed, and the date only while nobody
 * gave or typed one.
 */
export function applyScan(
  d: Draft,
  guess: { total: number | null; date: string | null },
): { draft: Draft; filled: boolean; dateSet: boolean } {
  const filled = guess.total !== null && !d.amount.trim();
  const dateSet = !!guess.date && !d.dateTouched;
  return {
    draft: {
      ...d,
      ...(filled ? { amount: guess.total!.toFixed(2) } : {}),
      ...(dateSet ? { date: guess.date! } : {}),
    },
    filled,
    dateSet,
  };
}

/**
 * After "Save & add another" (or a new entry kept offline): the next entry keeps the date, payee, category,
 * subcategory, direct/indirect, account and property, and the category is only carried over (see `pickVendor`).
 */
export function nextEntry(d: Draft): Draft {
  return {
    ...d,
    amount: "",
    description: "",
    refund: false,
    needsReview: false,
    reviewNote: "",
    flagged: false,
    depNote: "",
    recurringId: undefined, // a bill from "Add it" was for the first entry only
    carried: d.vendor,
  };
}

/** The body of `POST /api/transactions` (and of an outbox create); a saved entry's PATCH adds to it. */
export type EntryPayload = {
  property_id: number;
  date: string;
  amount: number;
  category_id: number;
  vendor: string;
  subcategory: string;
  allocation: Allocation;
  description: string;
  account: string;
  refund: boolean;
  needs_review: boolean;
  review_note: string;
  possible_depreciation: boolean;
  depreciation_note: string;
  recurring_id?: number | null;
};

/**
 * Save pressed: the payload to send, or what to fix first. The draft comes back settled (a carried-over category may
 * have gone) and the form shows it either way.
 *
 * `recurringId` is the saved entry's bill: `recurring_id` is sent only when another one was picked in the form
 * (sending the current one with a new property would be refused).
 */
export function toSave(
  ctx: DraftContext,
  d: Draft,
  saved?: { recurringId: number | null },
): { draft: Draft; error: string } | { draft: Draft; error: null; payload: EntryPayload } {
  const value = parseAmount(d.amount);
  if (!value || value <= 0) return { draft: d, error: "Enter an amount greater than zero" };
  const { draft, dropped } = settlePayee(ctx, d);
  if (dropped || !draft.categoryId) return { draft, error: "Pick a category" };
  const expense = draft.kind === "expense";
  return {
    draft,
    error: null,
    payload: {
      property_id: draft.propertyId,
      date: draft.date,
      amount: signOf(draft.kind, draft.refund) * value,
      category_id: draft.categoryId,
      vendor: draft.vendor,
      subcategory: draft.subcategory,
      allocation: expense ? draft.allocation : null,
      description: draft.description,
      account: draft.account,
      refund: draft.refund,
      needs_review: draft.needsReview,
      review_note: draft.needsReview ? draft.reviewNote : "",
      possible_depreciation: expense && draft.flagged,
      depreciation_note: expense && draft.flagged ? draft.depNote : "",
      ...(draft.recurringId !== undefined && draft.recurringId !== saved?.recurringId
        ? { recurring_id: draft.recurringId }
        : {}),
    },
  };
}
