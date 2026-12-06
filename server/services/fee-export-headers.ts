/**
 * The header tests for the payout exports the fee imports read (`stripe-import.ts`, `airbnb-import.ts`). No server
 * imports, so the app's import page (`src/fee-exports.ts`) uses the same tests to switch to the fee import.
 */
import { parseCsv } from "./csv.ts";

export const STRIPE_HEADERS = {
  id: /^id$/i,
  created: /^created( date)?( \(utc\))?$/i,
  amount: /^amount$/i,
  fee: /^fee$/i,
  status: /^status$/i,
  transfer: /^transfer$/i,
  refunded: /^amount refunded$/i,
  refundedDate: /^refunded date( \(utc\))?$/i,
  currency: /^currency$/i,
  captured: /^captured$/i,
  mode: /^mode$/i,
  appFee: /^application fee$/i,
  disputed: /^disputed amount$/i,
  customer: /^customer description$/i,
  description: /^description$/i,
};

export const AIRBNB_HEADERS = {
  date: /^date$/i,
  arriving: /^arriving by date$/i,
  type: /^type$/i,
  code: /^confirmation code$/i,
  start: /^start date$/i,
  end: /^end date$/i,
  nights: /^nights$/i,
  guest: /^guest$/i,
  listing: /^listing$/i,
  reference: /^reference code$/i,
  currency: /^currency$/i,
  amount: /^amount$/i,
  paidOut: /^paid out$/i,
  serviceFee: /^service fee$/i,
  fastPay: /^fast pay fee$/i,
  gross: /^gross earnings$/i,
};

const hasAll = (headers: string[], res: RegExp[]) => res.every((re) => headers.some((h) => re.test(h.trim())));

/** True when the header row is a Stripe payments export. */
export function isStripeExport(headers: string[]) {
  const h = STRIPE_HEADERS;
  return hasAll(headers, [h.id, h.fee, h.transfer, h.created, h.amount]);
}

/** True when the header row is Airbnb's earnings export. */
export function isAirbnbExport(headers: string[]) {
  const h = AIRBNB_HEADERS;
  return hasAll(headers, [h.type, h.paidOut, h.serviceFee, h.date, h.amount]);
}

export type FeeExport = "stripe" | "airbnb";

/** Which payout export a CSV is, from its header row; null for anything else. */
export function feeExportKind(text: string): FeeExport | null {
  const firstLine = text.replace(/^﻿/, "").split(/\r?\n/, 1)[0] ?? "";
  const head = parseCsv(firstLine)[0] ?? [];
  if (isStripeExport(head)) return "stripe";
  if (isAirbnbExport(head)) return "airbnb";
  return null;
}
