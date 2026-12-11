import { describe, expect, it } from "vite-plus/test";
import { readCents, readDate, readMoney, unreadable } from "./services/provider-values.ts";
import { parseIcs, parseReservationsCsv } from "./services/calendar.ts";
import { parseStatementCsv } from "./services/manager-statement.ts";
import { parseStripeCsv } from "./services/stripe-import.ts";
import { parseAirbnbCsv } from "./services/airbnb-import.ts";

describe("reading provider files", () => {
  it("reads only dates that are on the calendar", () => {
    expect(readDate("2026-02-28")).toBe("2026-02-28");
    expect(readDate("2026-02-30")).toBeNull();
    expect(readDate("02/30/2026")).toBeNull();
    expect(readDate("25/12/2025")).toBeNull(); // month-first by default
    expect(readDate("25/12/2025", "DMY")).toBe("2025-12-25");
    expect(readDate("2026-05-01 22:05:57")).toBe("2026-05-01");
  });

  it("tells an empty cell from an unreadable amount, and never reads either as 0", () => {
    expect(readMoney("$1,234.56")).toBe(1234.56);
    expect(readMoney("(12.00)")).toBe(-12);
    expect(readMoney("")).toBeNull();
    expect(unreadable(readMoney("12.3.4"))).toBe(true);
    expect(unreadable(readMoney("n/a"))).toBe(true);
    expect(readCents("-$5")).toBe(-500);
    expect(unreadable(readCents("abc"))).toBe(true);
  });

  it("reads a day-first reservations export as day-first and stores no impossible date", () => {
    const text = [
      "Confirmation code,Status,Guest name,Start date,End date,Listing",
      "HM1,Past guest,Ann,25/12/2025,27/12/2025,Cabin",
      "HM2,Past guest,Bo,02/01/2026,05/01/2026,Cabin",
    ].join("\n");
    const { rows } = parseReservationsCsv(text);
    expect(rows.map((r) => [r.code, r.start, r.end])).toEqual([
      ["HM1", "2025-12-25", "2025-12-27"],
      ["HM2", "2026-01-02", "2026-01-05"],
    ]);
  });

  it("skips and counts reservations whose dates can't be read", () => {
    const text = [
      "Confirmation code,Start date,End date",
      "HM1,2026-02-30,2026-03-02",
      "HM2,2026-03-01,2026-03-04",
    ].join("\n");
    expect(parseReservationsCsv(text)).toEqual({
      rows: [expect.objectContaining({ code: "HM2", start: "2026-03-01" })],
      unreadable: ["HM1"],
    });
  });

  it("warns about a statement row whose dates or fees can't be read", () => {
    const head =
      'Listing,Guest,Channel,"Check-in date","Check-out date",AcmeOwnerPayout,AcmeCleaningFee,AcmeManagementFee,Nights,"Reservation ID"';
    const s = parseStatementCsv(
      [
        head,
        '"Cabin","Ann",vrbo,2026-02-30,2026-03-02,"$500.00",$100.00,$30.00,3,R1',
        '"Cabin","Bo",vrbo,2026-03-05,2026-03-08,"$400.00",$1OO.00,$30.00,3,R2',
        '"Cabin","Cy",vrbo,2026-03-10,2026-03-12,"$300.00",$100.00,$30.00,2,R3',
      ].join("\n"),
    );
    expect(s.reservations.map((r) => r.reservation_id)).toEqual(["R3"]);
    expect(s.warnings).toEqual([
      'Reservation R1: check-in "2026-02-30" can\'t be read, so it was left out. Check that row of the file.',
      'Reservation R2: cleaning fee "$1OO.00" can\'t be read, so it was left out. Check that row of the file.',
    ]);
  });

  it("skips and reports a Stripe charge whose money can't be read", () => {
    const head =
      "id,Created date (UTC),Amount,Amount Refunded,Currency,Captured,Description,Fee,Mode,Refunded date (UTC),Status,Customer Description,Disputed Amount,Application Fee,Transfer";
    const p = parseStripeCsv(
      [
        head,
        "ch_1,2026-06-17 10:00:00,100.00,0.00,usd,true,x,3.20,Live,,Paid,x,,0.00,po_A",
        "ch_2,2026-06-17 10:00:00,1OO.00,0.00,usd,true,x,3.20,Live,,Paid,x,,0.00,po_A",
        "ch_3,2026-02-30 10:00:00,100.00,0.00,usd,true,x,3.20,Live,,Paid,x,,0.00,po_A",
      ].join("\n"),
    );
    expect(p.charges.map((c) => c.id)).toEqual(["ch_1"]);
    expect(p.unreadable).toEqual([
      'Charge ch_2: amount "1OO.00" can\'t be read, so it was left out. Check that row of the file.',
      'Charge ch_3: created "2026-02-30 10:00:00" can\'t be read, so it was left out. Check that row of the file.',
    ]);
  });

  it("skips and reports an Airbnb line whose money can't be read", () => {
    const head =
      "Date,Arriving by date,Type,Confirmation code,Booking status,Booking date,Start date,End date,Nights,Guest,Contact,Adults,Children,Infants,Listing,Details,Reference code,Currency,Amount,Paid out,Service fee,Fast pay fee,Cleaning fee,Resort fee,Gross earnings,Airbnb remitted tax,Earnings year";
    const p = parseAirbnbCsv(
      [
        head,
        "07/01/2026,07/08/2026,Payout,,,,,,,,,,,,,x,M-A,USD,,1200.00,,,,,,,",
        "07/01/2026,,Reservation,HMA1,,,07/01/2026,07/04/2026,3,Al,,,,,Cabin,,,USD,1200.00,,21O.00,,,,,,2026",
      ].join("\n"),
    );
    expect(p.payouts[0]!.lines).toEqual([]);
    expect(p.unreadable).toEqual([
      'Reservation HMA1 (07/01/2026): service fee "21O.00" can\'t be read, so it was left out. Check that row of the file.',
    ]);
  });

  it("leaves out a calendar event whose start isn't on the calendar", () => {
    const ics = (start: string, uid: string) =>
      `BEGIN:VEVENT\r\nUID:${uid}\r\nDTSTART;VALUE=DATE:${start}\r\nDTEND;VALUE=DATE:20260305\r\nSUMMARY:Reserved\r\nEND:VEVENT`;
    const text = ["BEGIN:VCALENDAR", ics("20260230", "a"), ics("20260301", "b"), "END:VCALENDAR"].join("\r\n");
    expect(parseIcs(text).map((e) => [e.uid, e.start])).toEqual([["b", "2026-03-01"]]);
  });

  it("drops only currency symbols and codes around an amount", () => {
    expect(readMoney("USD 12.00")).toBe(12);
    expect(readMoney("12.00 USD")).toBe(12);
    expect(readMoney("1.234,56 €", "eu")).toBe(1234.56);
    expect(readMoney("−5.00")).toBe(-5);
    expect(readMoney("US$12.00")).toBe(12);
    expect(unreadable(readMoney("$1OO.00"))).toBe(true);
  });
});
