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
const cats = await import("./services/categories.ts");
const { recurring, monthChecklist, dismiss, trackSeries, updateSeries, deleteSeries, backfillRecurringSeries } =
  await import("./services/recurring.ts");
const { recurringDismissals } = await import("./db/schema.ts");
const { monthDetail, categoryMonths } = await import("./services/reports.ts");

const TODAY = "2026-11-11";

function setup() {
  const db = openDb(":memory:");
  seedDefaults(db, TEST_CATEGORIES);
  const user = db.insert(users).values({ email: "t@example.com", role: "admin" }).returning().get();
  const actor = { user: { ...user, role: "admin" as const }, apiKeyId: null, canWrite: true, via: "web" as const };
  const add = (date: string, amount: number, category: string, extra: Record<string, unknown> = {}) =>
    ledger.createTransaction(db, null, { date, amount, category, ...extra });
  return { db, actor, add };
}

const months = (from: string, n: number) =>
  Array.from({ length: n }, (_, i) => {
    const idx = Number(from.slice(0, 4)) * 12 + Number(from.slice(5, 7)) - 1 + i;
    return `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, "0")}`;
  });

describe("recurring bills", () => {
  /** Confirm everything the detection suggests, as the person would on the Recurring page. */
  const confirmAll = (db: ReturnType<typeof setup>["db"], actor: ReturnType<typeof setup>["actor"]) => {
    for (const sug of recurring(db, { today: TODAY }).suggestions)
      trackSeries(db, actor, { transaction_id: sug.transaction_ids[0] });
  };

  it("switches schedules with the guarded edit and rejects stale replay", () => {
    const { db, actor, add } = setup();
    const row = add("2026-10-01", -10, "Utilities");
    const old = trackSeries(db, actor, { transaction_id: row.id, cadence: 1 });
    const patch = { description: "changed", start_cadence: 3 };
    expect(() => ledger.updateTransaction(db, actor, row.id, { ...patch, expected_updated_at: "stale" })).toThrow(
      /changed since/,
    );
    expect(ledger.getTransaction(db, row.id).recurring_id).toBe(old.id);
    const updated = ledger.updateTransaction(db, actor, row.id, { ...patch, expected_updated_at: row.updated_at });
    expect(updated.description).toBe("changed");
    expect(updated.recurring_id).not.toBe(old.id);
    expect(recurring(db, { today: TODAY }).series).toContainEqual(
      expect.objectContaining({ id: updated.recurring_id, cadence: 3 }),
    );
  });

  it("suggests entries on a steady schedule, and nothing is a bill until it's confirmed", () => {
    const { db, actor, add } = setup();
    for (const m of months("2025-11", 12)) add(`${m}-01`, -69.95, "Utilities", { subcategory: "Internet" });
    let r = recurring(db, { today: TODAY });
    expect(r.series).toEqual([]);
    expect(r.suggestions).toEqual([expect.objectContaining({ label: "Internet", cadence: 1, typical_amount: -69.95 })]);
    expect(monthChecklist(db, "2026-10", { today: TODAY }).items).toEqual([]);

    const { id, entries } = trackSeries(db, actor, { transaction_id: r.suggestions[0]!.transaction_ids[0] });
    expect(entries).toBe(12);
    r = recurring(db, { today: TODAY });
    expect(r.suggestions).toEqual([]);
    expect(r.series).toEqual([expect.objectContaining({ id, label: "Internet", tracked: true, status: "due" })]);
    expect(ledger.getTransaction(db, r.series[0]!.history[0]!.ids[0]!).recurring_id).toBe(id);
  });

  it("names a bill like its entries, without repeating a vendor that is also the subcategory", () => {
    const { db, actor, add } = setup();
    for (const m of months("2025-11", 13))
      add(`${m}-28`, -900, "Management Fee", { subcategory: "Acme PM", vendor: "Acme PM" });
    confirmAll(db, actor);
    expect(recurring(db, { today: TODAY }).series.map((s) => s.label)).toEqual(["Acme PM"]);
  });

  it("names a bill vendor first, then subcategory, and by its category when it has neither", () => {
    const { db, actor, add } = setup();
    for (const m of months("2025-11", 13)) {
      add(`${m}-05`, -79.99, "Utilities", { subcategory: "Internet", vendor: "Example Fiber" });
      add(`${m}-12`, -500, "Insurance");
    }
    confirmAll(db, actor);
    expect(
      recurring(db, { today: TODAY })
        .series.map((s) => s.label)
        .sort(),
    ).toEqual(["Example Fiber · Internet", "Insurance"]);
  });

  it("flags a missing month", () => {
    const { db, actor, add } = setup();
    for (const m of months("2025-11", 13))
      if (m !== "2026-08") add(`${m}-01`, -69.95, "Utilities", { subcategory: "Internet" });
    confirmAll(db, actor);
    const r = recurring(db, { today: TODAY });
    const internet = r.series.find((s) => s.label === "Internet")!;
    expect(internet).toMatchObject({ cadence: 1, typical_amount: -69.95, fixed_amount: true, status: "missing" });
    expect(internet.missing_months).toEqual(["2026-08"]);
    expect(internet.next_due).toBe("2026-12-01");
    expect(r.alerts).toEqual([expect.objectContaining({ type: "missing", month: "2026-08" })]);

    const aug = monthChecklist(db, "2026-08", { today: TODAY });
    expect(aug.items).toEqual([expect.objectContaining({ label: "Internet", state: "missing" })]);
    const nov = monthChecklist(db, "2026-11", { today: TODAY });
    expect(nov.items[0]).toMatchObject({ state: "paid", amount: -69.95 });
  });

  it("does not flag a bill that isn't due yet (grace period)", () => {
    const { db, actor, add } = setup();
    // paid on the 20th each month; on Nov 11 the November bill isn't late yet
    for (const m of months("2026-01", 10)) add(`${m}-20`, -30, "Utilities", { subcategory: "Gas" });
    confirmAll(db, actor);
    const s = recurring(db, { today: TODAY }).series[0]!;
    expect(s.status).toBe("ok");
    expect(s.next_due).toBe("2026-11-20");
    expect(monthChecklist(db, "2026-11", { today: TODAY }).items[0]).toMatchObject({ state: "upcoming" });
  });

  it("detects quarterly bills and a cadence change", () => {
    const { db, actor, add } = setup();
    for (const m of months("2025-01", 6)) add(`${m}-01`, -52.16, "Utilities", { subcategory: "Sewer" });
    for (const m of ["2025-08", "2025-11", "2026-02", "2026-05", "2026-08"])
      add(`${m}-20`, -168.5, "Utilities", { subcategory: "Sewer" });
    confirmAll(db, actor);
    const s = recurring(db, { today: TODAY }).series[0]!;
    expect(s).toMatchObject({ cadence: 3, cadence_label: "Quarterly", status: "ok", next_due: "2026-11-20" });
    expect(s.missing_months).toEqual([]);
  });

  it("ignores irregular spending and one-offs", () => {
    const { db, add } = setup();
    for (const d of [
      "2025-01-05",
      "2025-04-02",
      "2025-06-30",
      "2025-07-31",
      "2025-09-30",
      "2026-01-31",
      "2026-06-30",
      "2026-07-31",
      "2026-08-31",
      "2026-09-30",
    ])
      add(d, -150, "Platform Fees", { vendor: "VRBO" });
    for (const d of ["2026-01-29", "2026-05-15", "2026-09-06"]) add(d, -500, "Furnishings");
    const r = recurring(db, { today: TODAY });
    expect(r.series).toEqual([]);
    expect(r.suggestions).toEqual([]);
  });

  it("flags exact duplicates and amount changes", () => {
    const { db, actor, add } = setup();
    for (const m of months("2026-01", 10)) add(`${m}-05`, m === "2026-10" ? -2766.37 : -2617.57, "Mortgage");
    add("2026-05-06", -2617.57, "Mortgage");
    confirmAll(db, actor);
    const r = recurring(db, { today: TODAY });
    expect(r.alerts.map((a) => [a.type, a.month])).toEqual(
      expect.arrayContaining([
        ["duplicate", "2026-05"],
        ["amount_changed", "2026-10"],
      ]),
    );
  });

  describe("which entries belong to a bill", () => {
    /** A confirmed monthly Internet bill with no vendor on its entries, paid through October. */
    function internet() {
      const ctx = setup();
      for (const m of months("2025-11", 12)) ctx.add(`${m}-01`, -69.95, "Utilities", { subcategory: "Internet" });
      confirmAll(ctx.db, ctx.actor);
      return { ...ctx, series: recurring(ctx.db, { today: TODAY }).series[0]! };
    }

    it("takes a new entry that has a vendor the bill's entries didn't, so it still counts as paid", () => {
      const { db, add, series } = internet();
      const e = add("2026-11-01", -69.95, "Utilities", { subcategory: "Internet", vendor: "Trail Blazer" });
      expect(e.recurring_id).toBe(series.id);
      const r = recurring(db, { today: TODAY });
      expect(r.series).toEqual([expect.objectContaining({ label: "Trail Blazer · Internet", status: "ok" })]);
      expect(monthChecklist(db, "2026-11", { today: TODAY }).items).toEqual([
        expect.objectContaining({ series_id: series.id, state: "paid", amount: -69.95 }),
      ]);
    });

    it("keeps an entry in its bill when its vendor or subcategory is edited", () => {
      const { db, actor, series } = internet();
      const oct = recurring(db, { today: TODAY }).series[0]!.history.at(-1)!.ids[0]!;
      ledger.updateTransaction(db, actor, oct, { vendor: "Trail Blazer", subcategory: "Broadband" });
      expect(ledger.getTransaction(db, oct).recurring_id).toBe(series.id);
      const r = recurring(db, { today: TODAY });
      expect(r.series[0]!.history.map((h) => h.month)).toContain("2026-10");
      expect(r.alerts).toEqual([]);
    });

    it("leaves an entry out when its vendor is another one the bill has seen, or when it could be either of two", () => {
      const { db, actor, add } = setup();
      for (const m of months("2025-11", 12)) {
        add(`${m}-01`, -69.95, "Utilities", { subcategory: "Internet", vendor: "Trail Blazer" });
        add(`${m}-03`, -40, "Utilities", { subcategory: "Internet", vendor: "Peak Wireless" });
      }
      confirmAll(db, actor);
      expect(recurring(db, { today: TODAY }).series).toHaveLength(2);
      // a vendor neither has seen: not guessed, and a second ISP stays separate
      expect(
        add("2026-11-01", -55, "Utilities", { subcategory: "Internet", vendor: "Other ISP" }).recurring_id,
      ).toBeNull();
      // no vendor: could be either
      expect(add("2026-11-02", -69.95, "Utilities", { subcategory: "Internet" }).recurring_id).toBeNull();
      // one of them by name
      expect(
        add("2026-11-01", -69.95, "Utilities", { subcategory: "Internet", vendor: "trail blazer" }).recurring_id,
      ).not.toBeNull();
    });

    it("doesn't take a guess into a month the bill already has a payment in", () => {
      const { db, add, series } = internet();
      // a one-off of the same kind with another vendor, in a month that is already paid
      const oneOff = add("2026-10-20", -25, "Utilities", { subcategory: "Internet", vendor: "Hotel WiFi" });
      expect(oneOff.recurring_id).toBeNull();
      expect(recurring(db, { today: TODAY }).series[0]!.history.at(-1)).toMatchObject({ month: "2026-10", count: 1 });
      // but a second payment with the vendor it already has is still a payment of it (so duplicates are caught)
      const named = add("2026-11-01", -69.95, "Utilities", { subcategory: "Internet", vendor: "Trail Blazer" });
      expect(named.recurring_id).toBe(series.id);
      expect(
        add("2026-11-03", -69.95, "Utilities", { subcategory: "Internet", vendor: "Trail Blazer" }).recurring_id,
      ).toBe(series.id);
    });

    it("is a bill of one property and one category only", () => {
      const { db, actor, series, add } = internet();
      expect(add("2026-11-01", -69.95, "Cleaning", { subcategory: "Internet" }).recurring_id).toBeNull();
      const e = add("2026-11-01", -69.95, "Utilities", { subcategory: "Internet" });
      expect(e.recurring_id).toBe(series.id);
      // moving it to another category takes it out of the bill
      ledger.updateTransaction(db, actor, e.id, { category: "Cleaning" });
      expect(ledger.getTransaction(db, e.id).recurring_id).toBeNull();
      // naming a bill that isn't the property's is refused
      const other = props.createProperty(db, null, { name: "Second Place" });
      expect(() =>
        ledger.createTransaction(db, actor, {
          date: "2026-11-02",
          amount: -1,
          category: "Utilities",
          property_id: other.id,
          recurring_id: series.id,
        }),
      ).toThrow(/another property/);
    });

    it("can be taken out of a bill and put back by hand, and stays out through plain edits", () => {
      const { db, actor, series } = internet();
      const oct = recurring(db, { today: TODAY }).series[0]!.history.at(-1)!.ids[0]!;
      ledger.updateTransaction(db, actor, oct, { recurring_id: null });
      expect(ledger.getTransaction(db, oct).recurring_id).toBeNull();
      ledger.updateTransaction(db, actor, oct, { description: "paid late" });
      expect(ledger.getTransaction(db, oct).recurring_id).toBeNull();
      // the entry form sends every field, changed or not
      const e = ledger.getTransaction(db, oct);
      ledger.updateTransaction(db, actor, oct, {
        property_id: e.property_id,
        date: e.date,
        amount: e.amount,
        category_id: e.category_id,
        vendor: e.vendor,
        subcategory: e.subcategory,
        allocation: e.allocation,
        description: "paid late, again",
      });
      expect(ledger.getTransaction(db, oct).recurring_id).toBeNull();
      // the month offers the entry as "is this it?"
      expect(monthChecklist(db, "2026-10", { today: TODAY }).items[0]).toMatchObject({
        state: "missing",
        candidates: [expect.objectContaining({ id: oct, amount: -69.95 })],
      });
      ledger.updateTransaction(db, actor, oct, { recurring_id: series.id });
      expect(monthChecklist(db, "2026-10", { today: TODAY }).items[0]).toMatchObject({ state: "paid", candidates: [] });
    });

    it("never takes a payout's fee rows", () => {
      const { db, add } = internet();
      const e = ledger.createTransaction(
        db,
        null,
        { date: "2026-11-01", amount: -9, category: "Utilities", subcategory: "Internet" },
        { source: "stripe" },
      );
      expect(e.recurring_id).toBeNull();
      expect(add).toBeDefined();
    });
  });

  it("remembers a bill that is not tracked, and links later entries to it so they stop being suggested", () => {
    const { db, actor, add } = setup();
    for (const m of months("2025-11", 12)) add(`${m}-01`, -69.95, "Utilities", { subcategory: "Internet" });
    const sug = recurring(db, { today: TODAY }).suggestions[0]!;
    const { id } = trackSeries(db, actor, { transaction_id: sug.transaction_ids[0], tracked: false });
    const e = add("2026-11-01", -69.95, "Utilities", { subcategory: "Internet" });
    expect(e.recurring_id).toBe(id);
    const r = recurring(db, { today: TODAY });
    expect(r.suggestions).toEqual([]);
    expect(r.series[0]).toMatchObject({ id, tracked: false, status: "ignored" });
    expect(r.alerts).toEqual([]);
    expect(monthChecklist(db, "2026-11", { today: TODAY }).items).toEqual([]);

    updateSeries(db, actor, id, { tracked: true });
    expect(monthChecklist(db, "2026-11", { today: TODAY }).items[0]).toMatchObject({ state: "paid" });
  });

  it("learns from dismissals", () => {
    const { db, actor, add } = setup();
    for (const m of months("2025-11", 13))
      if (m !== "2026-08") add(`${m}-01`, -69.95, "Utilities", { subcategory: "Internet" });
    confirmAll(db, actor);
    const id = recurring(db, { today: TODAY }).series[0]!.id;
    dismiss(db, actor, { series_id: id, month: "2026-08" });
    let r = recurring(db, { today: TODAY });
    expect(r.alerts).toEqual([]);
    expect(r.series[0]!.status).toBe("ok");
    expect(monthChecklist(db, "2026-08", { today: TODAY }).items[0]).toMatchObject({ state: "skipped" });
    updateSeries(db, actor, id, { tracked: false });
    r = recurring(db, { today: TODAY });
    expect(r.series[0]!.status).toBe("ignored");
  });

  it("deleting a bill unlinks its entries and keeps them", () => {
    const { db, actor, add } = setup();
    for (const m of months("2025-11", 12)) add(`${m}-01`, -69.95, "Utilities", { subcategory: "Internet" });
    confirmAll(db, actor);
    const r = recurring(db, { today: TODAY });
    const id = r.series[0]!.id;
    dismiss(db, actor, { series_id: id, month: "2026-08" });
    deleteSeries(db, actor, id);
    const after = recurring(db, { today: TODAY });
    expect(after.series).toEqual([]);
    expect(after.dismissals).toEqual([]);
    expect(after.suggestions).toHaveLength(1); // the entries are untouched, so it is suggested again
    expect(ledger.getTransaction(db, r.series[0]!.history[0]!.ids[0]!).recurring_id).toBeNull();
  });

  it("is a bill of its own portfolio only", () => {
    const { db, actor, add } = setup();
    const e = add("2026-10-01", -10, "Utilities");
    expect(() => trackSeries(db, actor, { transaction_id: e.id + 1000 })).toThrow(/not found/i);
    expect(() => updateSeries(db, actor, 999, { tracked: false })).toThrow(/not found/i);
  });
});

describe("converting detected bills to stored ones", () => {
  it("creates a series per detected bill, links its entries and what has a vendor now, and carries dismissals over", () => {
    const { db, add } = setup();
    for (const m of months("2025-11", 12)) {
      add(`${m}-01`, -69.95, "Utilities", { subcategory: "Internet" });
      add(`${m}-05`, -2700, "Mortgage");
      if (m !== "2026-08") add(`${m}-18`, -20, "Utilities", { subcategory: "Gas" });
    }
    // vendors filled in on the latest entries only: the old detection saw these as new groups
    add("2026-11-01", -69.95, "Utilities", { subcategory: "Internet", vendor: "Trail Blazer" });
    add("2026-11-05", -2700, "Mortgage", { vendor: "Penny Mac" });
    // an older stored bill's notes, by the old text key
    const prop = props.listProperties(db)[0]!.id;
    const cat = (n: string) => cats.resolveCategory(db, n).id;
    const legacy = db.$client.prepare(
      "INSERT INTO recurring_dismissals (portfolio_id, series_key, month) VALUES (1, ?, ?)",
    );
    legacy.run(`${prop}:${cat("Utilities")}::gas`, "2026-08");
    legacy.run(`${prop}:${cat("Utilities")}::internet`, "");
    legacy.run(`${prop}:${cat("Utilities")}::vanished`, "2026-01");
    db.$client.prepare("UPDATE portfolios SET recurring_backfilled = 0").run();
    db.$client.prepare("UPDATE transactions SET recurring_id = NULL").run();

    const done = backfillRecurringSeries(db);
    expect(done).toEqual([expect.objectContaining({ portfolio: 1, series: 3, dismissals: 3 })]);
    expect(db.$client.prepare("SELECT recurring_backfilled AS b FROM portfolios").get()).toEqual({ b: 1 });
    expect(backfillRecurringSeries(db)).toEqual([]); // once

    const r = recurring(db, { today: TODAY });
    expect(r.suggestions).toEqual([]);
    expect(r.series.map((s) => [s.label, s.tracked, s.status])).toEqual([
      ["Gas", true, "ok"],
      ["Penny Mac", true, "ok"],
      ["Trail Blazer · Internet", false, "ignored"], // "stop tracking" came across
    ]);
    // November's mortgage and internet (named later) are payments of the bills, not new ones
    expect(monthChecklist(db, "2026-11", { today: TODAY }).items.map((i) => [i.label, i.state])).toEqual([
      ["Penny Mac", "paid"],
      ["Gas", "upcoming"],
    ]);
    // the "fine this month" note followed the Gas bill
    expect(monthChecklist(db, "2026-08", { today: TODAY }).items.find((i) => i.label === "Gas")).toMatchObject({
      state: "skipped",
    });
    expect(
      db
        .select()
        .from(recurringDismissals)
        .all()
        .map((d) => d.seriesId),
    ).toEqual([expect.any(Number)]);
  });
});

describe("month and category reports", () => {
  it("summarises a month against last year and the trailing average", () => {
    const { db, add } = setup();
    add("2025-10-03", 1000, "Rental Income");
    add("2026-10-03", 1500, "Rental Income");
    add("2026-10-04", -200, "Cleaning");
    add("2026-09-04", -100, "Cleaning");
    const d = monthDetail(db, "2026-10");
    expect(d.totals).toMatchObject({ income: 1500, expense: 200, net: 1300 });
    expect(d.compare.same_month_last_year).toMatchObject({ month: "2025-10", income: 1000 });
    expect(d.compare.previous_month).toMatchObject({ month: "2026-09", expense: 100 });
    expect(d.by_category.find((c) => c.category === "Cleaning")).toMatchObject({ amount: -200, count: 1 });
  });

  it("builds a category × month grid with subcategories", () => {
    const { db, add } = setup();
    add("2026-01-05", -80, "Utilities", { subcategory: "Electric" });
    add("2026-02-05", -90, "Utilities", { subcategory: "Electric" });
    add("2026-02-07", -70, "Utilities", { subcategory: "Internet" });
    add("2025-02-07", -60, "Utilities", { subcategory: "Internet" });
    const g = categoryMonths(db, 2026);
    const electric = g.rows.find((r) => r.subcategory === "Electric")!;
    expect(electric.months.slice(0, 3)).toEqual([80, 90, 0]);
    expect(electric.total).toBe(170);
    expect(g.rows.find((r) => r.subcategory === "Internet")).toMatchObject({ total: 70, prev_total: 60 });
  });
});

describe("amount search", () => {
  it("parses amount expressions", () => {
    expect(ledger.parseAmountSearch("69.95")).toEqual({ min: 6995, max: 6995 });
    expect(ledger.parseAmountSearch("$70")).toEqual({ min: 7000, max: 7099 });
    expect(ledger.parseAmountSearch("100-50")).toEqual({ min: 5000, max: 10000 });
    expect(ledger.parseAmountSearch(">500")).toEqual({ min: 50001 });
    expect(ledger.parseAmountSearch("<=20")).toEqual({ max: 2000 });
    expect(ledger.parseAmountSearch("~100")).toEqual({ min: 9000, max: 11000 });
    expect(ledger.parseAmountSearch("1,200.50")).toEqual({ min: 120050, max: 120050 });
    expect(ledger.parseAmountSearch("abc")).toBeNull();
  });

  it("filters transactions by amount, ignoring sign", () => {
    const { db, add } = setup();
    add("2026-01-01", -69.95, "Utilities", { subcategory: "Internet" });
    add("2026-01-02", -70.5, "Supplies");
    add("2026-01-03", 1200, "Rental Income");
    const find = (q: Record<string, string>) =>
      ledger
        .listTransactions(db, q)
        .items.map((t) => t.amount)
        .sort((a, b) => a - b);
    expect(find({ amount: "69.95" })).toEqual([-69.95]);
    expect(find({ amount: "70" })).toEqual([-70.5]);
    expect(find({ amount: "~70" })).toEqual([-70.5, -69.95]);
    expect(find({ amount: ">1000" })).toEqual([1200]);
    expect(find({ q: "$1,200" })).toEqual([1200]);
    expect(() => find({ amount: "lots" })).toThrow(/Amount search/);
  });
});
