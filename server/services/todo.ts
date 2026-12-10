/** Everything that needs the user's attention, in one place (the To do page, nav badge and agents). */
import type { DB } from "../db.ts";
import { listTransactions } from "./ledger.ts";
import { possibleDuplicateGroups } from "./duplicate-scan.ts";
import { recurring } from "./recurring.ts";
import { managerAttention } from "./manager-statement.ts";
import { occupancyAttention } from "./occupancy-calendar.ts";
import { stateTaxAttention } from "./state-tax.ts";
import { withSpan } from "../telemetry.ts";

/** Last month of tax season (April): until then, the To do page asks about last year's receipts. */
const TAX_SEASON_END = 4;

/** Each check is its own span (`todo.<check>`), so a slow To do shows which check costs the time. */
const check = <T>(name: string, fn: () => T) => withSpan(`todo.${name}`, {}, fn);

export function todoSummary(db: DB, opts: { propertyId?: number; today?: string } = {}) {
  const count = (q: Record<string, unknown>) =>
    listTransactions(db, { ...q, property_id: opts.propertyId, limit: 1 }).total;
  const rec = check("recurring", () => recurring(db, opts));
  const { flagged, unallocated, unallocatedNotFlagged } = check("entries", () => ({
    flagged: count({ needs_review: "true" }),
    unallocated: count({ kind: "expense", allocation: "none" }),
    // an entry that's flagged and has no allocation is one row on the To do page, so the badge counts it once
    unallocatedNotFlagged: count({ kind: "expense", allocation: "none", needs_review: "false" }),
  }));
  const recurringWarnings = rec.alerts.filter((a) => a.level === "warning").length;
  const recurringNotes = rec.alerts.length - recurringWarnings;
  // Receipts are for the tax year being worked on: last year until the end of April, then this year.
  const now = opts.today ?? new Date().toISOString();
  const taxSeason = Number(now.slice(5, 7)) <= TAX_SEASON_END;
  const receiptsYear = Number(now.slice(0, 4)) - (taxSeason ? 1 : 0);
  // Saved manager statements with entries to add or unexplained differences.
  const manager = check("manager", () => managerAttention(db, { propertyId: opts.propertyId }));
  // Likely owner stays to confirm and guest nights that disagree with the calendar (services/occupancy-calendar.ts).
  const occupancy = check("occupancy", () => occupancyAttention(db, opts));
  const occupancyItems = occupancy.reduce((a, o) => a + o.owner_stays.length + o.guest_nights.length, 0);
  // Quarterly state tax returns due within two weeks or overdue (services/state-tax.ts).
  const stateTax = check("state_tax", () =>
    stateTaxAttention(db, { propertyId: opts.propertyId, today: opts.today?.slice(0, 10) }),
  );
  // Saved entries that look like each other: one item per group (services/duplicate-scan.ts).
  const duplicateGroups = check("duplicates", () =>
    possibleDuplicateGroups(db, { ...opts, coveredBy: rec.duplicate_alert_ids }),
  );
  return {
    /** what the badge shows: things that are probably wrong or missing */
    total:
      flagged +
      unallocatedNotFlagged +
      recurringWarnings +
      manager.length +
      occupancyItems +
      stateTax.length +
      duplicateGroups.length,
    flagged,
    unallocated,
    recurring: recurringWarnings,
    recurring_notes: recurringNotes,
    /** months of manager paperwork that need attention */
    manager: manager.length,
    manager_months: manager,
    /** owner stays to confirm + guest-night months to check */
    occupancy: occupancyItems,
    occupancy_items: occupancy,
    /** groups of saved entries that may be the same one entered twice (list_possible_duplicates has the entries) */
    possible_duplicates: duplicateGroups.length,
    possible_duplicate_groups: duplicateGroups,
    /** unpaid state tax returns due soon or overdue */
    state_tax: stateTax.length,
    state_tax_items: stateTax,
    /** optional: expenses in receipts_year that should have a receipt and don't (services/receipts.ts; not in total) */
    missing_receipts: check("receipts", () => count({ needs_receipt: true, year: String(receiptsYear) })),
    receipts_year: receiptsYear,
    /** true from January to April, when the To do page shows the receipts count */
    tax_season: taxSeason,
    alerts: rec.alerts,
    /** optional: unconfirmed entries that look like a recurring bill (not in total; track_recurring confirms one) */
    recurring_suggestions: rec.suggestions.map(({ transaction_ids, expected_months: _e, ...s }) => ({
      ...s,
      transaction_id: transaction_ids[0],
    })),
  };
}
