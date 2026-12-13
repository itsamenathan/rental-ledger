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
const csv = await import("./services/utility-import.ts");
const { undoAudit } = await import("./services/undo.ts");

function setup() {
  const db = openDb(":memory:");
  seedDefaults(db, TEST_CATEGORIES);
  const user = db.insert(users).values({ email: "t@example.com", role: "admin" }).returning().get();
  const actor = { user: { ...user, role: "admin" as const }, apiKeyId: null, canWrite: true, via: "web" as const };
  expect(props.getProperty(db, 1).track_utilities).toBe(false);
  props.updateProperty(db, actor, 1, { track_utilities: true });
  const utility = (name: string, unit: string) => u.saveUtility(db, actor, 1, { name, unit }).utility!;
  const bill = (name: string, covers: number[] = []) => u.saveBill(db, actor, 1, { name, covers }).bill!;
  return { db, actor, utility, bill };
}
const usage = (db: ReturnType<typeof openDb>, year = 2026) => u.yearGrid(db, 1, year);

it("starts empty and keeps everything when tracking is switched off and on", () => {
  const { db, actor, utility, bill } = setup();
  expect(u.setup(db, 1)).toEqual({ utilities: [], bills: [] });
  expect(usage(db).empty).toBe(true);
  const electric = utility("Electric", "kWh");
  const power = bill("Power", [electric.id]);
  u.saveMonths(db, actor, 1, {
    readings: [{ utility_id: electric.id, month: "2026-01", usage: 72 }],
    amounts: [{ bill_id: power.id, month: "2026-01", amount_cents: 900 }],
  });
  for (const track_utilities of [false, true]) props.updateProperty(db, actor, 1, { track_utilities });
  const grid = usage(db);
  expect(grid.empty).toBe(false);
  expect(grid.months[0]!.usage[0]).toMatchObject({ usage: 72 });
  expect(grid.months[0]!.amounts[0]).toMatchObject({ amount_cents: 900 });
});

it("keeps blank apart from zero, and adds up bills without rates", () => {
  const { db, actor, utility, bill } = setup();
  const electric = utility("Electric", "kWh");
  const water = utility("Water", "TGAL");
  const city = bill("City utilities", [electric.id, water.id]);
  u.saveMonths(db, actor, 1, {
    readings: [
      { utility_id: electric.id, month: "2025-01", usage: 0 },
      { utility_id: electric.id, month: "2026-01", usage: 2.5 },
      { utility_id: water.id, month: "2026-01", usage: 0 },
    ],
    amounts: [{ bill_id: city.id, month: "2026-01", amount_cents: 18547 }],
  });
  const grid = usage(db);
  expect(grid.months[0]!.usage.map((x) => x.usage)).toEqual([2.5, 0]);
  expect(grid.months[0]!.usage[0]!.previous).toBe(0);
  expect(grid.months[1]!.usage.map((x) => x.usage)).toEqual([null, null]);
  expect(grid.months[1]!.total).toBeNull();
  expect(grid.total).toBe(18547);
  expect(grid.totals).toEqual({ usage: [2.5, 0], amount: [18547] });
  expect(grid.bills[0]!.covered).toEqual(["Electric", "Water"]);
  // null clears usage and an amount, and an emptied month is no row at all
  u.saveMonths(db, actor, 1, {
    readings: [{ utility_id: electric.id, month: "2026-01", usage: null }],
    amounts: [{ bill_id: city.id, month: "2026-01", amount_cents: null }],
  });
  expect(usage(db).months[0]!.usage[0]!.usage).toBeNull();
  expect(usage(db).total).toBeNull();
  expect(() =>
    u.saveMonths(db, { ...actor, canWrite: false }, 1, {
      readings: [{ utility_id: electric.id, month: "2026-01", usage: 1 }],
    }),
  ).toThrow();
  expect(() =>
    u.saveMonths(db, actor, 1, { readings: [{ utility_id: electric.id, month: "1999-01", usage: 1 }] }),
  ).toThrow();
});

it("names utilities and bills once, protects units, and removes only what is empty", () => {
  const { db, actor, utility, bill } = setup();
  const electric = utility("Electric", "kWh");
  expect(() => utility("electric", "kWh")).toThrow(/already/);
  expect(() => u.saveUtility(db, actor, 1, { name: "Gas" })).toThrow(/unit/);
  const power = bill("Power", [electric.id]);
  expect(() => bill("POWER")).toThrow(/already/);
  expect(() => u.saveBill(db, actor, 1, { name: "Bad", covers: [999] })).toThrow(/this property/);
  expect(() => u.saveUtility(db, actor, 1, { id: electric.id, remove: true })).toThrow(/off Power/);
  u.saveMonths(db, actor, 1, {
    readings: [{ utility_id: electric.id, month: "2026-01", usage: 1 }],
    amounts: [{ bill_id: power.id, month: "2026-01", amount_cents: 100 }],
  });
  expect(() => u.saveUtility(db, actor, 1, { id: electric.id, unit: "MWh" })).toThrow(/unit/);
  expect(() => u.saveBill(db, actor, 1, { id: power.id, remove: true })).toThrow(/Archive/);
  u.saveBill(db, actor, 1, { id: power.id, covers: [] });
  expect(() => u.saveUtility(db, actor, 1, { id: electric.id, remove: true })).toThrow(/Archive/);
  const spare = utility("Propane", "gal");
  expect(u.saveUtility(db, actor, 1, { id: spare.id, remove: true }).utility).toBeNull();
  expect(u.saveBill(db, actor, 1, { name: "Trash" }).bill).toMatchObject({ covers: [] });
});

it("changes bills over time by adding one, and never counts a utility twice in a month", () => {
  const { db, actor, utility, bill } = setup();
  const electric = utility("Electric", "kWh");
  const water = utility("Water", "TGAL");
  const oldPower = bill("Power", [electric.id]);
  const oldWater = bill("Water", [water.id]);
  u.saveMonths(db, actor, 1, {
    amounts: [
      { bill_id: oldPower.id, month: "2025-12", amount_cents: 5000 },
      { bill_id: oldWater.id, month: "2025-12", amount_cents: 2100 },
    ],
  });
  const city = bill("City", [electric.id, water.id]);
  u.saveMonths(db, actor, 1, { amounts: [{ bill_id: city.id, month: "2026-01", amount_cents: 9218 }] });
  expect(usage(db, 2026).total).toBe(9218);
  expect(usage(db, 2025).total).toBe(7100);
  expect(() =>
    u.saveMonths(db, actor, 1, { amounts: [{ bill_id: city.id, month: "2025-12", amount_cents: 1 }] }),
  ).toThrow(/2025-12: "Power" and "City" both cover Electric/);
  expect(() => u.saveBill(db, actor, 1, { id: oldPower.id, covers: [electric.id, water.id] })).toThrow(/both cover/);
  // a bill that covers nothing can sit beside any month
  const trash = bill("Trash");
  u.saveMonths(db, actor, 1, { amounts: [{ bill_id: trash.id, month: "2026-01", amount_cents: 1200 }] });
  expect(usage(db).total).toBe(10418);
});

it("keeps an archived column read-only and in the years that have its data", () => {
  const { db, actor, utility, bill } = setup();
  const gas = utility("Gas", "therms");
  const old = bill("Old gas", [gas.id]);
  u.saveMonths(db, actor, 1, {
    readings: [{ utility_id: gas.id, month: "2025-02", usage: 40 }],
    amounts: [{ bill_id: old.id, month: "2025-02", amount_cents: 3000 }],
  });
  u.saveBill(db, actor, 1, { id: old.id, archived: true });
  u.saveUtility(db, actor, 1, { id: gas.id, archived: true });
  expect(() =>
    u.saveMonths(db, actor, 1, { amounts: [{ bill_id: old.id, month: "2025-03", amount_cents: 1 }] }),
  ).toThrow(/Restore/);
  expect(() => u.saveMonths(db, actor, 1, { readings: [{ utility_id: gas.id, month: "2025-03", usage: 1 }] })).toThrow(
    /Restore/,
  );
  const y2025 = usage(db, 2025);
  expect(y2025.bills.map((x) => x.name)).toEqual(["Old gas"]);
  expect(y2025.utilities.map((x) => x.name)).toEqual(["Gas"]);
  expect(y2025.total).toBe(3000);
  expect(usage(db, 2026).bills).toEqual([]);
  expect(usage(db, 2026).empty).toBe(false);
  u.saveBill(db, actor, 1, { id: old.id, archived: false });
  expect(usage(db, 2026).bills.map((x) => x.name)).toEqual(["Old gas"]);
});

it("ranks payments by exact amount, then a matching subcategory, and keeps typed amounts", () => {
  const { db, actor, utility, bill } = setup();
  const electric = utility("Electric", "kWh");
  const water = utility("Water", "TGAL");
  const city = bill("City utilities", [electric.id, water.id]);
  const add = (amount: number, subcategory: string, date = "2026-01-12", category = "Utilities") =>
    ledger.createTransaction(db, actor, { amount, subcategory, date, category }).id;
  const other = add(-4, "Other"),
    power = add(-6, "Electric", "2025-12-15"),
    exact = add(-5, "Gas", "2026-02-28");
  add(-5, "Electric", "2026-03-01"); // too late
  add(-5, "Electric", "2026-01-04", "Supplies"); // wrong category
  const month = "2026-01";
  expect(u.candidates(db, 1, { month, bill_id: city.id, amount_cents: 500 }).map((x) => x.id)).toEqual([
    exact,
    power,
    other,
  ]);
  // no amount typed yet: the subcategory of a covered utility comes first
  expect(u.candidates(db, 1, { month, bill_id: city.id }).map((x) => x.id)).toEqual([power, other, exact]);
  u.saveMonths(db, actor, 1, { amounts: [{ bill_id: city.id, month, amount_cents: 125, transaction_id: other }] });
  expect(usage(db).months[0]!.amounts[0]).toMatchObject({ amount_cents: 125, mismatch: true, linked: 400 });
  expect(() =>
    u.saveMonths(db, actor, 1, { amounts: [{ bill_id: city.id, month, transaction_id: add(-9, "x", "2025-08-01") }] }),
  ).toThrow(/near the month/);
  // a blank amount takes the payment's amount once
  u.saveMonths(db, actor, 1, { amounts: [{ bill_id: city.id, month: "2026-02", transaction_id: exact }] });
  expect(usage(db).months[1]!.amounts[0]).toMatchObject({ amount_cents: 500, mismatch: false });
  ledger.deleteTransaction(db, actor, other);
  expect(usage(db).months[0]!.amounts[0]).toMatchObject({ amount_cents: 125, transaction_id: null, mismatch: false });
});

it("restores a payment link with its transaction, but not one that moved to another property", () => {
  const { db, actor, utility, bill } = setup();
  const power = bill("Power", [utility("Electric", "kWh").id]);
  const payment = ledger.createTransaction(db, actor, { date: "2026-01-01", amount: -8, category: "Utilities" });
  const row = { bill_id: power.id, month: "2026-01", transaction_id: payment.id };
  u.saveMonths(db, actor, 1, { amounts: [row] });
  ledger.deleteTransaction(db, actor, payment.id);
  ledger.restoreTransaction(db, actor, payment.id);
  expect(usage(db).months[0]!.amounts[0]).toMatchObject({ transaction_id: payment.id });
  const other = props.createProperty(db, actor, { name: "Other" });
  const unlink = u.saveMonths(db, actor, 1, { amounts: [{ ...row, transaction_id: null }] });
  ledger.updateTransaction(db, actor, payment.id, { property_id: other.id });
  undoAudit(db, actor, unlink.audit_id);
  expect(usage(db).months[0]!.amounts[0]).toMatchObject({ transaction_id: null, amount_cents: 800 });
  expect(u.usageLinks(db, payment.id)).toEqual([]);
});

it("undoes edits to utilities, bills and months", () => {
  const { db, actor, utility, bill } = setup();
  const electric = utility("Electric", "kWh");
  const power = bill("Power", [electric.id]);
  const saved = u.saveMonths(db, actor, 1, {
    readings: [{ utility_id: electric.id, month: "2026-01", usage: 5 }],
    amounts: [{ bill_id: power.id, month: "2026-01", amount_cents: 700 }],
  });
  u.saveMonths(db, actor, 1, { readings: [{ utility_id: electric.id, month: "2026-01", usage: 6 }] });
  undoAudit(db, actor, saved.audit_id);
  // the later edit changed the row, so only the unchanged amount goes
  expect(usage(db).months[0]!.usage[0]!.usage).toBe(6);
  expect(usage(db).months[0]!.amounts[0]!.amount_cents).toBeNull();
  const archived = u.saveBill(db, actor, 1, { id: power.id, archived: true });
  undoAudit(db, actor, archived.audit_id);
  expect(u.setup(db, 1).bills[0]!.archived).toBe(false);
  const renamed = u.saveUtility(db, actor, 1, { id: electric.id, name: "Power use" });
  undoAudit(db, actor, renamed.audit_id);
  expect(u.setup(db, 1).utilities[0]!.name).toBe("Electric");
});

it("previews a wide CSV, skips months already entered and undoes only unchanged imports", () => {
  const { db, actor, utility, bill } = setup();
  const electric = utility("Electric", "kWh");
  bill("Power", [electric.id]);
  const text =
    "Date,Electric (KWH),Bill Power,Propane [gal],Total\n2026-01-05,0,5,2,99\n2026-01-22,1,4,1,99\n2026-02-04,bad,4,1,99\nno,0,0,1,99\n2026-03-01,3,4,1,99";
  const mapping = csv.inspect(db, 1, text).mapping;
  expect(mapping).toEqual(["date", "usage:" + electric.id, "bill:" + u.setup(db, 1).bills[0]!.id, "", ""]);
  expect(csv.inspect(db, 1, text).columns[3]).toMatchObject({
    canCreateUtility: true,
    canCreateBill: false,
    unit: "gal",
  });
  mapping[3] = "newu:3";
  const input = { text, mapping };
  expect(csv.preview(db, 1, input).rows.map((x) => x.status)).toEqual(["New", "Repeated", "Error", "Error", "New"]);
  const result = csv.commit(db, actor, 1, input);
  expect(u.setup(db, 1).utilities.at(-1)).toMatchObject({ name: "Propane", unit: "gal" });
  expect(usage(db).total).toBe(900);
  expect(result.count).toBe(6);
  expect(csv.preview(db, 1, { text, mapping: csv.inspect(db, 1, text).mapping }).rows[0]!.status).toBe("Existing");
  u.saveMonths(db, actor, 1, { readings: [{ utility_id: electric.id, month: "2026-01", usage: 4 }] });
  undoAudit(db, actor, result.audit_id);
  expect(u.propertyReadings(db, 1)).toMatchObject([{ month: "2026-01", usage: 4 }]);
  expect(u.propertyAmounts(db, 1)).toEqual([]);
});

it("creates a bill from a column, a bill-only one that covers nothing", () => {
  const { db, actor, utility, bill } = setup();
  const electric = utility("Electric", "kWh");
  bill("Electric", [electric.id]);
  const text = "Date,Electric Bill (kWh),Trash,Water (TGAL)\n2026-01-05,4,12,3";
  const { mapping, columns } = csv.inspect(db, 1, text);
  expect(columns.map((x) => [x.canCreateUtility, x.canCreateBill])).toEqual([
    [false, false],
    [false, false],
    [false, true],
    [true, false],
  ]);
  expect(mapping[1]).toBe("bill:" + u.setup(db, 1).bills[0]!.id);
  mapping[2] = "newb:2";
  const result = csv.commit(db, actor, 1, { text, mapping });
  expect(result.billsToSet).toEqual(["Trash"]);
  expect(u.setup(db, 1).bills.at(-1)).toMatchObject({ name: "Trash", covers: [] });
  expect(usage(db).total).toBe(1600);
  expect(() => csv.preview(db, 1, { text, mapping: ["date", "usage:999", "", ""] })).toThrow();
});

it("refuses an import month that would count a utility twice", () => {
  const { db, actor, utility, bill } = setup();
  const electric = utility("Electric", "kWh");
  const water = utility("Water", "TGAL");
  bill("Power", [electric.id]);
  bill("City", [electric.id, water.id]);
  const text = "Date,Bill Power,Bill City\n2026-04-01,12,90";
  const { rows } = csv.preview(db, 1, { text, mapping: csv.inspect(db, 1, text).mapping });
  expect(rows[0]).toMatchObject({ status: "Error" });
  expect(rows[0]!.note).toMatch(/both cover Electric/);
  expect(() => csv.commit(db, actor, 1, { text, mapping: csv.inspect(db, 1, text).mapping })).toThrow();
});
