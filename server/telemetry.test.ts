/**
 * What a trace shows: every operation gets its own span, named after it and carrying its portfolio, under the request's
 * span, with the request's SQL added up on it rather than one span per statement.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemorySpanExporter, type ReadableSpan } from "@opentelemetry/sdk-trace";
import { beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rental-test-"));

const { initTelemetry, flushTelemetry } = await import("./telemetry.ts");
const exporter = new InMemorySpanExporter();
initTelemetry({ spanExporter: exporter });

const { openDb, setDb } = await import("./db.ts");
const { seedDefaults } = await import("./seed.ts");
const { TEST_CATEGORIES } = await import("./test-categories.ts");
const { createApp } = await import("./app.ts");
const { operations } = await import("./operations/index.ts");

const db = openDb(":memory:");
setDb(db);
seedDefaults(db, TEST_CATEGORIES);
const app = createApp();

let cookie = "";
let key = "";

async function call(method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { "content-type": "application/json", cookie },
    body: body === undefined || method === "GET" ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: (text.startsWith("{") ? JSON.parse(text) : null) as any };
}
async function tool(name: string, args: unknown) {
  const res = await app.request("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return (await res.json()) as any;
}

async function spans() {
  await flushTelemetry();
  return exporter.getFinishedSpans();
}
const named = (all: ReadableSpan[], name: string) => all.filter((s) => s.name === name);
const parentOf = (all: ReadableSpan[], s: ReadableSpan) =>
  all.find((p) => p.spanContext().spanId === s.parentSpanContext?.spanId);

beforeAll(async () => {
  const setup = await app.request("/api/auth/setup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "owner@example.com", name: "Owner", password: "correct horse battery" }),
  });
  cookie = setup.headers.get("set-cookie")!.split(";")[0]!;
  key = (await call("POST", "/api/api-keys", { name: "agent", scope: "write" })).json.key;
});
beforeEach(() => exporter.reset());

describe("traces", () => {
  it("give every operation called over MCP a span named after it, with its portfolio", async () => {
    const missing: string[] = [];
    for (const op of operations.filter((o) => o.mcp !== false)) {
      exporter.reset();
      await tool(op.name, {});
      const span = named(await spans(), `op ${op.name}`)[0];
      if (
        !span ||
        span.attributes["app.operation"] !== op.name ||
        typeof span.attributes["app.portfolio.id"] !== "number"
      )
        missing.push(op.name);
    }
    expect(missing).toEqual([]);
  });

  it("give every operation called over REST a span named after it, under the request's named by its route", async () => {
    const missing: string[] = [];
    for (const op of operations)
      for (const b of op.rest) {
        exporter.reset();
        await call(b.method, `/api${b.path.replace(/:\w+/g, "999999")}`, {});
        const all = await spans();
        const span = named(all, `op ${op.name}`)[0];
        const root = span && parentOf(all, span);
        if (
          !span ||
          typeof span.attributes["app.portfolio.id"] !== "number" ||
          root?.name !== `${b.method} /api${b.path}` ||
          root.attributes["http.route"] !== `/api${b.path}`
        )
          missing.push(`${b.method} ${b.path} (${op.name})`);
      }
    expect(missing).toEqual([]);
  });

  it("add up a request's SQL on its spans instead of a span per quick statement", async () => {
    await call("GET", "/api/overview");
    const all = await spans();
    const op = named(all, "op get_overview")[0]!;
    const root = parentOf(all, op)!;
    expect(op.attributes["app.db.query_count"]).toBeGreaterThan(0);
    expect(root.attributes["app.db.query_count"]).toBeGreaterThanOrEqual(op.attributes["app.db.query_count"] as number);
    expect(all.filter((s) => s.name.startsWith("sqlite"))).toEqual([]);
  });

  it("name the request's portfolio and the operation's property on the spans", async () => {
    const res = await call("GET", "/api/transactions");
    const all = await spans();
    const op = named(all, "op search_transactions")[0]!;
    const root = parentOf(all, op)!;
    expect(root.attributes).toMatchObject({ "app.operation": "search_transactions" });
    expect(root.attributes["app.portfolio.id"]).toBe(op.attributes["app.portfolio.id"]);
    expect(typeof root.attributes["app.portfolio.slug"]).toBe("string");
    expect(typeof op.attributes["app.property.name"]).toBe("string");
    expect(res.headers.get("traceresponse")).toBe(`00-${root.spanContext().traceId}-${root.spanContext().spanId}-01`);
  });

  it("show each of To do's checks as a span under its operation, with its own SQL", async () => {
    await call("GET", "/api/todo");
    const all = await spans();
    const op = all.find((s) => s.name.startsWith("op ") && s.attributes["app.operation"] === "get_todo")!;
    const sections = all.filter((s) => s.name.startsWith("todo.") && parentOf(all, s) === op).map((s) => s.name);
    expect(sections).toEqual(
      expect.arrayContaining(["todo.recurring", "todo.manager", "todo.occupancy", "todo.state_tax", "todo.duplicates"]),
    );
    const recurring = named(all, "todo.recurring")[0]!;
    expect(recurring.attributes["app.db.query_count"]).toBeGreaterThan(0);
  });

  it("say why a request was refused, without marking it a fault", async () => {
    const res = await call("POST", "/api/transactions", { date: "not a date", amount: 5 });
    expect(res.status).toBe(400);
    const all = await spans();
    const op = named(all, "op add_transaction")[0]!;
    const root = parentOf(all, op)!;
    for (const s of [op, root]) {
      expect(s.attributes["app.error"]).toMatch(/date/);
      expect(s.status.code).toBe(0);
    }
    expect(JSON.stringify(op.attributes)).not.toContain("not a date");
  });
});
