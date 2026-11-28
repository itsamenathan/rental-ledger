import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vite-plus/test";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rental-depreciation-test-"));

const { openDb, setDb } = await import("./db.ts");
const { seedDefaults } = await import("./seed.ts");
const { TEST_CATEGORIES } = await import("./test-categories.ts");
const { createApp } = await import("./app.ts");
const { depreciationForYear } = await import("./services/depreciation.ts");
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

describe("depreciation conventions", () => {
  it("uses the half-year convention for personal property (5-year: 10/20/20/20/20/10%)", () => {
    const amounts = [2025, 2026, 2027, 2028, 2029, 2030, 2031].map(
      (y) => depreciationForYear(1000, "2025-11-20", 5, y, "half-year").amount,
    );
    expect(amounts).toEqual([100, 200, 200, 200, 200, 100, 0]);
    // accumulated before 2027 is the 2025 and 2026 amounts
    expect(depreciationForYear(1000, "2025-11-20", 5, 2027, "half-year").accumulated_before).toBe(300);
  });

  it("ignores the placed-in-service month under half-year", () => {
    expect(depreciationForYear(1000, "2025-01-03", 7, 2025, "half-year").amount).toBe(71.43);
    expect(depreciationForYear(1000, "2025-12-30", 7, 2025, "half-year").amount).toBe(71.43);
  });

  it("keeps the mid-month convention for real property (39-year)", () => {
    // placed in July: (12 - 7 + 0.5) / 12 of 1,000 / 39 years
    expect(depreciationForYear(39000, "2025-07-15", 39, 2025).amount).toBe(458.33);
    expect(depreciationForYear(39000, "2025-07-15", 39, 2025, "mid-month").amount).toBe(458.33);
  });
});

describe("depreciation tags on transactions", () => {
  let couch = 0;
  let carpet = 0;

  it("tags an existing expense; basis and date default to the entry and are kept", async () => {
    const made = await call("POST", "/api/transactions", {
      date: "2025-03-02",
      amount: -999,
      category: "Furnishings",
      vendor: "Ikea",
      description: "Couch",
      allocation: "direct",
    });
    expect(made.status).toBe(201);
    expect(made.json).toMatchObject({ depreciation_class_years: null, depreciation_basis: null });
    couch = made.json.id;

    const tag = await call("PATCH", `/api/transactions/${couch}`, { depreciation: { class_years: 5 } });
    expect(tag.status).toBe(200);
    expect(tag.json).toMatchObject({
      amount: -999,
      depreciation_class_years: 5,
      depreciation_basis: 999,
      depreciation_placed_in_service: "2025-03-02",
    });

    // changing the entry's date later does not move the placed-in-service date or basis
    const moved = await call("PATCH", `/api/transactions/${couch}`, { date: "2025-04-01" });
    expect(moved.json).toMatchObject({ depreciation_class_years: 5, depreciation_placed_in_service: "2025-03-02" });
    await call("PATCH", `/api/transactions/${couch}`, { date: "2025-03-02" });

    const audit = await call("GET", `/api/audit?entity=transaction&entity_id=${couch}`);
    expect(audit.json.some((a: any) => a.changes?.depreciation_class_years)).toBe(true);
  });

  it("accepts a tag with an explicit basis and placed-in-service date on create", async () => {
    const made = await call("POST", "/api/transactions", {
      date: "2026-06-10",
      amount: -2600,
      category: "Maintenance",
      vendor: "Flooring Co",
      description: "Carpet replacement",
      depreciation: { class_years: 27.5, basis: 2400, placed_in_service: "2026-06-10" },
    });
    expect(made.status).toBe(201);
    expect(made.json).toMatchObject({
      depreciation_class_years: 27.5,
      depreciation_basis: 2400,
      depreciation_placed_in_service: "2026-06-10",
    });
    carpet = made.json.id;
  });

  it("refuses tags that cannot depreciate", async () => {
    const badClass = await call("PATCH", `/api/transactions/${couch}`, { depreciation: { class_years: 4 } });
    expect(badClass.status).toBe(400);

    const zeroBasis = await call("PATCH", `/api/transactions/${couch}`, {
      depreciation: { class_years: 5, basis: 0 },
    });
    expect(zeroBasis.status).toBe(400);

    const income = await call("POST", "/api/transactions", {
      date: "2026-02-01",
      amount: 500,
      category: "Rental Income",
      depreciation: { class_years: 5 },
    });
    expect(income.status).toBe(400);
    expect(income.json.error).toMatch(/Only expenses/);

    const refund = await call("POST", "/api/transactions", {
      date: "2026-02-01",
      amount: 20,
      category: "Furnishings",
      refund: true,
      depreciation: { class_years: 5 },
    });
    expect(refund.status).toBe(400);

    // a tagged expense can't become income while tagged
    const moveToIncome = await call("PATCH", `/api/transactions/${couch}`, { category: "Rental Income" });
    expect(moveToIncome.status).toBe(400);
    const stillTagged = await call("GET", `/api/transactions/${couch}`);
    expect(stillTagged.json).toMatchObject({ category: "Furnishings", depreciation_class_years: 5 });
  });

  it("untags with null, clearing all three fields", async () => {
    const tag = await call("PATCH", `/api/transactions/${carpet}`, { depreciation: null });
    expect(tag.json).toMatchObject({
      depreciation_class_years: null,
      depreciation_basis: null,
      depreciation_placed_in_service: null,
    });
    await call("PATCH", `/api/transactions/${carpet}`, { depreciation: { class_years: 27.5, basis: 2400 } });
  });
});

describe("tax report with depreciation tags", () => {
  let bigUntagged = 0;

  beforeAll(async () => {
    await call("POST", "/api/transactions", { date: "2026-03-01", amount: -50, category: "Supplies" });
    const b = await call("POST", "/api/transactions", { date: "2026-05-01", amount: -2600, category: "Maintenance" });
    bigUntagged = b.json.id;
  });

  it("depreciates tagged items placed in service in earlier years, and keeps them out of the totals", async () => {
    const r = await call("GET", "/api/reports/tax?year=2026");
    expect(r.status).toBe(200);
    const t = r.json;

    // the couch was paid in 2025 but placed in service then: 2026 is its second year (20% of 999)
    const couchItem = t.depreciation_items.find((i: any) => i.description === "Couch");
    expect(couchItem).toMatchObject({
      class_years: 5,
      convention: "half-year",
      basis: 999,
      placed_in_service: "2025-03-02",
      this_year: 199.8,
      accumulated_before: 99.9,
      allocation: "direct",
      deductible: 199.8,
    });
    // the carpet (27.5-year, mid-month) placed in June 2026: (12 - 6 + 0.5)/12 of 2,400 / 27.5
    const carpetItem = t.depreciation_items.find((i: any) => i.description === "Carpet replacement");
    expect(carpetItem).toMatchObject({ convention: "mid-month", this_year: 47.27, accumulated_before: 0 });

    // tagged expenses don't count as direct or indirect; the untagged $50 supplies do
    expect(t.expenses.direct.total).toBe(50 + 2600);
    expect(t.expenses.direct.by_category.find((l: any) => l.category === "Furnishings")).toBeUndefined();

    // line 18 (depreciation) is the sum of the tagged items, all direct here
    const line18 = t.schedule_e.find((l: any) => l.line === "18");
    expect(line18.direct).toBe(247.07);
    expect(line18.total).toBe(247.07);
    expect(t.depreciation).toBeNull();

    // the $2,500 check ignores tagged items but still flags the untagged one
    const cap = t.checks.find((c: any) => c.code === "capitalize");
    expect(cap.ids).toEqual([bigUntagged]);
    expect(t.checks.map((c: any) => c.code)).toContain("depreciation_tags");
  });

  it("keeps depreciating the couch in a later year and drops it once fully depreciated", async () => {
    const r2027 = await call("GET", "/api/reports/tax?year=2027");
    const couch = r2027.json.depreciation_items.find((i: any) => i.description === "Couch");
    expect(couch).toMatchObject({ this_year: 199.8, accumulated_before: 299.7 });
    const r2031 = await call("GET", "/api/reports/tax?year=2031");
    expect(r2031.json.depreciation_items.find((i: any) => i.description === "Couch")).toBeUndefined();
    const r2024 = await call("GET", "/api/reports/tax?year=2024");
    expect(r2024.json.depreciation_items).toEqual([]);
  });

  it("puts tagged items in the preparer package", async () => {
    const zip = await app.request("/api/reports/tax-package.zip?year=2026", { headers: { cookie } });
    expect(zip.status).toBe(200);
    const entries = await unzip(Buffer.from(await zip.arrayBuffer()));
    const summary = entries.find((e) => e.name === "Summary.txt")!.data.toString();
    const csv = entries.find((e) => e.name === "Tax summary 2026.csv")!.data.toString();

    expect(summary).toContain("DEPRECIATION OF TAGGED EXPENSES");
    expect(summary).toContain("Couch");
    expect(summary).toContain("Cost basis");
    expect(summary).toContain("$999.00");
    expect(summary).toContain("Depreciation in earlier years");
    expect(summary).toContain("$99.90");
    expect(csv).toContain("Depreciation (tagged)");
    expect(csv).toContain("199.8");
    expect(csv).toContain("47.27");
  });

  it("returns a tagged item to the expense totals when it is untagged", async () => {
    const list = await call("GET", "/api/transactions?q=Couch");
    const id = list.json.items[0].id;
    await call("PATCH", `/api/transactions/${id}`, { depreciation: null });
    // the couch is dated 2025, so the expense shows in the 2025 report
    const r = await call("GET", "/api/reports/tax?year=2025");
    expect(r.json.depreciation_items).toEqual([]);
    expect(r.json.expenses.direct.by_category.find((l: any) => l.category === "Furnishings")?.amount).toBe(999);
    expect(r.json.checks.map((c: any) => c.code)).not.toContain("depreciation_tags");
  });
});

describe("mcp depreciation arguments", () => {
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
    const k = await call("POST", "/api/api-keys", { name: "depreciation test", scope: "write" });
    key = k.json.key;
    await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "1" },
    });
  });

  it("tags, untags and bulk-tags through the tools", async () => {
    const added = await tool("add_transaction", {
      date: "2026-01-15",
      amount: -500,
      category: "Furnishings",
      vendor: "Target",
      depreciation: { class_years: 7 },
    });
    expect(added.isError).toBeFalsy();
    expect(added.data).toMatchObject({ depreciation_class_years: 7, depreciation_basis: 500 });
    const id = added.data.id;

    const untagged = await tool("update_transaction", { id, depreciation: null });
    expect(untagged.data.depreciation_class_years).toBeNull();

    const bulk = await tool("bulk_update_transactions", { ids: [id], depreciation: { class_years: 5, basis: 450 } });
    expect(bulk.isError).toBeFalsy();
    const after = await call("GET", `/api/transactions/${id}`);
    expect(after.json).toMatchObject({ depreciation_class_years: 5, depreciation_basis: 450 });

    const refused = await tool("add_transaction", {
      date: "2026-01-15",
      amount: -5,
      category: "Furnishings",
      depreciation: { class_years: 4 },
    });
    expect(refused.isError).toBe(true);
  });
});
