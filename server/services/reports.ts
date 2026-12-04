import { and, asc, between, count, desc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { DB } from "../db.ts";
import { categories, occupancy as occupancyTable, ownerStays, properties, transactions } from "../db/schema.ts";
import { listOwnerStays, occupancyRows, type OccupancyRow } from "./owner-stays.ts";
import { compareOccupancyCalendar } from "./occupancy-calendar.ts";
import { needsReceipt } from "./receipts.ts";
import { categoriesInPortfolio, getProperty, resolvePropertyId, txInPortfolio, type Property } from "./ledger.ts";
import { currentPortfolioId, propertyScope } from "../portfolio.ts";
import { getTaxYear, type TaxYear } from "./rental.ts";
import {
  INSURANCE_LINE,
  isMortgagePayments,
  MORTGAGE_LINE,
  PROPERTY_TYPES,
  REAL_ESTATE_TAX_LINE,
  worksheetLine,
  WORKSHEET_LINES,
} from "../worksheet.ts";
import { monthChecklist } from "./recurring.ts";
import { toCsv } from "./csv.ts";

const monthShort = (m: string) =>
  new Date(`${m}-01T00:00:00Z`).toLocaleString("en-US", { month: "short", timeZone: "UTC" });
const r2 = (n: number) => Math.round(n * 100) / 100;
const pct = (n: number) => Math.round(n * 10000) / 10000;

const t = transactions;
const c = categories;
const o = occupancyTable;
const isIncome = eq(c.kind, "income");
const isExpense = eq(c.kind, "expense");

/** sum(amount_cents) over rows matching `cond`, as a positive number when `negate` (expenses are stored negative). */
const sumWhen = (cond: SQL | undefined, negate = false) =>
  sql<number>`coalesce(${negate ? sql`-` : sql``}sum(CASE WHEN ${cond ?? sql`1`} THEN ${t.amountCents} END), 0)`.mapWith(
    Number,
  );

/** Live (not deleted) transactions in [from, to], optionally for one property. */
const liveBetween = (db: DB, from: string, to: string, propertyId?: number) =>
  and(
    isNull(t.deletedAt),
    between(t.date, from, to),
    txInPortfolio(db),
    propertyId ? eq(t.propertyId, propertyId) : undefined,
  );

export function availableYears(db: DB): number[] {
  const txYears = db
    .selectDistinct({ y: sql<number>`CAST(substr(${t.date}, 1, 4) AS INTEGER)`.mapWith(Number) })
    .from(t)
    .where(and(isNull(t.deletedAt), txInPortfolio(db)))
    .all();
  const occYears = db
    .selectDistinct({ y: sql<number>`CAST(substr(${o.month}, 1, 4) AS INTEGER)`.mapWith(Number) })
    .from(o)
    .where(propertyScope(db, o.propertyId))
    .all();
  const stayYears = db
    .selectDistinct({ y: sql<number>`CAST(substr(${ownerStays.startDate}, 1, 4) AS INTEGER)`.mapWith(Number) })
    .from(ownerStays)
    .where(propertyScope(db, ownerStays.propertyId))
    .all();
  return [...new Set([...txYears, ...occYears, ...stayYears].map((r) => r.y))].sort((a, b) => b - a);
}

function totalsBetween(db: DB, from: string, to: string, propertyId?: number) {
  const r = db
    .select({
      income: sumWhen(isIncome),
      expense: sumWhen(isExpense, true),
      direct: sumWhen(and(isExpense, eq(t.allocation, "direct")), true),
      indirect: sumWhen(and(isExpense, eq(t.allocation, "indirect")), true),
      unallocated: sumWhen(and(isExpense, isNull(t.allocation)), true),
      count: count(),
    })
    .from(t)
    .innerJoin(c, eq(c.id, t.categoryId))
    .where(liveBetween(db, from, to, propertyId))
    .get()!;
  return {
    income: r.income / 100,
    expense: r.expense / 100,
    net: (r.income - r.expense) / 100,
    direct: r.direct / 100,
    indirect: r.indirect / 100,
    unallocated: r.unallocated / 100,
    count: r.count,
  };
}

/**
 * A year's occupancy totals. owner_nights come from owner stays where a month has any (occupancyRows), decided per
 * property and month. Months that only have stays add personal nights but not available nights, so they don't
 * change the occupancy rate's denominator.
 */
export function occupancyTotals(db: DB, year: number, propertyId?: number) {
  const rows = occupancyRows(db, { year, propertyId });
  const sum = (f: (r: OccupancyRow) => number) => rows.reduce((a, r) => a + f(r), 0);
  const recorded = rows.filter((r) => r.recorded);
  const r = {
    months: recorded.length,
    available: sum((r) => r.nights_available ?? 0),
    booked: sum((r) => r.nights_booked),
    owner: sum((r) => r.owner_nights),
    check_ins: sum((r) => r.check_ins),
  };
  const rentable = recorded.reduce((a, x) => a + (x.nights_available ?? 0) - x.owner_nights, 0);
  return {
    months_recorded: r.months,
    nights_available: r.available,
    nights_booked: r.booked,
    owner_nights: r.owner,
    check_ins: r.check_ins,
    occupancy_rate: rentable > 0 ? pct(r.booked / rentable) : null,
    avg_stay: r.check_ins > 0 ? r2(r.booked / r.check_ins) : null,
  };
}

/** Per-month occupancy added up over the given rows; nights_booked/available stay null without a saved row. */
function monthOccupancy(rows: OccupancyRow[]) {
  if (!rows.length) return null;
  const recorded = rows.filter((r) => r.recorded);
  return {
    booked: recorded.length ? recorded.reduce((a, r) => a + r.nights_booked, 0) : null,
    owner: rows.reduce((a, r) => a + r.owner_nights, 0),
    available: recorded.length ? recorded.reduce((a, r) => a + (r.nights_available ?? 0), 0) : null,
    check_ins: recorded.reduce((a, r) => a + r.check_ins, 0),
  };
}

/** Overview summary for a calendar year. */
export function summary(db: DB, year: number, propertyId?: number) {
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;
  const live = liveBetween(db, from, to, propertyId);
  const totals = totalsBetween(db, from, to, propertyId);

  const monthExpr = sql<string>`substr(${t.date}, 1, 7)`;
  const monthlyRows = db
    .select({ month: monthExpr, income: sumWhen(isIncome), expense: sumWhen(isExpense, true) })
    .from(t)
    .innerJoin(c, eq(c.id, t.categoryId))
    .where(live)
    .groupBy(monthExpr)
    .all();
  const occRows = occupancyRows(db, { year, propertyId });
  const monthly = Array.from({ length: 12 }, (_, i) => {
    const month = `${year}-${String(i + 1).padStart(2, "0")}`;
    const m = monthlyRows.find((r) => r.month === month);
    const o = monthOccupancy(occRows.filter((r) => r.month === month));
    return {
      month,
      income: (m?.income ?? 0) / 100,
      expense: (m?.expense ?? 0) / 100,
      net: ((m?.income ?? 0) - (m?.expense ?? 0)) / 100,
      nights_booked: o?.booked ?? null,
      owner_nights: o?.owner ?? null,
      nights_available: o?.available ?? null,
    };
  });

  const byCategory = db
    .select({
      category_id: c.id,
      category: c.name,
      kind: c.kind,
      amount: sql<number>`abs(sum(${t.amountCents})) / 100.0`.mapWith(Number),
      count: count(),
      direct: sql<number>`${sumWhen(eq(t.allocation, "direct"), true)} / 100.0`.mapWith(Number),
      indirect: sql<number>`${sumWhen(eq(t.allocation, "indirect"), true)} / 100.0`.mapWith(Number),
    })
    .from(t)
    .innerJoin(c, eq(c.id, t.categoryId))
    .where(live)
    .groupBy(c.id)
    .orderBy(desc(sql`abs(sum(${t.amountCents}))`))
    .all();

  // Who gets paid: the vendor if set, else the subcategory (Acme PM, Electric…), else the category (Mortgage).
  const vendorTotal = sql<number>`-sum(${t.amountCents})`.mapWith(Number);
  const payee = sql<string>`CASE WHEN ${t.vendor} <> '' THEN ${t.vendor} WHEN ${t.subcategory} <> '' THEN ${t.subcategory} ELSE ${c.name} END`;
  const byVendor = db
    .select({ vendor: payee, amount: vendorTotal, count: count() })
    .from(t)
    .innerJoin(c, eq(c.id, t.categoryId))
    .where(and(live, isExpense))
    .groupBy(payee)
    .orderBy(desc(vendorTotal))
    .limit(10)
    .all()
    .map((r) => ({ ...r, amount: r.amount / 100 }));

  // Year-over-year: compare the same date range last year (YTD if this is the current year).
  const today = new Date().toISOString().slice(0, 10);
  const ytdEnd = today.startsWith(String(year)) ? today : to;
  const ytd = totalsBetween(db, from, ytdEnd, propertyId);
  const prevYtd = totalsBetween(db, `${year - 1}-01-01`, `${year - 1}${ytdEnd.slice(4)}`, propertyId);

  const occupancy = occupancyTotals(db, year, propertyId);
  const review = db
    .select({ n: count() })
    .from(t)
    .where(
      and(
        isNull(t.deletedAt),
        eq(t.needsReview, true),
        txInPortfolio(db),
        propertyId ? eq(t.propertyId, propertyId) : undefined,
      ),
    )
    .get()!;

  return {
    year,
    property_id: propertyId ?? null,
    totals,
    comparison: { through: ytdEnd, current: ytd, previous: prevYtd },
    occupancy: {
      ...occupancy,
      revenue_per_booked_night: occupancy.nights_booked ? r2(totals.income / occupancy.nights_booked) : null,
    },
    monthly,
    by_category: byCategory,
    top_vendors: byVendor,
    needs_review: review.n,
    years: availableYears(db),
    /** All-properties view only: each property's share of the year (archived ones only if they have data). */
    by_property: propertyId ? null : propertyBreakdown(db, year),
  };
}

function propertyBreakdown(db: DB, year: number) {
  return db
    .select({ id: properties.id, name: properties.name, archived: properties.archived })
    .from(properties)
    .where(eq(properties.portfolioId, currentPortfolioId(db)))
    .orderBy(properties.archived, properties.name)
    .all()
    .map((p) => {
      const totals = totalsBetween(db, `${year}-01-01`, `${year}-12-31`, p.id);
      const occ = occupancyTotals(db, year, p.id);
      return {
        property_id: p.id,
        property: p.name,
        archived: p.archived,
        ...totals,
        nights_booked: occ.nights_booked,
        occupancy_rate: occ.occupancy_rate,
      };
    })
    .filter((r) => !r.archived || r.count || r.nights_booked);
}

/** Totals for every year with data, newest first (income, expenses, net, nights booked). */
export function yearTotals(db: DB, propertyId?: number) {
  return availableYears(db).map((year) => ({
    year,
    ...totalsBetween(db, `${year}-01-01`, `${year}-12-31`, propertyId),
    nights_booked: occupancyTotals(db, year, propertyId).nights_booked,
  }));
}

// ======================= months & categories =======================

const shiftMonth = (ym: string, n: number) => {
  const i = Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1 + n;
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`;
};

/** One month in detail: totals vs last month / same month last year / 12-month average, per category, bills. */
export function monthDetail(db: DB, ym: string, propertyId?: number) {
  const range = (a: string, b: string) => [`${a}-01`, `${b}-31`] as const;
  const totals = totalsBetween(db, ...range(ym, ym), propertyId);
  const prevMonth = totalsBetween(db, ...range(shiftMonth(ym, -1), shiftMonth(ym, -1)), propertyId);
  const lastYear = totalsBetween(db, ...range(shiftMonth(ym, -12), shiftMonth(ym, -12)), propertyId);
  const trailing = totalsBetween(db, ...range(shiftMonth(ym, -12), shiftMonth(ym, -1)), propertyId);
  const avg = (n: number) => r2(n / 12);

  const monthExpr = sql<string>`substr(${t.date}, 1, 7)`;
  const perCat = db
    .select({
      category_id: c.id,
      month: monthExpr,
      amount: sql<number>`sum(${t.amountCents})`.mapWith(Number),
      count: count(),
    })
    .from(t)
    .innerJoin(c, eq(c.id, t.categoryId))
    .where(liveBetween(db, ...range(shiftMonth(ym, -12), ym), propertyId))
    .groupBy(c.id, monthExpr)
    .all();
  const cats = db
    .select({ id: c.id, name: c.name, kind: c.kind, sort: c.sortOrder })
    .from(c)
    .where(categoriesInPortfolio(db))
    .all();
  const by_category = cats
    .map((cat) => {
      const rows = perCat.filter((r) => r.category_id === cat.id);
      const cur = rows.find((r) => r.month === ym);
      const ly = rows.find((r) => r.month === shiftMonth(ym, -12));
      const prior = rows.filter((r) => r.month < ym).reduce((a, r) => a + r.amount, 0);
      return {
        category_id: cat.id,
        category: cat.name,
        kind: cat.kind,
        amount: (cur?.amount ?? 0) / 100,
        count: cur?.count ?? 0,
        last_year: (ly?.amount ?? 0) / 100,
        avg_12: r2(prior / 1200),
        sort: cat.sort,
      };
    })
    .filter((r) => r.count > 0 || r.avg_12 !== 0)
    .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount) || a.sort - b.sort)
    .map(({ sort: _s, ...r }) => r);

  const occ = monthOccupancy(occupancyRows(db, { month: ym, propertyId }));

  return {
    month: ym,
    property_id: propertyId ?? null,
    totals,
    compare: {
      previous_month: { month: shiftMonth(ym, -1), ...prevMonth },
      same_month_last_year: { month: shiftMonth(ym, -12), ...lastYear },
      avg_12: {
        income: avg(trailing.income),
        expense: avg(trailing.expense),
        net: avg(trailing.net),
      },
    },
    occupancy: occ ? { nights_booked: occ.booked ?? 0, owner_nights: occ.owner, check_ins: occ.check_ins } : null,
    by_category,
    recurring: monthChecklist(db, ym, { propertyId }),
  };
}

/** Category × month grid for a year (with subcategory rows). Amounts are positive for both income and expenses. */
export function categoryMonths(db: DB, year: number, propertyId?: number) {
  const monthExpr = sql<string>`substr(${t.date}, 1, 7)`;
  const grouped = (y: number) =>
    db
      .select({
        category_id: c.id,
        category: c.name,
        kind: c.kind,
        sort: c.sortOrder,
        subcategory: t.subcategory,
        month: monthExpr,
        amount: sql<number>`sum(${t.amountCents})`.mapWith(Number),
        count: count(),
      })
      .from(t)
      .innerJoin(c, eq(c.id, t.categoryId))
      .where(liveBetween(db, `${y}-01-01`, `${y}-12-31`, propertyId))
      .groupBy(c.id, t.subcategory, monthExpr)
      .all();
  const rows = new Map<
    string,
    {
      category_id: number;
      category: string;
      kind: "income" | "expense";
      subcategory: string;
      sort: number;
      months: number[];
      counts: number[];
      total: number;
      prev_total: number;
    }
  >();
  const row = (r: ReturnType<typeof grouped>[number]) => {
    const k = `${r.category_id}|${r.subcategory}`;
    if (!rows.has(k))
      rows.set(k, {
        category_id: r.category_id,
        category: r.category,
        kind: r.kind,
        subcategory: r.subcategory,
        sort: r.sort,
        months: Array(12).fill(0),
        counts: Array(12).fill(0),
        total: 0,
        prev_total: 0,
      });
    return rows.get(k)!;
  };
  const sign = (kind: string) => (kind === "expense" ? -1 : 1);
  for (const r of grouped(year)) {
    const x = row(r);
    const i = Number(r.month.slice(5, 7)) - 1;
    x.months[i] = (sign(r.kind) * r.amount) / 100;
    x.counts[i] = r.count;
    x.total += (sign(r.kind) * r.amount) / 100;
  }
  for (const r of grouped(year - 1)) row(r).prev_total += (sign(r.kind) * r.amount) / 100;
  return {
    year,
    property_id: propertyId ?? null,
    rows: [...rows.values()]
      .map(({ sort: _s, ...r }) => ({ ...r, total: r2(r.total), prev_total: r2(r.prev_total) }))
      .sort(
        (a, b) =>
          (a.kind === b.kind ? 0 : a.kind === "income" ? -1 : 1) ||
          a.category.localeCompare(b.category) ||
          a.subcategory.localeCompare(b.subcategory),
      ),
  };
}

// ======================= tax report =======================

const usdText = (n: number) =>
  (n < 0 ? "-$" : "$") + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** One expense line of the preparer's worksheet; amounts are full (never split by rental days), null = blank. */
export interface WorksheetRow {
  line: string;
  /** the category to open, when exactly one makes up the line */
  category_id: number | null;
  direct: number | null;
  indirect: number | null;
  /** what's behind an amount, each about one column */
  notes: { column: "direct" | "indirect"; text: string }[];
}

interface CategoryAmount {
  category_id: number;
  category: string;
  amount: number;
}

/**
 * The expense side of the worksheet. Each category goes on the line it's named after, the rest under "Other". The
 * mortgage payment categories aren't copied: their line takes the Form 1098 interest, and what escrow paid is added
 * to the real estate tax and insurance lines.
 */
function worksheetRows(
  direct: CategoryAmount[],
  indirect: CategoryAmount[],
  inputs: TaxYear,
  flagged: { category: string; allocation: string | null; amount: number }[],
) {
  const blank = (line: string): WorksheetRow => ({ line, category_id: null, direct: null, indirect: null, notes: [] });
  const lines = new Map<string, WorksheetRow>(WORKSHEET_LINES.map((l) => [l, blank(l)]));
  const other = new Map<string, WorksheetRow>();
  const mortgageCategories = new Set<string>();
  const rowFor = (category: string) => {
    const line = worksheetLine(category);
    if (line) return lines.get(line)!;
    if (!other.has(category)) other.set(category, blank(category));
    return other.get(category)!;
  };
  const add = (row: WorksheetRow, column: "direct" | "indirect", amount: number) => {
    row[column] = r2((row[column] ?? 0) + amount);
  };
  for (const [column, amounts] of [
    ["direct", direct],
    ["indirect", indirect],
  ] as const) {
    for (const x of amounts) {
      if (isMortgagePayments({ name: x.category })) {
        mortgageCategories.add(x.category);
        continue;
      }
      const row = rowFor(x.category);
      row.category_id = x.category_id;
      add(row, column, x.amount);
    }
  }

  const mortgage = lines.get(MORTGAGE_LINE)!;
  if (inputs.mortgage_interest != null) {
    add(mortgage, "indirect", inputs.mortgage_interest);
    mortgage.notes.push({ column: "indirect", text: "Interest from Form 1098" });
  }
  for (const [line, amount] of [
    [REAL_ESTATE_TAX_LINE, inputs.escrow_property_tax],
    [INSURANCE_LINE, inputs.escrow_insurance],
  ] as const) {
    if (!amount) continue;
    const row = lines.get(line)!;
    add(row, "indirect", amount);
    row.notes.push({ column: "indirect", text: `Includes ${usdText(amount)} paid from mortgage escrow` });
  }

  for (const column of ["direct", "indirect"] as const) {
    const byRow = new Map<WorksheetRow, number>();
    for (const f of flagged) {
      if (f.allocation !== column || mortgageCategories.has(f.category)) continue;
      const row = rowFor(f.category);
      byRow.set(row, (byRow.get(row) ?? 0) + f.amount);
    }
    for (const [row, amount] of byRow)
      row.notes.push({
        column,
        text: `${column === "direct" ? "Direct" : "Indirect"} includes ${usdText(amount)} flagged possibly depreciable`,
      });
  }

  const all = [...lines.values(), ...other.values()];
  const total = (column: "direct" | "indirect") => r2(all.reduce((a, x) => a + (x[column] ?? 0), 0));
  return {
    lines: [...lines.values()],
    other: [...other.values()].sort((a, b) => a.line.localeCompare(b.line)),
    totals: { direct: total("direct"), indirect: total("indirect") },
    mortgage_categories: [...mortgageCategories].sort(),
  };
}

/** The worksheet's "General information" and "Personal use" boxes, in its order; blank ones are left out. */
function worksheetGeneral(p: Property, rentalDays: number, personalDays: number) {
  const rows: [string, string | number | null | false][] = [
    ["Description of property", p.name],
    ["Street address", p.address],
    ["City", p.city],
    ["State", p.state],
    ["ZIP code", p.zip],
    ["Type of property", p.property_type != null && `${p.property_type} - ${PROPERTY_TYPES[p.property_type]}`],
    ["Number of days rented", rentalDays],
    ["Number of days personal use", personalDays],
  ];
  return rows
    .filter(([, v]) => v !== null && v !== false && v !== "")
    .map(([label, value]) => ({ label, value: String(value) }));
}

export function taxReport(db: DB, year: number, propertyRef?: number | string) {
  const propertyId = resolvePropertyId(db, propertyRef);
  const property = getProperty(db, propertyId);
  const inputs = getTaxYear(db, propertyId, year);
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;

  const live = liveBetween(db, from, to, propertyId);
  const grouped = (where: SQL | undefined, negate = false) =>
    db
      .select({
        category_id: c.id,
        category: c.name,
        amount: sql<number>`${negate ? sql`-` : sql``}sum(${t.amountCents}) / 100.0`.mapWith(Number),
        count: count(),
      })
      .from(t)
      .innerJoin(c, eq(c.id, t.categoryId))
      .where(and(live, where))
      .groupBy(c.id)
      .orderBy(asc(c.sortOrder), asc(c.name))
      .all();

  const income = grouped(isIncome);
  const direct = grouped(and(isExpense, eq(t.allocation, "direct")), true);
  const indirect = grouped(and(isExpense, eq(t.allocation, "indirect")), true);
  const unmarked = grouped(and(isExpense, isNull(t.allocation)), true);
  const isMortgage = (l: (typeof unmarked)[number]) => isMortgagePayments({ name: l.category });
  // mortgage payments are never copied onto the sheet, so unmarked ones aren't missing from it
  const unallocated = unmarked.filter((l) => !isMortgage(l));
  const sum = (xs: { amount: number }[]) => r2(xs.reduce((a, x) => a + x.amount, 0));

  const payer = sql<string>`CASE WHEN ${t.vendor} = '' THEN '(unspecified)' ELSE ${t.vendor} END`;
  const payerTotal = sql<number>`sum(${t.amountCents})`.mapWith(Number);
  const incomeByPayer = db
    .select({ payer, amount: payerTotal, count: count() })
    .from(t)
    .innerJoin(c, eq(c.id, t.categoryId))
    .where(and(live, isIncome))
    .groupBy(payer)
    .orderBy(desc(payerTotal))
    .all()
    .map((r) => ({ ...r, amount: r.amount / 100 }));

  // ---- rental and personal use ----
  const occ = occupancyTotals(db, year, propertyId);
  const ownerStaysInYear = listOwnerStays(db, { year, property_id: propertyId });
  const rentalDays = inputs.rental_days_override ?? occ.nights_booked;
  const personalDays = inputs.personal_days_override ?? occ.owner_nights;

  // Expenses flagged for the preparer to decide on depreciation. Their amounts stay on the worksheet.
  const possibleDepreciation = db
    .select({
      id: t.id,
      date: t.date,
      vendor: t.vendor,
      description: t.description,
      category: c.name,
      allocation: t.allocation,
      amount: sql<number>`-${t.amountCents} / 100.0`,
      note: t.depreciationNote,
    })
    .from(t)
    .innerJoin(c, eq(c.id, t.categoryId))
    .where(and(live, isExpense, eq(t.possibleDepreciation, true)))
    .orderBy(t.date, t.id)
    .all();

  const { mortgage_categories: mortgageCategories, ...worksheet } = worksheetRows(
    direct,
    indirect,
    inputs,
    possibleDepreciation,
  );

  // ---- mortgage ----
  const paid = sum(direct.concat(indirect, unmarked).filter(isMortgage));
  const mortgage = {
    payments_recorded: paid,
    categories: mortgageCategories,
    interest_1098: inputs.mortgage_interest,
    escrow_property_tax: inputs.escrow_property_tax,
    escrow_insurance: inputs.escrow_insurance,
    /** payments less interest and escrow: principal and anything else; null until the interest is entered */
    remainder:
      paid && inputs.mortgage_interest != null
        ? r2(paid - inputs.mortgage_interest - (inputs.escrow_property_tax ?? 0) - (inputs.escrow_insurance ?? 0))
        : null,
  };

  // ---- checks ----
  const checks: { level: "error" | "warning" | "info"; code: string; message: string; ids?: number[] }[] = [];
  const idsWhere = (where: SQL | undefined) =>
    db
      .select({ id: t.id })
      .from(t)
      .innerJoin(c, eq(c.id, t.categoryId))
      .where(and(live, where))
      .orderBy(t.date)
      .all()
      .map((r) => r.id);
  const review = idsWhere(eq(t.needsReview, true));
  if (review.length)
    checks.push({
      level: "error",
      code: "needs_review",
      message: `${review.length} transaction(s) are flagged for review.`,
      ids: review,
    });
  const unalloc = idsWhere(
    and(
      isExpense,
      isNull(t.allocation),
      inArray(
        c.id,
        unallocated.map((l) => l.category_id),
      ),
    ),
  );
  if (unalloc.length)
    checks.push({
      level: "error",
      code: "unallocated",
      message: `${unalloc.length} expense(s) are not marked direct or indirect, so they are not on the worksheet.`,
      ids: unalloc,
    });
  const noReceipt = idsWhere(needsReceipt());
  if (noReceipt.length)
    checks.push({
      level: "warning",
      code: "missing_receipts",
      message: `${noReceipt.length} expense(s) that should have a receipt have none attached (receipt rules are set per category in Settings → Categories).`,
      ids: noReceipt,
    });
  const missingMonths = Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, "0")}`).filter(
    (m) =>
      m <= new Date().toISOString().slice(0, 7) &&
      !db
        .select({ id: o.id })
        .from(o)
        .where(and(eq(o.propertyId, propertyId), eq(o.month, m)))
        .get(),
  );
  if (missingMonths.length && inputs.rental_days_override == null)
    checks.push({
      level: "warning",
      code: "missing_occupancy",
      message: `No occupancy data for ${missingMonths.join(", ")}. Rental/personal day counts may be incomplete.`,
    });
  if (paid && inputs.mortgage_interest == null)
    checks.push({
      level: "error",
      code: "mortgage_interest",
      message: `Mortgage payments of ${usdText(paid)} are recorded. The worksheet takes the interest from Form 1098, so its mortgage interest line is blank until you enter it for ${year}.`,
    });
  if (paid && (inputs.escrow_property_tax == null || inputs.escrow_insurance == null))
    checks.push({
      level: "warning",
      code: "escrow",
      message: `Enter the property tax and insurance paid from mortgage escrow in ${year} (0 if none), so they reach their own worksheet lines.`,
    });
  if (mortgage.remainder != null && mortgage.remainder < 0)
    checks.push({
      level: "warning",
      code: "mortgage_short",
      message: `The 1098 interest and escrow amounts add up to ${usdText(-mortgage.remainder)} more than the mortgage payments recorded for ${year}. A payment may be missing, or an amount mistyped.`,
    });
  // Before you file: the calendar's guest nights disagree with the saved ones (informational, not on the To do
  // list). Months where a connected calendar doesn't reach back are left out: their stays may just be missing; so
  // are months the user kept ("Keep mine").
  const vsCalendar = compareOccupancyCalendar(db, { property_id: propertyId, year });
  const differ = vsCalendar.months.filter((m) => m.status === "differs" && !m.incomplete.length && !m.kept);
  if (differ.length && inputs.rental_days_override == null) {
    const detail = differ.map(
      (m) => `${monthShort(m.month)} ${m.calendar!.nights_booked} vs ${m.stored?.nights_booked ?? "none"}`,
    );
    checks.push({
      level: "info",
      code: "calendar_nights_differ",
      message: `Before you file: the booking calendar's guest nights differ from the saved occupancy in ${differ.length} month(s) (calendar vs saved: ${detail.join(", ")}). Review them on the Occupancy page; direct bookings that aren't on the calendar are a good reason to keep yours.`,
    });
  }
  if (possibleDepreciation.length)
    checks.push({
      level: "info",
      code: "possible_depreciation",
      message: `${possibleDepreciation.length} expense(s) are flagged as possibly depreciable. Their amounts are still in the totals; the preparer decides whether to depreciate them.`,
      ids: possibleDepreciation.map((r) => r.id),
    });
  if (worksheet.other.length)
    checks.push({
      level: "info",
      code: "other_categories",
      message: `Listed under "Other": ${worksheet.other.map((x) => x.line).join(", ")}. To put a category on one of the worksheet's lines, give it that line's name.`,
    });

  return {
    year,
    property,
    inputs,
    general: worksheetGeneral(property, rentalDays, personalDays),
    income: { total: sum(income), by_category: income, by_payer: incomeByPayer },
    worksheet,
    /** Expenses not marked direct or indirect: left off the worksheet */
    unallocated: { total: sum(unallocated), by_category: unallocated },
    use: {
      rental_days: rentalDays,
      personal_days: personalDays,
      source: inputs.rental_days_override != null || inputs.personal_days_override != null ? "override" : "occupancy",
      /** dated personal-use stays with nights in this year (first night → checkout day) */
      owner_stays: ownerStaysInYear.map((s) => ({
        start_date: s.start_date,
        end_date: s.end_date,
        nights_in_year: s.nights_in_year,
        kind: s.kind,
      })),
    },
    mortgage,
    /** Expenses flagged as possibly depreciable (preparer to decide); amounts are included on the worksheet */
    possible_depreciation: possibleDepreciation,
    checks,
    disclaimer: "Figures gathered from your records for your tax preparer, who decides the tax treatment.",
  };
}

/** The tax report as a flat CSV for the preparer: the worksheet's boxes, in its order. */
export function taxReportCsv(r: ReturnType<typeof taxReport>) {
  const rows: Record<string, unknown>[] = [];
  const push = (section: string, item: string, values: Record<string, unknown> = {}) =>
    rows.push({ section, item, ...values });
  push("General information", "Tax year", { notes: r.year });
  for (const g of r.general) push("General information", g.label, { notes: g.value });
  push("Income", "Rents received", { amount: r.income.total });
  for (const l of r.income.by_category)
    push("Income by category", l.category, { amount: l.amount, notes: `${l.count} transactions` });
  for (const l of r.income.by_payer)
    push("Income by payer", l.payer, { amount: l.amount, notes: `${l.count} payouts` });
  for (const [section, list] of [
    ["Expenses", r.worksheet.lines],
    ["Other expenses", r.worksheet.other],
  ] as const)
    for (const l of list)
      push(section, l.line, { direct: l.direct, indirect: l.indirect, notes: l.notes.map((n) => n.text).join("; ") });
  push("Expenses", "Total", r.worksheet.totals);
  for (const l of r.unallocated.by_category) push("Not marked direct or indirect", l.category, { amount: l.amount });
  for (const e of r.possible_depreciation)
    push("Possibly depreciable (preparer to decide)", `${e.description || e.vendor || e.category} (#${e.id})`, {
      amount: e.amount,
      notes: [e.date, e.category, e.allocation ?? "unallocated", e.note].filter(Boolean).join("; "),
    });
  if (r.inputs.notes) push("Notes from the owner", "Notes", { notes: r.inputs.notes });
  for (const ch of r.checks) push("Checks", ch.code, { notes: ch.message });
  return toCsv(rows, ["section", "item", "amount", "direct", "indirect", "notes"]);
}
