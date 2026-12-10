/**
 * Each operation is declared once (server/operations); REST, MCP and the guide are adapters reading it. These check
 * that every surface shows what the declaration says, and nothing else.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { beforeAll, describe, expect, it } from "vite-plus/test";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rental-test-"));

const { openDb, setDb } = await import("./db.ts");
const { seedDefaults } = await import("./seed.ts");
const { TEST_CATEGORIES } = await import("./test-categories.ts");
const { createApp } = await import("./app.ts");
const { operations } = await import("./operations/index.ts");
const { inputSchema } = await import("./operations/run.ts");
const { API_GUIDE } = await import("./guide.ts");
const { INSTRUCTIONS } = await import("./http/mcp.ts");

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
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}
async function rpc(method: string, params: unknown) {
  const res = await app.request("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await res.json()) as any;
}
type Tool = { name: string; description: string; inputSchema: JsonSchema; annotations?: Record<string, boolean> };
type JsonSchema = { properties?: Record<string, Record<string, unknown>>; required?: string[] };
let tools: Tool[] = [];

beforeAll(async () => {
  const setup = await app.request("/api/auth/setup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "owner@example.com", name: "Owner", password: "correct horse battery" }),
  });
  cookie = setup.headers.get("set-cookie")!.split(";")[0]!;
  key = (await call("POST", "/api/api-keys", { name: "agent", scope: "write" })).json.key;
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  tools = (await rpc("tools/list", {})).result.tools;
});

const mcpOps = () => operations.filter((op) => op.mcp !== false);
/** A field's schema without what MCP may set differently for agents: its wording and its default. */
const rules = (s: Record<string, unknown> | undefined) => {
  const { description: _d, default: _f, ...rest } = s ?? {};
  return rest;
};

describe("operations", () => {
  it("are each declared once, with a name, and reachable from REST or MCP", () => {
    const names = operations.map((op) => op.name);
    expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
    const arrayTargets = new Set(operations.flatMap((op) => op.rest.flatMap((b) => b.arrayBody?.op ?? [])));
    expect(operations.filter((op) => op.mcp === false && !op.rest.length && !arrayTargets.has(op))).toEqual([]);
    expect(
      mcpOps()
        .filter((op) => !op.description)
        .map((op) => op.name),
    ).toEqual([]);
  });

  it("passes `property` on to an operation that resolves it itself", async () => {
    await call("POST", "/api/properties", { name: "One" });
    const two = (await call("POST", "/api/properties", { name: "Two" })).json.id;
    const text = "id,Created date (UTC),Amount,Fee,Transfer\n";
    const r = await call("POST", "/api/import/stripe/preview", { text, property: two });
    expect(r).toMatchObject({ status: 200, json: { property_id: two } });
    // an entry's own property too, adding and moving it
    const entry = { date: "2026-07-01", amount: -5, category: "Supplies", property: two };
    const added = await call("POST", "/api/transactions", entry);
    expect(added).toMatchObject({ status: 201, json: { property_id: two } });
    const moved = await call("PATCH", `/api/transactions/${added.json.id}`, { property: "One" });
    expect(moved.json.property_id).not.toBe(two);
  });

  it("MCP advertises the schema each operation validates with", () => {
    expect(tools.map((t) => t.name).sort()).toEqual(
      mcpOps()
        .map((op) => op.name)
        .sort(),
    );
    const mismatches: string[] = [];
    for (const op of mcpOps()) {
      const tool = tools.find((t) => t.name === op.name)!;
      const own = z.toJSONSchema(inputSchema(op), {
        target: "draft-7",
        io: "input",
        unrepresentable: "any",
      }) as JsonSchema;
      const stricter = Object.keys((op.mcp && op.mcp.fields) || {});
      for (const [field, schema] of Object.entries(tool.inputSchema.properties ?? {})) {
        if (!own.properties?.[field]) mismatches.push(`${op.name}.${field}: not in the operation's schema`);
        else if (
          !stricter.includes(field) &&
          JSON.stringify(rules(schema)) !== JSON.stringify(rules(own.properties[field]))
        )
          mismatches.push(`${op.name}.${field}: ${JSON.stringify(schema)} vs ${JSON.stringify(own.properties[field])}`);
      }
      const required = (s: JsonSchema) => (s.required ?? []).filter((f) => !stricter.includes(f)).sort();
      const left = Object.keys(own.properties ?? {}).filter((f) => !tool.inputSchema.properties?.[f]);
      expect(required(tool.inputSchema), op.name).toEqual(required(own).filter((f) => !left.includes(f)));
      expect(tool.description).toBe(op.description);
      expect(!!tool.annotations?.readOnlyHint, op.name).toBe(!!op.readOnly);
      expect(!!tool.annotations?.destructiveHint, op.name).toBe(!!op.destructive);
    }
    expect(mismatches).toEqual([]);
  });

  it("REST serves exactly the operations' routes", () => {
    const declared = operations.flatMap((op) => op.rest.map((b) => `${b.method} /api${b.path}`));
    expect(declared.filter((r, i) => declared.indexOf(r) !== i)).toEqual([]);
    const served = [
      ...new Set(
        app.routes
          .filter((r) => r.method !== "ALL" && r.path.startsWith("/api/") && !r.path.startsWith("/api/auth/"))
          .filter((r) => r.path !== "/api/docs")
          .map((r) => `${r.method} ${r.path}`),
      ),
    ];
    expect(served.sort()).toEqual([...declared].sort());
  });

  it("the guide lists every tool and every route", () => {
    expect(mcpOps().filter((op) => !new RegExp(`\\b${op.name}\\b`).test(API_GUIDE))).toEqual([]);
    const routes = operations.flatMap((op) => op.rest.map((b) => `${b.method.padEnd(7)}${b.path}`));
    expect(routes.filter((r) => !API_GUIDE.includes(r))).toEqual([]);
  });

  it("REST and MCP refuse the same bad input with the same rule", async () => {
    const cases: [tool: string, method: string, path: string, args: Record<string, unknown>, rule: string][] = [
      ["set_occupancy", "PUT", "/api/occupancy", { month: "2026-13", nights_booked: 3 }, "Use YYYY-MM"],
      ["add_owner_stay", "POST", "/api/owner-stays", { start_date: "soon", end_date: "2026-03-06" }, "start_date"],
      ["dismiss_possible_duplicates", "POST", "/api/possible-duplicates/dismiss", { ids: [1] }, "ids"],
      ["track_recurring", "POST", "/api/recurring/series", { transaction_id: 1, cadence: 5 }, "cadence"],
    ];
    for (const [tool, method, path, args, rule] of cases) {
      const rest = await call(method, path, args);
      expect(rest.status, path).toBe(400);
      expect(JSON.stringify(rest.json), path).toContain(rule);
      const viaMcp = await rpc("tools/call", { name: tool, arguments: args });
      expect(viaMcp.result.isError, tool).toBe(true);
      expect(viaMcp.result.content[0].text, tool).toContain(rule);
    }
  });

  it("names only tools that exist in the MCP instructions", () => {
    const tools = new Set(mcpOps().map((op) => op.name));
    // input fields, and the fields of answers the instructions explain
    const fields = new Set([...operations.flatMap((op) => Object.keys(inputSchema(op).shape)), "owner_nights_source"]);
    const named = [...new Set(INSTRUCTIONS.match(/\b[a-z]+(?:_[a-z]+)+\b/g))];
    expect(named.filter((w) => !tools.has(w) && !fields.has(w))).toEqual([]);
  });

  it("answers REST and MCP from the same service: get_overview and GET /api/overview", async () => {
    await call("POST", "/api/categories", { name: "Old phone line", kind: "expense", archived: true });
    const rest = (await call("GET", "/api/overview")).json;
    // The web app's settings list archived categories; it has its own To do page.
    expect(rest.categories.some((c: { archived: boolean }) => c.archived)).toBe(true);
    expect(rest.todo).toBeUndefined();
    // Agents get active categories and the to-do counts: the same answer as REST with those options.
    const viaMcp = JSON.parse(
      (await rpc("tools/call", { name: "get_overview", arguments: {} })).result.content[0].text,
    );
    expect(viaMcp).toEqual((await call("GET", "/api/overview?include_archived=false&todo=true")).json);
    expect(viaMcp.categories.some((c: { archived: boolean }) => c.archived)).toBe(false);
    expect(Object.keys(viaMcp)).toEqual(
      expect.arrayContaining(["properties", "categories", "years", "receipt_min", "todo"]),
    );
  });
});
