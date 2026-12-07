import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vite-plus/test";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rental-possible-depreciation-test-"));

const { openDb, setDb } = await import("./db.ts");
const { seedDefaults } = await import("./seed.ts");
const { TEST_CATEGORIES } = await import("./test-categories.ts");
const { createApp } = await import("./app.ts");
const { unzip } = await import("./services/zip.ts");

const db = openDb(":memory:");
setDb(db);
seedDefaults(db, TEST_CATEGORIES);
const app = createApp();

let cookie = "";

async function call(method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json, res };
}

beforeAll(async () => {
  const r = await call("POST", "/api/auth/setup", {
    email: "owner@example.com",
    name: "Owner",
    password: "correct horse battery",
  });
  expect(r.status).toBe(200);
  cookie = r.res.headers.get("set-cookie")!.split(";")[0]!;
});

describe("possible depreciation flag", () => {
  let couch = 0;

  it("flags an expense with a note on create, and both come back on the entry", async () => {
    const made = await call("POST", "/api/transactions", {
      date: "2026-03-02",
      amount: -999,
      category: "Furnishings",
      vendor: "Ikea",
      description: "Couch",
      possible_depreciation: true,
      depreciation_note: "Couch for the rental, may be 5-year property",
    });
    expect(made.status).toBe(201);
    couch = made.json.id;
    expect(made.json).toMatchObject({
      possible_depreciation: true,
      depreciation_note: "Couch for the rental, may be 5-year property",
    });
  });

  it("an ordinary expense is not flagged", async () => {
    const plain = await call("POST", "/api/transactions", {
      date: "2026-03-05",
      amount: -40,
      category: "Supplies",
      description: "Soap",
    });
    expect(plain.json).toMatchObject({ possible_depreciation: false, depreciation_note: "" });
  });

  it("changes no totals: the direct total is the same flagged and unflagged", async () => {
    const flagged = await call("GET", "/api/reports/tax?year=2026");
    const before = await call("PATCH", `/api/transactions/${couch}`, { possible_depreciation: false });
    expect(before.json.possible_depreciation).toBe(false);
    const unflagged = await call("GET", "/api/reports/tax?year=2026");

    expect(flagged.json.worksheet.totals.direct).toBe(unflagged.json.worksheet.totals.direct);
    expect(flagged.json.worksheet.totals.direct).toBe(1039);
  });

  it("lists flagged entries in the tax report with a check that links to them", async () => {
    await call("PATCH", `/api/transactions/${couch}`, {
      possible_depreciation: true,
      depreciation_note: "Couch for the rental",
    });
    const r = await call("GET", "/api/reports/tax?year=2026");
    expect(r.json.possible_depreciation).toEqual([
      expect.objectContaining({
        id: couch,
        amount: 999,
        category: "Furnishings",
        allocation: "direct",
        note: "Couch for the rental",
      }),
    ]);
    const check = r.json.checks.find((c: any) => c.code === "possible_depreciation");
    expect(check).toMatchObject({ level: "info", ids: [couch] });
    expect(check.message).toContain("still in the totals");
  });

  it("the list filter returns only flagged entries", async () => {
    const r = await call("GET", "/api/transactions?possible_depreciation=true");
    expect(r.json.items.map((i: any) => i.id)).toEqual([couch]);
  });

  it("unflagging clears the note", async () => {
    const r = await call("PATCH", `/api/transactions/${couch}`, { possible_depreciation: false });
    expect(r.json).toMatchObject({ possible_depreciation: false, depreciation_note: "" });
  });

  it("refuses a flag on income", async () => {
    const r = await call("POST", "/api/transactions", {
      date: "2026-03-06",
      amount: 500,
      category: "Rental Income",
      possible_depreciation: true,
    });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.json)).toContain("Only an expense can be flagged");
  });

  it("puts flagged entries in the preparer package, with the note", async () => {
    await call("PATCH", `/api/transactions/${couch}`, {
      possible_depreciation: true,
      depreciation_note: "Couch for the rental",
    });
    const zip = await app.request("/api/reports/tax-package.zip?year=2026", { headers: { cookie } });
    expect(zip.status).toBe(200);
    const entries = await unzip(Buffer.from(await zip.arrayBuffer()));
    const summary = entries.find((e) => e.name === "Summary.txt")!.data.toString();
    const csv = entries.find((e) => e.name === "Tax summary 2026.csv")!.data.toString();
    expect(summary).toContain("POSSIBLY DEPRECIABLE (for the preparer to decide");
    expect(summary).toContain(`(#${couch})`);
    expect(summary).toContain("Note: Couch for the rental");
    expect(csv).toContain("Possibly depreciable (preparer to decide)");
  });
});

describe("mcp possible depreciation arguments", () => {
  let key = "";
  const rpc = (method: string, params: unknown) =>
    app.request("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  const tool = async (name: string, args: unknown) => {
    const res = (await (await rpc("tools/call", { name, arguments: args })).json()) as any;
    return { isError: res.result.isError, data: res.result.isError ? null : JSON.parse(res.result.content[0].text) };
  };

  beforeAll(async () => {
    const k = await call("POST", "/api/api-keys", { name: "flag test", scope: "write" });
    key = k.json.key;
    await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "1" },
    });
  });

  it("flags, unflags and bulk-flags through the tools", async () => {
    const added = await tool("add_transaction", {
      date: "2026-01-15",
      amount: -500,
      category: "Furnishings",
      vendor: "Target",
      possible_depreciation: true,
      depreciation_note: "Carpet replacement",
    });
    expect(added.isError).toBeFalsy();
    expect(added.data).toMatchObject({ possible_depreciation: true, depreciation_note: "Carpet replacement" });
    const id = added.data.id;

    const cleared = await tool("update_transaction", { id, possible_depreciation: false });
    expect(cleared.data).toMatchObject({ possible_depreciation: false, depreciation_note: "" });

    const bulk = await tool("bulk_update_transactions", { ids: [id], possible_depreciation: true });
    expect(bulk.isError).toBeFalsy();
    const after = await call("GET", `/api/transactions/${id}`);
    expect(after.json.possible_depreciation).toBe(true);

    const found = await tool("search_transactions", { possible_depreciation: true });
    expect(found.data.items.map((i: any) => i.id)).toContain(id);
  });

  it("Undo of an edit puts back the flag and note along with the amount", async () => {
    const made = await call("POST", "/api/transactions", { date: "2026-04-01", amount: -10, category: "Furnishings" });
    const id = made.json.id;
    await call("PATCH", `/api/transactions/${id}`, {
      amount: -20,
      possible_depreciation: true,
      depreciation_note: "check this",
    });
    const log = (await call("GET", `/api/audit?entity=transaction&entity_id=${id}`)).json;
    const edit = log.find((r: any) => r.action === "update");
    expect(edit.undo).toMatch(/possible_depreciation/);
    expect((await call("POST", `/api/audit/${edit.id}/undo`)).status).toBe(200);
    expect((await call("GET", `/api/transactions/${id}`)).json).toMatchObject({
      amount: -10,
      possible_depreciation: false,
      depreciation_note: "",
    });
  });

  it("exports every entry to CSV, past one page of the list", async () => {
    const one = (await call("POST", "/api/transactions", { date: "2027-01-01", amount: -1, category: "Furnishings" }))
      .json;
    const ins = db.$client.prepare(
      "insert into transactions (portfolio_id, property_id, category_id, date, amount_cents) values (?, ?, ?, ?, ?)",
    );
    const portfolio = (db.$client.prepare("select portfolio_id from transactions where id = ?").get(one.id) as any)
      .portfolio_id;
    db.$client.transaction(() => {
      for (let i = 0; i < 5000; i++) ins.run(portfolio, one.property_id, one.category_id, "2027-02-01", -100);
    })();
    const csv = (await call("GET", "/api/export/transactions.csv?year=2027&limit=10")).json as string;
    expect(csv.trim().split("\n").length - 1).toBe(5001);
  });
});
