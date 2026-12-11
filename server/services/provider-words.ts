/**
 * Words read from bank and provider files that the server and the app both act on. Shared with the app (the CSV import
 * page, the Manager page), so it imports nothing.
 */

const OUTFLOW_WORDS = /^(debit|dr|d|withdrawal|withdraw|charge|purchase|sale|out|payment sent|fee|-)$/i;

/** The values of a CSV's in/out column that mean money went out; the rest of that column is money in. */
export const outflowValues = (values: string[]) => values.filter((v) => OUTFLOW_WORDS.test(v.trim()));

export type ChannelKind = "airbnb" | "vrbo" | "direct" | "other";

/** A reservation's booking channel as the manager's statement writes it ("Airbnb", "HomeAway", "Booking Engine"…). */
export function channelKind(channel: string): ChannelKind {
  if (/airbnb/i.test(channel)) return "airbnb";
  if (/vrbo|homeaway/i.test(channel)) return "vrbo";
  if (/booking ?engine|direct/i.test(channel)) return "direct";
  return "other";
}
