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
const imp = await import("./services/csv-import.ts");
const existing = await import("./services/existing-entries.ts");

function setup() {
  const db = openDb(":memory:");
  seedDefaults(db, TEST_CATEGORIES);
  const user = db.insert(users).values({ email: "t@example.com", role: "admin" }).returning().get();
  const actor = { user: { ...user, role: "admin" as const }, apiKeyId: null, canWrite: true, via: "web" as const };
  const add = (date: string, amount: number, category: string, extra: Record<string, unknown> = {}) =>
    ledger.createTransaction(db, null, { date, amount, category, ...extra });
  return { db, actor, add };
}

describe("is this already in the books?", () => {
  it("bulk add and the CSV preview agree that a reference in other case is the same bank line", () => {
    const { db, actor, add } = setup();
    add("2026-05-01", 1200, "Rental Income", { reference: "ACH DEPOSIT" });
    const text = "Date,Description,Amount\n2026-05-01,Ach Deposit,1200.00\n";
    const mapping = {
      columns: { date: "Date", reference: "Description", amount: "Amount" },
      date_format: "YMD" as const,
    };
    expect(imp.previewImport(db, { text, mapping }).rows[0]!.status).toBe("duplicate");
    const bulk = ledger.bulkCreate(db, actor, {
      dry_run: true,
      transactions: [{ date: "2026-05-01", amount: 1200, category: "Rental Income", reference: "Ach Deposit" }],
    });
    expect(bulk.results[0]!.status).toBe("duplicate");
  });

  it("compares references without case or spacing, and a missing one never disagrees", () => {
    expect(existing.sameReference("ACH  DEPOSIT ", "ach deposit")).toBe(true);
    expect(existing.sameReference("ACH DEPOSIT", "ACH WITHDRAWAL")).toBe(false);
    expect(existing.referencesAgree("", "ACH DEPOSIT")).toBe(true);
    expect(existing.referencesAgree("ACH DEPOSIT", "ACH WITHDRAWAL")).toBe(false);
  });

  it("never offers a deleted entry, a payout fee row, or another property's entry as a candidate", () => {
    const { db, actor, add } = setup();
    const gone = add("2026-05-01", -50, "Supplies");
    ledger.deleteTransaction(db, actor, gone.id);
    const fee = ledger.createTransaction(
      db,
      null,
      { date: "2026-05-01", amount: -50, category: "Supplies" },
      { source: "stripe" },
    );
    const kept = add("2026-05-02", -50, "Supplies");
    const ids = existing
      .candidates(db, { propertyIds: [kept.property_id], from: "2026-04-01", to: "2026-05-31" })
      .map((c) => c.id);
    expect(ids).toEqual([kept.id]);
    expect(ids).not.toContain(fee.id);
  });
});
