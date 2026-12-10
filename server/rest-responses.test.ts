/**
 * Every REST route turns what its operation returns into a successful response: JSON or a file. `execute` is replaced
 * so each route can be called with any result; the operations that return nothing (they answer {ok: true}) are then
 * called for real.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rental-test-"));

const result = vi.hoisted(() => ({ fake: false, value: undefined as unknown }));
vi.mock("./operations/run.ts", async (original) => {
  const run = await original<typeof import("./operations/run.ts")>();
  return {
    ...run,
    execute: (...args: Parameters<typeof run.execute>) => (result.fake ? result.value : run.execute(...args)),
  };
});

const { openDb, setDb } = await import("./db.ts");
const { seedDefaults } = await import("./seed.ts");
const { TEST_CATEGORIES } = await import("./test-categories.ts");
const { createApp } = await import("./app.ts");
const { operations } = await import("./operations/index.ts");
const { Download } = await import("./operations/define.ts");

const db = openDb(":memory:");
setDb(db);
seedDefaults(db, TEST_CATEGORIES);
const app = createApp();
let cookie = "";

function request(method: string, path: string, body?: RequestInit["body"], contentType = "application/json") {
  return app.request(path, {
    method,
    headers: { cookie, ...(body === undefined || body instanceof FormData ? {} : { "content-type": contentType }) },
    body,
  });
}

beforeAll(async () => {
  const res = await request(
    "POST",
    "/api/auth/setup",
    JSON.stringify({ email: "owner@example.com", name: "Owner", password: "correct horse battery" }),
  );
  expect(res.status).toBe(200);
  cookie = res.headers.get("set-cookie")!.split(";")[0]!;
});

const routes = operations.flatMap((op) => op.rest.map((b) => ({ op, b })));

function sample(b: (typeof routes)[number]["b"]) {
  const path = "/api" + b.path.replace(/:id\b/g, "1").replace(/:(\w+)/g, "x");
  if (b.method === "GET") return { path, body: undefined };
  if (b.body === "multipart") return { path, body: new FormData() };
  if (b.body === "text") return { path, body: "", type: "text/plain" };
  if (b.body === "bytes") return { path, body: new Uint8Array(), type: "application/octet-stream" };
  return { path, body: "{}" };
}

describe("every REST route's successful response", () => {
  it.each([
    ["an object", { ok: 1 }, '{"ok":1}'],
    ["a list", [1, 2], "[1,2]"],
  ])("answers %s", async (_name, value, text) => {
    result.fake = true;
    result.value = value;
    try {
      for (const { op, b } of routes) {
        const { path, body, type } = sample(b);
        const res = await request(b.method, path, body, type);
        expect({ op: op.name, path: b.path, status: res.status, text: await res.text() }).toEqual({
          op: op.name,
          path: b.path,
          status: b.status ?? 200,
          text,
        });
        expect(res.headers.get("content-type"), op.name).toMatch(/^application\/json/);
      }
    } finally {
      result.fake = false;
    }
  });

  it("sends a file as it is", async () => {
    result.fake = true;
    result.value = new Download("a,b\n", { "Content-Type": "text/csv; charset=utf-8" });
    try {
      const res = await request("GET", "/api/export/transactions.csv");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
      expect(await res.text()).toBe("a,b\n");
    } finally {
      result.fake = false;
    }
  });

  it("checks every route", () => {
    expect(routes.length).toBeGreaterThan(100);
  });
});

describe("operations that return nothing answer {ok: true}", () => {
  const sql = <T>(q: string) => db.$client.prepare(q).get() as T;
  const ids = () => sql<{ id: number }>("select id from properties limit 1");

  it("revoke an API key", async () => {
    const made = await request("POST", "/api/api-keys", JSON.stringify({ name: "k", scope: "read" }));
    const { id } = (await made.json()) as { id: number };
    const res = await request("DELETE", `/api/api-keys/${id}`);
    expect([res.status, await res.text()]).toEqual([200, '{"ok":true}']);
  });

  it("delete a month's occupancy", async () => {
    const property_id = ids().id;
    const made = await request(
      "PUT",
      "/api/occupancy",
      JSON.stringify({ property_id, month: "2026-01", nights_booked: 3, check_ins: 1 }),
    );
    expect(made.status).toBe(200);
    const row = sql<{ id: number }>("select id from occupancy where month = '2026-01'");
    const res = await request("DELETE", `/api/occupancy/${row.id}`);
    expect([res.status, await res.text()]).toEqual([200, '{"ok":true}']);
    expect(sql("select count(*) n from occupancy")).toEqual({ n: 0 });
  });

  it("delete a calendar feed", async () => {
    const property_id = ids().id;
    const made = await request(
      "POST",
      "/api/calendar/feeds",
      JSON.stringify({ property_id, name: "Airbnb", url: "https://example.com/a.ics" }),
    );
    expect(made.status).toBeLessThan(300);
    const { id } = (await made.json()) as { id: number };
    const res = await request("DELETE", `/api/calendar/feeds/${id}`);
    expect([res.status, await res.text()]).toEqual([200, '{"ok":true}']);
  });
});

describe("outside the REST routes", () => {
  it("answers an unknown API path with a JSON 404", async () => {
    for (const path of ["/api", "/api/nope", "/api/nope/deeper/still"]) {
      const res = await request("GET", path);
      expect([path, res.status, await res.json()]).toEqual([path, 404, { error: "Not found" }]);
    }
  });

  it("answers the MCP endpoint", async () => {
    const made = await request("POST", "/api/api-keys", JSON.stringify({ name: "agent", scope: "read" }));
    const { key } = (await made.json()) as { key: string };
    const res = await app.request("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { result: { tools: unknown[] } };
    expect(json.result.tools.length).toBeGreaterThan(10);
  });

  it("answers the health check", async () => {
    expect(await (await request("GET", "/healthz")).json()).toEqual({ ok: true });
  });
});
