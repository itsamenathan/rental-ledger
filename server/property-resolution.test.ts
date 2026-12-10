/**
 * A caller's property (name, id, or "all") is resolved once, by the operation runner, before the service runs; services
 * take ids. These check every operation that takes a property, straight through the runner (no HTTP), and that a
 * service handed another portfolio's property id refuses it, whoever passed it.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { describe, expect, it } from "vite-plus/test";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rental-test-"));

const { openDb } = await import("./db.ts");
const { seedDefaults } = await import("./seed.ts");
const { inPortfolio } = await import("./portfolio.ts");
const schema = await import("./db/schema.ts");
const props = await import("./services/properties.ts");
const { operations } = await import("./operations/index.ts");
const { resolveInput } = await import("./operations/run.ts");
const calendar = await import("./services/calendar.ts");
const rental = await import("./services/rental.ts");
const ownerStays = await import("./services/owner-stays.ts");
const occCal = await import("./services/occupancy-calendar.ts");
const repeats = await import("./services/invoice-repeats.ts");
const manager = await import("./services/manager-statement.ts");
const stateTax = await import("./services/state-tax.ts");
const reports = await import("./services/reports.ts");

type Operation = import("./operations/define.ts").Operation;

/** Portfolio A with one property (more added per test), and B with its own: the id A must never reach. */
function setup() {
  const db = openDb(":memory:");
  const a = db.select().from(schema.portfolios).get()!.id;
  const b = db.insert(schema.portfolios).values({ name: "Other", slug: "other" }).returning().get().id;
  const theirs = inPortfolio(b, () => {
    seedDefaults(db);
    return props.listProperties(db)[0]!;
  });
  return inPortfolio(a, () => {
    seedDefaults(db);
    const user = db.insert(schema.users).values({ email: "t@example.com", role: "admin" }).returning().get();
    const actor = { user: { ...user, role: "admin" as const }, apiKeyId: null, canWrite: true, via: "web" as const };
    return { db, a, actor, home: props.listProperties(db)[0]!, theirs };
  });
}

const withProperty = operations.filter((op) => op.property);
/** The operation with only its property left to validate: what's under test here is how it takes the property. */
const bare = (op: Operation): Operation => ({ ...op, input: z.object({}) });

describe("the runner resolves each operation's property", () => {
  it("covers every operation that takes one", () => {
    expect(withProperty.length).toBeGreaterThan(40);
    expect(withProperty.filter((op) => op.property === "scope").length).toBeGreaterThan(10);
  });

  it.each(withProperty.map((op) => [op.name, op] as const))("%s", (_name, op) => {
    const { db, a, home, theirs } = setup();
    inPortfolio(a, () => {
      const run = (raw: Record<string, unknown>) => resolveInput(bare(op), db, raw).property_id;
      // the sole active property when none is named
      expect(run({})).toBe(home.id);
      const cabin = props.createProperty(db, null, { name: "Pine Ridge Cabin" });
      // by id, by name (any case), and by the web app's property_id
      expect(run({ property: cabin.id })).toBe(cabin.id);
      expect(run({ property: String(cabin.id) })).toBe(cabin.id);
      expect(run({ property: "pine ridge cabin" })).toBe(cabin.id);
      expect(run({ property_id: cabin.id })).toBe(cabin.id);
      // several: never a guess
      expect(() => run({})).toThrow(/Several properties/);
      // another portfolio's property doesn't exist here
      expect(() => run({ property: theirs.id })).toThrow(/Unknown property/);
      expect(() => run({ property: theirs.name + " nope" })).toThrow(/Unknown property/);
      if (op.property === "scope") expect(run({ property: "all" })).toBeUndefined();
      else expect(() => run({ property: "all" })).toThrow(/one property at a time/);
    });
  });
});

describe("a service handed another portfolio's property id", () => {
  const year = 2026;
  const reads: [string, (db: ReturnType<typeof setup>["db"], id: number) => unknown][] = [
    ["tax report", (db, id) => reports.taxReport(db, year, id)],
    ["tax year inputs", (db, id) => rental.getTaxYear(db, id, year)],
    ["reservation history", (db, id) => calendar.getHistory(db, { property_id: id })],
    ["calendar", (db, id) => calendar.getCalendar(db, null, { property_id: id, from_month: "2026-01" })],
    ["occupancy vs calendar", (db, id) => occCal.compareOccupancyCalendar(db, { property_id: id, year })],
    ["owner stay candidates", (db, id) => occCal.ownerStayCandidates(db, { property_id: id, year })],
    ["invoice repeat marks", (db, id) => repeats.listRepeatDismissals(db, { property_id: id })],
    ["manager months", (db, id) => manager.managerYear(db, { property_id: id, year })],
    ["state tax", (db, id) => stateTax.stateTax(db, { property_id: id, year })],
  ];

  it.each(reads)("refuses to read it: %s", (_name, read) => {
    const { db, a, theirs } = setup();
    inPortfolio(a, () => expect(() => read(db, theirs.id)).toThrow(/Property not found/));
  });

  it("refuses to write to it, and nothing lands in the other portfolio", () => {
    const { db, a, actor, theirs } = setup();
    const property_id = theirs.id;
    inPortfolio(a, () => {
      const writes: (() => unknown)[] = [
        () => rental.upsertOccupancy(db, actor, { property_id, month: "2026-03", nights_booked: 5 }),
        () => rental.setTaxYear(db, actor, { property_id, year, mortgage_interest: 100 }),
        () => ownerStays.addOwnerStay(db, actor, { property_id, start_date: "2026-03-01", end_date: "2026-03-04" }),
        () => calendar.createFeed(db, actor, { property_id, name: "Airbnb" }),
        () => calendar.clearHistory(db, actor, { property_id }),
        () => occCal.dismissCandidate(db, actor, { property_id, start_date: "2026-03-01", end_date: "2026-03-04" }),
        () => repeats.dismissRepeat(db, actor, { property_id, phrase: "light bulbs" }),
        () => manager.acknowledgeCheck(db, actor, { property_id, month: "2026-03", key: "x" }),
        () => stateTax.setLocationId(db, actor, { property_id, location_id: "123" }),
        () => stateTax.markStateTaxPaid(db, actor, { property_id, year, quarter: 1, amount_paid: 10 }),
      ];
      for (const write of writes) expect(write).toThrow(/Property not found/);
    });
    const count = (t: typeof schema.occupancy | typeof schema.ownerStays | typeof schema.calendarFeeds) =>
      db.select().from(t).where(eq(t.propertyId, property_id)).all().length;
    expect([count(schema.occupancy), count(schema.ownerStays), count(schema.calendarFeeds)]).toEqual([0, 0, 0]);
    expect(db.select().from(schema.taxYears).where(eq(schema.taxYears.propertyId, property_id)).all()).toEqual([]);
    expect(
      db
        .select()
        .from(schema.invoiceRepeatDismissals)
        .where(eq(schema.invoiceRepeatDismissals.propertyId, property_id))
        .all(),
    ).toEqual([]);
  });
});
