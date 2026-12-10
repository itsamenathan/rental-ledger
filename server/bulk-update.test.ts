import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rental-bulk-test-"));

const { openDb } = await import("./db.ts");
const { seedDefaults } = await import("./seed.ts");
const { TEST_CATEGORIES } = await import("./test-categories.ts");
const { users } = await import("./db/schema.ts");
const ledger = await import("./services/ledger.ts");
const cats = await import("./services/categories.ts");
const { trackSeries } = await import("./services/recurring.ts");
const { AppError } = await import("./context.ts");

function setup() {
  const db = openDb(":memory:");
  seedDefaults(db, TEST_CATEGORIES);
  const user = db.insert(users).values({ email: "t@example.com", role: "admin" }).returning().get();
  const actor = { user: { ...user, role: "admin" as const }, apiKeyId: null, canWrite: true, via: "web" as const };
  const add = (date: string, amount: number, category: string, extra: Record<string, unknown> = {}) =>
    ledger.createTransaction(db, null, { date, amount, category, ...extra });
  return { db, actor, add };
}

const catId = (db: ReturnType<typeof setup>["db"], name: string) =>
  cats.listCategories(db).find((c) => c.name === name)!.id;

describe("bulk update", () => {
  it("returns what each entry was, and Undo through `changes` puts it all back", () => {
    const { db, actor, add } = setup();
    const ids = ["2026-01-01", "2026-02-01", "2026-03-01"].map(
      (d) => add(d, -69.95, "Utilities", { subcategory: "Internet", vendor: "Comcast" }).id,
    );
    const flagged = add("2026-03-15", -20, "Supplies", { needs_review: true, review_note: "which card?" }).id;
    const { id: series } = trackSeries(db, actor, { transaction_id: ids[0]! });
    expect(ledger.getTransaction(db, ids[2]!).recurring_id).toBe(series);

    const r = ledger.bulkUpdate(db, actor, {
      ids: [...ids, flagged],
      patch: { category_id: catId(db, "Insurance"), subcategory: "", allocation: "indirect", needs_review: false },
    });
    expect(r.updated).toEqual([...ids, flagged]);
    const moved = ledger.getTransaction(db, ids[0]!);
    // a category move takes it out of its bill
    expect(moved).toMatchObject({ category: "Insurance", subcategory: "", recurring_id: null, allocation: "indirect" });
    expect(ledger.getTransaction(db, flagged)).toMatchObject({ needs_review: false, review_note: "" });
    expect(r.before[0]).toMatchObject({
      id: ids[0],
      category_id: catId(db, "Utilities"),
      subcategory: "Internet",
      recurring_id: series,
      allocation: "direct",
      expected_updated_at: moved.updated_at,
    });

    ledger.bulkUpdate(db, actor, { changes: r.before.map(({ id, ...patch }) => ({ id, patch })) });
    for (const id of ids)
      expect(ledger.getTransaction(db, id)).toMatchObject({
        category: "Utilities",
        subcategory: "Internet",
        recurring_id: series,
        allocation: "direct",
      });
    expect(ledger.getTransaction(db, flagged)).toMatchObject({ needs_review: true, review_note: "which card?" });
  });

  const undo = (
    db: ReturnType<typeof setup>["db"],
    actor: ReturnType<typeof setup>["actor"],
    before: { id: number }[],
  ) => ledger.bulkUpdate(db, actor, { changes: before.map(({ id, ...patch }) => ({ id, patch })) });

  it("puts back the date, amount, description, account and reference", () => {
    const { db, actor, add } = setup();
    const fields = { description: "first visit", account: "Visa 1234", reference: "INV-7" };
    const a = add("2026-01-05", -100, "Cleaning", fields).id;
    const b = add("2026-01-09", -45.5, "Cleaning", { ...fields, reference: "INV-8" }).id;
    const r = ledger.bulkUpdate(db, actor, {
      ids: [a, b],
      patch: { date: "2026-02-01", amount: -1, description: "", account: "Amex", reference: "" },
    });
    expect(ledger.getTransaction(db, a)).toMatchObject({ date: "2026-02-01", amount: -1, account: "Amex" });
    undo(db, actor, r.before);
    expect(ledger.getTransaction(db, a)).toMatchObject({ date: "2026-01-05", amount: -100, ...fields });
    expect(ledger.getTransaction(db, b)).toMatchObject({
      date: "2026-01-09",
      amount: -45.5,
      ...fields,
      reference: "INV-8",
    });
  });

  it("puts back a refund whose amount changed, or that moved between income and expense", () => {
    const { db, actor, add } = setup();
    const refund = () => add("2026-01-05", 30, "Cleaning", { refund: true }).id;
    const signFlipped = refund();
    const r1 = ledger.bulkUpdate(db, actor, { ids: [signFlipped], patch: { amount: -30 } });
    undo(db, actor, r1.before);
    expect(ledger.getTransaction(db, signFlipped)).toMatchObject({ amount: 30, category: "Cleaning" });

    const moved = refund();
    const r2 = ledger.bulkUpdate(db, actor, { ids: [moved], patch: { category_id: catId(db, "Rental Income") } });
    expect(ledger.getTransaction(db, moved).category).toBe("Rental Income");
    undo(db, actor, r2.before);
    expect(ledger.getTransaction(db, moved)).toMatchObject({ amount: 30, category: "Cleaning" });
  });

  it("puts back a payout fee and its add-back, both of them", () => {
    const { db, actor, add } = setup();
    const dep = add("2026-07-03", 978.04, "Rental Income").id;
    const fee = add("2026-07-03", -30, "Platform Fees", { subcategory: "Stripe", description: "Stripe fee" }).id;
    const back = add("2026-07-03", 30, "Rental Income", { description: "Stripe fee add-back" }).id;
    const asFee = db.$client.prepare(
      "UPDATE transactions SET source = 'stripe', external_id = ?, linked_to = ? WHERE id = ?",
    );
    asFee.run("stripe:po_X:fee", dep, fee);
    asFee.run("stripe:po_X:gross", dep, back);
    const pair = () => [fee, back].map((id) => ledger.getTransaction(db, id));
    const original = pair();

    // one half's amount changes the other's
    const r1 = ledger.bulkUpdate(db, actor, { ids: [fee], patch: { amount: -50 } });
    expect(pair().map((x) => x.amount)).toEqual([-50, 50]);
    undo(db, actor, r1.before);
    expect(pair()).toMatchObject(original.map(({ amount, date }) => ({ amount, date })));

    // both halves on the list
    const r2 = ledger.bulkUpdate(db, actor, { ids: [fee, back], patch: { date: "2026-07-09", description: "x" } });
    expect(pair().map((x) => [x.date, x.description])).toEqual([
      ["2026-07-09", "x"],
      ["2026-07-09", "x"],
    ]);
    undo(db, actor, r2.before);
    expect(pair()).toMatchObject(original.map(({ amount, date, description }) => ({ amount, date, description })));

    // the deposit moved, taking them along
    const r3 = ledger.bulkUpdate(db, actor, { ids: [dep], patch: { date: "2026-07-20" } });
    expect(pair().map((x) => x.date)).toEqual(["2026-07-20", "2026-07-20"]);
    undo(db, actor, r3.before);
    expect(ledger.getTransaction(db, dep).date).toBe("2026-07-03");
    expect(pair().map((x) => x.date)).toEqual(["2026-07-03", "2026-07-03"]);
  });

  it("returns every field an entry's change history can put back", () => {
    const { db, actor, add } = setup();
    const id = add("2026-01-05", -100, "Cleaning").id;
    const { before } = ledger.bulkUpdate(db, actor, { ids: [id], patch: { vendor: "B" } });
    // RESTORABLE_ENTRY_FIELDS and ENTRY_FIELDS_NOT_RESTORED cover transactionPatch (undo.test.ts): a new field that
    // bulk update can change is in `before`, unless it's on the not-restored list
    const patchFields = Object.keys(ledger.transactionPatch.shape);
    const notRestored: readonly string[] = ledger.ENTRY_FIELDS_NOT_RESTORED;
    for (const f of patchFields.filter((f) => !notRestored.includes(f))) expect(before[0]).toHaveProperty(f);
  });

  it("saves nothing when one entry can't take the change, and names each one that can't", () => {
    const { db, actor, add } = setup();
    const expense = add("2026-01-05", -100, "Cleaning").id;
    const income = add("2026-01-06", 500, "Rental Income").id;
    let err: unknown;
    try {
      ledger.bulkUpdate(db, actor, { ids: [expense, income], patch: { category_id: catId(db, "Maintenance") } });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AppError);
    expect((err as InstanceType<typeof AppError>).status).toBe(400);
    expect((err as InstanceType<typeof AppError>).details).toEqual({
      failures: [{ id: income, error: expect.any(String) }],
    });
    // the expense that could change didn't either
    expect(ledger.getTransaction(db, expense).category).toBe("Cleaning");
  });

  it("refuses an Undo when an entry was changed since", () => {
    const { db, actor, add } = setup();
    const id = add("2026-01-05", -100, "Cleaning", { vendor: "A" }).id;
    const r = ledger.bulkUpdate(db, actor, { ids: [id], patch: { vendor: "B" } });
    // someone else edits it afterwards (updated_at has millisecond precision; make sure it differs)
    db.$client.prepare("UPDATE transactions SET updated_at = '2099-01-01T00:00:00.000Z' WHERE id = ?").run(id);
    expect(() =>
      ledger.bulkUpdate(db, actor, { changes: r.before.map(({ id, ...patch }) => ({ id, patch })) }),
    ).toThrow(/changed since/);
    expect(ledger.getTransaction(db, id).vendor).toBe("B");
  });
});
