/**
 * Stripe card fees, from Stripe's payments export (Payments → Export, all columns; "unified_payments.csv"). How the
 * fees are booked is in `payout-fees.ts`.
 *
 * Charges are grouped by payout (`Transfer`, po_…), dated by the payout's last charge. Failed and test-mode charges
 * are skipped. Refunds and disputes are only warnings: the export doesn't say which payout they came out of.
 */
import type { DB } from "../db.ts";
import { badRequest, type Actor } from "../context.ts";
import { parseCsv } from "./csv.ts";
import { isStripeExport, STRIPE_HEADERS as HEADERS } from "./fee-export-headers.ts";
export { isStripeExport } from "./fee-export-headers.ts";
import * as ledger from "./ledger.ts";
import {
  commitPayoutFees,
  DEFAULT_FEE_CATEGORY,
  feeCommitInput,
  feePreviewInput,
  matchPayouts,
  r2,
  statusCounts,
  usd,
  yearTotals,
  type FeePayout,
  type FeeProvider,
} from "./payout-fees.ts";

const STRIPE: FeeProvider = {
  source: "stripe",
  dateNote: (gap) =>
    `The deposit is dated ${Math.abs(gap)} day${Math.abs(gap) === 1 ? "" : "s"} ${gap < 0 ? "before" : "after"} the last charge; Stripe usually pays out 2–7 days after. Check its date.`,
};

// ======================= parsing =======================

export interface StripeCharge {
  id: string;
  date: string;
  amount: number;
  fee: number;
  /** The platform's share of `fee` (e.g. the booking software's), already included in it. */
  application_fee: number;
  refunded: number;
  refunded_date: string | null;
  disputed: number;
  currency: string;
  payout_id: string | null;
  guest: string;
  channel: string;
  stay: string;
  reservation_id: string;
}

export interface ParsedStripe {
  charges: StripeCharge[];
  /** Failed, uncaptured or test-mode rows, left out */
  skipped: number;
}

const money = (raw: string | undefined) => {
  const n = Number((raw ?? "").replace(/[$,\s]/g, ""));
  return Number.isFinite(n) ? n : 0;
};

export function parseStripeCsv(text: string): ParsedStripe {
  const [head, ...rows] = parseCsv(text.replace(/^﻿/, ""));
  if (!head || !isStripeExport(head))
    throw badRequest(
      "This isn't a Stripe payments export: it needs the id, Created date, Amount, Fee and Transfer columns. In Stripe, open Payments and use Export with all columns.",
    );
  const col = (re: RegExp) => head.findIndex((h) => re.test(h.trim()));
  const at = Object.fromEntries(Object.entries(HEADERS).map(([k, re]) => [k, col(re)])) as Record<
    keyof typeof HEADERS,
    number
  >;
  const cell = (r: string[], i: number) => (i >= 0 ? (r[i] ?? "").trim() : "");
  const charges: StripeCharge[] = [];
  let skipped = 0;
  for (const r of rows) {
    const status = cell(r, at.status).toLowerCase();
    const captured = cell(r, at.captured).toLowerCase();
    const mode = cell(r, at.mode).toLowerCase();
    if (status === "failed" || status === "canceled" || captured === "false" || mode === "test") {
      skipped++;
      continue;
    }
    const id = cell(r, at.id);
    const date = cell(r, at.created).slice(0, 10);
    if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      skipped++;
      continue;
    }
    // Hostaway-style descriptions: "Channel: homeaway - Guest: "Ann" - Stay 2026.09.01 -> 2026.09.04 - ..."
    const customer = cell(r, at.customer);
    const channel = /Channel:\s*([^-]+?)\s*-/.exec(customer)?.[1] ?? "";
    const guest = /Guest:\s*"([^"]*)"/.exec(customer)?.[1] ?? "";
    const stay = /Stay\s+(\d{4})\.(\d{2})\.(\d{2})\s*->\s*(\d{4})\.(\d{2})\.(\d{2})/.exec(customer);
    charges.push({
      id,
      date,
      amount: money(cell(r, at.amount)),
      fee: money(cell(r, at.fee)),
      application_fee: money(cell(r, at.appFee)),
      refunded: money(cell(r, at.refunded)),
      refunded_date: cell(r, at.refundedDate).slice(0, 10) || null,
      disputed: money(cell(r, at.disputed)),
      currency: cell(r, at.currency).toLowerCase() || "usd",
      payout_id: cell(r, at.transfer) || null,
      guest,
      channel,
      stay: stay ? `${stay[1]}-${stay[2]}-${stay[3]} → ${stay[4]}-${stay[5]}-${stay[6]}` : "",
      reservation_id: /Reservation Id:\s*(\w+)/i.exec(cell(r, at.description))?.[1] ?? "",
    });
  }
  return { charges, skipped };
}

// ======================= preview =======================

export const stripePreviewInput = feePreviewInput;
export const stripeCommitInput = feeCommitInput;

export interface StripePayout extends FeePayout {
  /** The platform's share of `fees` */
  application_fees: number;
  charges: StripeCharge[];
}

const guestsOf = (cs: StripeCharge[]) => [...new Set(cs.map((c) => c.guest).filter(Boolean))];
const lastDate = (cs: StripeCharge[]) =>
  cs
    .map((c) => c.date)
    .sort()
    .at(-1)!;

export function previewStripe(db: DB, raw: unknown) {
  const input = stripePreviewInput.parse(raw);
  const propertyId = ledger.resolvePropertyId(db, input.property);
  const parsed = parseStripeCsv(input.text);
  const warnings: string[] = [];

  const groups = new Map<string, StripeCharge[]>();
  const pending: StripeCharge[] = [];
  for (const c of parsed.charges) {
    if (c.currency !== "usd") warnings.push(`Charge ${c.id} is in ${c.currency.toUpperCase()}; only USD is imported.`);
    else if (c.payout_id) groups.set(c.payout_id, [...(groups.get(c.payout_id) ?? []), c]);
    else pending.push(c);
    const who = [c.guest, c.reservation_id && `reservation ${c.reservation_id}`].filter(Boolean).join(", ");
    if (c.refunded > 0)
      warnings.push(
        `${usd(c.refunded)} of the ${c.date} charge${who ? ` (${who})` : ""} was refunded${c.refunded_date ? ` on ${c.refunded_date}` : ""}. Stripe takes refunds out of a later payout, so that deposit is smaller: enter the refund as negative Rental Income by hand.`,
      );
    if (c.disputed > 0)
      warnings.push(
        `The ${c.date} charge${who ? ` (${who})` : ""} was disputed (${usd(c.disputed)}). Enter what the dispute took (and its fee) by hand.`,
      );
  }

  const payout = (payoutId: string | null, cs: StripeCharge[]): StripePayout => {
    const gross = r2(cs.reduce((a, c) => a + c.amount, 0));
    const fees = r2(cs.reduce((a, c) => a + c.fee, 0));
    return {
      payout_id: payoutId,
      status: payoutId ? "unmatched" : "pending",
      date: lastDate(cs),
      gross,
      fees,
      application_fees: r2(cs.reduce((a, c) => a + c.application_fee, 0)),
      net: r2(gross - fees),
      guests: guestsOf(cs),
      charges: cs,
      deposit: null,
      imported_ids: [],
      notes: payoutId ? [] : ["Not paid out yet. Import a later export once Stripe has paid these out."],
    };
  };
  const payouts = [...groups].map(([id, cs]) => payout(id, cs));
  matchPayouts(db, STRIPE, propertyId, payouts);
  payouts.sort((a, b) => b.date.localeCompare(a.date));

  return {
    property_id: propertyId,
    payouts: [...payouts, ...(pending.length ? [payout(null, pending)] : [])],
    years: yearTotals(payouts),
    summary: {
      charges: parsed.charges.length,
      skipped: parsed.skipped,
      payouts: payouts.length,
      ...statusCounts(payouts),
      pending: pending.length,
    },
    warnings,
    default_category: DEFAULT_FEE_CATEGORY,
  };
}

// ======================= commit =======================

/** Add the fee expense and the matching income add-back for each chosen payout that is ready. */
export function commitStripe(db: DB, actor: Actor, raw: unknown) {
  return commitPayoutFees(db, actor, STRIPE, raw, (input) => previewStripe(db, input));
}
