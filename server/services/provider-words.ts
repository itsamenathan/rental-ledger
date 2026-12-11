/**
 * Words read from bank and provider files, or written by their imports, that the server and the app both act on. Shared with the app (the CSV import
 * page, the Manager page), so it imports nothing.
 */

const OUTFLOW_WORDS = /^(debit|dr|d|withdrawal|withdraw|charge|purchase|sale|out|payment sent|fee|-)$/i;

/** The values of a CSV's in/out column that mean money went out; the rest of that column is money in. */
export const outflowValues = (values: string[]) => values.filter((v) => OUTFLOW_WORDS.test(v));

export type ChannelKind = "airbnb" | "vrbo" | "direct" | "other";

/** A reservation's booking channel as the manager's statement writes it ("Airbnb", "HomeAway", "Booking Engine"…). */
export function channelKind(channel: string): ChannelKind {
  if (/airbnb/i.test(channel)) return "airbnb";
  if (/vrbo|homeaway/i.test(channel)) return "vrbo";
  if (/booking ?engine|direct/i.test(channel)) return "direct";
  return "other";
}

/**
 * `transactions.source` of the payout-fee imports' fee and add-back rows (`payout-fees.ts`: Stripe and Airbnb
 * exports), with the name the app shows for each.
 */
export const FEE_SOURCES = { stripe: "Stripe", airbnb: "Airbnb" } as const;
export type FeeSource = keyof typeof FEE_SOURCES;
export const isFeeSource = (source: string | null | undefined): source is FeeSource =>
  source != null && Object.hasOwn(FEE_SOURCES, source);

/** Added to a fee row's description when a refund came out of its payout (its gross is then what was left). */
export const REFUNDED_MARK = " (after a refund)";
