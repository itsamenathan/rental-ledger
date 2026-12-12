import { describe, expect, it } from "vite-plus/test";
import { claimDeposits, matchMonth, type LedgerRow, type MonthInput } from "./services/manager-match.ts";
import { checkText } from "./services/manager-wording.ts";
import { checkPlace, type CheckKind } from "./services/manager-check.ts";
import { totalsOf, type Reservation } from "./services/manager-parse.ts";

// No database: the paperwork and candidate entries are built here. All names, ids and amounts are invented.
const stay = (id: string, channel: string, check_in: string, check_out: string, payout: number): Reservation => ({
  reservation_id: id,
  guest: "Guest",
  channel,
  check_in,
  check_out,
  booked: null,
  nights: 3,
  payout,
  cleaning_fee: 100,
  management_fee: 30,
  channel_fee: 0,
  insurance_waiver: 0,
  commission: 0,
  taxes: 0,
  processing_fee: 0,
  cancelled: false,
});
let nextId = 1;
const entry = (date: string, amount: number, more: Partial<LedgerRow> = {}): LedgerRow => ({
  id: nextId++,
  date,
  amountCents: Math.round(amount * 100),
  categoryId: 1,
  subcategory: "",
  description: "",
  reference: "",
  ...more,
});
const MGMT = { id: 7, name: "Management fees", kind: "expense" } as MonthInput["categories"][number];

function month(reservations: Reservation[], pool: LedgerRow[], more: Partial<MonthInput> = {}): MonthInput {
  return {
    month: "2026-10",
    statement: reservations.length ? { reservations, totals: totalsOf(reservations), warnings: [] } : null,
    invoices: [],
    claims: claimDeposits(reservations, pool),
    monthIncome: pool.filter((p) => p.date.startsWith("2026-10")),
    monthExpenses: [],
    history: [],
    categories: [MGMT],
    subcategory: "",
    savedInvoices: [],
    dismissed: new Set(),
    fileWarnings: [],
    saved: false,
    ...more,
  };
}

describe("claiming deposits", () => {
  it("takes an exact deposit near the stay, then a ~30% deposit plus the balance", () => {
    const exact = entry("2026-10-04", 1000.5);
    const part = entry("2026-06-03", 120);
    const rest = entry("2026-10-20", 280);
    const c = claimDeposits(
      [
        stay("R1", "airbnbOfficial", "2026-10-02", "2026-10-05", 1000.5),
        stay("V1", "vrbo", "2026-10-22", "2026-10-25", 400),
      ],
      [exact, part, rest],
    );
    expect(c.matched.get("R1")).toEqual([exact]);
    expect(c.matched.get("V1")).toEqual([part, rest]);
  });

  it("holds tagged rows that don't add up apart, instead of matching them", () => {
    const tagged = entry("2026-10-04", 900, { description: "Reservation R1" });
    const c = claimDeposits([stay("R1", "airbnbOfficial", "2026-10-02", "2026-10-05", 1000)], [tagged]);
    expect(c.matched.has("R1")).toBe(false);
    expect(c.taggedDiffers.get("R1")).toEqual([tagged]);
  });
});

describe("matching a month", () => {
  it("names a payout that differs by the stay and the amounts, never by its wording", () => {
    const m = matchMonth(
      month([stay("R1", "airbnbOfficial", "2026-10-02", "2026-10-05", 1000.5)], [entry("2026-10-04", 800.5)]),
    );
    const differs = m.findings.find((f) => f.kind === "payout_differs")!;
    expect(differs).toMatchObject({ level: "warn", id: "payout_differs:R1:100050:-20000:2026-10-04" });
    expect(checkText(differs)).toContain("$200.00 less");
    expect(m.findings.find((f) => f.kind === "payouts")).toMatchObject({ level: "ok", matched: 0, total: 1 });
  });

  it("says what isn't saved yet only when reviewing saved paperwork, after every other check", () => {
    const fromSaved = matchMonth(
      month([], [], { saved: true, fileWarnings: ["The saved statement couldn't be read: x"] }),
    );
    expect(fromSaved.findings.map((f) => [f.kind, f.id])).toEqual([
      ["file", "file:The saved statement couldn't be read: x"],
      ["no_statement", "no_statement"],
      ["no_invoice", "no_invoice"],
    ]);
    expect(matchMonth(month([], [])).findings).toEqual([]);
  });

  it("matches invoice lines to entries and compares fees billed with the statement", () => {
    const fee = entry("2026-10-31", -30, { categoryId: MGMT.id });
    const m = matchMonth(
      month([stay("R1", "airbnbOfficial", "2026-10-02", "2026-10-05", 1000)], [], {
        invoices: [
          {
            number: "77",
            issued: "2026-11-06",
            paid: null,
            total: 130,
            documentId: null,
            lines: [
              { item: "Management", description: "", quantity: 1, amount: 30 },
              { item: "Cleaning", description: "", quantity: 1, amount: 100 },
            ],
          },
        ],
        monthExpenses: [fee],
      }),
    );
    expect(m.lines.map((l) => [l.item, l.status, l.transaction_id])).toEqual([
      ["Management", "exists", fee.id],
      ["Cleaning", "uncategorized", undefined],
    ]);
    expect(m.claimed.has(fee.id)).toBe(true);
    expect(m.findings.filter((f) => f.kind === "fee").map((f) => [f.id, f.level])).toEqual([
      ["fee:management_fee:3000:3000", "ok"],
      ["fee:cleaning_fee:10000:10000", "ok"],
    ]);
    expect(m.findings.find((f) => f.kind === "invoice_total")).toMatchObject({ id: "invoice_total:77", level: "ok" });
    expect(m.findings.find((f) => f.kind === "lines")).toMatchObject({
      level: "warn",
      missing: 1,
      missingCents: 10000,
    });
  });
});

describe("check ids", () => {
  const line = (item: string, amount: number) => ({ item, description: "", quantity: 1, amount });
  const invoice = (number: string, lines: ReturnType<typeof line>[]) => ({
    number,
    issued: "2026-11-06",
    paid: null,
    total: null,
    documentId: null,
    lines,
  });

  it("names the manager's total by the amounts and whether lines are still to add", () => {
    const own = entry("2026-10-31", -30, { subcategory: "Acme" });
    const m = matchMonth(
      month([], [], {
        subcategory: "Acme",
        invoices: [invoice("77", [line("Management", 30), line("Repairs", 40)])],
        monthExpenses: [own],
      }),
    );
    expect(m.findings.find((f) => f.kind === "manager_total")).toMatchObject({
      id: "manager_total:7000:7000:pending",
      level: "ok",
    });
  });

  it("says the invoice adds up and the charges match as one check, but keeps both when the charges don't match", () => {
    const line = (item: string, amount: number) => ({ item, description: "", quantity: 1, amount });
    const invoice = {
      number: "77",
      issued: "2026-11-06",
      paid: null,
      total: 70,
      documentId: null,
      lines: [line("Management", 30), line("Repairs", 40)],
    };
    const own = entry("2026-10-31", -30, { subcategory: "Acme" });
    const matches = matchMonth(month([], [], { subcategory: "Acme", invoices: [invoice], monthExpenses: [own] }));
    // the Repairs line is still to add, so the charges will total $70.00, the invoice amount
    expect(matches.findings.filter((f) => f.kind === "invoice_total")).toEqual([]);
    const one = matches.findings.find((f) => f.kind === "manager_total")!;
    expect(one).toMatchObject({ level: "ok", linesAddUp: true });
    expect(checkText(one)).toBe("Invoice lines add up to its total, and your Acme transactions will match it ($70.00)");

    // $20.00 more on the manager's transactions than the invoice: the charges don't match, so both checks stay
    const extra = entry("2026-10-20", -20, { subcategory: "Acme" });
    const off = matchMonth(month([], [], { subcategory: "Acme", invoices: [invoice], monthExpenses: [own, extra] }));
    expect(off.findings.find((f) => f.kind === "manager_total")).toMatchObject({ level: "warn", linesAddUp: true });
    expect(off.findings.filter((f) => f.kind === "invoice_total")).toHaveLength(1);
  });

  it("names an item billed again by the invoice, the item and where it was billed before", () => {
    const m = matchMonth(
      month([], [], {
        invoices: [invoice("78", [line("Light bulbs", 12)])],
        savedInvoices: [{ ...invoice("71", [line("Light bulbs", 12)]), month: "2026-09" }],
      }),
    );
    const repeat = m.findings.find((f) => f.kind === "repeat")!;
    expect(repeat.id).toMatch(/^repeat:78:again:.*:2026-09#71$/);
    expect(checkText(repeat)).toContain("was also billed on");
  });

  it("names payouts that couldn't be tied and deposits no statement explains by kind only", () => {
    const m = matchMonth(month([stay("V1", "vrbo", "2026-10-10", "2026-10-12", 400)], [entry("2026-10-20", 250)]));
    expect(m.findings.filter((f) => f.level === "info").map((f) => f.id)).toEqual(["batched", "unlisted"]);
  });
});

describe("where a check that needs no action is shown", () => {
  it("puts payout notes under Owner payouts, invoice checks under the invoice, and leaves out what the page already says", () => {
    const place: Record<CheckKind, "payouts" | "invoice" | null> = {
      payouts: null, // "3 of 4 deposits recorded" is the headline and the list's own heading
      lines: null,
      unlisted: null, // the Owner payouts list already names those deposits
      invoice_paid: null, // the invoice heading says when it was paid, and the list says how lines are dated
      payout_differs: "payouts",
      batched: "payouts",
      lodging_tax: "payouts",
      invoice_total: "invoice",
      manager_total: "invoice",
      fee: "invoice",
      repeat: "invoice",
      file: null,
      no_statement: null,
      no_invoice: null,
    };
    for (const [kind, where] of Object.entries(place))
      expect([kind, checkPlace(kind as CheckKind)]).toEqual([kind, where]);
  });
});
