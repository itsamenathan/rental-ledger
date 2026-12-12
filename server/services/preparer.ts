/**
 * Everything the tax preparer needs for one year, in one zip: their rental worksheet filled in (PDF), a readable
 * summary, the tax report and all of the year's transactions as CSV, and the receipts (named by date, category and
 * amount).
 */
import { existsSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { and, between, eq, isNull } from "drizzle-orm";
import { config } from "../config.ts";
import type { DB } from "../db.ts";
import { attachments, categories, transactions } from "../db/schema.ts";
import { audit, type Actor } from "../context.ts";
import { transactionsCsv } from "./csv.ts";
import { listAllTransactions } from "./ledger.ts";
import { personalUseRanges } from "./owner-stays.ts";
import { taxReport, taxReportCsv } from "./reports.ts";
import { annual } from "./mortgage.ts";
import { stateTaxSummaryLines } from "./state-tax.ts";
import { worksheetPdf } from "./worksheet-pdf.ts";
import { gatedZipStream, type ZipSource } from "./zip.ts";
import { localToday } from "../dates.ts";
import type { Audits } from "./reversal.ts";

const usd = (n: number) =>
  (n < 0 ? "-$" : "$") + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const row = (label: string, value: string, width = 44) => `  ${label.padEnd(width, ".")} ${value.padStart(14)}`;
const columns = (label: string, direct: string, indirect: string) =>
  `  ${label.padEnd(34, ".")} ${direct.padStart(14)} ${indirect.padStart(14)}`;
const safe = (s: string) => s.replace(/[^\w .&()-]+/g, "").trim() || "receipt";

const worksheetFile = (year: number) => `Rental & Royalty Income (Schedule E) ${year}.pdf`;

/** Summary.txt: the preparer's worksheet, in its order, then what backs it up. */
function summaryText(r: ReturnType<typeof taxReport>, receipts: number, stateTax: string[] = []) {
  const L: string[] = [];
  L.push(`${r.property.name} — rental income and expenses for ${r.year}`);
  L.push(`Prepared ${localToday()} from the Rental Ledger. Cash basis (date paid).`, "");

  L.push("GENERAL INFORMATION");
  for (const g of r.general) L.push(`  ${g.label.padEnd(44, ".")} ${g.value}`);
  L.push("");

  L.push("INCOME");
  L.push(row("Rents received", usd(r.income.total)));
  if (r.income.by_category.length > 1)
    for (const l of r.income.by_category) L.push(row(`  ${l.category}`, usd(l.amount)));
  const payers = r.income.by_payer.filter((p) => p.payer !== "(unspecified)");
  if (payers.length) for (const p of r.income.by_payer) L.push(row(`  from ${p.payer}`, usd(p.amount)));
  L.push("");

  const cell = (n: number | null) => (n == null ? "" : usd(n));
  const notes: string[] = [];
  const line = (x: (typeof r.worksheet.lines)[number]) => {
    const marks = x.notes.map((n) => `[${notes.push(`${x.line}: ${n.text}`)}]`).join("");
    L.push(columns(marks ? `${x.line} ${marks}` : x.line, cell(x.direct), cell(x.indirect)).trimEnd());
  };
  L.push("EXPENSES (full amounts; nothing is split by rental use)");
  L.push(`  ${"".padEnd(34)} ${"Direct".padStart(14)} ${"Indirect".padStart(14)}`);
  for (const x of r.worksheet.lines) line(x);
  if (r.worksheet.other.length) {
    L.push("  Other:");
    for (const x of r.worksheet.other) line(x);
  }
  L.push(columns("Total", usd(r.worksheet.totals.direct), usd(r.worksheet.totals.indirect)));
  notes.forEach((n, i) => L.push(`  [${i + 1}] ${n}`));
  L.push("");

  if (r.unallocated.total) {
    L.push("NOT YET MARKED DIRECT OR INDIRECT (not on the lines above)");
    for (const l of r.unallocated.by_category) L.push(row(l.category, usd(l.amount)));
    L.push("");
  }

  if (r.use.owner_stays.length) {
    const ranges = personalUseRanges(r.use.owner_stays);
    L.push("PERSONAL USE");
    L.push(`  Personal use: ${ranges.text} (${ranges.nights} days; first night to checkout day)`);
    if (ranges.nights !== r.use.personal_days)
      L.push(
        `  (the other ${r.use.personal_days - ranges.nights} days were entered by hand for months without dated owner stays)`,
      );
    L.push("");
  }

  const m = r.mortgage;
  if (m.payments_recorded || m.interest_1098 != null) {
    const entered = (n: number | null) => (n == null ? "not entered" : usd(n));
    L.push(
      "MORTGAGE",
      row("Mortgage payments recorded", usd(m.payments_recorded)),
      row("Interest from Form 1098", entered(m.interest_1098)),
      row("Property tax paid from escrow", entered(m.escrow_property_tax)),
      row("Insurance paid from escrow", entered(m.escrow_insurance)),
    );
    if (m.remainder != null) L.push(row("Rest of the payments (principal and other)", usd(m.remainder)));
    L.push("");
  }

  if (r.possible_depreciation.length) {
    L.push("POSSIBLY DEPRECIABLE (for the preparer to decide; still included in the totals above)");
    for (const e of r.possible_depreciation) {
      L.push(`  ${e.date}  ${e.description || e.vendor || e.category} (#${e.id})`);
      L.push(row(`${e.category}, ${e.allocation ?? "unallocated"}`, usd(e.amount), 40));
      if (e.note) L.push(`    Note: ${e.note}`);
    }
    L.push("");
  }

  if (r.inputs.notes) L.push("NOTES FROM THE OWNER", ...r.inputs.notes.split("\n").map((n) => `  ${n}`), "");

  L.push(...stateTax);

  if (r.checks.length) {
    L.push("NOTES / ITEMS TO CONFIRM");
    for (const c of r.checks) L.push(`  - ${c.message}`);
    L.push("");
  }
  L.push("FILES IN THIS PACKAGE");
  const file = (name: string, what: string) => L.push(`  ${name.padEnd(48)} ${what}`);
  file(worksheetFile(r.year), "the rental worksheet, filled in");
  file("Summary.txt", "this page");
  file(`Tax summary ${r.year}.csv`, "the numbers above, for a spreadsheet");
  file(`Transactions ${r.year}.csv`, "every income and expense transaction for the year");
  if (receipts) file("Receipts/", `${receipts} receipt file(s), named date - category - amount`);
  else L.push(`  (no receipts attached for ${r.year})`);
  L.push("", r.disclaimer, "");
  return L.join("\n");
}

/** Build the preparer package for a year. Any signed-in user can download it. */
/** The filled worksheet on its own, as in the preparer zip. */
export async function preparerWorksheet(db: DB, year: number, propertyId: number) {
  const data = await worksheetPdf(taxReport(db, year, propertyId));
  return { filename: worksheetFile(year), data };
}

export async function preparerPackage(db: DB, actor: Actor | null, year: number, propertyId: number) {
  const r = taxReport(db, year, propertyId);
  const mortgages = r.property.track_mortgage
    ? annual(db, propertyId, year).details.map(
        (x) =>
          x.nickname +
          " — year-end balance " +
          usd(x.balance_cents / 100) +
          ", interest paid " +
          usd(x.interest_cents / 100),
      )
    : [];
  const t = transactions;
  const items = listAllTransactions(db, { year, property_id: r.property.id, sort: "date_asc" });

  const root = resolve(config.uploadsDir);
  const files = db
    .select({
      key: attachments.storageKey,
      filename: attachments.filename,
      txId: t.id,
      date: t.date,
      amount: t.amountCents,
      category: categories.name,
    })
    .from(attachments)
    .innerJoin(t, eq(t.id, attachments.transactionId))
    .innerJoin(categories, eq(categories.id, t.categoryId))
    .where(and(isNull(t.deletedAt), eq(t.propertyId, r.property.id), between(t.date, `${year}-01-01`, `${year}-12-31`)))
    .orderBy(t.date, t.id)
    .all();
  const receipts: ZipSource[] = [];
  const used = new Set<string>();
  for (const f of files) {
    const p = resolve(root, f.key);
    if (!p.startsWith(root + sep) || !existsSync(p)) continue;
    const base = `Receipts/${f.date} - ${safe(f.category)} - ${(Math.abs(f.amount) / 100).toFixed(2)} (#${f.txId})`;
    let name = `${base}${extname(f.filename) || extname(f.key)}`;
    for (let n = 2; used.has(name); n++) name = `${base} ${n}${extname(f.filename) || extname(f.key)}`;
    used.add(name);
    receipts.push({ name, path: p });
  }

  const worksheet = Buffer.from(await worksheetPdf(r));

  const { stream } = gatedZipStream([
    { name: worksheetFile(year), data: worksheet },
    {
      name: "Summary.txt",
      data: Buffer.from(
        summaryText(r, receipts.length, [...mortgages, ...stateTaxSummaryLines(db, r.property.id, year)]),
      ),
    },
    { name: `Tax summary ${year}.csv`, data: Buffer.from(taxReportCsv(r)) },
    { name: `Transactions ${year}.csv`, data: Buffer.from(transactionsCsv(items)) },
    ...receipts,
  ]);
  audit(db, actor, "export", "preparer_package", null, {
    year,
    property: r.property.name,
    transactions: items.length,
    receipts: receipts.length,
  });
  return {
    filename: `${safe(r.property.name)} ${year} tax package.zip`,
    stream,
    transactions: items.length,
    receipts: receipts.length,
  };
}

/** A download: nothing to undo. */
export const preparerAudits = {
  "preparer_package:export": null,
} satisfies Audits;
