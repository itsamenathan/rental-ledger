import { z } from "zod";
import * as reports from "../services/reports.ts";
import * as recurring from "../services/recurring.ts";
import * as rental from "../services/rental.ts";
import * as stateTax from "../services/state-tax.ts";
import { todoList, todoSummary } from "../services/todo.ts";
import { preparerPackage, preparerWorksheet } from "../services/preparer.ts";
import { worksheetSvg } from "../services/worksheet-pdf.ts";
import {
  csvDownload,
  defineOp,
  disposition,
  Download,
  id,
  thisYear,
  yearField,
  yearOrThis,
  zipDownload,
} from "./define.ts";

const year = yearField;
const quarter = z.number().int().min(1).max(4);

// ---- reports ----

export const getSummary = defineOp({
  name: "get_summary",
  area: "reports",
  description:
    "Income/expense totals, monthly breakdown, category and vendor totals, occupancy and year-over-year comparison.",
  input: z.object({ year: yearOrThis }),
  property: "scope",
  readOnly: true,
  rest: { method: "GET", path: "/reports/summary", doc: "?year=" },
  run: ({ db }, { year, property_id }) => reports.summary(db, thisYear(year), property_id),
});

export const monthSummary = defineOp({
  name: "month_summary",
  area: "reports",
  description:
    "One month in detail: income/expenses/net vs previous month, same month last year and 12-month average; totals per category; and the recurring-bill checklist (paid / missing / upcoming).",
  input: z.object({ month: z.string().optional().describe("YYYY-MM") }),
  property: "scope",
  readOnly: true,
  rest: {
    method: "GET",
    path: "/reports/month",
    doc: "?month=YYYY-MM month totals vs last month/last year/12-mo avg, per category, bill checklist",
  },
  run: ({ db }, { month, property_id }) => reports.monthDetail(db, recurring.assertMonth(month), property_id),
});

export const yearTotals = defineOp({
  name: "year_totals",
  area: "reports",
  description: "Income, expenses (direct/indirect), net and nights booked for every year with data.",
  property: "scope",
  readOnly: true,
  rest: { method: "GET", path: "/reports/years", doc: "totals per year" },
  run: ({ db }, { property_id }) => reports.yearTotals(db, property_id),
});

export const categoryByMonth = defineOp({
  name: "category_by_month",
  area: "reports",
  description:
    "Category × month grid for a year (one row per category + subcategory, 12 monthly amounts, year total and prior-year total). Amounts are positive for income and expenses.",
  input: z.object({ year: yearOrThis }),
  property: "scope",
  readOnly: true,
  rest: { method: "GET", path: "/reports/categories", doc: "?year= category (+ subcategory) × month grid" },
  run: ({ db }, { year, property_id }) => reports.categoryMonths(db, thisYear(year), property_id),
});

export const getTaxReport = defineOp({
  name: "get_tax_report",
  area: "reports",
  description:
    "Year-end figures for the tax preparer's rental worksheet: general information, rents received, every expense line with Direct and Indirect amounts, other categories, mortgage and escrow, possibly depreciable entries and data-quality checks.",
  input: z.object({ year: yearOrThis }),
  property: "one",
  readOnly: true,
  rest: {
    method: "GET",
    path: "/reports/tax",
    doc:
      "?year= the preparer's rental worksheet: general, income, worksheet.lines ({line, direct, indirect}, full " +
      "amounts), worksheet.other, mortgage, checks",
  },
  run: ({ db }, { year, property_id }) => reports.taxReport(db, thisYear(year), property_id),
});

export const taxReportCsv = defineOp({
  name: "tax_report_csv",
  area: "reports",
  mcp: false,
  readOnly: true,
  input: z.object({ year: yearOrThis }),
  property: "one",
  rest: { method: "GET", path: "/reports/tax.csv", doc: "?year= the tax report as CSV" },
  run: ({ db }, { year, property_id }) => {
    const r = reports.taxReport(db, thisYear(year), property_id);
    return csvDownload(reports.taxReportCsv(r), `tax-report-${r.year}.csv`);
  },
});

export const taxWorksheetPdf = defineOp({
  name: "tax_worksheet_pdf",
  area: "reports",
  mcp: false,
  readOnly: true,
  input: z.object({ year: yearOrThis, download: z.string().optional() }),
  property: "one",
  rest: {
    method: "GET",
    path: "/reports/tax-worksheet.pdf",
    doc: "?year= the filled worksheet alone; download=1 saves it, else it opens",
  },
  run: async ({ db }, { year, download, property_id }) => {
    const w = await preparerWorksheet(db, thisYear(year), property_id);
    return new Download(new Uint8Array(w.data), {
      "Content-Type": "application/pdf",
      "Content-Disposition": disposition(download ? "attachment" : "inline", w.filename),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    });
  },
});

export const taxWorksheetSvg = defineOp({
  name: "tax_worksheet_svg",
  area: "reports",
  mcp: false,
  readOnly: true,
  input: z.object({ year: yearOrThis }),
  property: "one",
  rest: { method: "GET", path: "/reports/tax-worksheet.svg", doc: "?year= a picture of the worksheet's first page" },
  run: async ({ db }, { year, property_id }) =>
    new Download(await worksheetSvg(reports.taxReport(db, thisYear(year), property_id)), {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      "Cache-Control": "no-store",
    }),
});

export const taxPackage = defineOp({
  name: "tax_package",
  area: "reports",
  mcp: false,
  readOnly: true,
  input: z.object({ year: yearOrThis }),
  property: "one",
  rest: {
    method: "GET",
    path: "/reports/tax-package.zip",
    doc: "?year= for the tax preparer: filled worksheet PDF, Summary.txt, CSVs, receipts",
  },
  run: async ({ db, actor }, { year, property_id }) =>
    zipDownload(await preparerPackage(db, actor, thisYear(year), property_id)),
});

// ---- tax-year inputs ----

export const getTaxYear = defineOp({
  name: "get_tax_year",
  area: "reports",
  mcp: false,
  readOnly: true,
  input: z.object({ year }),
  property: "one",
  rest: { method: "GET", path: "/tax-years/:year", doc: "Form 1098 interest, escrow and notes for a year" },
  run: ({ db }, { year, property_id }) => rental.getTaxYear(db, property_id, year),
});

export const setTaxYearInputs = defineOp({
  name: "set_tax_year_inputs",
  area: "reports",
  description:
    "Set per-year tax inputs: Form 1098 mortgage interest, property tax and insurance paid from escrow, and notes for the preparer. Days rented and personal use days come from occupancy (set_occupancy, owner stays).",
  input: rental.taxYearInput,
  property: "one",
  rest: {
    method: "PUT",
    path: "/tax-years/:year",
    doc:
      "{mortgage_interest, escrow_property_tax, escrow_insurance, notes}; days rented and personal use come from " +
      "occupancy",
  },
  run: ({ db, actor }, input) => rental.setTaxYear(db, actor, input),
});

// ---- quarterly state sales tax ----

export const getStateTax = defineOp({
  name: "get_state_tax",
  area: "reports",
  description:
    "Quarterly state sales tax for one property. With year only: the four quarters. With quarter too: that " +
    "quarter. Each has the gross to file (owner payouts of non-Airbnb, non-cancelled reservations by check-out " +
    "date, from saved manager statements; listed in reservations), taxes_collected (cross-check only), the due " +
    "date, status (paid | open | overdue | in_progress), warnings (e.g. a month without a saved statement, so " +
    "the gross is incomplete), the payment if recorded, the Location ID, and candidates (Taxes expenses that " +
    "could be linked as the payment).",
  input: z.object({ year: yearOrThis, quarter: quarter.optional() }),
  property: "one",
  readOnly: true,
  rest: [
    { method: "GET", path: "/state-tax", doc: "?year= the four quarters: gross, due date, status, payment" },
    { method: "GET", path: "/state-tax/:year/:quarter", doc: "one quarter, with the reservations behind its gross" },
  ],
  run: ({ db }, { year, quarter, property_id }) =>
    stateTax.stateTax(db, { property_id, year: thisYear(year), quarter }),
});

export const markStateTaxPaid = defineOp({
  name: "mark_state_tax_paid",
  area: "reports",
  description:
    "Record a quarter's state tax return as paid. Creates the ledger expense (category Taxes or Taxes - other, no subcategory, " +
    "direct, negative amount) and links it. If the payment is already in the ledger, use link_state_tax_expense " +
    "instead. Sending the same payment twice is safe; a different payment for a paid quarter is refused until " +
    "clear_state_tax_paid.",
  input: stateTax.markPaidInput,
  property: "one",
  mcp: { omit: ["transaction_id", "upload_ids"] },
  rest: {
    method: "POST",
    path: "/state-tax/:year/:quarter/paid",
    doc: "{paid_date, amount_paid, gross_filed?, confirmation?, upload_ids?, transaction_id?}",
  },
  run: ({ db, actor }, input) => stateTax.markStateTaxPaid(db, actor, input),
});

export const linkStateTaxExpense = defineOp({
  name: "link_state_tax_expense",
  area: "reports",
  description:
    "Mark a quarter paid by linking an expense already in the ledger (see candidates from get_state_tax), " +
    "instead of creating a new one. The paid date and amount default to the expense's.",
  input: stateTax.markPaidInput.extend({ transaction_id: id.describe("The Taxes expense that paid the quarter") }),
  property: "one",
  mcp: { omit: ["upload_ids", "category"] },
  rest: {
    method: "POST",
    path: "/state-tax/:year/:quarter/link",
    doc: "{transaction_id, confirmation?, gross_filed?} link an existing Taxes expense as the payment",
  },
  run: ({ db, actor }, input) => stateTax.markStateTaxPaid(db, actor, input),
});

export const clearStateTaxPaid = defineOp({
  name: "clear_state_tax_paid",
  area: "reports",
  description:
    "Undo marking a quarter paid. The linked expense stays in the ledger unless trash_expense=true (moves it to " +
    "the trash, restorable). Only with the user's OK.",
  input: stateTax.clearInput,
  property: "one",
  rest: {
    method: "DELETE",
    path: "/state-tax/:year/:quarter/paid",
    doc: "?trash_expense=true also trashes the linked expense",
  },
  run: ({ db, actor }, input) => stateTax.clearStateTaxPaid(db, actor, input),
});

export const setStateTaxLocationId = defineOp({
  name: "set_state_tax_location_id",
  area: "reports",
  description:
    "Set the property's state sales-tax Location ID (shown on the quarter report; turns on To do reminders).",
  input: z.object({ location_id: z.string().trim().max(50) }),
  property: "one",
  rest: { method: "PUT", path: "/state-tax/location", doc: "{location_id}" },
  run: ({ db, actor }, input) => stateTax.setLocationId(db, actor, input),
});

// ---- To do and recurring bills ----

export const getTodo = defineOp({
  name: "get_todo",
  area: "todo",
  description:
    "The user's to-do list: counts of flagged entries, expenses with no direct/indirect set, recurring-bill alerts (missing, duplicate, changed), possible_duplicates (groups of saved entries with the same amount a few days apart: list_possible_duplicates), expenses in receipts_year (last year until the end of April) that should have a receipt and don't (per category receipt rules and never-ask names; list them with search_transactions needs_receipt=true), plus the recurring alerts themselves, and occupancy_items: likely owner stays to confirm (add_owner_stay or dismiss_owner_stay_candidate, after asking the user) and ended months where the booking calendar's guest nights differ from the saved occupancy (apply_calendar_to_occupancy, or keep_occupancy_numbers when the user says the saved numbers are right), and recurring_suggestions: entries that look like a recurring bill nobody has confirmed (ask the user, then track_recurring with its transaction_id). Use search_transactions (needs_review=true, allocation=none) for the entries.",
  property: "scope",
  readOnly: true,
  rest: {
    method: "GET",
    path: "/todo",
    doc: "to-do counts (flagged, unallocated, recurring alerts, missing receipts)",
  },
  run: ({ db }, { property_id }) => todoSummary(db, { propertyId: property_id }),
});

/** The To do page: the summary with the rows behind it, in one pass. Agents read get_todo and the lists it names. */
export const getTodoList = defineOp({
  name: "get_todo_list",
  area: "todo",
  property: "scope",
  readOnly: true,
  mcp: false,
  rest: {
    method: "GET",
    path: "/todo/list",
    doc:
      "the To do page: {summary (as GET /todo), entries {total, items: flagged entries and expenses with no " +
      "allocation, each once, oldest 500}, recurring {series, alerts, suggestions}, possible_duplicates {total, " +
      "groups: the newest 200 with their entries}}",
  },
  run: ({ db }, { property_id }) => todoList(db, { propertyId: property_id }),
});

export const getRecurring = defineOp({
  name: "get_recurring",
  area: "todo",
  description:
    "Recurring bills/income (cadence, typical amount, next due date, status) and alerts: missing payments, possible duplicates, amount changes. Use this to answer 'am I missing anything?'. A bill is a stored series that entries are payments of (their recurring_id); new entries join the one they match. `suggestions` are unconfirmed entries that look like a bill: ask the user, then track_recurring.",
  input: z.object({ include_history: z.boolean().default(true).describe("Each bill's payments month by month") }),
  property: "scope",
  readOnly: true,
  mcp: { defaults: { include_history: false } },
  rest: {
    method: "GET",
    path: "/recurring",
    doc:
      "recurring bills (stored series; entries carry recurring_id) + suggestions (unconfirmed entries that look like " +
      "a bill) + alerts (missing, duplicate, changed)",
  },
  run: ({ db }, { include_history, property_id }) =>
    recurring.recurringBills(db, { propertyId: property_id, includeHistory: include_history }),
});

export const trackRecurring = defineOp({
  name: "track_recurring",
  area: "todo",
  description:
    "Confirm that an entry (and the unlinked ones with the same property, category, vendor and subcategory) is a recurring bill, or with tracked=false that they are not one. Use it for a suggestion from get_recurring. Only do this when the user confirms.",
  input: recurring.trackInput,
  rest: {
    method: "POST",
    path: "/recurring/series",
    status: 201,
    doc: "{transaction_id, cadence?, name?, tracked?} confirm a bill (tracked=false: not a bill)",
  },
  run: ({ db, actor }, input) => recurring.trackSeries(db, actor, input),
});

const seriesId = z.number().int().describe("From get_recurring");

export const updateRecurring = defineOp({
  name: "update_recurring",
  area: "todo",
  description:
    "Change a recurring bill: its name, cadence, or tracked (false = stop tracking it, true = track it again). Only do this when the user confirms.",
  input: z.object({ series_id: seriesId, ...recurring.seriesPatch.shape }),
  rest: {
    method: "PATCH",
    path: "/recurring/series/:id",
    params: { id: "series_id" },
    doc: "{name?, cadence?, tracked?}",
  },
  run: ({ db, actor }, { series_id, ...patch }) => recurring.updateSeries(db, actor, series_id, patch),
});

export const deleteRecurring = defineOp({
  name: "delete_recurring",
  area: "todo",
  description:
    "Delete a recurring bill: its payments stay in the ledger but stop belonging to it, and its 'nothing was due' notes go. To stop being reminded about a bill that ended, prefer update_recurring tracked=false. Only do this when the user confirms.",
  input: z.object({ series_id: seriesId }),
  destructive: true,
  rest: {
    method: "DELETE",
    path: "/recurring/series/:id",
    params: { id: "series_id" },
    doc: "unlinks its entries and removes it",
  },
  run: ({ db, actor }, { series_id }) => recurring.deleteSeries(db, actor, series_id),
});

export const dismissRecurring = defineOp({
  name: "dismiss_recurring",
  area: "todo",
  description:
    "Mark a month's alert for a recurring bill as fine (nothing was due / not a duplicate). To stop tracking the whole bill use update_recurring with tracked=false. Only do this when the user confirms.",
  input: recurring.dismissInput,
  rest: {
    method: "POST",
    path: "/recurring/dismissals",
    status: 201,
    doc: '{series_id, month} "fine this month"; DELETE /:id undoes',
  },
  run: ({ db, actor }, input) => recurring.dismiss(db, actor, input),
});

export const undismissRecurring = defineOp({
  name: "undismiss_recurring",
  area: "todo",
  mcp: false,
  input: z.object({ id }),
  rest: { method: "DELETE", path: "/recurring/dismissals/:id" },
  run: ({ db, actor }, { id }) => recurring.undismiss(db, actor, id),
});

export const reportOperations = [
  getSummary,
  monthSummary,
  yearTotals,
  categoryByMonth,
  getTaxReport,
  taxReportCsv,
  taxWorksheetPdf,
  taxWorksheetSvg,
  taxPackage,
  getTaxYear,
  setTaxYearInputs,
  setStateTaxLocationId,
  getStateTax,
  markStateTaxPaid,
  linkStateTaxExpense,
  clearStateTaxPaid,
  getTodo,
  getTodoList,
  getRecurring,
  trackRecurring,
  updateRecurring,
  deleteRecurring,
  dismissRecurring,
  undismissRecurring,
];
