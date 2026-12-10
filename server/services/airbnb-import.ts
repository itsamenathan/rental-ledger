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

const money = (raw: string | undefined) => {
  const n = Number((raw ?? "").replace(/[$,\s]/g, ""));
  return Number.isFinite(n) ? n : 0;
};
/** MM/DD/YYYY (Airbnb's US export) or already ISO → YYYY-MM-DD; "" when it's neither. */
const isoDate = (raw: string) => {
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);
  if (us) return `${us[3]}-${us[1]!.padStart(2, "0")}-${us[2]!.padStart(2, "0")}`;
  return /^\d{4}-\d{2}-\d{2}$/.test(raw.slice(0, 10)) ? raw.slice(0, 10) : "";
};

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
  for (const r of rows) {
    if (r.every((c) => !c.trim())) continue;
    const type = cell(r, at.type);
    const date = isoDate(cell(r, at.date));
    if (!type || !date) {
      skipped++;
      continue;
    }
    if (/^payout$/i.test(type)) {
      current = {
        reference: cell(r, at.reference),
        date,
        arriving: isoDate(cell(r, at.arriving)),
        paid_out: money(cell(r, at.paidOut)),
        currency: (cell(r, at.currency) || "USD").toUpperCase(),
        lines: [],
      };
      payouts.push(current);
      continue;
    }
    const amount = money(cell(r, at.amount));
    const serviceFee = money(cell(r, at.serviceFee));
    const line: AirbnbLine = {
      type,
      date,
      confirmation_code: cell(r, at.code),
      guest: cell(r, at.guest),
      start: isoDate(cell(r, at.start)),
      end: isoDate(cell(r, at.end)),
      nights: Number(cell(r, at.nights)) || 0,
      listing: cell(r, at.listing),
      amount,
      service_fee: serviceFee,
      fast_pay_fee: money(cell(r, at.fastPay)),
      gross: cell(r, at.gross) ? money(cell(r, at.gross)) : r2(amount + serviceFee),
    };
    (current ? current.lines : unpaid).push(line);
  }
  return { payouts, unpaid, skipped };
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
  const warnings: string[] = [];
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
