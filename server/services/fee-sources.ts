import { notInArray } from "drizzle-orm";
import { transactions } from "../db/schema.ts";
import { FEE_SOURCES } from "./provider-words.ts";

export { FEE_SOURCES, isFeeSource, type FeeSource } from "./provider-words.ts";

/** Not one of the fee imports' rows: for anything that matches entries by amount (deposits, bank rows, bills). */
export const notFeeImport = notInArray(transactions.source, Object.keys(FEE_SOURCES));
