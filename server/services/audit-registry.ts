import { utilityAudits } from "./utilities.ts";
import { mortgageAudits } from "./mortgage.ts";
/**
 * Every `entity:action` the app audits, from the modules that write them (see `reversal.ts`). The list is static, so
 * what it holds doesn't depend on what happens to have been imported. `context.ts` types `audit()` against it; only
 * `undo.ts` imports it at runtime.
 */
import { undoAudits, type Audits, type Reverse } from "./reversal.ts";
import { ledgerAudits } from "./ledger.ts";
import { categoryAudits } from "./categories.ts";
import { propertyAudits } from "./properties.ts";
import { receiptAudits } from "./receipts.ts";
import { recurringAudits } from "./recurring.ts";
import { duplicateScanAudits } from "./duplicate-scan.ts";
import { payoutFeeAudits } from "./payout-fees.ts";
import { csvImportAudits } from "./csv-import.ts";
import { attachmentAudits } from "./attachments.ts";
import { uploadAudits } from "./uploads.ts";
import { rentalAudits } from "./rental.ts";
import { ownerStayAudits } from "./owner-stays.ts";
import { calendarAudits } from "./calendar.ts";
import { occupancyCalendarAudits } from "./occupancy-calendar.ts";
import { managerDocumentAudits } from "./manager-documents.ts";
import { managerStatementAudits } from "./manager-statement.ts";
import { invoiceRepeatAudits } from "./invoice-repeats.ts";
import { stateTaxAudits } from "./state-tax.ts";
import { preparerAudits } from "./preparer.ts";
import { fileAudits } from "./files.ts";
import { portfolioExportAudits } from "./portfolio-export.ts";
import { backupAudits } from "./backup.ts";
import { authAudits } from "./auth.ts";
import { inviteAudits } from "./invites.ts";
import { portfolioAudits } from "./portfolios.ts";
import { userSettingsAudits } from "./user-settings.ts";
import { gristImportAudits } from "../grist-import.ts";

type PairsOf<M> = M extends unknown ? keyof M & string : never;

function collect<M extends Audits[]>(...modules: M) {
  const all: Audits = {};
  for (const m of modules)
    for (const [pair, reverse] of Object.entries(m) as [keyof Audits, Reverse | null][]) {
      if (pair in all) throw new Error(`Audit "${pair}" is declared twice`);
      all[pair] = reverse;
    }
  return all as Record<PairsOf<M[number]>, Reverse | null>;
}

export const AUDITS = collect(
  undoAudits,
  ledgerAudits,
  propertyAudits,
  categoryAudits,
  receiptAudits,
  recurringAudits,
  duplicateScanAudits,
  payoutFeeAudits,
  csvImportAudits,
  attachmentAudits,
  uploadAudits,
  rentalAudits,
  ownerStayAudits,
  calendarAudits,
  occupancyCalendarAudits,
  utilityAudits,
  mortgageAudits,
  managerDocumentAudits,
  managerStatementAudits,
  invoiceRepeatAudits,
  stateTaxAudits,
  preparerAudits,
  fileAudits,
  portfolioExportAudits,
  backupAudits,
  authAudits,
  inviteAudits,
  portfolioAudits,
  userSettingsAudits,
  gristImportAudits,
);

export type AuditPair = keyof typeof AUDITS;
