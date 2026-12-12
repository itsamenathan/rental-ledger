import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rental-test-"));

const { openDb } = await import("./db.ts");
const { seedDefaults } = await import("./seed.ts");
const { TEST_CATEGORIES } = await import("./test-categories.ts");
const { users } = await import("./db/schema.ts");
const ledger = await import("./services/ledger.ts");
const props = await import("./services/properties.ts");
const u = await import("./services/utilities.ts");
function setup() {
  const db = openDb(":memory:");
  seedDefaults(db, TEST_CATEGORIES);
  const user = db.insert(users).values({ email: "t@example.com", role: "admin" }).returning().get();
  const actor = { user: { ...user, role: "admin" as const }, apiKeyId: null, canWrite: true, via: "web" as const };
  expect(props.getProperty(db, 1).track_utilities).toBe(false);
  props.updateProperty(db, actor, 1, { track_utilities: true });
  return { db, actor };
}
it("starts with three meters and keeps them when switched off", () => {
  const { db, actor } = setup();
  const meters = u.meters(db, 1);
  expect(meters.map((m) => m.name)).toEqual(["Electric", "Water", "Gas"]);
  u.saveReadings(db, actor, 1, [{ meter_id: 1, month: "2026-01", usage: 72 }]);
  for (const track_utilities of [false, true]) props.updateProperty(db, actor, 1, { track_utilities });
  expect(u.meters(db, 1)).toEqual(meters);
  expect(u.yearGrid(db, 1, 2026).months[0]!.cells[0]!.usage).toBe(72);
});
it("edits meters and readings without losing blanks or zero", () => {
  const { db, actor } = setup();
  const save = (rows: unknown) => u.saveReadings(db, actor, 1, rows);
  save([
    { meter_id: 1, month: "2025-01", usage: 0 },
    { meter_id: 1, month: "2026-01", usage: 2.5 },
    { meter_id: 2, month: "2026-01", usage: 0 },
  ]);
  save([{ meter_id: 1, month: "2026-01", bill_cents: 500 }]);
  const grid = u.yearGrid(db, 1, 2026);
  expect(grid.months[0]!.cells[0]!).toMatchObject({ usage: 2.5, change: 2.5, rate: 2 });
  expect(grid.months[0]!.cells[1]!.rate).toBeNull();
  expect(grid.total).toBe(500);
  expect(grid.months[1]!.total).toBeNull();
  expect(() => u.saveMeter(db, actor, 1, { id: 1, remove: true })).toThrow(/Archive/);
  expect(() => u.saveMeter(db, actor, 1, { name: "water" })).toThrow();
  for (const archived of [true, false])
    expect(u.saveMeter(db, actor, 1, { id: 1, name: "Power", archived }).meter).toMatchObject({
      name: "Power",
      archived,
    });
  expect(() =>
    u.saveReadings(db, { ...actor, canWrite: false }, 1, [{ meter_id: 1, month: "2026-01", usage: 10 }]),
  ).toThrow();
});
it("ranks exact bills first, keeps split amounts and clears links on trash", () => {
  const { db, actor } = setup();
  const add = (amount: number, subcategory: string, date = "2026-01-12", category = "Utilities") =>
    ledger.createTransaction(db, actor, { amount, subcategory, date, category }).id;
  const other = add(-5, "Other"),
    power = add(-6, "Electric", "2025-12-15"),
    exact = add(-5, "Electric", "2026-02-28");
  add(-5, "Electric", "2026-03-01");
  add(-5, "Electric", "2026-01-04", "Supplies");
  const month = "2026-01";
  expect(u.candidates(db, 1, { month, meter_id: 1, bill_cents: 500 }).map((x) => x.id)).toEqual([exact, other, power]);
  u.saveReadings(db, actor, 1, [
    { month, meter_id: 1, bill_cents: 125, transaction_id: other },
    { month, meter_id: 2, transaction_id: other },
  ]);
  const cells = () => u.yearGrid(db, 1, 2026).months[0]!.cells;
  expect(cells()[0]).toMatchObject({ bill_cents: 125, mismatch: true });
  expect(cells()[1]).toMatchObject({ bill_cents: 500, transaction_id: other });
  ledger.deleteTransaction(db, actor, other);
  expect(cells()[1]).toMatchObject({ bill_cents: 500, transaction_id: null });
});
it("previews a wide CSV, skips duplicates and undoes only unchanged imports", async () => {
  const { db, actor } = setup();
  const csv = await import("./services/utility-import.ts");
  const { undoAudit } = await import("./services/undo.ts");
  const text =
    "Date,Electric (KWH),Bill Electric,Propane [gal],Total\n2026-01-05,0,5,2,99\n2026-01-22,1,4,1,99\n2026-02-04,bad,4,1,99\nno,0,0,1,99\n2026-03-01,3,4,1,99";
  const mapping = csv.inspect(db, 1, text).mapping;
  expect(mapping).toEqual(["date", "usage:1", "bill:1", "", ""]);
  mapping[3] = "new:3";
  const input = { text, mapping };
  expect(csv.preview(db, 1, input).rows.map((x) => x.status)).toEqual(["New", "Repeated", "Error", "Error", "New"]);
  const result = csv.commit(db, actor, 1, input);
  expect(u.meters(db, 1).at(-1)).toMatchObject({ name: "Propane", unit: "gal" });
  expect(u.yearGrid(db, 1, 2026).total).toBe(900);
  expect(csv.preview(db, 1, { text, mapping: csv.inspect(db, 1, text).mapping }).rows[0]!.status).toBe("Existing");
  u.saveReadings(db, actor, 1, [{ month: "2026-01", meter_id: 1, usage: 4 }]);
  undoAudit(db, actor, result.audit_id);
  expect(u.propertyReadings(db, 1)).toMatchObject([{ month: "2026-01", usage: 4, billCents: 500 }]);
});
it("does not restore a link when its payment has moved to another property", async () => {
  const { db, actor } = setup();
  const { undoAudit } = await import("./services/undo.ts");
  const other = props.createProperty(db, actor, { name: "Other" });
  const payment = ledger.createTransaction(db, actor, {
    property_id: 1,
    date: "2026-01-01",
    amount: -8,
    category: "Utilities",
  });
  const key = { month: "2026-01", meter_id: 1 };
  u.saveReadings(db, actor, 1, [{ ...key, transaction_id: payment.id }]);
  const unlink = u.saveReadings(db, actor, 1, [{ ...key, transaction_id: null }]);
  ledger.updateTransaction(db, actor, payment.id, { property_id: other.id });
  undoAudit(db, actor, unlink.audit_id);
  expect(u.yearGrid(db, 1, 2026).months[0]!.cells[0]).toMatchObject({ transaction_id: null, bill_cents: 800 });
});
it("restores payment links with the transaction", () => {
  const { db, actor } = setup();
  const payment = ledger.createTransaction(db, actor, { date: "2026-01-01", amount: -8, category: "Utilities" });
  const row = { month: "2026-01", meter_id: 1, transaction_id: payment.id };
  u.saveReadings(db, actor, 1, [row]);
  ledger.deleteTransaction(db, actor, payment.id);
  ledger.restoreTransaction(db, actor, payment.id);
  expect(u.yearGrid(db, 1, 2026).months[0]!.cells[0]).toMatchObject(row);
});
it("protects historical units and rejects months the grid cannot open", () => {
  const { db, actor } = setup();
  const row = { meter_id: 1, month: "2026-01", usage: 0 };
  u.saveReadings(db, actor, 1, [row]);
  expect(() => u.saveMeter(db, actor, 1, { id: 1, unit: "" })).toThrow(/unit/);
  expect(() => u.saveReadings(db, actor, 1, [{ ...row, month: "1999-01" }])).toThrow();
});
it("recognizes bill suffixes before units and creates bill-only meters", async () => {
  const { db, actor } = setup();
  const csv = await import("./services/utility-import.ts");
  const text = "Date,Electric Bill (kWh),Trash\n2026-01-05,4,12";
  const { mapping } = csv.inspect(db, 1, text);
  expect(mapping[1]).toBe("bill:1");
  mapping[2] = "new:2";
  csv.commit(db, actor, 1, { text, mapping });
  expect(u.meters(db, 1).at(-1)).toMatchObject({ name: "Trash", unit: "" });
  expect(u.yearGrid(db, 1, 2026).total).toBe(1600);
});
