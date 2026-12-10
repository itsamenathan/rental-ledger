/**
 * A deposit and its payout fee pair (`services/fee-pair.ts`) move together: made directly here, without a Stripe or
 * Airbnb export (those imports have their own tests).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rental-test-"));

const { openDb } = await import("./db.ts");
const { seedDefaults } = await import("./seed.ts");
const { TEST_CATEGORIES } = await import("./test-categories.ts");
const schema = await import("./db/schema.ts");
const ledger = await import("./services/ledger.ts");
const props = await import("./services/properties.ts");
const cats = await import("./services/categories.ts");
const pair = await import("./services/fee-pair.ts");

function world() {
  const db = openDb(":memory:");
  seedDefaults(db, TEST_CATEGORIES);
  const user = db.insert(schema.users).values({ email: "t@example.com", role: "admin" }).returning().get();
  const actor = { user: { ...user, role: "admin" as const }, apiKeyId: null, canWrite: true, via: "web" as const };
  const pid = props.listProperties(db)[0]!.id;
  const otherPid = props.createProperty(db, actor, { name: "Cabin" }).id;
  /** A deposit and, made the way the imports make them, its fee and add-back. */
  const payout = (payoutId = "po_1", fees = 12.5, date = "2026-06-10") => {
    const deposit = ledger.createTransaction(db, actor, {
      property_id: pid,
      date,
      amount: 300,
      category: "Rental Income",
      vendor: "Stripe",
    });
    const r = ledger.bulkCreate(
      db,
      actor,
      {
        transactions: pair.pairRows({
          source: "stripe",
          payoutId,
          propertyId: pid,
          fees,
          feeCategoryId: cats.resolveCategory(db, "Platform Fees").id,
          deposit: { id: deposit.id, date, category: "Rental Income" },
        }),
        skip_duplicates: false,
      },
      { source: "stripe" },
    );
    const [fee, addBack] = r.results.map((x) => x.id!);
    pair.linkToDeposits(db, [
      [fee!, deposit.id],
      [addBack!, deposit.id],
    ]);
    return { deposit: deposit.id, fee: fee!, addBack: addBack!, auditId: r.audit_id };
  };
  const row = (id: number) => db.select().from(schema.transactions).where(eq(schema.transactions.id, id)).get()!;
  const live = (id: number) => row(id).deletedAt == null;
  return { db, actor, pid, otherPid, payout, row, live };
}

describe("a payout fee pair", () => {
  it("is made on its deposit's date and property, cancels out, and is linked to the deposit", () => {
    const w = world();
    const p = w.payout();
    const fee = w.row(p.fee);
    const addBack = w.row(p.addBack);
    expect([fee.amountCents, addBack.amountCents]).toEqual([-1250, 1250]);
    expect([fee.externalId, addBack.externalId]).toEqual(["stripe:po_1:fee", "stripe:po_1:gross"]);
    expect([fee.linkedTo, addBack.linkedTo]).toEqual([p.deposit, p.deposit]);
    expect([fee.date, addBack.date, fee.propertyId]).toEqual(["2026-06-10", "2026-06-10", w.pid]);
    expect(p.auditId).toEqual(expect.any(Number));
  });

  it("names each half's other half by its external id", () => {
    expect(pair.otherHalfId("stripe:po_1:fee")).toBe("stripe:po_1:gross");
    expect(pair.otherHalfId("airbnb:G-1:gross")).toBe("airbnb:G-1:fee");
    expect(pair.otherHalfId("bank:123")).toBeUndefined();
  });

  it("goes with its deposit when the deposit is deleted, and comes back with it", () => {
    const w = world();
    const p = w.payout();
    const r = ledger.deleteTransaction(w.db, w.actor, p.deposit);
    expect(r).toEqual({ id: p.deposit, deleted: true, linked_ids: [p.fee, p.addBack] });
    expect([p.deposit, p.fee, p.addBack].map(w.live)).toEqual([false, false, false]);
    expect(new Set([p.deposit, p.fee, p.addBack].map((id) => w.row(id).deletedAt)).size).toBe(1);
    ledger.restoreTransaction(w.db, w.actor, p.deposit);
    expect([p.deposit, p.fee, p.addBack].map(w.live)).toEqual([true, true, true]);
  });

  it("is deleted and restored as two halves, leaving the deposit", () => {
    const w = world();
    const p = w.payout();
    expect(ledger.deleteTransaction(w.db, w.actor, p.addBack)).toEqual({
      id: p.addBack,
      deleted: true,
      partner_id: p.fee,
    });
    expect([p.deposit, p.fee, p.addBack].map(w.live)).toEqual([true, false, false]);
    ledger.restoreTransaction(w.db, w.actor, p.fee);
    expect([p.deposit, p.fee, p.addBack].map(w.live)).toEqual([true, true, true]);
  });

  it("doesn't bring back a pair deleted separately from its deposit", () => {
    const w = world();
    const p = w.payout();
    ledger.deleteTransaction(w.db, w.actor, p.fee);
    ledger.deleteTransaction(w.db, w.actor, p.deposit);
    ledger.restoreTransaction(w.db, w.actor, p.deposit);
    expect([p.deposit, p.fee, p.addBack].map(w.live)).toEqual([true, false, false]);
  });

  it("can't come back once its payout was imported again", () => {
    const w = world();
    const p = w.payout();
    ledger.deleteTransaction(w.db, w.actor, p.fee);
    pair.releaseDeletedRows(w.db, [p.fee, p.addBack, p.deposit]);
    expect(w.row(p.deposit).externalId).toBeNull(); // live rows are left alone (it had none)
    expect(() => ledger.restoreTransaction(w.db, w.actor, p.fee)).toThrow(/replaced when its payout was imported/);
    expect(w.live(p.fee)).toBe(false);
  });

  it("is deleted once in a bulk delete that lists all three", () => {
    const w = world();
    const p = w.payout();
    const other = w.payout("po_2", 4);
    const r = ledger.bulkDelete(w.db, w.actor, [p.fee, p.deposit, p.addBack, other.addBack]);
    expect(r.deleted.sort((a, b) => a - b)).toEqual(
      [p.fee, p.addBack, p.deposit, other.addBack, other.fee].sort((a, b) => a - b),
    );
    expect(w.live(other.deposit)).toBe(true);
  });

  it("follows its deposit to another date and property", () => {
    const w = world();
    const p = w.payout();
    ledger.updateTransaction(w.db, w.actor, p.deposit, { date: "2026-06-12", property_id: w.otherPid });
    for (const id of [p.fee, p.addBack])
      expect([w.row(id).date, w.row(id).propertyId]).toEqual(["2026-06-12", w.otherPid]);
    expect([w.row(p.fee).amountCents, w.row(p.addBack).amountCents]).toEqual([-1250, 1250]);
  });

  it("keeps its halves equal when one's amount changes, either way round", () => {
    const w = world();
    const p = w.payout();
    ledger.updateTransaction(w.db, w.actor, p.fee, { amount: -15 });
    expect(w.row(p.addBack).amountCents).toBe(1500);
    ledger.updateTransaction(w.db, w.actor, p.addBack, { amount: 9 });
    expect(w.row(p.fee).amountCents).toBe(-900);
  });

  it("refuses to turn a half's sign around, changing nothing", () => {
    const w = world();
    const p = w.payout();
    expect(() => ledger.updateTransaction(w.db, w.actor, p.fee, { amount: 15, refund: true })).toThrow(
      /Change the amount, not its sign/,
    );
    expect([w.row(p.fee).amountCents, w.row(p.addBack).amountCents]).toEqual([-1250, 1250]);
  });

  it("leaves entries that aren't a deposit or a fee alone", () => {
    const w = world();
    const p = w.payout();
    const plain = ledger.createTransaction(w.db, w.actor, {
      property_id: w.pid,
      date: "2026-06-10",
      amount: -20,
      category: "Supplies",
    });
    expect(pair.deletedWith(w.db, plain.id)).toEqual({ partner: undefined, linked: [], ids: [plain.id] });
    expect(pair.followEdit(w.db, plain.id, { property_id: w.otherPid, date: "2026-01-01", amount: -1 })).toEqual([]);
    expect(w.live(p.fee)).toBe(true);
  });
});
