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
const m = await import("./services/mortgage.ts");
function setup() {
  const db = openDb(":memory:");
  seedDefaults(db, TEST_CATEGORIES);
  const user = db.insert(users).values({ email: "t@example.com", role: "admin" }).returning().get();
  const actor = { user: { ...user, role: "admin" as const }, apiKeyId: null, canWrite: true, via: "web" as const };
  expect(props.getProperty(db, 1).track_mortgage).toBe(false);
  props.updateProperty(db, actor, 1, { track_mortgage: true });
  return { db, actor };
}
const terms = {
  nickname: "Home",
  original_cents: 110000,
  rate: 12,
  term_months: 12,
  first_payment: "2026-01-01",
  payment_cents: 10000,
};
const entry = {
  date: "2026-01-15",
  principal_cents: 9000,
  interest_cents: 1000,
  balance_cents: 100000,
  total_cents: 10000,
};
it("preserves statements across switches, closing, reopening, and undo", async () => {
  const { db, actor } = setup();
  const { undoAudit } = await import("./services/undo.ts");
  const { loan } = m.saveLoan(db, actor, 1, terms);
  const { statement } = m.saveStatement(db, actor, 1, { ...entry, loan_id: loan.id });
  for (const track_mortgage of [false, true]) props.updateProperty(db, actor, 1, { track_mortgage });
  for (const closed of [true, false]) {
    m.saveLoan(db, actor, 1, { ...loan, closed, nickname: "New" });
    expect(m.loans(db, 1)[0]).toMatchObject({ closed, nickname: "New" });
  }
  expect(() => m.deleteLoan(db, actor, 1, loan.id)).toThrow(/Close/);
  const deletion = m.deleteStatement(db, actor, 1, loan.id, statement.id);
  const removal = m.deleteLoan(db, actor, 1, loan.id);
  expect(m.loans(db, 1)).toEqual([]);
  undoAudit(db, actor, removal.audit_id);
  undoAudit(db, actor, deletion.audit_id);
  expect(m.statements(db, 1, loan.id).list[0]).toMatchObject(statement);
  expect(() => m.saveLoan(db, { ...actor, canWrite: false }, 1, terms)).toThrow();
  expect(() => m.deleteStatement(db, { ...actor, canWrite: false }, 1, loan.id, statement.id)).toThrow();
});
it("recomputes warnings and rates after backfills, counts each month once across loans", () => {
  const { db, actor } = setup(),
    year = new Date().getFullYear();
  const { loan } = m.saveLoan(db, actor, 1, terms);
  const save = (patch: object) => m.saveStatement(db, actor, 1, { loan_id: loan.id, ...entry, ...patch });
  save({ date: year + "-02-15", escrow_balance_cents: 355, total_cents: 1234 });
  save({ date: year + "-01-15", rate: 6 });
  save({ date: year + "-01-18", rate: 7 });
  const report = m.statements(db, 1, loan.id);
  expect(report.list).toHaveLength(2);
  expect(report.list[0]).toMatchObject({ effective_rate: 7, escrow_balance_cents: 355, balance_cents: 100000 });
  expect(report.list[0]?.warnings).toHaveLength(2);
  expect(report).toMatchObject({ principal_cents: 18000, interest_cents: 2000, year_interest_cents: 2000 });
  const second = m.saveLoan(db, actor, 1, { ...terms, nickname: "Second" }).loan;
  save({ loan_id: second.id, date: year + "-01-01" });
  save({ date: year - 1 + "-12-20" });
  expect(m.annual(db, 1, year)).toMatchObject({ months: 2, interest_cents: 3000 });
  for (const patch of [{ date: "2026-02-29" }, { interest_cents: 0.5 }, { balance_cents: "?" }, { total_cents: NaN }])
    expect(() => save(patch)).toThrow();
});
it("models scheduled and extra payments without changing history", () => {
  const { db, actor } = setup();
  const { loan } = m.saveLoan(db, actor, 1, terms);
  const save = (rate: number, balance_cents = 100000) =>
    m.saveStatement(db, actor, 1, { loan_id: loan.id, ...entry, rate, balance_cents, extra_cents: 200 });
  save(12);
  const report = m.statements(db, 1, loan.id, 10000);
  expect(report.projection).toMatchObject({ months: 11, payoff_month: "2026-12", interest_cents: 5898 });
  expect(report.what_if?.months).toBe(6);
  expect(report.saved_cents).toBeGreaterThan(0);
  expect(m.statements(db, 1, loan.id).saved_cents).toBe(0);
  save(0);
  expect(m.statements(db, 1, loan.id).projection?.months).toBe(10);
  save(12, 1000000);
  expect(m.statements(db, 1, loan.id).projection).toBeNull();
  save(12, 0);
  expect(m.statements(db, 1, loan.id).projection?.months).toBe(0);
});
it("suggests nearby mortgage expenses and unlinks on trash without changing statement amounts", () => {
  const { db, actor } = setup();
  const { loan } = m.saveLoan(db, actor, 1, terms);
  const add = (date: string, amount: number, category = "Mortgage") =>
    ledger.createTransaction(db, actor, { date, amount, category, property_id: 1 }).id;
  const near = add("2026-01-15", -90),
    far = add("2025-12-01", -100);
  const later = add("2026-02-28", -75);
  add("2026-03-01", -100);
  add("2026-01-15", -100, "Supplies");
  const input = { ...entry, loan_id: loan.id };
  expect(m.payments(db, 1, input).map((x) => x.id)).toEqual([far, near, later]);
  const link = (transaction_id: number | null) => m.saveStatement(db, actor, 1, { ...input, transaction_id });
  link(near);
  expect(m.statements(db, 1, loan.id).list[0]?.warnings).toHaveLength(1);
  const next = { ...input, date: "2026-02-15" };
  expect(m.payments(db, 1, next).some((x) => x.id === near)).toBe(false);
  expect(() => m.saveStatement(db, actor, 1, { ...next, transaction_id: near })).toThrow();
  link(null);
  expect(m.statements(db, 1, loan.id).list[0]?.transaction_id).toBeNull();
  link(far);
  ledger.deleteTransaction(db, actor, far);
  expect(m.statements(db, 1, loan.id).list[0]).toMatchObject({ ...input, transaction_id: null });
  ledger.restoreTransaction(db, actor, far);
  expect(m.statements(db, 1, loan.id).list[0]?.transaction_id).toBe(far);
});
