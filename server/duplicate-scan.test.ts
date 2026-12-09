import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rental-test-"));

const { openDb } = await import("./db.ts");
const { seedDefaults } = await import("./seed.ts");
const { TEST_CATEGORIES } = await import("./test-categories.ts");
const { users, possibleDuplicateDismissals } = await import("./db/schema.ts");
const ledger = await import("./services/ledger.ts");
const scan = await import("./services/duplicate-scan.ts");
const { undoAudit } = await import("./services/undo.ts");
const { recurring, trackSeries, dismiss } = await import("./services/recurring.ts");
const { todoSummary } = await import("./services/todo.ts");

const TODAY = "2026-11-11";

function setup() {
  const db = openDb(":memory:");
  seedDefaults(db, TEST_CATEGORIES);
  const user = db.insert(users).values({ email: "t@example.com", role: "admin" }).returning().get();
  const actor = { user: { ...user, role: "admin" as const }, apiKeyId: null, canWrite: true, via: "web" as const };
  const viewer = { ...actor, canWrite: false };
  const cottage = ledger.listProperties(db)[0]!;
  const cabin = ledger.createProperty(db, actor, { name: "Pine Ridge Cabin" });
  const add = (date: string, amount: number, extra: Record<string, unknown> = {}, source?: string) =>
    ledger.createTransaction(
      db,
      actor,
      { property_id: cottage.id, date, amount, category: amount < 0 ? "Supplies" : "Rental Income", ...extra },
      source ? { source } : {},
    );
  const groups = (propertyId?: number) => scan.possibleDuplicateGroups(db, { propertyId, today: TODAY });
  return { db, actor, viewer, cottage, cabin, add, groups };
}

describe("possible duplicates scan", () => {
  it("groups entries of one property with the same signed amount within 3 days", () => {
    const { add, groups } = setup();
    const a = add("2026-06-10", -48.12, { vendor: "Hardware Co" });
    const b = add("2026-06-13", -48.12, { vendor: "Someone else" }); // 3 days: vendor and category don't matter
    add("2026-06-17", -48.12); // 4 days after b
    add("2026-06-11", -48.13); // another amount
    add("2026-06-11", 48.12); // the opposite sign
    expect(groups()).toEqual([
      { ids: [a.id, b.id], property_id: 1, amount: -48.12, first_date: "2026-06-10", last_date: "2026-06-13" },
    ]);
  });

  it("chains entries into one group, and keeps the same amount in two properties apart", () => {
    const { add, groups, cabin } = setup();
    const ids = [add("2026-03-01", -20), add("2026-03-04", -20), add("2026-03-07", -20)].map((e) => e.id);
    add("2026-03-02", -20, { property_id: cabin.id });
    expect(groups().map((g) => g.ids)).toEqual([ids]);
    // a day 3 after the last link joins it; a gap of 4 starts nothing on its own
    add("2026-03-14", -20);
    expect(groups()).toHaveLength(1);
  });

  it("leaves out trashed entries, payout fee rows and zero amounts", () => {
    const { db, actor, add, groups } = setup();
    const keep = add("2026-06-10", -30);
    const gone = add("2026-06-11", -30);
    ledger.deleteTransaction(db, actor, gone.id);
    add("2026-06-10", -9, {}, "stripe");
    add("2026-06-10", -9, {}, "stripe");
    add("2026-06-10", 0);
    add("2026-06-10", 0);
    expect(groups()).toEqual([]);
    add("2026-06-12", -30);
    expect(groups().map((g) => g.ids[0])).toEqual([keep.id]);
  });

  it("lists the newest group first, and follows the property", () => {
    const { add, groups, cottage, cabin } = setup();
    add("2026-01-05", -10);
    add("2026-01-06", -10);
    add("2026-08-05", -10, { property_id: cabin.id });
    add("2026-08-05", -10, { property_id: cabin.id });
    add("2026-05-05", -70);
    add("2026-05-05", -70);
    expect(groups().map((g) => g.last_date)).toEqual(["2026-08-05", "2026-05-05", "2026-01-06"]);
    expect(groups(cottage.id).map((g) => g.last_date)).toEqual(["2026-05-05", "2026-01-06"]);
    expect(groups(cabin.id).map((g) => g.last_date)).toEqual(["2026-08-05"]);
  });

  it("leaves a group to the recurring bill's duplicate alert, even after that alert was dismissed", () => {
    const { db, actor, add, groups } = setup();
    for (let m = 1; m <= 10; m++) add(`2026-${String(m).padStart(2, "0")}-05`, -2617.57, { category: "Mortgage" });
    const twice = add("2026-05-06", -2617.57, { category: "Mortgage" });
    trackSeries(db, actor, { transaction_id: twice.id });
    const r = recurring(db, { today: TODAY });
    expect(r.alerts.some((a) => a.type === "duplicate" && a.month === "2026-05")).toBe(true);
    expect(groups()).toEqual([]);
    const series = r.series[0]!;
    dismiss(db, actor, { series_id: series.id, month: "2026-05" });
    expect(recurring(db, { today: TODAY }).alerts.some((a) => a.type === "duplicate")).toBe(false);
    expect(groups()).toEqual([]);
    // an unrelated pair is still reported
    add("2026-06-01", -12.5);
    add("2026-06-02", -12.5);
    expect(groups()).toHaveLength(1);
  });

  describe("Not a duplicate", () => {
    it("hides the group, changes no entry, and restoring brings it back", () => {
      const { db, actor, add, groups } = setup();
      const a = add("2026-06-10", -48.12);
      const b = add("2026-06-11", -48.12);
      expect(scan.dismissPossibleDuplicates(db, actor, { ids: [a.id, b.id] })).toEqual({ dismissed: 1 });
      expect(groups()).toEqual([]);
      expect(ledger.getTransaction(db, a.id).needs_review).toBe(false);
      expect(ledger.getTransaction(db, b.id).date).toBe("2026-06-11");
      // saying it again stores nothing new
      expect(scan.dismissPossibleDuplicates(db, actor, { ids: [a.id, b.id] })).toEqual({ dismissed: 0 });
      expect(scan.restorePossibleDuplicates(db, actor, { ids: [b.id, a.id] })).toEqual({ restored: 1 });
      expect(groups().map((g) => g.ids)).toEqual([[a.id, b.id]]);
    });

    it("dismisses a whole chain at once, and an entry added later starts it over", () => {
      const { db, actor, add, groups } = setup();
      const ids = [add("2026-03-01", -20), add("2026-03-04", -20), add("2026-03-07", -20)].map((e) => e.id);
      // (1,4) and (4,7) match; (1,7) is 6 days apart and isn't stored
      expect(scan.dismissPossibleDuplicates(db, actor, { ids })).toEqual({ dismissed: 2 });
      expect(db.select().from(possibleDuplicateDismissals).all()).toHaveLength(2);
      expect(groups()).toEqual([]);
      const fresh = add("2026-03-08", -20);
      expect(groups().map((g) => g.ids)).toEqual([[ids[2], fresh.id]]);
    });

    it("survives edits: a pair that stops matching and matches again stays dismissed", () => {
      const { db, actor, add, groups } = setup();
      const a = add("2026-06-10", -48.12);
      const b = add("2026-06-11", -48.12);
      scan.dismissPossibleDuplicates(db, actor, { ids: [a.id, b.id] });
      ledger.updateTransaction(db, actor, b.id, { date: "2026-07-20" });
      expect(groups()).toEqual([]);
      ledger.updateTransaction(db, actor, b.id, { date: "2026-06-12" });
      expect(groups()).toEqual([]);
    });

    it("refuses entries that don't match each other, missing entries and viewers", () => {
      const { db, actor, viewer, add } = setup();
      const a = add("2026-06-10", -48.12);
      const far = add("2026-06-20", -48.12);
      const other = add("2026-06-10", -9);
      expect(() => scan.dismissPossibleDuplicates(db, actor, { ids: [a.id, far.id] })).toThrow(/nothing to dismiss/);
      expect(() => scan.dismissPossibleDuplicates(db, actor, { ids: [a.id, other.id] })).toThrow(/nothing to dismiss/);
      expect(() => scan.dismissPossibleDuplicates(db, actor, { ids: [a.id, 9999] })).toThrow();
      expect(() => scan.dismissPossibleDuplicates(db, actor, { ids: [a.id] })).toThrow();
      const b = add("2026-06-11", -48.12);
      expect(() => scan.dismissPossibleDuplicates(db, viewer, { ids: [a.id, b.id] })).toThrow();
    });

    it("writes to the change history", () => {
      const { db, actor, add } = setup();
      const a = add("2026-06-10", -48.12);
      const b = add("2026-06-11", -48.12);
      scan.dismissPossibleDuplicates(db, actor, { ids: [a.id, b.id] });
      const row = db.$client
        .prepare("SELECT action, entity FROM audit_log WHERE entity = 'possible_duplicate_dismissal'")
        .get();
      expect(row).toEqual({ action: "create", entity: "possible_duplicate_dismissal" });
    });
  });

  it("lists groups with their entries, newest first, up to the limit", () => {
    const { db, add } = setup();
    add("2026-06-10", -48.12, { vendor: "Hardware Co" });
    add("2026-06-11", -48.12);
    add("2026-07-01", -5);
    add("2026-07-02", -5);
    const all = scan.listPossibleDuplicates(db, {});
    expect(all.total).toBe(2);
    expect(all.groups.map((g) => g.entries.map((e) => e.date))).toEqual([
      ["2026-07-01", "2026-07-02"],
      ["2026-06-10", "2026-06-11"],
    ]);
    const one = scan.listPossibleDuplicates(db, { limit: 1 });
    expect(one.total).toBe(2);
    expect(one.groups).toHaveLength(1);
  });

  it("lists every shown group's entries however many there are, and dismisses a long chain", () => {
    const { db, actor, add } = setup();
    // 300 pairs on distinct amounts (600 entries: more than the entry list takes in one call)
    for (let i = 0; i < 300; i++) {
      const amount = -(100 + i);
      add("2026-02-10", amount);
      add("2026-02-11", amount);
    }
    const all = scan.listPossibleDuplicates(db, { limit: 200 });
    expect(all.total).toBe(300);
    expect(all.groups).toHaveLength(200);
    expect(all.groups.every((g) => g.entries.length === 2)).toBe(true);

    // a daily charge for 60 days chains into one group
    const chain = Array.from(
      { length: 60 },
      (_, i) => add(`2026-04-${String(1 + (i % 28)).padStart(2, "0")}`, -4.5 - Math.floor(i / 28)).id,
    );
    expect(chain).toHaveLength(60);
    const before = scan.possibleDuplicateGroups(db, {}).length;
    const big = scan.possibleDuplicateGroups(db, {}).find((g) => g.ids.length > 20);
    expect(big).toBeDefined();
    expect(scan.dismissPossibleDuplicates(db, actor, { ids: big!.ids }).dismissed).toBeGreaterThan(big!.ids.length - 2);
    expect(scan.possibleDuplicateGroups(db, {}).length).toBe(before - 1);
    scan.restorePossibleDuplicates(db, actor, { ids: big!.ids });
    expect(scan.possibleDuplicateGroups(db, {}).length).toBe(before);
  });

  it("can be undone from the change history", () => {
    const { db, actor, add, groups } = setup();
    const a = add("2026-06-10", -48.12);
    const b = add("2026-06-11", -48.12);
    scan.dismissPossibleDuplicates(db, actor, { ids: [a.id, b.id] });
    expect(groups()).toEqual([]);
    const entry = db.$client
      .prepare("SELECT id FROM audit_log WHERE entity = 'possible_duplicate_dismissal' ORDER BY id DESC")
      .get() as { id: number };
    undoAudit(db, actor, entry.id);
    expect(groups()).toHaveLength(1);
  });

  it("counts each group once in the to-do total", () => {
    const { db, add } = setup();
    const before = todoSummary(db, { today: TODAY });
    expect(before.possible_duplicates).toBe(0);
    add("2026-06-10", -48.12);
    add("2026-06-11", -48.12);
    add("2026-06-12", -48.12);
    const after = todoSummary(db, { today: TODAY });
    expect(after.possible_duplicates).toBe(1);
    expect(after.possible_duplicate_groups).toHaveLength(1);
    expect(after.total).toBe(before.total + 1);
  });
});
