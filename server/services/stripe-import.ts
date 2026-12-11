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
import { readDate, readMoney } from "./provider-values.ts";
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
  /** Charges left out because a date or amount in them can't be read, one sentence each */
  unreadable: string[];
}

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
  const unreadable: string[] = [];
  for (const r of rows) {
    const status = cell(r, at.status).toLowerCase();
    const captured = cell(r, at.captured).toLowerCase();
    const mode = cell(r, at.mode).toLowerCase();
    if (status === "failed" || status === "canceled" || captured === "false" || mode === "test") {
      skipped++;
      continue;
    }
    const id = cell(r, at.id);
    if (!id) {
      skipped++;
      continue;
    }
    const date = readDate(cell(r, at.created));
    if (!date) {
      unreadable.push(`Charge ${id}: created "${cell(r, at.created)}" can't be read; left out`);
      continue;
    }
    // An amount that can't be read leaves the charge out (and says so) rather than counting as 0. Empty is 0.
    const bad: string[] = [];
    const money = (name: string, i: number) => {
      const n = readMoney(cell(r, i));
      if (n == null) return 0;
      if (Number.isNaN(n)) bad.push(`${name} "${cell(r, i)}"`);
      return n;
    };
    const amounts = {
      amount: money("amount", at.amount),
      fee: money("fee", at.fee),
      application_fee: money("application fee", at.appFee),
      refunded: money("amount refunded", at.refunded),
      disputed: money("disputed amount", at.disputed),
    };
    const refundedRaw = cell(r, at.refundedDate);
    const refundedDate = refundedRaw ? readDate(refundedRaw) : null;
    if (refundedRaw && !refundedDate) bad.push(`refunded date "${refundedRaw}"`);
    if (bad.length) {
      unreadable.push(`Charge ${id}: ${bad.join(", ")} can't be read; left out`);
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
      ...amounts,
      refunded_date: refundedDate,
      currency: cell(r, at.currency).toLowerCase() || "usd",
      payout_id: cell(r, at.transfer) || null,
      guest,
      channel,
      stay: stay ? `${stay[1]}-${stay[2]}-${stay[3]} → ${stay[4]}-${stay[5]}-${stay[6]}` : "",
      reservation_id: /Reservation Id:\s*(\w+)/i.exec(cell(r, at.description))?.[1] ?? "",
    });
  }
  return { charges, skipped, unreadable };
}

// ======================= preview =======================

export const stripePreviewInput = feePreviewInput;
export const stripeCommitInput = feeCommitInput;

/** A refund the ledger needs a look at: the app shows one row each. */
export interface RefundNotice {
  /**
   * check: neither a deposit nor an entry accounts for it. counted_twice: a smaller deposit does, and there's an entry
   * too. never_paid: its payout was refunded in full, so there should be no entry.
   */
  kind: "check" | "counted_twice" | "never_paid";
  amount: number;
  refunded_date: string | null;
  charge_date: string;
  guest: string;
  reservation_id: string;
  /** The negative income entry to delete (null for "check") */
  entry: { date: string; amount: number } | null;
}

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
  const warnings: string[] = [...parsed.unreadable];
  const whoOf = (c: StripeCharge) =>
    [c.guest, c.reservation_id && `reservation ${c.reservation_id}`].filter(Boolean).join(", ");

  const groups = new Map<string, StripeCharge[]>();
  const pending: StripeCharge[] = [];
  for (const c of parsed.charges) {
    if (c.currency !== "usd") warnings.push(`Charge ${c.id} is in ${c.currency.toUpperCase()}; only USD is imported.`);
    else if (c.payout_id) groups.set(c.payout_id, [...(groups.get(c.payout_id) ?? []), c]);
    else pending.push(c);
    if (c.disputed > 0)
      warnings.push(
        `The ${c.date} charge${whoOf(c) ? ` (${whoOf(c)})` : ""} was disputed (${usd(c.disputed)}). Enter it by hand only if the money left your bank on its own.`,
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
  const unique = (values: string[]) => [...new Set(values.filter(Boolean))].join(", ");
  const notice = (kind: RefundNotice["kind"], group: PayoutRefund[], entry: RefundNotice["entry"]): RefundNotice => {
    const cs = group.map((r) => refunds.get(r)!);
    return {
      kind,
      amount: r2(group.reduce((a, r) => a + r.amount, 0)),
      refunded_date: group[0]!.date,
      charge_date: cs[0]!.date,
      guest: unique(cs.map((c) => c.guest)),
      reservation_id: unique(cs.map((c) => c.reservation_id)),
      entry,
    };
  };
  // Entries to fix first, then refunds to look up; newest first in each.
  const newest = (a: RefundNotice, b: RefundNotice) =>
    (b.refunded_date ?? b.charge_date).localeCompare(a.refunded_date ?? a.charge_date);
  const notices = [
    ...[
      ...checked.doubled.map((d) => notice("counted_twice", d.refunds, d.entry)),
      ...checked.neverPaid.map((d) => notice("never_paid", d.refunds, d.entry)),
    ].sort(newest),
    ...checked.open.map((r) => notice("check", [r], null)).sort(newest),
  ];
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
    refunds: notices,
    warnings,
    default_category: DEFAULT_FEE_CATEGORY,
  };
}

// ======================= commit =======================

/** Add the fee expense and the matching income add-back for each chosen payout that is ready. */
export function commitStripe(db: DB, actor: Actor, raw: unknown) {
  return commitPayoutFees(db, actor, STRIPE, raw, (input) => previewStripe(db, input));
}
