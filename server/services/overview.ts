/** Where an API caller starts: who they are, the portfolio, its properties and categories, and what needs doing. */
import type { DB } from "../db.ts";
import type { Actor } from "../context.ts";
import { listCategories, listProperties } from "./ledger.ts";
import { availableYears } from "./reports.ts";
import { RECEIPT_MIN_DOLLARS } from "./receipts.ts";
import { currentPortfolio } from "./portfolios.ts";
import { todoSummary } from "./todo.ts";

export function overview(db: DB, actor: Actor) {
  const properties = listProperties(db);
  return {
    you: { email: actor.user.email, role: actor.user.role, can_write: actor.canWrite },
    /** The portfolio this caller works in; everything below is in it only. */
    portfolio: { name: currentPortfolio(db).name },
    properties,
    categories: listCategories(db, false),
    years: availableYears(db),
    /** default dollar threshold for categories with receipt_policy 'threshold' and no receipt_min */
    receipt_min: RECEIPT_MIN_DOLLARS,
    /** each active property's to-do counts (flagged = the review queue) */
    todo: properties
      .filter((p) => !p.archived)
      .map((p) => {
        const {
          alerts: _a,
          manager_months: _m,
          occupancy_items: _o,
          possible_duplicate_groups: _d,
          ...counts
        } = todoSummary(db, { propertyId: p.id });
        return { property_id: p.id, property: p.name, ...counts };
      }),
    today: new Date().toISOString().slice(0, 10),
  };
}
