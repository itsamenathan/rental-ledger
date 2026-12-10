import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rental-test-"));

const { openDb } = await import("./db.ts");
const { seedDefaults } = await import("./seed.ts");
const { TEST_CATEGORIES } = await import("./test-categories.ts");
const { users } = await import("./db/schema.ts");
const ledger = await import("./services/ledger.ts");
const props = await import("./services/properties.ts");
const { POSSIBLE_DUPLICATE_DAYS } = await import("./services/duplicate-window.ts");
const csvImport = await import("./services/csv-import.ts");
const { findPossibleDuplicates } = await import("./operations/entries.ts");
const { resolveInput } = await import("./operations/run.ts");

function setup() {
  const db = openDb(":memory:");
  seedDefaults(db, TEST_CATEGORIES);
  const user = db.insert(users).values({ email: "t@example.com", role: "admin" }).returning().get();
  const actor = { user: { ...user, role: "admin" as const }, apiKeyId: null, canWrite: true, via: "web" as const };
  const cottage = props.listProperties(db)[0]!;
  const cabin = props.createProperty(db, actor, { name: "Pine Ridge Cabin" });
  const add = (date: string, amount: number, extra: Record<string, unknown> = {}, source?: string) =>
    ledger.createTransaction(
      db,
      actor,
      { property_id: cottage.id, date, amount, category: amount < 0 ? "Supplies" : "Rental Income", ...extra },
      source ? { source } : {},
    );
  // as find_possible_duplicates runs it: the property resolved first (by id or name)
  const like = (date: string, amount: number, extra: Record<string, unknown> = {}) =>
    ledger.similarTransactions(
      db,
      resolveInput(findPossibleDuplicates, db, { property_id: cottage.id, date, amount, ...extra }),
    );
  return { db, actor, cottage, cabin, add, like };
}

describe("possible duplicates", () => {
  it("shares one window with the CSV import", () => {
    expect(POSSIBLE_DUPLICATE_DAYS).toBe(3);
    expect(csvImport.previewInput.shape.window_days.parse(undefined)).toBe(POSSIBLE_DUPLICATE_DAYS);
  });

  it("matches the same amount within 3 days either side, and no further", () => {
    const { add, like } = setup();
    const before = add("2026-06-12", -48.12);
    const same = add("2026-06-15", -48.12);
    const after = add("2026-06-18", -48.12);
    add("2026-06-11", -48.12); // 4 days before
    add("2026-06-19", -48.12); // 4 days after
    const found = like("2026-06-15", -48.12);
    expect(found.items.map((i) => i.id).sort((a, b) => a - b)).toEqual(
      [before.id, same.id, after.id].sort((a, b) => a - b),
    );
    expect(found.total).toBe(3);
    expect(found.days).toBe(3);
  });

  it("lists the nearest date first and counts every match even when it shows fewer", () => {
    const { add, like } = setup();
    const far = add("2026-06-18", -10);
    const near = add("2026-06-16", -10);
    const exact = add("2026-06-15", -10);
    expect(like("2026-06-15", -10).items.map((i) => i.id)).toEqual([exact.id, near.id, far.id]);
  });

  it("needs the exact signed amount: other amounts and the opposite sign don't match", () => {
    const { add, like } = setup();
    add("2026-06-15", -48.13);
    add("2026-06-15", -48.11);
    add("2026-06-15", 48.12); // income of the same size
    expect(like("2026-06-15", -48.12).total).toBe(0);
    expect(like("2026-06-15", 48.12).total).toBe(1);
  });

  it("ignores vendor and category", () => {
    const { add, like } = setup();
    add("2026-06-15", -75, { vendor: "Home Depot", category: "Maintenance" });
    expect(like("2026-06-15", -75).total).toBe(1);
  });

  it("stays within the property", () => {
    const { add, like, cabin } = setup();
    add("2026-06-15", -75);
    expect(like("2026-06-15", -75).total).toBe(1);
    expect(like("2026-06-15", -75, { property_id: cabin.id }).total).toBe(0);
    expect(like("2026-06-15", -75, { property_id: undefined, property: "Pine Ridge Cabin" }).total).toBe(0);
  });

  it("leaves out deleted entries and the payout fee rows", () => {
    const { db, actor, add, like } = setup();
    const gone = add("2026-06-15", -75);
    add("2026-06-15", -75, {}, "stripe");
    add("2026-06-15", -75, {}, "airbnb");
    expect(like("2026-06-15", -75).total).toBe(3 - 2);
    ledger.deleteTransaction(db, actor, gone.id);
    expect(like("2026-06-15", -75).total).toBe(0);
  });

  it("skips a blank or zero amount and takes an exclude list", () => {
    const { add, like } = setup();
    const a = add("2026-06-15", -75);
    add("2026-06-16", -75);
    expect(like("2026-06-15", 0).total).toBe(0);
    expect(like("2026-06-15", -75, { exclude: String(a.id) }).total).toBe(1);
    expect(like("2026-06-15", -75, { exclude: [a.id] }).total).toBe(1);
  });

  it("refuses a property that isn't there or isn't named when several exist", () => {
    const { db, like } = setup();
    expect(() => like("2026-06-15", -75, { property_id: 9999 })).toThrow(/Unknown property/);
    expect(() => resolveInput(findPossibleDuplicates, db, { date: "2026-06-15", amount: -75 })).toThrow(
      /Several properties/,
    );
  });
});

describe("saved while offline", () => {
  const entry = (cottage: { id: number }, extra: Record<string, unknown> = {}) => ({
    property_id: cottage.id,
    date: "2026-06-15",
    amount: -48.12,
    category: "Supplies",
    ...extra,
  });

  it("flags a replayed entry that looks like one already there, naming it", () => {
    const { db, actor, cottage, add } = setup();
    add("2026-06-14", -48.12, { vendor: "Home Depot" });
    const saved = ledger.createTransaction(
      db,
      actor,
      entry(cottage, { client_id: "client-0001", flag_if_duplicate: true }),
    );
    expect(saved.needs_review).toBe(true);
    expect(saved.review_note).toMatch(/^Possible duplicate of Jun 14 · Home Depot · \$48\.12\./);
  });

  it("keeps the review note the person wrote and adds to it", () => {
    const { db, actor, cottage, add } = setup();
    add("2026-06-15", -48.12);
    const saved = ledger.createTransaction(
      db,
      actor,
      entry(cottage, { needs_review: true, review_note: "Check the receipt.", flag_if_duplicate: true }),
    );
    expect(saved.review_note).toMatch(/^Check the receipt\. Possible duplicate of Jun 15 · Supplies · \$48\.12\./);
  });

  it("flags nothing without the marker (an online 'save anyway', MCP, bulk add)", () => {
    const { db, actor, cottage, add } = setup();
    add("2026-06-15", -48.12);
    const saved = ledger.createTransaction(db, actor, entry(cottage));
    expect(saved.needs_review).toBe(false);
    expect(saved.review_note).toBe("");
  });

  it("flags nothing when nothing matches", () => {
    const { db, actor, cottage, add } = setup();
    add("2026-06-25", -48.12);
    const saved = ledger.createTransaction(db, actor, entry(cottage, { flag_if_duplicate: true }));
    expect(saved.needs_review).toBe(false);
  });

  it("flags the later of two entries queued offline, and not the first", () => {
    const { db, actor, cottage } = setup();
    const first = ledger.createTransaction(
      db,
      actor,
      entry(cottage, { client_id: "client-000a", flag_if_duplicate: true }),
    );
    const second = ledger.createTransaction(
      db,
      actor,
      entry(cottage, { client_id: "client-000b", flag_if_duplicate: true }),
    );
    expect(first.needs_review).toBe(false);
    expect(second.needs_review).toBe(true);
    expect(second.review_note).toContain("Possible duplicate of Jun 15");
  });

  it("doesn't flag an entry against itself when the replay is retried", () => {
    const { db, actor, cottage, add } = setup();
    add("2026-06-15", -48.12);
    const body = entry(cottage, { client_id: "client-retry", flag_if_duplicate: true });
    const first = ledger.createTransaction(db, actor, body);
    ledger.updateTransaction(db, actor, first.id, { needs_review: false, review_note: "" });
    const again = ledger.createTransaction(db, actor, body);
    expect(again.id).toBe(first.id);
    expect(again.needs_review).toBe(false); // the retry returns the saved row; the cleared flag stays cleared
  });

  it("only takes the marker as a boolean true", () => {
    const { db, actor, cottage, add } = setup();
    add("2026-06-15", -48.12);
    const saved = ledger.createTransaction(db, actor, entry(cottage, { flag_if_duplicate: "yes" }));
    expect(saved.needs_review).toBe(false);
  });
});
