import { notInArray } from "drizzle-orm";
import { transactions } from "../db/schema.ts";

/**
 * `transactions.source` of the payout-fee imports' fee and add-back rows (`payout-fees.ts`: Stripe and Airbnb
 * exports), with the name the app shows for each.
 */
export const FEE_SOURCES = { stripe: "Stripe", airbnb: "Airbnb" } as const;
export type FeeSource = keyof typeof FEE_SOURCES;
/** Not one of the fee imports' rows: for anything that matches entries by amount (deposits, bank rows, bills). */
export const notFeeImport = notInArray(transactions.source, Object.keys(FEE_SOURCES));
export const isFeeSource = (source: string | null | undefined): source is FeeSource =>
  source != null && Object.hasOwn(FEE_SOURCES, source);
