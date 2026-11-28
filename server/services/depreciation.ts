/**
 * Per-expense depreciation tags: an expense the owner marks as depreciated (a couch, a carpet replacement) is kept out
 * of the direct/indirect totals and depreciated on its own schedule on Schedule E line 18, next to the building
 * estimate. This is the app's estimate for the preparer to confirm, not tax advice.
 *
 * Conventions (documented in docs/depreciation.md):
 * - straight line over the class life, no salvage value;
 * - real property (27.5 and 39 years): mid-month convention, from the placed-in-service month;
 * - everything else (3–20 years): half-year convention, a half year in the year placed in service regardless of month.
 * Not handled: MACRS declining-balance rates, bonus/§179 elections, the mid-quarter convention, dispositions, partial
 * sales, basis adjustments, or changes to earlier years' depreciation (see docs/depreciation.md).
 */
import { z } from "zod";
import { badRequest } from "../context.ts";

/** Recovery periods the app knows (MACRS class lives). Anything else is refused. */
export const DEPRECIATION_CLASSES = [3, 5, 7, 10, 15, 20, 27.5, 39] as const;
export type Convention = "mid-month" | "half-year";

/** Real property uses the mid-month convention; personal property uses the half-year convention. */
export function conventionFor(classYears: number): Convention {
  return classYears === 27.5 || classYears === 39 ? "mid-month" : "half-year";
}

/** Straight-line depreciation for one tax year (rounded to cents). `convention` defaults to mid-month (the building). */
export function depreciationForYear(
  basis: number,
  placedInService: string,
  recoveryYears: number,
  year: number,
  convention: Convention = "mid-month",
) {
  const [py, pm] = placedInService.split("-").map(Number) as [number, number];
  if (year < py) return { amount: 0, accumulated_before: 0 };
  const annual = basis / recoveryYears;
  const firstYearFraction = convention === "half-year" ? 0.5 : (12 - pm + 0.5) / 12;
  // Years of depreciation taken by the end of year y: the first year's fraction, then one per year, capped at the life.
  const cumulative = (y: number) => (y < py ? 0 : annual * Math.min(recoveryYears, firstYearFraction + (y - py)));
  return {
    amount: Math.round((cumulative(year) - cumulative(year - 1)) * 100) / 100,
    accumulated_before: Math.round(cumulative(year - 1) * 100) / 100,
  };
}

// ---------- input ----------

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .refine((s) => !Number.isNaN(Date.parse(s + "T00:00:00Z")), "Invalid date");

export const depreciationInput = z
  .object({
    class_years: z
      .number()
      .refine((n) => (DEPRECIATION_CLASSES as readonly number[]).includes(n), {
        message: `class_years must be one of ${DEPRECIATION_CLASSES.join(", ")}`,
      })
      .describe("Recovery period in years: 3, 5, 7, 10, 15, 20 (personal property) or 27.5, 39 (real property)"),
    basis: z
      .number()
      .finite()
      .positive()
      .max(1e9)
      .optional()
      .describe("Depreciable cost in dollars; defaults to the entry's amount (sent without it, the default is stored)"),
    placed_in_service: isoDate
      .optional()
      .describe("Date the item was first used for the rental; defaults to the entry's date"),
  })
  .nullable();

export type DepreciationInput = z.output<typeof depreciationInput>;

/** Refuse a tag that can't depreciate: only expenses (negative amounts) in an expense category. */
export function assertDepreciable(kind: "income" | "expense", amountCents: number) {
  if (kind !== "expense" || amountCents >= 0)
    throw badRequest("Only expenses can be depreciated: pick an expense category and a negative amount.");
}

/**
 * The three stored columns for a depreciation tag. A tagged entry stores all three values explicitly (the basis and
 * the placed-in-service date are snapshots taken when tagged, so later edits to the entry don't move them); untagged
 * entries store nulls.
 */
export function depreciationColumns(
  input: DepreciationInput | undefined,
  entry: { amountCents: number; date: string; kind: "income" | "expense" },
) {
  if (input == null)
    return { depreciationClassYears: null, depreciationBasisCents: null, depreciationPlacedInService: null };
  assertDepreciable(entry.kind, entry.amountCents);
  return {
    depreciationClassYears: input.class_years,
    depreciationBasisCents: Math.round((input.basis ?? Math.abs(entry.amountCents) / 100) * 100),
    depreciationPlacedInService: input.placed_in_service ?? entry.date,
  };
}

/** What the tax report needs per tagged entry, in dollars. */
export interface DepreciationItem {
  transaction_id: number;
  date: string;
  vendor: string;
  category: string;
  description: string;
  class_years: number;
  convention: Convention;
  basis: number;
  placed_in_service: string;
  /** This tax year's depreciation (before rental-use allocation) */
  this_year: number;
  /** Depreciation taken in earlier years, on the same straight-line schedule */
  accumulated_before: number;
  /** direct (rental-only) or indirect (split by rental use %); null entries count as indirect */
  allocation: "direct" | "indirect";
  /** This year's amount that reaches Schedule E line 18 after the rental-use split */
  deductible: number;
}

export const DEPRECIATION_NOTE =
  "Depreciation tags are an estimate for your preparer to confirm: straight line, mid-month for real property (27.5/39 years) and half-year for other classes, from the placed-in-service date. Not handled: MACRS declining-balance rates, bonus or §179 elections, dispositions, and changes to earlier years.";
