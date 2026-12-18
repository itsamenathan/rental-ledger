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
const reports = await import("./services/reports.ts");
const { todoSummary } = await import("./services/todo.ts");
const { mortgageAttention, principalByMonth } = await import("./services/loan.ts");

function setup() {
  const db = openDb(":memory:");
  seedDefaults(db, TEST_CATEGORIES);
  const user = db.insert(users).values({ email: "t@example.com", role: "admin" }).returning().get();
  const actor = { user: { ...user, role: "admin" as const }, apiKeyId: null, canWrite: true, via: "web" as const };
  return { db, actor };
}

/** $220,000 at 5% with $1,181.00 principal and interest, the way a lender runs it from the first payment */
function schedule(months: number) {
  let balance = 22000000;
  const rows: { principal: number; interest: number; balance: number }[] = [];
  for (let i = 0; i < months; i++) {
    const interest = Math.round((balance * 5) / 1200);
    balance -= 118100 - interest;
    rows.push({ principal: 118100 - interest, interest, balance });
  }
  return rows;
}

const months = (year: number, n = 12) =>
  Array.from({ length: n }, (_, i) => `${year + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`);
/** the statement for row `i` of the schedule, which starts in January 2025 */
const statement = (i: number) => {
  const r = schedule(i + 1)[i]!;
  return {
    month: months(2025, 24)[i]!,
    balance_cents: r.balance,
    principal_cents: r.principal,
    interest_cents: r.interest,
  };
};

describe("principalByMonth", () => {
  const rows = schedule(24);
  const all = months(2025, 24);
  const within = (got: Map<string, number>, cents: number) =>
    all.forEach((m, i) => expect(Math.abs(got.get(m)! - rows[i]!.principal)).toBeLessThanOrEqual(cents));

  it("matches the lender's schedule forward from an early statement", () =>
    within(principalByMonth(statement(0), all), 1));
  it("and back from a late one", () => within(principalByMonth(statement(22), all), 2));
  it("knows the statement's own month exactly", () => {
    expect(principalByMonth(statement(10), [all[10]!]).get(all[10]!)).toBe(rows[10]!.principal);
  });

  it("stops at a paid-off loan, and pays nothing when the payment doesn't cover the interest", () => {
    const end = principalByMonth(
      { month: "2026-01", balance_cents: 50000, principal_cents: 117000, interest_cents: 1100 },
      ["2026-02", "2026-03"],
    );
    expect([...end.values()]).toEqual([50000, 0]);
    const short = principalByMonth(
      { month: "2026-01", balance_cents: 22000000, principal_cents: 0, interest_cents: 91667 },
      ["2026-02"],
    );
    expect(short.get("2026-02")).toBe(0);
  });
});

const LOAN = {
  loan_statement_date: "2025-12-25",
  loan_balance: 220000,
  loan_principal: 280.33,
  loan_interest: 917.84,
  loan_escrow: 301.37,
};
const PAYMENT = -(280.33 + 917.84 + 301.37);

describe("mortgage on a property", () => {
  it("needs every statement number or none, and can be cleared", () => {
    const { db, actor } = setup();
    expect(() => props.updateProperty(db, actor, 1, { loan_balance: 1000 })).toThrow(/leave them all blank/);
    expect(props.updateProperty(db, actor, 1, { ...LOAN, loan_update_month: 3 })).toMatchObject({
      ...LOAN,
      loan_update_month: 3,
    });
    const blank = Object.fromEntries(Object.keys(LOAN).map((k) => [k, null]));
    expect(props.updateProperty(db, actor, 1, blank).loan_balance).toBeNull();
  });

  it("adds up principal only for months with a mortgage payment", () => {
    const { db, actor } = setup();
    expect(reports.summary(db, 2026, 1).principal).toBe(0);
    props.updateProperty(db, actor, 1, LOAN);
    for (const m of ["01", "02", "03"])
      ledger.createTransaction(db, actor, {
        property_id: 1,
        date: `2026-${m}-01`,
        amount: PAYMENT,
        category: "Mortgage",
      });
    ledger.createTransaction(db, actor, { property_id: 1, date: "2026-04-01", amount: -50, category: "Supplies" });
    const s = reports.summary(db, 2026, 1);
    const p = s.monthly.map((m) => m.principal);
    expect(p[3]).toBe(0);
    // each month a little more goes to principal: 220,000 + 280.33 owed before December at 917.84 interest
    expect(p[0]).toBeCloseTo(1198.17 - Math.round(22000000 * (91784 / 22028033)) / 100, 2);
    expect(p[1]).toBeGreaterThan(p[0]!);
    expect(s.principal).toBeCloseTo(p[0]! + p[1]! + p[2]!, 2);
    expect(reports.summary(db, 2025, 1).principal).toBe(0); // no payments that year
    expect(reports.summary(db, 2026).by_property![0]!.principal).toBe(s.principal);
  });

  it("asks for a newer statement when the payment changes or the update month comes", () => {
    const { db, actor } = setup();
    props.updateProperty(db, actor, 1, { ...LOAN, loan_update_month: 3 });
    const pay = (date: string, amount: number) =>
      ledger.createTransaction(db, actor, { property_id: 1, date, amount, category: "Mortgage" });
    pay("2026-01-01", PAYMENT);
    pay("2026-02-01", PAYMENT);
    expect(mortgageAttention(db, { today: "2026-02-15" })).toEqual([]);

    // March: the update month has come since the December statement
    expect(mortgageAttention(db, { today: "2026-03-02" })).toMatchObject([
      { property_id: 1, reason: "update_due", due_month: "2026-03", expected: 1499.54 },
    ]);
    // the payment changed: that's what To do says, with the entry to look at
    const changed = pay("2026-03-01", -1520.12);
    expect(mortgageAttention(db, { today: "2026-03-02" })).toMatchObject([
      { reason: "payment_changed", month: "2026-03", paid: 1520.12, transaction_id: changed.id },
    ]);
    expect(todoSummary(db, { propertyId: 1, today: "2026-03-02T12:00:00Z" }).mortgage).toBe(1);

    // a newer statement clears both
    props.updateProperty(db, actor, 1, {
      loan_statement_date: "2026-03-25",
      loan_balance: 219000,
      loan_principal: 288,
      loan_interest: 913,
      loan_escrow: 319.12,
    });
    expect(mortgageAttention(db, { today: "2026-04-02" })).toEqual([]);
  });
});
