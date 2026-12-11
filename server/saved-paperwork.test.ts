import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rental-test-"));

const { openDb } = await import("./db.ts");
const { seedDefaults } = await import("./seed.ts");
const { TEST_CATEGORIES } = await import("./test-categories.ts");
const { managerDocuments } = await import("./db/schema.ts");
const sp = await import("./services/saved-paperwork.ts");
/** seedDefaults' property */
const HOME = 1;

// All names, ids and amounts below are invented.
const HEADER =
  'Listing,Guest,Channel,"Check-in date","Check-out date",AcmeOwnerPayout,AcmeCleaningFee,AcmeManagementFee,"Vrbo Commission",AcmeRent,"Host channel fee","Cancellation payout",Nights,"Reservation ID","Resort fee Airbnb"';
const csv = (...rows: string[]) => [HEADER, ...rows, "TOTALS,,,,,,,,,,,,,,"].join("\n");
const row = (guest: string, ci: string, co: string, payout: string, id: string) =>
  `"Cabin","${guest}",vrbo,${ci},${co},"${payout}",$100.00,$30.00,$0.00,$300.00,$20.00,$0.00,3,${id},$0.00`;
const INVOICE = [
  "Invoice 77\nIssued November 6, 2026",
  "ITEM QUANTITY PRICE TOTAL",
  "Management 1 $90.00 $90.00",
  "Subtotal:\nTax:\n$90.00\n$0.00\nTotal: $90.00",
].join("\n");

function setup() {
  const db = openDb(":memory:");
  seedDefaults(db, TEST_CATEGORIES);
  let n = 0;
  const save = (month: string, kind: "statement" | "invoice", text: string) =>
    db
      .insert(managerDocuments)
      .values({
        propertyId: HOME,
        month,
        kind,
        filename: `doc${++n}`,
        contentType: "text/plain",
        size: text.length,
        sha256: createHash("sha256").update(text).digest("hex"),
        storageKey: `k${n}`,
        text,
      })
      .returning()
      .get().id;
  return { db, save };
}

describe("saved paperwork", () => {
  it("reads a stay on several statements from the latest one", () => {
    const { db, save } = setup();
    save("2026-10", "statement", csv(row("Guest A", "2026-10-28", "2026-11-02", "$500.00", "R1")));
    save("2026-11", "statement", csv(row("Guest A", "2026-10-28", "2026-11-02", "$520.00", "R1")));
    const stays = sp.savedReservations(sp.savedPaperwork(db, HOME));
    expect(stays).toHaveLength(1);
    expect(stays[0]).toMatchObject({ reservation_id: "R1", payout: 520, month: "2026-11" });
  });

  it("uses the month's latest statement and says there were several", () => {
    const { db, save } = setup();
    save("2026-11", "statement", csv(row("Guest A", "2026-11-01", "2026-11-04", "$500.00", "R1")));
    save("2026-11", "statement", csv(row("Guest B", "2026-11-10", "2026-11-12", "$300.00", "R2")));
    const month = sp.monthPaperwork(sp.savedPaperwork(db, HOME), "2026-11");
    expect(month.statement?.reservations.map((r) => r.reservation_id)).toEqual(["R2"]);
    expect(month.warnings).toEqual(["2026-11 has 2 statements saved; using the latest"]);
  });

  it("leaves an unreadable file out of the stays and reports it only in its own month", () => {
    const { db, save } = setup();
    save("2026-10", "statement", "not,a,statement\n1,2,3");
    save("2026-10", "invoice", "nothing to read here");
    save("2026-11", "statement", csv(row("Guest B", "2026-11-10", "2026-11-12", "$300.00", "R2")));
    save("2026-11", "invoice", INVOICE);
    const p = sp.savedPaperwork(db, HOME);
    expect(p.unreadable.map((u) => [u.month, u.kind])).toEqual([
      ["2026-10", "statement"],
      ["2026-10", "invoice"],
    ]);
    expect(sp.savedReservations(p).map((r) => r.reservation_id)).toEqual(["R2"]);
    // a month whose only statement can't be read still counts as having one saved
    expect([...sp.statementMonths(p)].sort()).toEqual(["2026-10", "2026-11"]);

    const oct = sp.monthPaperwork(p, "2026-10");
    expect(oct.saved).toBe(true);
    expect(oct.statement).toBeNull();
    expect(oct.invoices).toEqual([]);
    expect(oct.warnings).toHaveLength(2);
    expect(oct.warnings[0]).toMatch(/^The saved statement couldn't be read: /);
    expect(oct.warnings[1]).toMatch(/^A saved invoice couldn't be read: /);

    const nov = sp.monthPaperwork(p, "2026-11");
    expect(nov.warnings).toEqual([]);
    expect(nov.invoices).toHaveLength(1);
    expect(nov.invoices[0]!.invoice.number).toBe("77");
  });

  it("says nothing is saved for a month with no documents", () => {
    const { db } = setup();
    expect(sp.monthPaperwork(sp.savedPaperwork(db, HOME), "2026-11")).toMatchObject({
      saved: false,
      statement: null,
      invoices: [],
      warnings: [],
    });
  });

  it("parses identical files once and shares a frozen result", () => {
    const { db, save } = setup();
    save("2026-11", "statement", csv(row("Guest B", "2026-11-10", "2026-11-12", "$300.00", "R2")));
    const a = sp.savedPaperwork(db, HOME).statements[0]!.statement;
    const b = sp.savedPaperwork(db, HOME).statements[0]!.statement;
    expect(a).toBe(b);
    expect(Object.isFrozen(a.reservations[0])).toBe(true);
  });
});
