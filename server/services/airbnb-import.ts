/**
 * Airbnb host fees, from Airbnb's earnings export (Earnings → Paid → Export CSV with everything under "What to
 * include"; "airbnb_<from>-<to>.csv"). How the fees are booked is in `payout-fees.ts`.
 *
 * The file lists each payout (Type "Payout": Paid out, Reference code, Arriving by date) followed by the lines it paid:
 * reservations (Amount = Gross earnings − Service fee) and adjustments such as "Resolution Adjustment" (negative, no
 * fee), newest first. A payout's fees are its lines' Service fee + Fast pay fee; its net is Paid out, which is what
 * reached the bank; the gross is net + fees. Airbnb remitted tax is neither income nor a fee and is left out. Lines
 * above the first payout row haven't been paid out yet.
 */
import type { DB } from "../db.ts";
import { badRequest, type Actor } from "../context.ts";
import { parseCsv } from "./csv.ts";
import { readDate, readMoney } from "./provider-values.ts";
import { AIRBNB_HEADERS as HEADERS, isAirbnbExport } from "./fee-export-headers.ts";
export { isAirbnbExport } from "./fee-export-headers.ts";
import * as props from "./properties.ts";
import {
  commitPayoutFees,
  DEFAULT_FEE_CATEGORY,
  feeCommitInput,
  feePreviewInput,
  matchPayouts,
  plural,
  r2,
  statusCounts,
  usd,
  yearTotals,
  type FeePayout,
  type FeeProvider,
} from "./payout-fees.ts";
import { localToday } from "../dates.ts";

const AIRBNB: FeeProvider = {
  source: "airbnb",
  dateNote: (gap) =>
    `The deposit is dated ${Math.abs(gap)} day${Math.abs(gap) === 1 ? "" : "s"} ${gap < 0 ? "before" : "after"} Airbnb sent the payout; it usually arrives 1–4 days after. Check its date.`,
};

// ======================= parsing =======================

export interface AirbnbLine {
  type: string;
  date: string;
  confirmation_code: string;
  guest: string;
  start: string;
  end: string;
  nights: number;
  listing: string;
  amount: number;
  service_fee: number;
  fast_pay_fee: number;
  gross: number;
}

export interface AirbnbPayoutRow {
  reference: string;
  date: string;
  arriving: string;
  paid_out: number;
  currency: string;
  lines: AirbnbLine[];
}

export function parseAirbnbCsv(text: string) {
  const [head, ...rows] = parseCsv(text.replace(/^﻿/, ""));
  if (!head || !isAirbnbExport(head))
    throw badRequest(
      'This isn\'t an Airbnb earnings export: it needs the Date, Type, Amount, Paid out and Service fee columns. In Airbnb, open Earnings → Paid and use Export CSV with everything under "What to include".',
    );
  const col = (re: RegExp) => head.findIndex((h) => re.test(h.trim()));
  const at = Object.fromEntries(Object.entries(HEADERS).map(([k, re]) => [k, col(re)])) as Record<
    keyof typeof HEADERS,
    number
  >;
  const cell = (r: string[], i: number) => (i >= 0 ? (r[i] ?? "").trim() : "");
  const payouts: AirbnbPayoutRow[] = [];
  /** Lines above the first payout row: not paid out yet */
  const unpaid: AirbnbLine[] = [];
  let skipped = 0;
  let current: AirbnbPayoutRow | null = null;
  /** Lines left out because a date or amount in them can't be read, one sentence each */
  const unreadable: string[] = [];
  for (const r of rows) {
    if (r.every((c) => !c.trim())) continue;
    const type = cell(r, at.type);
    if (!type) {
      skipped++;
      continue;
    }
    // A date or amount that can't be read leaves the line out (and says so) rather than guessing. Empty money is 0.
    const bad: string[] = [];
    const date = readDate(cell(r, at.date));
    if (!date) bad.push(`date "${cell(r, at.date)}"`);
    const optionalDate = (name: string, i: number) => {
      if (!cell(r, i)) return "";
      const d = readDate(cell(r, i));
      if (!d) bad.push(`${name} "${cell(r, i)}"`);
      return d ?? "";
    };
    const money = (name: string, i: number) => {
      const n = readMoney(cell(r, i));
      if (n == null) return 0;
      if (Number.isNaN(n)) bad.push(`${name} "${cell(r, i)}"`);
      return n;
    };
    const what = () =>
      /^payout$/i.test(type)
        ? `Payout ${cell(r, at.reference) || cell(r, at.date)}`
        : `${type} ${cell(r, at.code) || ""} (${cell(r, at.date)})`.replace(/\s+\(/, " (");
    if (/^payout$/i.test(type)) {
      const payout: AirbnbPayoutRow = {
        reference: cell(r, at.reference),
        date: date ?? "",
        arriving: optionalDate("arriving by", at.arriving),
        paid_out: money("paid out", at.paidOut),
        currency: (cell(r, at.currency) || "USD").toUpperCase(),
        lines: [],
      };
      if (bad.length) {
        unreadable.push(`${what()}: ${bad.join(", ")} can't be read; left out with its lines`);
        // its lines must not land under the payout before it
        current = payout;
        continue;
      }
      current = payout;
      payouts.push(current);
      continue;
    }
    const amount = money("amount", at.amount);
    const serviceFee = money("service fee", at.serviceFee);
    const line: AirbnbLine = {
      type,
      date: date ?? "",
      confirmation_code: cell(r, at.code),
      guest: cell(r, at.guest),
      start: optionalDate("start date", at.start),
      end: optionalDate("end date", at.end),
      nights: Number(cell(r, at.nights)) || 0,
      listing: cell(r, at.listing),
      amount,
      service_fee: serviceFee,
      fast_pay_fee: money("fast pay fee", at.fastPay),
      gross: cell(r, at.gross) ? money("gross earnings", at.gross) : r2(amount + serviceFee),
    };
    if (bad.length) {
      unreadable.push(`${what()}: ${bad.join(", ")} can't be read; left out`);
      continue;
    }
    (current ? current.lines : unpaid).push(line);
  }
  return { payouts, unpaid, skipped, unreadable };
}

// ======================= preview =======================

export const airbnbPreviewInput = feePreviewInput;
export const airbnbCommitInput = feeCommitInput;

export interface AirbnbPayout extends FeePayout {
  /** The "arriving by" date Airbnb gave */
  arriving: string;
  lines: AirbnbLine[];
}

export function previewAirbnb(db: DB, raw: unknown, today = localToday()) {
  const input = airbnbPreviewInput.parse(raw);
  const propertyId = props.resolvePropertyId(db, input.property);
  const parsed = parseAirbnbCsv(input.text);
  const warnings: string[] = [...parsed.unreadable];
  const listings = [...new Set([...parsed.payouts.flatMap((p) => p.lines), ...parsed.unpaid].map((l) => l.listing))]
    .filter(Boolean)
    .sort();
  if (listings.length > 1)
    warnings.push(
      `This file has ${plural(listings.length, "listing")} (${listings.join("; ")}); every payout is matched against this property's deposits. In Airbnb you can export one listing at a time.`,
    );

  const payouts: AirbnbPayout[] = [];
  for (const p of parsed.payouts) {
    if (p.currency !== "USD") {
      warnings.push(`The ${p.date} payout ${p.reference} is in ${p.currency}; only USD is imported.`);
      continue;
    }
    const fees = r2(p.lines.reduce((a, l) => a + l.service_fee + l.fast_pay_fee, 0));
    const lineTotal = r2(p.lines.reduce((a, l) => a + l.amount, 0));
    const notes: string[] = [];
    if (lineTotal !== p.paid_out)
      notes.push(
        `Its lines add up to ${usd(lineTotal)}, not the ${usd(p.paid_out)} paid out; the fees are taken from the lines as listed.`,
      );
    for (const l of p.lines)
      if (!/^reservation$/i.test(l.type))
        notes.push(
          `Includes a ${l.amount < 0 ? "−" : ""}${usd(l.amount)} ${l.type.toLowerCase()}${l.confirmation_code ? ` (${l.confirmation_code})` : ""}, already in the deposit.`,
        );
    payouts.push({
      payout_id: p.reference || null,
      status: p.reference ? "unmatched" : "pending",
      date: p.date,
      arriving: p.arriving,
      gross: r2(p.paid_out + fees),
      fees,
      net: p.paid_out,
      guests: [...new Set(p.lines.map((l) => l.guest).filter(Boolean))],
      lines: p.lines,
      deposit: null,
      imported_ids: [],
      notes,
    });
  }
  // A payout still on its way can only be in the bank early, never before Airbnb sent it: an earlier deposit with the
  // same amount belongs to another payout.
  for (const p of payouts) if (p.arriving && p.arriving >= today) p.min_deposit_date = p.date;
  matchPayouts(db, AIRBNB, propertyId, payouts);
  // On its way: not in the bank yet, so no deposit to match.
  for (const p of payouts)
    if (p.status === "unmatched" && p.arriving && p.arriving >= today) {
      p.status = "pending";
      p.notes = [
        `On its way: arrives by ${p.arriving}. Import a later export (or this one again) once the deposit is in the ledger.`,
      ];
    }
  payouts.sort((a, b) => b.date.localeCompare(a.date));
  if (parsed.unpaid.length) {
    const fees = r2(parsed.unpaid.reduce((a, l) => a + l.service_fee + l.fast_pay_fee, 0));
    const net = r2(parsed.unpaid.reduce((a, l) => a + l.amount, 0));
    payouts.push({
      payout_id: null,
      status: "pending",
      date: parsed.unpaid.map((l) => l.date).sort()[0]!,
      arriving: "",
      gross: r2(net + fees),
      fees,
      net,
      guests: [...new Set(parsed.unpaid.map((l) => l.guest).filter(Boolean))],
      lines: parsed.unpaid,
      deposit: null,
      imported_ids: [],
      notes: ["Not paid out yet. Import a later export once Airbnb has paid these out."],
    });
  }

  const paid = payouts.filter((p) => p.payout_id != null);
  return {
    property_id: propertyId,
    payouts,
    years: yearTotals(paid),
    summary: {
      lines: parsed.payouts.reduce((a, p) => a + p.lines.length, 0) + parsed.unpaid.length,
      skipped: parsed.skipped,
      payouts: paid.length,
      ...statusCounts(paid),
      pending: payouts.filter((p) => p.status === "pending").length,
    },
    warnings,
    default_category: DEFAULT_FEE_CATEGORY,
  };
}

// ======================= commit =======================

/** Add the fee expense and the matching income add-back for each chosen payout that is ready. */
export function commitAirbnb(db: DB, actor: Actor, raw: unknown) {
  return commitPayoutFees(db, actor, AIRBNB, raw, (input) => previewAirbnb(db, input));
}
