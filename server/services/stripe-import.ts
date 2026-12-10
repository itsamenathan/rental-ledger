/**
 * Stripe card fees, from Stripe's payments export (Payments → Export, all columns; "unified_payments.csv"). How the
 * fees are booked is in `payout-fees.ts`.
 *
 * Charges are grouped by payout (`Transfer`, po_…), dated by the payout's last charge. Failed and test-mode charges
 * are skipped. The export doesn't say which payout a refund came out of, so none is ever added: a payout can match a
 * deposit that refunds made smaller (`payout-fees.ts`), and refunds nothing accounts for are warnings, as are disputes.
 */
import type { DB } from "../db.ts";
import { badRequest, type Actor } from "../context.ts";
import { parseCsv } from "./csv.ts";
import { isStripeExport, STRIPE_HEADERS as HEADERS } from "./fee-export-headers.ts";
export { isStripeExport } from "./fee-export-headers.ts";
import * as props from "./properties.ts";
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
  type PayoutRefund,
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
  const propertyId = props.resolvePropertyId(db, input.property);
  const parsed = parseStripeCsv(input.text);
  const warnings: string[] = [];
  const whoOf = (c: StripeCharge) =>
    [c.guest, c.reservation_id && `reservation ${c.reservation_id}`].filter(Boolean).join(", ");
  const chargeName = (c: StripeCharge) => `the ${c.date} charge${whoOf(c) ? ` (${whoOf(c)})` : ""}`;

  const groups = new Map<string, StripeCharge[]>();
  const pending: StripeCharge[] = [];
  for (const c of parsed.charges) {
    if (c.currency !== "usd") warnings.push(`Charge ${c.id} is in ${c.currency.toUpperCase()}; only USD is imported.`);
    else if (c.payout_id) groups.set(c.payout_id, [...(groups.get(c.payout_id) ?? []), c]);
    else pending.push(c);
    if (c.disputed > 0)
      warnings.push(
        `The ${c.date} charge${whoOf(c) ? ` (${whoOf(c)})` : ""} was disputed (${usd(c.disputed)}). If what the dispute took (and its fee) left your bank as its own withdrawal, enter that by hand; a deposit that arrived smaller already counts it.`,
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
  const refunds = new Map<PayoutRefund, StripeCharge>(
    parsed.charges
      .filter((c) => c.currency === "usd" && c.refunded > 0)
      .map((c) => [
        { amount: c.refunded, date: c.refunded_date, charged: c.date, payout_id: c.payout_id, guest: c.guest },
        c,
      ]),
  );
  const checked = matchPayouts(db, STRIPE, propertyId, payouts, [...refunds.keys()]);
  const refundOf = (r: PayoutRefund) => {
    const c = refunds.get(r)!;
    return `${usd(r.amount)} of ${chargeName(c)} was refunded${r.date ? ` on ${r.date}` : ""}`;
  };
  for (const r of checked.open)
    warnings.push(
      `${refundOf(r)}. Check your bank: if the money left as its own withdrawal, enter it as negative Rental Income. If a deposit just arrived smaller, that already counts it, so enter nothing. If it's already in the ledger, don't add it again.`,
    );
  for (const { refunds: both, entry } of checked.doubled)
    warnings.push(
      `${both.map(refundOf).join(" and ")}. A smaller deposit already counts that, but there's also a -${usd(entry.amount)} entry on ${entry.date}. If it's the same money it's counted twice: delete the entry.`,
    );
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
