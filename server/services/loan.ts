/**
 * A property's mortgage, from the numbers on one lender statement (the property's loan_ fields): the unpaid principal
 * balance after that month's payment, and the payment's principal, interest and escrow.
 *
 * - Overview adds the principal of each month's payment back to net: the payment is booked as one expense, but
 *   principal pays down the loan. The loan is run month by month from the statement, at the rate its interest implies,
 *   so each month a little more of the same payment goes to principal. It's an estimate: an extra payment or a rate
 *   change makes it drift until a newer statement is entered.
 * - To do asks for a newer statement when a mortgage payment in the ledger no longer matches principal + interest +
 *   escrow (the lender changed it, usually after the yearly escrow review), or once the property's update month has
 *   come round since the statement.
 */
import { and, asc, inArray, isNull, sql } from "drizzle-orm";
import type { DB } from "../db.ts";
import { categories, properties, transactions } from "../db/schema.ts";
import { owned } from "../ownership.ts";
import { categoriesInPortfolio } from "./categories.ts";
import { notFeeImport } from "./fee-sources.ts";
import { txInPortfolio } from "./ledger.ts";
import { propertyScope } from "../portfolio.ts";
import { localToday } from "../dates.ts";
import { isMortgagePayments } from "../worksheet.ts";

export interface LoanStatement {
  /** YYYY-MM of the statement's payment */
  month: string;
  /** unpaid principal balance after that payment, cents */
  balance_cents: number;
  principal_cents: number;
  interest_cents: number;
}

const index = (month: string) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
const monthOf = (i: number) => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`;

/**
 * Principal paid in each of `months` (YYYY-MM), in cents. The payment is the statement's principal + interest; the
 * monthly rate is its interest over the balance it was charged on (the balance before the payment). After the
 * statement the loan runs forward a month at a time, interest rounded to cents as a lender does; before it, backward
 * to the balance each payment started from. A payment that doesn't cover the interest pays no principal.
 */
export function principalByMonth(loan: LoanStatement, months: string[]): Map<string, number> {
  const out = new Map<string, number>();
  if (!months.length) return out;
  const p = loan.principal_cents + loan.interest_cents;
  const charged = loan.balance_cents + loan.principal_cents;
  const r = charged > 0 ? loan.interest_cents / charged : 0;
  const anchor = index(loan.month);
  const wanted = months.map(index);
  const first = Math.min(...wanted),
    last = Math.max(...wanted);
  /** balance after month i's payment */
  const after = new Map<number, number>([
    [anchor, loan.balance_cents],
    // the statement's own month is known exactly
    [anchor - 1, charged],
  ]);
  for (let i = anchor + 1; i <= last; i++) {
    const start = after.get(i - 1)!;
    const interest = Math.round(start * r);
    after.set(i, start - Math.min(start, Math.max(0, p - interest)));
  }
  for (let i = anchor - 1; i >= first; i--) {
    const end = after.get(i)!;
    // the balance b that a payment turns into `end`: b - (p - round(b·r)) = end
    after.set(i - 1, p > Math.round(end * r) ? Math.round((end + p) / (1 + r)) : end);
  }
  for (const i of wanted) out.set(monthOf(i), Math.max(0, after.get(i - 1)! - after.get(i)!));
  return out;
}

type LoanRow = {
  id: number;
  name: string;
  date: string;
  balance: number;
  principal: number;
  interest: number;
  escrow: number;
  updateMonth: number | null;
};

/** Properties with a mortgage entered, for one property or every one of the portfolio. */
function loans(db: DB, propertyId?: number, activeOnly = false): LoanRow[] {
  return db
    .select({
      id: properties.id,
      name: properties.name,
      archived: properties.archived,
      date: properties.loanStatementDate,
      balance: properties.loanBalanceCents,
      principal: properties.loanPrincipalCents,
      interest: properties.loanInterestCents,
      escrow: properties.loanEscrowCents,
      updateMonth: properties.loanUpdateMonth,
    })
    .from(properties)
    .where(and(owned(db, properties), propertyScope(db, properties.id, propertyId)))
    .orderBy(asc(properties.name))
    .all()
    .filter((l) => l.date && l.balance != null && l.principal != null && l.interest != null)
    .filter((l) => !activeOnly || !l.archived)
    .map((l) => ({
      ...l,
      date: l.date!,
      balance: l.balance!,
      principal: l.principal!,
      interest: l.interest!,
      escrow: l.escrow ?? 0,
    }));
}

/** Each month's mortgage payments in the ledger (dates from..to), in cents paid, by property. */
function paymentsByMonth(db: DB, propertyIds: number[], from: string, to: string) {
  const mortgageIds = db
    .select({ id: categories.id, name: categories.name, kind: categories.kind })
    .from(categories)
    .where(categoriesInPortfolio(db))
    .all()
    .filter(isMortgagePayments)
    .map((c) => c.id);
  if (!mortgageIds.length || !propertyIds.length) return [];
  const t = transactions;
  const month = sql<string>`substr(${t.date}, 1, 7)`;
  return db
    .select({
      property: t.propertyId,
      month,
      paid: sql<number>`-sum(${t.amountCents})`.mapWith(Number),
      /** the payment to open, when the month has just one */
      transaction_id: sql<number | null>`CASE WHEN count(*) = 1 THEN min(${t.id}) END`,
    })
    .from(t)
    .where(
      and(
        isNull(t.deletedAt),
        txInPortfolio(db),
        inArray(t.categoryId, mortgageIds),
        inArray(t.propertyId, propertyIds),
        sql`${t.date} between ${from} and ${to}`,
        notFeeImport,
      ),
    )
    .groupBy(t.propertyId, month)
    .orderBy(month)
    .all();
}

const statementOf = (l: LoanRow): LoanStatement => ({
  month: l.date.slice(0, 7),
  balance_cents: l.balance,
  principal_cents: l.principal,
  interest_cents: l.interest,
});

/**
 * Principal in each month of `year` that has a mortgage payment in the ledger, for one property or (undefined) every
 * property with a loan, in dollars. A month without a payment counts nothing, so a year before the loan, or a
 * payment not yet made, adds no principal.
 */
export function principalForYear(db: DB, year: number, propertyId?: number): Map<string, number> {
  const rows = loans(db, propertyId);
  const total = new Map<string, number>();
  const paid = paymentsByMonth(
    db,
    rows.map((l) => l.id),
    `${year}-01-01`,
    `${year}-12-31`,
  );
  for (const l of rows) {
    const months = paid.filter((x) => x.property === l.id).map((x) => x.month);
    for (const [m, cents] of principalByMonth(statementOf(l), months)) total.set(m, (total.get(m) ?? 0) + cents / 100);
  }
  return total;
}

export interface MortgageAttention {
  property_id: number;
  property: string;
  /** "payment_changed": a payment differs from the statement's total; "update_due": the update month has come */
  reason: "payment_changed" | "update_due";
  statement_date: string;
  /** principal + interest + escrow on the statement, dollars */
  expected: number;
  /** payment_changed: the latest month that differs, what was paid then, and its entry when it's one */
  month?: string;
  paid?: number;
  transaction_id?: number | null;
  /** update_due: the YYYY-MM the reminder is for */
  due_month?: string;
}

/** Mortgages to update from a newer statement, one item per active property at most (To do). */
export function mortgageAttention(db: DB, opts: { propertyId?: number; today?: string } = {}): MortgageAttention[] {
  const today = opts.today?.slice(0, 10) ?? localToday();
  const rows = loans(db, opts.propertyId, true);
  const earliest = rows.reduce((a, l) => (l.date < a ? l.date : a), today);
  const paid = paymentsByMonth(
    db,
    rows.map((l) => l.id),
    `${earliest.slice(0, 7)}-01`,
    today,
  );
  const out: MortgageAttention[] = [];
  for (const l of rows) {
    const expected = l.principal + l.interest + l.escrow;
    const base = { property_id: l.id, property: l.name, statement_date: l.date, expected: expected / 100 };
    const differs = paid
      .filter((x) => x.property === l.id && x.month >= l.date.slice(0, 7) && x.paid !== expected)
      .at(-1);
    if (differs) {
      out.push({
        ...base,
        reason: "payment_changed",
        month: differs.month,
        paid: differs.paid / 100,
        transaction_id: differs.transaction_id,
      });
      continue;
    }
    if (l.updateMonth == null) continue;
    // the latest time the update month began, on or before today
    const year = Number(today.slice(0, 4)) - (Number(today.slice(5, 7)) < l.updateMonth ? 1 : 0);
    const due = `${year}-${String(l.updateMonth).padStart(2, "0")}`;
    if (l.date.slice(0, 7) < due) out.push({ ...base, reason: "update_due", due_month: due });
  }
  return out;
}
