/** Everything that needs the user's attention, in one place (the To do page, nav badge and agents). */
import type { DB } from "../db.ts";
import { countTransactions, listTransactions } from "./ledger.ts";
import { possibleDuplicateGroups, withEntries } from "./duplicate-scan.ts";
import { recurring } from "./recurring.ts";
import { managerAttention } from "./manager-statement.ts";
import { occupancyAttention } from "./occupancy-calendar.ts";
import { stateTaxAttention } from "./state-tax.ts";
import { mortgageAttention } from "./loan.ts";
import { withSpan } from "../telemetry.ts";

/** Last month of tax season (April): until then, the To do page asks about last year's receipts. */
const TAX_SEASON_END = 4;

/** Each check is its own span (`todo.<check>`), so a slow To do shows which check costs the time. */
const check = <T>(name: string, fn: () => T) => withSpan(`todo.${name}`, {}, fn);

/** Entries listed on the To do page (the oldest first); `total` still counts every one. */
const TODO_ENTRIES_SHOWN = 500;
/** Possible-duplicate groups listed on the To do page (the newest first). */
const TODO_DUPLICATES_SHOWN = 200;

type TodoOptions = { propertyId?: number; today?: string };

/**
 * The counts (what the nav badge, Overview and agents read) and the pieces the To do page lists, from one pass: the
 * recurring bills are worked out once and the duplicate scan reuses them.
 */
function assemble(db: DB, opts: TodoOptions) {
  const count = (q: Record<string, unknown>) => countTransactions(db, { ...q, property_id: opts.propertyId });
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
  // Mortgages whose payment changed, or whose yearly update is due: enter a newer statement (services/loan.ts).
  const mortgage = check("mortgage", () => mortgageAttention(db, opts));
  // Saved entries that look like each other: one item per group (services/duplicate-scan.ts).
  const duplicateGroups = check("duplicates", () =>
    possibleDuplicateGroups(db, { ...opts, coveredBy: rec.duplicate_alert_ids }),
  );
  const summary = {
    /** what the badge shows: things that are probably wrong or missing */
    total:
      flagged +
      unallocatedNotFlagged +
      recurringWarnings +
      manager.length +
      occupancyItems +
      stateTax.length +
      mortgage.length +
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
    /** properties whose mortgage numbers need a newer lender statement */
    mortgage: mortgage.length,
    mortgage_items: mortgage,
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
  return { summary, rec, duplicateGroups, unallocatedNotFlagged };
}

/** The counts behind the nav badge, Overview and agents' get_todo: never the rows themselves. */
export function todoSummary(db: DB, opts: TodoOptions = {}) {
  return assemble(db, opts).summary;
}

export type TodoSummary = ReturnType<typeof todoSummary>;

/**
 * The To do page: the summary, with the rows behind its groups. `entries` is every flagged entry and every expense
 * with no allocation, each once (an entry that's both is one row), oldest first, at most TODO_ENTRIES_SHOWN of them;
 * its `total` counts them all, like `possible_duplicates.total` counts every group.
 */
export function todoList(db: DB, opts: TodoOptions = {}) {
  const { summary, rec, duplicateGroups, unallocatedNotFlagged } = assemble(db, opts);
  const entries = check("entry_rows", () => {
    const rows = (q: Record<string, unknown>) =>
      listTransactions(db, { ...q, property_id: opts.propertyId, sort: "date_asc", limit: TODO_ENTRIES_SHOWN }).items;
    // the first rows of each list hold the first rows of their union
    const byId = new Map(rows({ needs_review: "true" }).map((tx) => [tx.id, tx]));
    for (const tx of rows({ kind: "expense", allocation: "none", needs_review: "false" })) byId.set(tx.id, tx);
    const items = [...byId.values()]
      .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id)
      .slice(0, TODO_ENTRIES_SHOWN);
    return { total: summary.flagged + unallocatedNotFlagged, items };
  });
  return {
    summary,
    entries,
    /** recurring bills as GET /recurring answers without history: the alerts' series, alerts and suggestions */
    recurring: {
      series: rec.series.map(({ history: _h, expected_months: _e, ...s }) => s),
      alerts: rec.alerts,
      suggestions: rec.suggestions,
    },
    /** as GET /possible-duplicates answers: the newest groups with their entries; `total` counts every group */
    possible_duplicates: {
      total: duplicateGroups.length,
      groups: check("duplicate_rows", () => withEntries(db, duplicateGroups.slice(0, TODO_DUPLICATES_SHOWN))),
    },
  };
}
