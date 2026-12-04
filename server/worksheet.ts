/**
 * The tax preparer's rental worksheet (the "Rental & Royalty Income" sheet of their organizer): one per property and
 * year, with a Direct and an Indirect column at full amounts. The preparer does the tax math; this only places the
 * ledger on the sheet. Shared with the app, so no server imports here.
 */

/** The sheet's expense lines, in its order. A category goes on the line it's named after; the rest go under "Other". */
export const WORKSHEET_LINES = [
  "Advertising",
  "Association dues",
  "Auto and travel",
  "Cleaning and maintenance",
  "Commissions",
  "Gardening",
  "Insurance",
  "Legal and professional fees",
  "Licenses and permits",
  "Management fees",
  "Miscellaneous",
  "Mortgage interest",
  "Excess mortgage interest",
  "Other interest",
  "Painting and decorating",
  "Pest control",
  "Plumbing and electrical",
  "Repairs",
  "Supplies",
  "Taxes - real estate",
  "Taxes - other",
  "Telephone",
  "Utilities",
  "Wages and salaries",
] as const;
export type WorksheetLine = (typeof WORKSHEET_LINES)[number];

export const MORTGAGE_LINE: WorksheetLine = "Mortgage interest";
export const REAL_ESTATE_TAX_LINE: WorksheetLine = "Taxes - real estate";
export const INSURANCE_LINE: WorksheetLine = "Insurance";

const byName = new Map<string, WorksheetLine>(WORKSHEET_LINES.map((l) => [l.toLowerCase(), l]));
export const worksheetLine = (category: string): WorksheetLine | null =>
  byName.get(category.trim().toLowerCase()) ?? null;

/**
 * A category whose entries are the mortgage payments (principal, interest and escrow together), which the sheet
 * replaces with the Form 1098 interest and the escrow amounts. Known by name: "Mortgage interest", "Mortgage" or
 * "Mortgage payments". "Excess mortgage interest" is its own line.
 */
export function isMortgagePayments(c: { name: string; kind?: string }) {
  if (c.kind === "income") return false;
  const line = worksheetLine(c.name);
  if (line) return line === MORTGAGE_LINE;
  return /^mortgage( payments?)?$/i.test(c.name.trim());
}

/** The organizer's "Type of property" table. */
export const PROPERTY_TYPES: Record<number, string> = {
  1: "Single family residence",
  2: "Multi-family residence",
  3: "Vacation / short-term rental",
  4: "Commercial",
  5: "Land",
  6: "Royalties",
  7: "Self-rental",
};
