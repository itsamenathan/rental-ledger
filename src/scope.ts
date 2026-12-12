import type { Property } from "./api.ts";

/** URL helpers for the property scope (/<property slug>/… or /all/…, inside the portfolio's basename); see property.tsx. */

/** Pages that accept /all/. Utilities prompts for one property instead of adding them up. */
export const ALL_PAGES = new Set([
  "",
  "months",
  "categories",
  "recurring",
  "transactions",
  "todo",
  "files",
  "utilities",
  "mortgage",
]);

/** The property a URL segment names: its slug, or an old numeric id. */
export const propertyFor = (properties: Property[], seg: string | null | undefined) =>
  seg ? properties.find((p) => p.slug === seg || String(p.id) === seg) : undefined;

/** The portfolio's own pages, outside any property: their links stay as they are. */
const PORTFOLIO_PAGES = ["/settings", "/help"];

/** App path → the same page under property segment `seg` (a property's slug, or "all"); /settings and /help stay. */
export function scopePath(seg: string, to: string) {
  const portfolioPage = PORTFOLIO_PAGES.some((p) => to.startsWith(p) && /^([/?#]|$)/.test(to.slice(p.length)));
  if (!to.startsWith("/") || portfolioPage) return to;
  if (to === "/") return `/${seg}`;
  if (to.startsWith("/?") || to.startsWith("/#")) return `/${seg}${to.slice(1)}`;
  return `/${seg}${to}`;
}

export const propertySettingsPath = (slug: string) => `/${slug}/settings`;
