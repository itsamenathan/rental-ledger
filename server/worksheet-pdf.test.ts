import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractText, getDocumentProxy } from "unpdf";
import { beforeAll, describe, expect, it } from "vite-plus/test";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rental-worksheet-pdf-test-"));

const { openDb, setDb } = await import("./db.ts");
const { seedDefaults } = await import("./seed.ts");
const { TEST_CATEGORIES } = await import("./test-categories.ts");
const { createApp } = await import("./app.ts");
const { unzip } = await import("./services/zip.ts");
const { isMortgagePayments } = await import("./worksheet.ts");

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
  expect(res.status, path).toBeLessThan(300);
  return res;
}

const pageTexts = async (data: Uint8Array) => {
  const { text } = await extractText(await getDocumentProxy(new Uint8Array(data)), { mergePages: false });
  return text.map((page) => page.replace(/( \.(?!\d))+/g, " ").replace(/\s+/g, " "));
};

/** The text of each page of the worksheet in the preparer zip, without the dot leaders. */
async function worksheet(year: number) {
  const zip = await call("GET", `/api/reports/tax-package.zip?year=${year}`);
  const entries = await unzip(Buffer.from(await zip.arrayBuffer()));
  const pdf = entries.find((e) => e.name === `Rental & Royalty Income (Schedule E) ${year}.pdf`)!;
  return pageTexts(pdf.data);
}

beforeAll(async () => {
  const r = await call("POST", "/api/auth/setup", {
    email: "owner@example.com",
    name: "Owner",
    password: "correct horse battery",
  });
  cookie = r.headers.get("set-cookie")!.split(";")[0]!;
});

describe("mortgage payment categories", () => {
  it("are known by name, apart from excess interest, which has its own line", () => {
    const is = (name: string, kind = "expense") => isMortgagePayments({ name, kind });
    expect(["Mortgage", " mortgage payments", "Mortgage interest"].map((n) => is(n))).toEqual([true, true, true]);
    expect(["Excess mortgage interest", "Other interest", "Home loan"].map((n) => is(n))).toEqual([
      false,
      false,
      false,
    ]);
    expect(is("Mortgage", "income")).toBe(false);
  });
});

describe("filled rental worksheet", () => {
  it("is the two-page sheet when there is nothing to add", async () => {
    // every month saved, so there's no missing-occupancy note to add a page
    await call(
      "PUT",
      "/api/occupancy",
      Array.from({ length: 12 }, (_, i) => ({
        month: `2025-${String(i + 1).padStart(2, "0")}`,
        nights_booked: i ? 0 : 21,
        owner_nights: i ? 0 : 4,
        check_ins: 0,
      })),
    );
    await call("POST", "/api/transactions", { date: "2025-03-01", amount: -1234.5, category: "Insurance" });
    const pages = await worksheet(2025);
    expect(pages).toHaveLength(2);
    expect(pages[0]).toContain("Rental & Royalty Income (Schedule E)");
    expect(pages[0]).toContain("Number of days rented 21");
    expect(pages[1]).toContain("Number of days personal use 4");
    expect(pages[1]).toContain("Insurance 1,234.50");
    expect(pages[0]).not.toContain("1,234.50");
  });

  it("puts each amount in its column, and what doesn't fit on a notes page", async () => {
    const id = ((await (await call("GET", "/api/properties")).json()) as { id: number }[])[0]!.id;
    await call("PATCH", `/api/properties/${id}`, {
      // characters the PDF's fonts can't encode must not break the download
      address: "12 Łąka Lane 🏔",
      city: "Springfield",
      property_type: 3,
    });
    const add = (category: string, amount: number, allocation: "direct" | "indirect" | null) =>
      call("POST", "/api/transactions", { date: "2026-04-01", amount: -amount, category, allocation });
    await call("POST", "/api/transactions", { date: "2026-02-01", amount: 5000, category: "Rental Income" });
    await add("Supplies", 111.11, "direct");
    await add("Utilities", 222.22, "indirect");
    await add("Mortgage", 900, "indirect");
    // six categories under Other, on a page with four rows for them
    for (const [i, name] of ["Cleaning", "Maintenance", "Furnishings", "Platform Fees", "Services", "Travel"].entries())
      await add(name, 10 + i, "direct");
    await add("Professional Fees", 77, null);
    // an unmarked mortgage payment counts as a payment, not as something missing from the sheet
    await add("Mortgage", 33, null);
    // a flagged direct expense is noted beside the direct amount only, though the line has both
    await add("Supplies", 5, "indirect");
    await call("POST", "/api/transactions", {
      date: "2026-05-01",
      amount: -40,
      category: "Supplies",
      allocation: "direct",
      possible_depreciation: true,
    });
    await call("PUT", "/api/tax-years/2026", {
      mortgage_interest: 600,
      escrow_property_tax: 150,
      notes: "Roof was replaced in May.",
    });
    const pages = await worksheet(2026);
    expect(pages).toHaveLength(3);
    const [direct, indirect, notes] = pages as [string, string, string];
    expect(direct).toContain("City Springfield");
    expect(direct).toContain("Type of property (see table) 3");
    expect(direct).toContain("Rents or royalties received 5,000.00");
    expect(direct).toMatch(/Supplies \(1\) 151\.11/);
    expect(indirect).toContain("Supplies 5.00");
    expect(notes).toContain("Supplies: Direct includes $40.00 flagged possibly depreciable");
    // three Other categories are named and the other three summed in the last row
    expect(direct).toContain("3 more categories, listed on the notes page");
    expect(indirect).toContain("Utilities 222.22");
    expect(indirect).toMatch(/Mortgage interest \(paid to banks, etc\.\) \(2\) 600\.00/);
    expect(indirect).toMatch(/Taxes - real estate \(3\) 150\.00/);
    expect(indirect).not.toContain("900.00");
    for (const page of [direct, indirect]) expect(page).toContain("$77.00 of expenses not marked direct or indirect");
    expect(notes).toContain("Interest from Form 1098");
    expect(notes).toContain("Professional Fees: $77.00");
    expect(notes).not.toContain("Mortgage: $33.00");
    const report = (await (await call("GET", "/api/reports/tax?year=2026")).json()) as {
      mortgage: { payments_recorded: number };
      checks: { code: string; ids?: number[] }[];
    };
    expect(report.mortgage.payments_recorded).toBe(933);
    expect(report.checks.find((c) => c.code === "unallocated")!.ids).toHaveLength(1);
    expect(notes).toContain("Insurance paid from mortgage escrow");
    expect(notes).toContain("Roof was replaced in May.");
    expect(notes).toContain("No occupancy data for 2026-01");
    for (const name of ["Cleaning", "Maintenance", "Furnishings", "Platform Fees", "Services", "Travel"])
      expect(`${direct} ${notes}`).toContain(name);
  });
});

describe("the worksheet on its own", () => {
  const get = (path: string) => call("GET", `/api/reports/${path}`);

  it("is the PDF from the preparer zip, opened in the browser or downloaded", async () => {
    const view = await get("tax-worksheet.pdf?year=2026");
    expect(view.headers.get("content-type")).toBe("application/pdf");
    expect(view.headers.get("content-disposition")).toMatch(/^inline; filename="Rental & Royalty Income/);
    expect(await pageTexts(new Uint8Array(await view.arrayBuffer()))).toEqual(await worksheet(2026));
    const saved = await get("tax-worksheet.pdf?year=2026&download=1");
    expect(saved.headers.get("content-disposition")).toMatch(/^attachment; /);
  });

  it("has a picture of its first page, with the same text", async () => {
    const res = await get("tax-worksheet.svg?year=2026");
    expect(res.headers.get("content-type")).toContain("image/svg+xml");
    const svg = await res.text();
    expect(svg).toContain("Rental &amp; Royalty Income (Schedule E)");
    expect(svg).toContain(">Cleaning and maintenance</text>");
    expect(svg).toContain("$77.00 of expenses not marked direct or indirect");
  });
});
