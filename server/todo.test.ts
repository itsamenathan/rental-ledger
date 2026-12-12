/** The To do page's list: its rows and the counts beside them come from one pass, and agree. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { describe, expect, it } from "vite-plus/test";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rental-test-"));
// every statement gets a span, so a test can see what ran
process.env.TRACE_SQL_SLOW_MS = "0";

const { initTelemetry, flushTelemetry, withSpan } = await import("./telemetry.ts");
const exporter = new InMemorySpanExporter();
initTelemetry({ spanExporter: exporter });

const { openDb } = await import("./db.ts");
const { seedDefaults } = await import("./seed.ts");
const { TEST_CATEGORIES } = await import("./test-categories.ts");
const { users } = await import("./db/schema.ts");
const ledger = await import("./services/ledger.ts");
const props = await import("./services/properties.ts");
const { todoList, todoSummary } = await import("./services/todo.ts");

const TODAY = "2026-11-11";

function setup() {
  const db = openDb(":memory:");
  seedDefaults(db, TEST_CATEGORIES);
  const user = db.insert(users).values({ email: "t@example.com", role: "admin" }).returning().get();
  const actor = { user: { ...user, role: "admin" as const }, apiKeyId: null, canWrite: true, via: "web" as const };
  const cottage = props.listProperties(db)[0]!;
  const add = (date: string, amount: number, extra: Record<string, unknown> = {}) =>
    ledger.createTransaction(db, actor, {
      property_id: cottage.id,
      date,
      amount,
      category: amount < 0 ? "Supplies" : "Rental Income",
      allocation: amount < 0 ? "direct" : undefined,
      ...extra,
    });
  return { db, add };
}

describe("To do list", () => {
  it("counts each group as the rows it lists, an entry both flagged and unallocated once", () => {
    const { db, add } = setup();
    const both = add("2026-03-01", -12.5, { needs_review: true, allocation: null });
    const flagged = add("2026-02-01", 40, { needs_review: true });
    const unallocated = add("2026-04-01", -9, { allocation: null });
    add("2026-05-01", -30); // nothing wrong with it
    const a = add("2026-06-10", -48.12);
    const b = add("2026-06-12", -48.12); // a possible duplicate of a

    const list = todoList(db, { today: TODAY });
    expect(list.entries.items.map((t) => t.id)).toEqual([flagged.id, both.id, unallocated.id]);
    expect(list.entries.total).toBe(3);
    expect(list.summary).toMatchObject({ flagged: 2, unallocated: 2, possible_duplicates: 1 });
    expect(list.possible_duplicates.total).toBe(1);
    expect(list.possible_duplicates.groups.map((g) => g.ids)).toEqual([[a.id, b.id]]);
    expect(list.possible_duplicates.groups[0]!.entries.map((e) => e.id)).toEqual([a.id, b.id]);
    // what the badge shows: three entries and one group
    expect(list.summary.total).toBe(4);
    expect(list.recurring.alerts.filter((x) => x.level === "warning")).toHaveLength(list.summary.recurring);
    // the summary the badge reads is the same, without any rows
    expect(todoSummary(db, { today: TODAY })).toEqual(list.summary);
  });

  it("lists the oldest 500 entries and still counts them all", () => {
    const { db, add } = setup();
    for (let i = 0; i < 260; i++) {
      const day = `2025-${String(1 + (i % 12)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`;
      add(day, -(i + 1), { needs_review: true });
      add(day, -(1000 + i), { allocation: null });
    }
    add("2025-01-01", -5000, { needs_review: true, allocation: null });

    const list = todoList(db, { today: TODAY });
    expect(list.entries.total).toBe(521);
    expect(list.entries.items).toHaveLength(500);
    expect(new Set(list.entries.items.map((t) => t.id)).size).toBe(500);
    const dates = list.entries.items.map((t) => t.date);
    expect(dates).toEqual([...dates].sort());
    expect(dates[0]).toBe("2025-01-01");
    expect(list.summary).toMatchObject({ flagged: 261, unallocated: 261 });
    expect(list.summary.total).toBeGreaterThanOrEqual(521);
  });

  it("counts and exports the same filtered transactions without list enrichment", async () => {
    const { db, add } = setup();
    const first = add("2026-03-01", -125, { needs_review: true });
    add("2026-03-01", -130, { needs_review: true });
    add("2026-03-01", -135);
    const q = { property_id: first.property_id, needs_review: true, needs_receipt: true, sort: "date_asc" };
    const list = ledger.listTransactions(db, q);
    expect(list.total).toBe(2);
    exporter.reset();
    withSpan("test", {}, () => {
      expect(ledger.countTransactions(db, q)).toBe(list.total);
      expect(ledger.listAllTransactions(db, { ...q, limit: 1, offset: 1 }).map((r) => r.id)).toEqual(
        list.items.map((r) => r.id),
      );
    });
    await flushTelemetry();
    const queries = exporter
      .getFinishedSpans()
      .map((s) => s.attributes["db.query.text"])
      .filter((s): s is string => typeof s === "string" && /from "transactions"/i.test(s));
    expect(queries).toHaveLength(2);
    expect(queries.join(" ")).not.toMatch(/sum\s*\(/i);
  });

  it("works out the recurring bills once", async () => {
    const { db, add } = setup();
    add("2026-03-01", -12.5, { needs_review: true });
    exporter.reset();
    withSpan("test", {}, () => todoList(db, { today: TODAY }));
    await flushTelemetry();
    const reads = exporter.getFinishedSpans().filter((s) => {
      const sql = s.attributes["db.query.text"];
      return typeof sql === "string" && /from "recurring_series"/i.test(sql);
    });
    expect(reads).toHaveLength(1);
  });
});
