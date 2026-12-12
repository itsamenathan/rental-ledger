import { exportMortgages } from "./mortgage.ts";
import { setup, propertyReadings, propertyAmounts } from "./utilities.ts";
/**
 * "Download everything": everything in the current portfolio as one zip, for its own people (a whole-server backup
 * holds every portfolio, so it's only for the server's administrator). CSVs a spreadsheet opens, plus the receipts
 * and manager paperwork as files. Streamed one file at a time (services/zip.ts).
 */
import { existsSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import { and, asc, eq, isNull } from "drizzle-orm";
import { config } from "../config.ts";
import type { DB } from "../db.ts";
import { attachments, categories, managerDocuments, subcategories, taxYears, transactions } from "../db/schema.ts";
import { audit, dollars, type Actor } from "../context.ts";
import { currentPortfolio } from "./portfolios.ts";
import { propertyScope } from "../portfolio.ts";
import { toCsv, transactionsCsv } from "./csv.ts";
import { listAllTransactions, txInPortfolio } from "./ledger.ts";
import { categoriesInPortfolio, listCategories } from "./categories.ts";
import { listProperties } from "./properties.ts";
import { listOwnerStays, occupancyRows } from "./owner-stays.ts";
import { gatedZipStream, type ZipSource } from "./zip.ts";
import { localToday } from "../dates.ts";
import type { Audits } from "./reversal.ts";

const safe = (s: string) =>
  s
    .replace(/[^\w .&()$,-]+/g, "")
    .replace(/\s+/g, " ")
    .trim() || "file";

const README = (name: string, when: string) => `${name}: exported from Rental Ledger on ${when}.

Transactions.csv       every transaction (signed amounts: income positive, expenses negative)
Properties.csv         the properties, with their address and type
Categories.csv         categories and their subcategories, with receipt rules
MortgageStatements.csv loan terms and monthly statements (amounts in cents)
UtilityUsage.csv       usage by property, utility and month
UtilityBills.csv       what each bill came to, by property, bill and month
Occupancy.csv          nights booked, owner nights and check-ins per property and month
Owner stays.csv        personal-use stays by date (checkout day not counted)
Tax years.csv          per-year inputs such as Form 1098 mortgage interest and escrow amounts
Receipts/              every receipt, named by property, date, payee and amount (#transaction id)
Manager paperwork/     saved owner statements and invoices, by property and month
`;

export function portfolioExport(db: DB, actor: Actor | null) {
  const portfolio = currentPortfolio(db);
  const when = localToday();
  const root = resolve(config.uploadsDir);
  const used = new Set<string>();
  const file = (base: string, ext: string, key: string): ZipSource | null => {
    const path = resolve(root, key);
    if (!path.startsWith(root + sep) || !existsSync(path)) return null;
    let name = `${base}${ext}`;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} ${n}${ext}`;
    used.add(name.toLowerCase());
    return { name, path };
  };

  const txs = listAllTransactions(db, { sort: "date_asc" });
  const props = listProperties(db);
  const propName = new Map(props.map((p) => [p.id, safe(p.name)]));
  const cats = listCategories(db);
  const subs = db
    .select({ categoryId: subcategories.categoryId, name: subcategories.name, rule: subcategories.receiptPolicy })
    .from(subcategories)
    .innerJoin(categories, eq(categories.id, subcategories.categoryId))
    .where(categoriesInPortfolio(db))
    .all();

  const receipts = db
    .select({
      key: attachments.storageKey,
      filename: attachments.filename,
      txId: transactions.id,
      propertyId: transactions.propertyId,
      date: transactions.date,
      vendor: transactions.vendor,
      amount: transactions.amountCents,
    })
    .from(attachments)
    .innerJoin(transactions, eq(transactions.id, attachments.transactionId))
    .where(and(txInPortfolio(db), isNull(transactions.deletedAt)))
    .orderBy(asc(transactions.date), asc(attachments.id))
    .all()
    .map((r) =>
      file(
        `Receipts/${propName.get(r.propertyId)}/${r.date} - ${safe(r.vendor || "transaction")} - ${(Math.abs(r.amount) / 100).toFixed(2)} (#${r.txId})`,
        extname(r.filename) || extname(r.key),
        r.key,
      ),
    )
    .filter((f): f is ZipSource => f != null);
  const paperwork = db
    .select()
    .from(managerDocuments)
    .where(propertyScope(db, managerDocuments.propertyId))
    .orderBy(asc(managerDocuments.month), asc(managerDocuments.id))
    .all()
    .map((d) =>
      file(
        `Manager paperwork/${propName.get(d.propertyId)}/${d.month} ${d.kind}${d.reference ? ` ${safe(d.reference)}` : ""}`,
        extname(d.filename) || extname(d.storageKey),
        d.storageKey,
      ),
    )
    .filter((f): f is ZipSource => f != null);

  const csv = (rows: Record<string, unknown>[]) => Buffer.from(toCsv(rows));
  const sources: ZipSource[] = [
    { name: "README.txt", data: Buffer.from(README(portfolio.name, when)) },
    { name: "Transactions.csv", data: Buffer.from(transactionsCsv(txs)) },
    { name: "Properties.csv", data: csv(props.map((p) => ({ ...p }))) },
    {
      name: "Categories.csv",
      data: csv(
        cats.flatMap((c) => [
          {
            category: c.name,
            subcategory: "",
            kind: c.kind,
            default_allocation: c.default_allocation,
            receipt_policy: c.receipt_policy,
            receipt_min: c.receipt_min,
            archived: c.archived,
          },
          ...subs
            .filter((s) => s.categoryId === c.id)
            .map((s) => ({ category: c.name, subcategory: s.name, kind: c.kind, receipt_policy: s.rule ?? "" })),
        ]),
      ),
    },
    {
      name: "UtilityUsage.csv",
      data: csv(
        props.flatMap((p) => {
          const all = setup(db, p.id).utilities;
          return propertyReadings(db, p.id).map((x) => {
            const utility = all.find((v) => v.id === x.utilityId)!;
            return {
              property: p.name,
              month: x.month,
              utility: utility.name,
              unit: utility.unit,
              archived: utility.archived,
              usage: x.usage,
            };
          });
        }),
      ),
    },
    {
      name: "UtilityBills.csv",
      data: csv(
        props.flatMap((p) => {
          const { utilities, bills } = setup(db, p.id);
          return propertyAmounts(db, p.id).map((x) => {
            const bill = bills.find((v) => v.id === x.billId)!;
            return {
              property: p.name,
              month: x.month,
              bill: bill.name,
              covers: utilities
                .filter((v) => bill.covers.includes(v.id))
                .map((v) => v.name)
                .join(", "),
              archived: bill.archived,
              amount: x.amountCents === null ? null : x.amountCents / 100,
              transaction_id: x.transactionId,
            };
          });
        }),
      ),
    },
    {
      name: "MortgageStatements.csv",
      data: csv(props.flatMap((p) => exportMortgages(db, p.id).map((row) => ({ property: p.name, ...row })))),
    },
    { name: "Occupancy.csv", data: csv(occupancyRows(db).map((o) => ({ ...o }))) },
    { name: "Owner stays.csv", data: csv(listOwnerStays(db).map((s) => ({ ...s }))) },
    {
      name: "Tax years.csv",
      data: csv(
        db
          .select()
          .from(taxYears)
          .where(propertyScope(db, taxYears.propertyId))
          .all()
          .map((t) => ({
            property: propName.get(t.propertyId),
            year: t.year,
            mortgage_interest: dollars(t.mortgageInterestCents),
            escrow_property_tax: dollars(t.escrowPropertyTaxCents),
            escrow_insurance: dollars(t.escrowInsuranceCents),
            notes: t.notes,
          })),
      ),
    },
    ...receipts,
    ...paperwork,
  ];
  const { stream } = gatedZipStream(sources);
  audit(db, actor, "export", "download", null, {
    transactions: txs.length,
    receipts: receipts.length,
    manager_documents: paperwork.length,
  });
  return { filename: `${safe(portfolio.name)} ${when}.zip`, stream };
}

/** A download: nothing to undo. */
export const portfolioExportAudits = {
  "download:export": null,
} satisfies Audits;
