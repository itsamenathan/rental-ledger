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
const cats = await import("./services/categories.ts");
const airbnb = await import("./services/airbnb-import.ts");
const stripe = await import("./services/stripe-import.ts");
const recurring = await import("./services/recurring.ts");
const { undoAudit } = await import("./services/undo.ts");
const { feeExportKind } = await import("./services/fee-export-headers.ts");

const HEAD =
  "Date,Arriving by date,Type,Confirmation code,Booking status,Booking date,Start date,End date,Nights,Guest,Contact,Adults,Children,Infants,Listing,Details,Reference code,Currency,Amount,Paid out,Service fee,Fast pay fee,Cleaning fee,Resort fee,Gross earnings,Airbnb remitted tax,Earnings year";
const payout = (date: string, arriving: string, ref: string, paid: string) =>
  `${date},${arriving},Payout,,,,,,,,,,,,,"Transfer to Host, Checking 0000 (USD)",${ref},USD,,${paid},,,,,,,`;
const reservation = (date: string, code: string, guest: string, amount: string, fee: string, gross: string) =>
  `${date},,Reservation,${code},Past guest,06/01/2026,${date},06/30/2026,3,${guest},,2,0,0,Cabin,,,USD,${amount},,${fee},,95.00,,${gross},55.10,2026`;
const adjustment = (date: string, code: string, amount: string) =>
  `${date},,Resolution Adjustment,${code},,,,,,Ann,,,,,,,,USD,${amount},,,,,,${amount},,`;

// newest first, like the export
const FILE =
  "﻿" +
  [
    HEAD,
    // not paid out yet
    reservation("11/30/2026", "HMNEW", "Zed", "300.00", "50.00", "350.00"),
    // sent yesterday, arrives next week: on its way
    payout("12/04/2026", "12/11/2026", "M-SOON", "400.00"),
    reservation("12/04/2026", "HMSOON", "Yan", "400.00", "70.00", "470.00"),
    // no deposit in the ledger
    payout("08/20/2026", "08/27/2026", "M-C", "999.99"),
    reservation("08/20/2026", "HMC", "Cy", "999.99", "170.00", "1169.99"),
    // a reservation and a resolution adjustment paid together: 573.91 − 45 = 528.91
    payout("07/26/2026", "08/02/2026", "M-B", "528.91"),
    adjustment("07/26/2026", "HMADJ", "-45.00"),
    reservation("07/26/2026", "HMB", "Bea", "573.91", "99.02", "672.93"),
    // two reservations in one payout
    payout("07/01/2026", "07/08/2026", "M-A", "2000.00"),
    reservation("07/01/2026", "HMA1", "Al", "1200.00", "210.00", "1410.00"),
    reservation("07/01/2026", "HMA2", "Ari", "800.00", "140.00", "940.00"),
  ].join("\n");
const TODAY = "2026-12-05";

function setup() {
  const db = openDb(":memory:");
  seedDefaults(db, TEST_CATEGORIES);
  cats.createCategory(db, null, {
    name: "Commissions",
    kind: "expense",
    default_allocation: "direct",
    receipt_policy: "always",
  });
  const user = db.insert(users).values({ email: "t@example.com", role: "admin" }).returning().get();
  const actor = { user: { ...user, role: "admin" as const }, apiKeyId: null, canWrite: true, via: "web" as const };
  const add = (date: string, amount: number, category = "Rental Income", extra: Record<string, unknown> = {}) =>
    ledger.createTransaction(db, null, { date, amount, category, vendor: "Airbnb", ...extra });
  return { db, actor, add };
}

describe("Airbnb earnings export", () => {
  it("recognises the export and groups lines under the payout above them", () => {
    expect(airbnb.isAirbnbExport(HEAD.split(","))).toBe(true);
    expect(airbnb.isAirbnbExport(["Date", "Amount", "Description"])).toBe(false);
    const p = airbnb.parseAirbnbCsv(FILE);
    expect(p.unpaid.map((l) => l.confirmation_code)).toEqual(["HMNEW"]);
    expect(p.payouts.map((x) => [x.reference, x.date, x.paid_out, x.lines.length])).toEqual([
      ["M-SOON", "2026-12-04", 400, 1],
      ["M-C", "2026-08-20", 999.99, 1],
      ["M-B", "2026-07-26", 528.91, 2],
      ["M-A", "2026-07-01", 2000, 2],
    ]);
    expect(p.payouts[2]!.lines[0]).toMatchObject({ type: "Resolution Adjustment", amount: -45, service_fee: 0 });
  });

  it("matches payouts to deposits and adds fee + add-back rows", () => {
    const { db, actor, add } = setup();
    const depA = add("2026-07-03", 2000);
    const depB = add("2026-07-28", 528.91);
    const p = airbnb.previewAirbnb(db, { text: FILE }, TODAY);
    const byId = Object.fromEntries(p.payouts.map((x) => [x.payout_id ?? "unpaid", x]));
    expect(byId["M-A"]).toMatchObject({ status: "ready", fees: 350, net: 2000, gross: 2350, guests: ["Al", "Ari"] });
    expect(byId["M-A"]!.deposit?.id).toBe(depA.id);
    // the adjustment is already in the deposit: gross = deposit + fee
    expect(byId["M-B"]).toMatchObject({ status: "ready", fees: 99.02, gross: 627.93 });
    expect(byId["M-B"]!.notes.join(" ")).toMatch(/−\$45\.00 resolution adjustment \(HMADJ\)/);
    expect(byId["M-C"]!.status).toBe("unmatched");
    expect(byId["M-SOON"]).toMatchObject({ status: "pending" });
    expect(byId["M-SOON"]!.notes.join(" ")).toMatch(/arrives by 2026-12-11/);
    expect(byId.unpaid).toMatchObject({ status: "pending", fees: 50 });
    expect(p.summary).toMatchObject({ payouts: 4, ready: 2, unmatched: 1 });

    const r = airbnb.commitAirbnb(db, actor, { text: FILE, payouts: ["M-A", "M-B", "M-C"] });
    expect(r).toMatchObject({ created: 4, payouts: 2, fees: 449.02, receipt_rule_set: true });
    // the export is the record: the fee rows never ask for a receipt
    expect(ledger.listTransactions(db, { needs_receipt: true, limit: 100 }).items).toEqual([]);
    const rows = ledger.listTransactions(db, { year: 2026, limit: 100 }).items;
    const fee = rows.find((x) => x.external_id === "airbnb:M-A:fee")!;
    const back = rows.find((x) => x.external_id === "airbnb:M-A:gross")!;
    expect(fee).toMatchObject({
      date: "2026-07-03",
      amount: -350,
      category: "Commissions",
      subcategory: "Airbnb",
      description: "Airbnb fee",
      source: "airbnb",
      linked_to: depA.id,
    });
    expect(back).toMatchObject({
      amount: 350,
      category: "Rental Income",
      subcategory: "Airbnb fees",
      linked_to: depA.id,
    });
    expect(ledger.getTransaction(db, depB.id).amount).toBe(528.91);

    // again adds nothing; Undo frees the payouts to be added again
    expect(airbnb.previewAirbnb(db, { text: FILE }, TODAY).summary).toMatchObject({ ready: 0, imported: 2 });
    undoAudit(db, actor, r.audit_id!);
    expect(airbnb.previewAirbnb(db, { text: FILE }, TODAY).summary.ready).toBe(2);
    // a rule already in place (here the one the first import set) is left alone
    expect(airbnb.commitAirbnb(db, actor, { text: FILE, payouts: ["M-A"] })).toMatchObject({
      created: 2,
      receipt_rule_set: false,
    });
  });

  it("keeps Stripe and Airbnb payouts apart and out of recurring bills", () => {
    const { db, actor, add } = setup();
    add("2026-07-03", 2000);
    airbnb.commitAirbnb(db, actor, { text: FILE, payouts: ["M-A"] });
    // a Stripe export can't claim the Airbnb add-back as a deposit
    const stripeFile = [
      "id,Created date (UTC),Amount,Amount Refunded,Currency,Captured,Description,Fee,Mode,Refunded date (UTC),Status,Customer Description,Disputed Amount,Application Fee,Transfer",
      "ch_1,2026-07-02 10:00:00,360.00,0.00,usd,true,x,10.00,Live,,Paid,x,,0.00,po_1",
    ].join("\n");
    expect(stripe.previewStripe(db, { text: stripeFile }).payouts[0]!.status).toBe("unmatched");
    const series = recurring.recurring(db, { today: "2026-08-01" });
    expect(JSON.stringify(series)).not.toMatch(/Airbnb fee/);
  });

  it("refuses a file that isn't an Airbnb export and an income fee category", () => {
    const { db, actor } = setup();
    expect(() => airbnb.previewAirbnb(db, { text: "Date,Amount\n2026-01-01,5" })).toThrow(/Airbnb earnings export/);
    expect(() => airbnb.commitAirbnb(db, actor, { text: FILE, payouts: ["M-A"], category: "Rental Income" })).toThrow(
      /income category/,
    );
  });
  it("deletes and restores a fee and its add-back together", () => {
    const { db, actor, add } = setup();
    add("2026-07-03", 2000);
    airbnb.commitAirbnb(db, actor, { text: FILE, payouts: ["M-A"] });
    const live = () =>
      ledger
        .listTransactions(db, { year: 2026, limit: 100 })
        .items.filter((x) => x.source === "airbnb")
        .map((x) => x.external_id ?? "")
        .sort((a, b) => a.localeCompare(b));
    const fee = ledger
      .listTransactions(db, { year: 2026, limit: 100 })
      .items.find((x) => x.external_id === "airbnb:M-A:fee")!;
    expect(ledger.deleteTransaction(db, actor, fee.id).partner_id).toBeDefined();
    expect(live()).toEqual([]);
    expect(airbnb.previewAirbnb(db, { text: FILE }, TODAY).payouts.find((p) => p.payout_id === "M-A")!.status).toBe(
      "ready",
    );
    ledger.restoreTransaction(db, actor, fee.id);
    expect(live()).toEqual(["airbnb:M-A:fee", "airbnb:M-A:gross"]);

    // Deleted again and re-imported: the old rows can't come back beside the new ones.
    ledger.bulkDelete(
      db,
      actor,
      ledger
        .listTransactions(db, { year: 2026, limit: 100 })
        .items.filter((x) => x.source === "airbnb")
        .map((x) => x.id),
    );
    airbnb.commitAirbnb(db, actor, { text: FILE, payouts: ["M-A"] });
    expect(() => ledger.restoreTransaction(db, actor, fee.id)).toThrow(/imported again/);
    expect(live()).toEqual(["airbnb:M-A:fee", "airbnb:M-A:gross"]);
  });

  it("never matches a deposit that already has fee rows, or one before a payout on its way", () => {
    const { db, actor, add } = setup();
    // One $400 deposit, claimed by an earlier payout of the same amount
    const file = (rows: string[]) => "\uFEFF" + [HEAD, ...rows].join("\n");
    add("2026-11-20", 400);
    const older = file([
      payout("11/18/2026", "11/25/2026", "M-OLD", "400.00"),
      reservation("11/18/2026", "HMO", "Ola", "400.00", "70.00", "470.00"),
    ]);
    expect(airbnb.commitAirbnb(db, actor, { text: older, payouts: ["M-OLD"] }).created).toBe(2);
    const later = file([
      payout("11/25/2026", "12/02/2026", "M-NEW", "400.00"),
      reservation("11/25/2026", "HMN", "Ned", "400.00", "70.00", "470.00"),
    ]);
    expect(airbnb.previewAirbnb(db, { text: later }, TODAY).payouts[0]!.status).toBe("unmatched");
    // M-SOON (sent 12/04, $400) is on its way: the unclaimed 12/01 deposit isn't its own
    add("2026-12-01", 400);
    const soon = airbnb.previewAirbnb(db, { text: FILE }, TODAY).payouts.find((p) => p.payout_id === "M-SOON")!;
    expect(soon.status).toBe("pending");
  });

  it("tells the payout exports apart by their header row", () => {
    expect(feeExportKind(FILE)).toBe("airbnb");
    expect(feeExportKind("id,Created date (UTC),Amount,Fee,Transfer\n")).toBe("stripe");
    expect(feeExportKind("id,Created At,Amount,Fee,Transfer\n")).toBe(null);
    expect(feeExportKind("Date,Amount,Description\n")).toBe(null);
  });
});
