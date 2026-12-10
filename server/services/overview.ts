/** Where an API caller starts: who they are, the portfolio, its properties and categories, and what needs doing. */
import { z } from "zod";
import type { DB } from "../db.ts";
import type { Actor } from "../context.ts";
import { listCategories } from "./categories.ts";
import { listProperties } from "./properties.ts";
import { availableYears } from "./reports.ts";
import { RECEIPT_MIN_DOLLARS } from "./receipts.ts";
import { currentPortfolio } from "./portfolios.ts";
import { todoSummary } from "./todo.ts";
import { withSpan } from "../telemetry.ts";

export const overviewInput = z.object({
  include_archived: z.boolean().default(true).describe("Include archived categories (Settings lists them)"),
  todo: z.boolean().default(false).describe("Add each active property's to-do counts"),
});

export function overview(db: DB, actor: Actor, input: z.output<typeof overviewInput>) {
  const properties = listProperties(db);
  return {
    you: { email: actor.user.email, role: actor.user.role, can_write: actor.canWrite },
    /** The portfolio this caller works in; everything below is in it only. */
    portfolio: { name: currentPortfolio(db).name },
    properties,
    categories: listCategories(db, input.include_archived),
    years: availableYears(db),
    /** default dollar threshold for categories with receipt_policy 'threshold' and no receipt_min */
    receipt_min: RECEIPT_MIN_DOLLARS,
    /** each active property's to-do counts (flagged = the review queue) */
    todo: input.todo
      ? properties
          .filter((p) => !p.archived)
          .map((p) => {
            const {
              alerts: _a,
              manager_months: _m,
              occupancy_items: _o,
              possible_duplicate_groups: _d,
              ...counts
            } = withSpan("overview.todo", { "app.property.id": p.id }, () => todoSummary(db, { propertyId: p.id }));
            return { property_id: p.id, property: p.name, ...counts };
          })
      : undefined,
    today: new Date().toISOString().slice(0, 10),
  };
}
