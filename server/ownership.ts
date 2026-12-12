/**
 * Which portfolio each table's rows belong to, written once per table. Services read and look up portfolio data
 * through `owned` / `ownedId` / `ownedIds`, so another portfolio's row (or id) is simply not there.
 *
 * - `portfolio`: the row has its own `portfolio_id`.
 * - `property`: the row hangs off a property (`property_id`), which belongs to a portfolio.
 * - `parent`: the row hangs off another table's row (a subcategory off its category, an attachment off its entry).
 *
 * Tables outside every portfolio are listed in `NOT_OWNED` with the reason. `server/ownership.test.ts` fails when a
 * table is in neither, and checks every rule against two portfolios' rows; it also fails on a lookup by id of an owned
 * table that doesn't go through `ownedId` / `ownedIds`, unless the line says why with `// unscoped: <reason>`.
 */
import { and, eq, getTableName, inArray, type SQL } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import type { DB } from "./db.ts";
import * as s from "./db/schema.ts";
import { currentPortfolioId } from "./portfolio.ts";

type Rule =
  | { portfolio: SQLiteColumn }
  | { property: SQLiteColumn }
  | { parent: SQLiteTable & { id: SQLiteColumn }; column: SQLiteColumn };

const RULES = [
  [s.properties, { portfolio: s.properties.portfolioId }],
  [s.categories, { portfolio: s.categories.portfolioId }],
  [s.transactions, { portfolio: s.transactions.portfolioId }],
  [s.recurringSeries, { portfolio: s.recurringSeries.portfolioId }],
  [s.recurringDismissals, { portfolio: s.recurringDismissals.portfolioId }],
  [s.possibleDuplicateDismissals, { portfolio: s.possibleDuplicateDismissals.portfolioId }],
  [s.receiptExclusions, { portfolio: s.receiptExclusions.portfolioId }],
  [s.importProfiles, { portfolio: s.importProfiles.portfolioId }],
  [s.pendingUploads, { portfolio: s.pendingUploads.portfolioId }],
  [s.apiKeys, { portfolio: s.apiKeys.portfolioId }],
  [s.invites, { portfolio: s.invites.portfolioId }],
  [s.memberships, { portfolio: s.memberships.portfolioId }],
  // a login's own entries (sign-ins, password changes) have none, and are in no portfolio
  [s.auditLog, { portfolio: s.auditLog.portfolioId }],
  [s.subcategories, { parent: s.categories, column: s.subcategories.categoryId }],
  [s.attachments, { parent: s.transactions, column: s.attachments.transactionId }],
  [s.managerDocuments, { property: s.managerDocuments.propertyId }],
  [s.managerAcknowledgements, { property: s.managerAcknowledgements.propertyId }],
  [s.invoiceRepeatDismissals, { property: s.invoiceRepeatDismissals.propertyId }],
  [s.loans, { property: s.loans.property_id }],
  [s.mortgageStatements, { parent: s.loans, column: s.mortgageStatements.loan_id }],
  [s.utilities, { property: s.utilities.propertyId }],
  [s.utilityReadings, { parent: s.utilities, column: s.utilityReadings.utilityId }],
  [s.bills, { property: s.bills.propertyId }],
  [s.billAmounts, { parent: s.bills, column: s.billAmounts.billId }],
  [s.occupancy, { property: s.occupancy.propertyId }],
  [s.ownerStays, { property: s.ownerStays.propertyId }],
  [s.ownerStayDismissals, { property: s.ownerStayDismissals.propertyId }],
  [s.occupancyCalendarKeeps, { property: s.occupancyCalendarKeeps.propertyId }],
  [s.taxYears, { property: s.taxYears.propertyId }],
  [s.calendarFeeds, { property: s.calendarFeeds.propertyId }],
  [s.calendarEvents, { property: s.calendarEvents.propertyId }],
  [s.stateTaxFilings, { property: s.stateTaxFilings.propertyId }],
] as const satisfies readonly (readonly [SQLiteTable, Rule])[];

/** Tables whose rows belong to no single portfolio, and why. */
export const NOT_OWNED: Record<string, string> = {
  users: "a login can belong to several portfolios (memberships says which)",
  portfolios: "the portfolios themselves; access is by membership",
  sessions: "a login's browser sessions, across its portfolios",
  file_previews: "keyed by stored file, which identical bytes share across portfolios",
};

const rules = new Map<SQLiteTable, Rule>(RULES);

/** A table whose rows belong to a portfolio. */
export type OwnedTable = (typeof RULES)[number][0];

/** Names of the tables with a rule, for the tests. */
export const OWNED_TABLES = RULES.map(([table]) => table);

/** Property ids of the current portfolio, as a subquery. */
function portfolioProperties(db: DB, portfolioId: number) {
  return db.select({ id: s.properties.id }).from(s.properties).where(eq(s.properties.portfolioId, portfolioId));
}

function ownedIn(db: DB, table: SQLiteTable, portfolioId: number): SQL {
  const rule = rules.get(table);
  if (!rule) throw new Error(`No portfolio rule for table ${getTableName(table)} (server/ownership.ts)`);
  if ("portfolio" in rule) return eq(rule.portfolio, portfolioId);
  if ("property" in rule) return inArray(rule.property, portfolioProperties(db, portfolioId));
  return inArray(
    rule.column,
    db
      .select({ id: rule.parent.id })
      .from(rule.parent)
      .where(ownedIn(db, rule.parent, portfolioId)),
  );
}

/** The rows of `table` that belong to the current portfolio. */
export function owned(db: DB, table: OwnedTable): SQL {
  return ownedIn(db, table, currentPortfolioId(db));
}

type WithId = Extract<OwnedTable, { id: SQLiteColumn }>;

/** Row `id` of `table`, if it belongs to the current portfolio: another portfolio's id matches nothing. */
export function ownedId(db: DB, table: WithId, id: number): SQL {
  return and(eq(table.id, id), owned(db, table))!;
}

/** Rows `ids` of `table` that belong to the current portfolio. */
export function ownedIds(db: DB, table: WithId, ids: number[]): SQL {
  return and(inArray(table.id, ids), owned(db, table))!;
}

/** Every row of `table` in portfolio `portfolioId`, whatever the request's: for tests and server-wide work. */
export const ownedBy = (db: DB, table: OwnedTable, portfolioId: number) => ownedIn(db, table, portfolioId);
