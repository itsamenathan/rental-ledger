import { mergeEdits } from "./outbox.ts";
import { describe, expect, it } from "vite-plus/test";
import {
  changedFields,
  chooseAllocation,
  nextEntry,
  pickCategory,
  pickVendor,
  applyScan,
  pickDate,
  settlePayee,
  signedAmount,
  startDraft,
  switchKind,
  toSave,
  type Draft,
  type DraftContext,
  type Seed,
} from "./entry-draft.ts";

const UTILITIES = 1; // expense, indirect by default
const CLEANING = 2; // expense, direct by default
const REPAIRS = 3; // expense, no default
const RENT = 10; // income

const ctx: DraftContext = {
  categories: [
    { id: UTILITIES, name: "Utilities", kind: "expense", default_allocation: "indirect" },
    { id: CLEANING, name: "Cleaning", kind: "expense", default_allocation: "direct" },
    { id: REPAIRS, name: "Repairs", kind: "expense", default_allocation: null },
    { id: RENT, name: "Rent", kind: "income", default_allocation: null },
  ],
  vendors: [
    { vendor: "Xcel Energy", category: "Utilities", subcategory: "Electric", allocation: "indirect" },
    { vendor: "Sparkle Co", category: "Cleaning", subcategory: "Turnover", allocation: null },
    { vendor: "Airbnb", category: "Rent", subcategory: "Nightly", allocation: null },
  ],
};

const fresh = (prefill = {}) => startDraft(ctx, { prefill, propertyId: 7, today: "2026-12-10" });

const saved: Seed = {
  kind: "expense",
  amount: -120.5,
  date: "2026-11-03",
  category_id: UTILITIES,
  vendor: "Xcel Energy",
  subcategory: "Electric",
  allocation: "indirect",
  description: "November",
  account: "Checking",
  property_id: 7,
  needs_review: false,
  review_note: "",
  possible_depreciation: false,
  depreciation_note: "",
  recurring_id: 4,
};

/** The payload of a valid draft (fails the test when there's an error). */
function payloadOf(d: Draft, existing?: { recurringId: number | null }) {
  const r = toSave(ctx, d, existing);
  if (r.error !== null) throw new Error(r.error);
  return r.payload;
}

describe("the amount's sign", () => {
  it("comes from the kind and the refund toggle", () => {
    const d = { ...fresh(), amount: "$1,000.00" };
    expect(signedAmount(d)).toBe(-1000);
    expect(signedAmount({ ...d, refund: true })).toBe(1000);
    expect(signedAmount({ ...d, kind: "income" })).toBe(1000);
    expect(signedAmount({ ...d, kind: "income", refund: true })).toBe(-1000);
    expect(signedAmount({ ...d, amount: "" })).toBe(0);
  });

  it("is what gets saved, and what a saved entry reads back as kind and refund", () => {
    const d = { ...pickCategory(ctx, fresh(), REPAIRS), amount: "40", refund: true };
    expect(payloadOf(d)).toMatchObject({ amount: 40, refund: true });
    const back = startDraft(ctx, { existing: { ...saved, amount: 40 }, propertyId: 7, today: "2026-12-10" });
    expect(back).toMatchObject({ kind: "expense", refund: true, amount: "40.00" });
  });

  it("asks for an amount above zero", () => {
    expect(toSave(ctx, { ...pickCategory(ctx, fresh(), REPAIRS), amount: "0" }).error).toBe(
      "Enter an amount greater than zero",
    );
  });
});

describe("direct/indirect", () => {
  it("follows the category's default until the person picks one", () => {
    let d = pickCategory(ctx, fresh(), UTILITIES);
    expect(d.allocation).toBe("indirect");
    d = pickCategory(ctx, d, CLEANING);
    expect(d.allocation).toBe("direct");
    d = chooseAllocation(ctx, d, "indirect");
    d = pickCategory(ctx, d, UTILITIES);
    d = pickCategory(ctx, d, REPAIRS);
    expect(d.allocation).toBe("indirect");
  });

  it("picking the category's default again goes back to following it", () => {
    let d = chooseAllocation(ctx, pickCategory(ctx, fresh(), CLEANING), "direct");
    d = pickCategory(ctx, d, UTILITIES);
    expect(d.allocation).toBe("indirect");
  });

  it("counts as picked on a saved entry only when it differs from the category's default", () => {
    const usual = startDraft(ctx, { existing: saved, propertyId: 7, today: "2026-12-10" });
    expect(pickCategory(ctx, usual, CLEANING).allocation).toBe("direct");
    const own = startDraft(ctx, { existing: { ...saved, allocation: "direct" }, propertyId: 7, today: "x" });
    expect(pickCategory(ctx, own, CLEANING).allocation).toBe("direct");
    expect(pickCategory(ctx, own, REPAIRS).allocation).toBe("direct");
  });

  it("is cleared for income and never sent with it", () => {
    let d = { ...pickCategory(ctx, fresh(), UTILITIES), amount: "5" };
    d = switchKind(ctx, d, "income");
    expect(d).toMatchObject({ categoryId: null, allocation: null, allocTouched: false });
    expect(payloadOf(pickCategory(ctx, d, RENT)).allocation).toBeNull();
  });
});

describe("a known payee", () => {
  it("fills in the category and subcategory of a new entry", () => {
    const d = pickVendor(ctx, fresh(), "xcel energy");
    expect(d).toMatchObject({ vendor: "xcel energy", categoryId: UTILITIES, subcategory: "Electric" });
    expect(d.allocation).toBe("indirect");
  });

  it("doesn't change a category already picked, or a saved entry", () => {
    expect(pickVendor(ctx, pickCategory(ctx, fresh(), REPAIRS), "Xcel Energy").categoryId).toBe(REPAIRS);
    const edit = startDraft(ctx, {
      existing: { ...saved, vendor: "", category_id: REPAIRS },
      propertyId: 7,
      today: "x",
    });
    expect(pickVendor(ctx, edit, "Sparkle Co")).toMatchObject({ categoryId: REPAIRS, vendor: "Sparkle Co" });
  });

  it("only fills in from the side being entered", () => {
    expect(pickVendor(ctx, fresh(), "Airbnb").categoryId).toBeNull();
    expect(pickVendor(ctx, switchKind(ctx, fresh(), "income"), "Airbnb").categoryId).toBe(RENT);
  });

  it("keeps a subcategory already typed", () => {
    const d = pickVendor(ctx, { ...fresh(), subcategory: "Gas" }, "Xcel Energy");
    expect(d.subcategory).toBe("Gas");
  });

  it("whose subcategory was filled in loses it when another category is picked", () => {
    const d = pickCategory(ctx, pickVendor(ctx, fresh(), "Xcel Energy"), REPAIRS);
    expect(d.subcategory).toBe("");
    const typed = pickCategory(ctx, { ...pickCategory(ctx, fresh(), UTILITIES), subcategory: "Gas" }, REPAIRS);
    expect(typed.subcategory).toBe("Gas");
  });
});

describe("Save & add another", () => {
  const first = () => {
    const d = { ...pickVendor(ctx, fresh({ recurring_id: 9 }), "Xcel Energy"), amount: "80", description: "Dec" };
    return nextEntry({ ...d, refund: true, needsReview: true, reviewNote: "?", flagged: true, depNote: "x" });
  };

  it("starts the next entry with the same payee and category, and clears the rest", () => {
    expect(first()).toMatchObject({
      vendor: "Xcel Energy",
      categoryId: UTILITIES,
      subcategory: "Electric",
      amount: "",
      description: "",
      refund: false,
      needsReview: false,
      reviewNote: "",
      flagged: false,
      depNote: "",
      recurringId: undefined,
    });
  });

  it("a different known payee replaces the carried-over category", () => {
    const d = pickVendor(ctx, first(), "Sparkle Co");
    expect(d).toMatchObject({ categoryId: CLEANING, subcategory: "Turnover", allocation: "direct" });
  });

  it("a different unknown payee drops it, and saving asks for a category", () => {
    const d = { ...pickVendor(ctx, first(), "Someone new"), amount: "12" };
    expect(d.categoryId).toBe(UTILITIES);
    const r = toSave(ctx, d);
    expect(r.error).toBe("Pick a category");
    expect(r.draft).toMatchObject({ categoryId: null, subcategory: "", allocation: null });
    expect(settlePayee(ctx, d).dropped).toBe(true);
  });

  it("the same payee, or a category picked on purpose, keeps it", () => {
    expect(payloadOf({ ...first(), amount: "12" }).category_id).toBe(UTILITIES);
    const picked = { ...pickCategory(ctx, first(), UTILITIES), amount: "12" };
    expect(payloadOf(pickVendor(ctx, picked, "Someone new")).category_id).toBe(UTILITIES);
  });
});

describe("the date", () => {
  it("given by the caller is kept when a scanned receipt shows another", () => {
    const d = applyScan(fresh({ date: "2026-11-30" }), { total: 25, date: "2026-12-01" });
    expect(d).toMatchObject({ filled: true, dateSet: false, draft: { date: "2026-11-30", amount: "25.00" } });
  });

  it("typed is kept too; otherwise the scan sets it", () => {
    expect(applyScan(pickDate(fresh(), "2026-12-02"), { total: null, date: "2026-12-01" }).draft.date).toBe(
      "2026-12-02",
    );
    expect(applyScan(fresh(), { total: null, date: "2026-12-01" }).draft.date).toBe("2026-12-01");
  });

  it("a typed amount isn't replaced by the scan", () => {
    expect(applyScan({ ...fresh(), amount: "9" }, { total: 25, date: null })).toMatchObject({
      filled: false,
      draft: { amount: "9" },
    });
  });
});

describe("an edit", () => {
  const editing = () => startDraft(ctx, { existing: saved, propertyId: 7, today: "2026-12-10" });

  it("patches only the changed fields", () => {
    const payload = payloadOf({ ...editing(), description: "Nov bill", amount: "120.50" }, { recurringId: 4 });
    expect(changedFields(saved, payload)).toEqual({ description: "Nov bill" });
  });

  it("sends refund along with a changed amount or category", () => {
    const amount = payloadOf({ ...editing(), amount: "99" }, { recurringId: 4 });
    expect(changedFields(saved, amount)).toEqual({ amount: -99, refund: false });
    const category = payloadOf(pickCategory(ctx, editing(), REPAIRS), { recurringId: 4 });
    expect(changedFields(saved, category)).toEqual({ category_id: REPAIRS, allocation: null, refund: false });
  });

  it("keeps a new cadence in an offline edit until another schedule replaces it", () => {
    const patch = changedFields(saved, { ...payloadOf(editing(), { recurringId: 4 }), start_cadence: 3 });
    expect(patch).toEqual({ start_cadence: 3 });
    expect(mergeEdits({ recurring_id: 2 }, patch)).toEqual(patch);
    expect(mergeEdits(patch, { description: "new" })).toEqual({ ...patch, description: "new" });
    expect(mergeEdits(patch, { recurring_id: null })).toEqual({ recurring_id: null });
  });

  it("sends recurring_id only when another bill is picked in the form", () => {
    const left = payloadOf(editing(), { recurringId: 4 });
    expect(left).not.toHaveProperty("recurring_id");
    expect(changedFields(saved, left)).toEqual({});
    const same = payloadOf({ ...editing(), recurringId: 4 }, { recurringId: 4 });
    expect(same).not.toHaveProperty("recurring_id");
    const out = payloadOf({ ...editing(), recurringId: null }, { recurringId: 4 });
    expect(changedFields(saved, out)).toEqual({ recurring_id: null });
  });

  it("a new entry sends the bill it was started from", () => {
    expect(payloadOf({ ...fresh({ recurring_id: 9, category_id: UTILITIES }), amount: "5" }).recurring_id).toBe(9);
    expect(payloadOf({ ...pickCategory(ctx, fresh(), UTILITIES), amount: "5" })).not.toHaveProperty("recurring_id");
  });
});

describe("an entry waiting in the outbox", () => {
  // A create payload as the form queues it today (editQueued adds client_id).
  const queued = {
    property_id: 7,
    date: "2026-12-01",
    amount: 45.25,
    category_id: UTILITIES,
    vendor: "Xcel Energy",
    subcategory: "Electric",
    allocation: "direct",
    description: "Late fee back",
    account: "Checking",
    refund: true,
    needs_review: true,
    review_note: "Check the statement",
    possible_depreciation: true,
    depreciation_note: "",
    client_id: "c-123",
  };

  it("opens with what was typed and sends the same payload again", () => {
    const d = startDraft(ctx, { queued, propertyId: 99, today: "2026-12-10" });
    expect(d).toMatchObject({ editing: true, kind: "expense", refund: true, amount: "45.25", propertyId: 7 });
    const { client_id: _c, ...sent } = queued;
    expect(payloadOf(d)).toEqual(sent);
  });

  it("opens one written by an older version with missing or odd fields", () => {
    const d = startDraft(ctx, {
      queued: { property_id: 7, date: "2026-12-01", amount: "-3", category_id: RENT },
      propertyId: 7,
      today: "x",
    });
    expect(d).toMatchObject({ kind: "income", refund: true, vendor: "", allocation: null, needsReview: false });
    expect(payloadOf(d)).toMatchObject({ amount: -3, category_id: RENT, vendor: "", allocation: null });
  });
});
