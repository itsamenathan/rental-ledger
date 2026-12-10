import { count, eq } from "drizzle-orm";
import type { DB } from "./db.ts";
import { categories, portfolios, properties } from "./db/schema.ts";
import { createCategory } from "./services/categories.ts";
import { createProperty } from "./services/properties.ts";
import { currentPortfolioId, inPortfolio } from "./portfolio.ts";

type NewCategory = {
  name: string;
  kind: "income" | "expense";
  default_allocation: "direct" | "indirect" | null;
};

/**
 * Starter categories for a new portfolio: the lines of the preparer's rental worksheet, so a year's totals copy
 * straight onto it. Each has a default allocation: direct (only for the rental activity) or
 * indirect (operating or maintaining the dwelling: repairs, insurance, utilities, interest, real estate tax), which a
 * single entry can still override. Edit freely in Settings.
 */
export const DEFAULT_CATEGORIES = [
  { name: "Rental Income", kind: "income", default_allocation: null },
  { name: "Advertising", kind: "expense", default_allocation: "direct" },
  { name: "Association dues", kind: "expense", default_allocation: "indirect" },
  { name: "Auto and travel", kind: "expense", default_allocation: "direct" },
  { name: "Cleaning and maintenance", kind: "expense", default_allocation: "direct" },
  { name: "Commissions", kind: "expense", default_allocation: "direct" },
  { name: "Gardening", kind: "expense", default_allocation: "indirect" },
  { name: "Insurance", kind: "expense", default_allocation: "indirect" },
  { name: "Legal and professional fees", kind: "expense", default_allocation: "direct" },
  { name: "Licenses and permits", kind: "expense", default_allocation: "direct" },
  { name: "Management fees", kind: "expense", default_allocation: "direct" },
  { name: "Miscellaneous", kind: "expense", default_allocation: "direct" },
  { name: "Mortgage interest", kind: "expense", default_allocation: "indirect" },
  { name: "Excess mortgage interest", kind: "expense", default_allocation: "indirect" },
  { name: "Other interest", kind: "expense", default_allocation: "indirect" },
  { name: "Painting and decorating", kind: "expense", default_allocation: "indirect" },
  { name: "Pest control", kind: "expense", default_allocation: "indirect" },
  { name: "Plumbing and electrical", kind: "expense", default_allocation: "indirect" },
  { name: "Repairs", kind: "expense", default_allocation: "indirect" },
  { name: "Supplies", kind: "expense", default_allocation: "direct" },
  { name: "Taxes - real estate", kind: "expense", default_allocation: "indirect" },
  { name: "Taxes - other", kind: "expense", default_allocation: "direct" },
  { name: "Telephone", kind: "expense", default_allocation: "indirect" },
  { name: "Utilities", kind: "expense", default_allocation: "indirect" },
  { name: "Wages and salaries", kind: "expense", default_allocation: "direct" },
] as const;

/**
 * At startup: a brand-new install's only portfolio gets its defaults. With several portfolios there's nothing to do
 * (each is seeded when it's created, services/portfolios.ts).
 */
export function seedFirstRun(db: DB) {
  const open = db.select({ id: portfolios.id }).from(portfolios).where(eq(portfolios.archived, false)).limit(2).all();
  if (open.length === 1) inPortfolio(open[0]!.id, () => seedDefaults(db));
}

/** Default categories (or `list`) and a first property for the current portfolio, if it has none. */
export function seedDefaults(db: DB, list: readonly NewCategory[] = DEFAULT_CATEGORIES) {
  const pid = currentPortfolioId(db);
  const hasCategories = db.select({ n: count() }).from(categories).where(eq(categories.portfolioId, pid)).get()!.n > 0;
  if (!hasCategories) list.forEach((c, i) => createCategory(db, null, { ...c, sort_order: i }));
  const hasProperties = db.select({ n: count() }).from(properties).where(eq(properties.portfolioId, pid)).get()!.n > 0;
  if (!hasProperties) createProperty(db, null, { name: process.env.DEFAULT_PROPERTY_NAME ?? "My Rental" });
}
