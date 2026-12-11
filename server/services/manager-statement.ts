/**
 * Monthly property-manager paperwork: an owner-statement CSV (one row per reservation, with the payout the manager
 * collected for you) and a PDF/text invoice (what you owe the manager for management, cleaning, repairs...).
 *
 * Parsing is manager-parse.ts and reading what is saved is saved-paperwork.ts; this module is the reconciliation.
 * Both are reconciled against the ledger rather than imported blindly: income that is already recorded is matched
 * to its reservation, expense lines that are already recorded are skipped, and only what is missing is created.
 * preview* never writes; apply* re-runs the same analysis inside a transaction so a stale preview cannot duplicate rows.
 */
import { and, desc, eq, gte, inArray, isNull, lte, like, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { z } from "zod";
import { tx, type DB } from "../db.ts";
import {
  attachments,
  auditLog,
  categories,
  managerAcknowledgements,
  managerDocuments,
  properties,
  transactions,
} from "../db/schema.ts";
import { inPortfolio, propertyScope, ownPropertyId } from "../portfolio.ts";
import { AppError, audit, badRequest, cents, requireWrite, type Actor } from "../context.ts";
import { notFeeImport } from "./fee-sources.ts";
import { dismissedPhrases } from "./invoice-repeats.ts";
import {
  claimDeposits,
  createdDescription,
  createdReference,
  depositWindow,
  isCoverage,
  matchMonth,
  norm,
  type Claims,
  type Finding,
  type IncomeRowView,
  type InvoiceInput,
  type LedgerRow,
  type LineView,
} from "./manager-match.ts";
import { checkText, differenceAmount, feeOnShortfall } from "./manager-wording.ts";
import { createTransaction, possibleDuplicateRows, updateTransaction } from "./ledger.ts";
import { listCategories, type Category } from "./categories.ts";
import type { Audits } from "./reversal.ts";
import { log, withSpan } from "../telemetry.ts";
import { needsLook, NOTHING_SAVED, type Check } from "./manager-check.ts";
import { ownedId, ownedIds } from "../ownership.ts";
import {
  lastDayOfMonth,
  MONTH,
  MONTHS,
  prevMonth,
  shortDate,
  usd,
  invoiceSchema,
  parseInvoiceText,
  parseStatementCsv,
  reservationSchema,
  totalsOf,
  type Invoice,
  type ParsedStatement,
  type Reservation,
} from "./manager-parse.ts";
import {
  listDocuments,
  monthPaperwork,
  savedPaperwork,
  savedReservations,
  type Paperwork,
  type SavedDoc,
} from "./saved-paperwork.ts";

// ======================= analysis =======================

const ref = z.union([z.number().int(), z.string()]);
const baseInput = z.object({
  property_id: z.number().int(),
  month: z
    .string()
    .regex(MONTH, "Use YYYY-MM")
    .optional()
    .describe(
      "Service month. With no statement/invoice given, the month's saved documents are used. Default: the statement's check-out month",
    ),
  subcategory: z
    .string()
    .trim()
    .max(100)
    .optional()
    .describe("Manager name used as the subcategory on their charges. Default: from past Management Fee rows"),
  statement_csv: z.string().max(5_000_000).optional().describe("Owner-statement CSV text"),
  statement: z.object({ reservations: z.array(reservationSchema).min(1).max(2000) }).optional(),
  invoice_text: z.string().max(1_000_000).optional().describe("Invoice text (all pages), parsed for line items"),
  invoice: invoiceSchema.optional(),
});
const needsSomething = (v: {
  statement_csv?: string;
  statement?: unknown;
  invoice_text?: string;
  invoice?: unknown;
  month?: string;
}) => v.statement_csv != null || v.statement != null || v.invoice_text != null || v.invoice != null || v.month != null;
const needsMsg = { message: "Provide a month (to use its saved documents), a statement (CSV) and/or an invoice" };

export const previewInput = baseInput.refine(needsSomething, needsMsg);

export const applyInput = baseInput
  .extend({
    tag_income: z
      .boolean()
      .default(true)
      .describe("Note the reservation id in matched income rows' (empty) description"),
    create_income: z
      .array(z.string())
      .default([])
      .describe("Reservation ids whose missing income rows should be created"),
    create_lines: z
      .array(z.union([z.number().int().min(0), z.string()]))
      .default([])
      .describe("Invoice lines to create as expenses: their `key` from the preview (or index)"),
    overrides: z
      .record(
        z.string(),
        z.object({
          category: ref.optional(),
          description: z.string().max(2000).optional(),
        }),
      )
      .default({})
      .describe("Per invoice line (its key or index, as a string): category / description to use when creating it"),
  })
  .refine(needsSomething, needsMsg);

type PreviewInput = z.infer<typeof previewInput>;

/** The wording before the difference and fee were spelled out, which "explained" marks made before checks had ids
 * were keyed by: only `rekeyExplainedChecks` reads it (delete both once every database has been through it). */
function legacyDifferenceText(i: IncomeRowView) {
  return `The ${shortDate(i.check_in)} stay (#${i.reservation_id}) is ${usd(cents(i.payout))} on the statement but ${usd(cents(i.payout) + cents(i.difference!))} was deposited (${shortDate(i.transaction_date!)}). Ask your manager about the difference (a refund, resolution or adjustment); the management fee may have been charged on the full amount`;
}

interface Analysis {
  propertyId: number;
  month: string;
  subcategory: string;
  statement: ParsedStatement | null;
  invoices: InvoiceInput[];
  documents: SavedDoc[];
  /** The month's saved documents were reviewed, not a statement or invoice passed in. */
  saved: boolean;
  income: IncomeRowView[];
  unlisted: { id: number; date: string; amount: number }[];
  lines: LineView[];
  checks: Check[];
  /** The checks as matching found them, before wording and "explained" marks. */
  findings: Finding[];
  incomeCategory: Category | null;
  /** "Repeat charge" phrases that hid a repeat warning this month. */
  repeatDismissals: { id: number; phrase: string }[];
}

/** Earlier expense rows with a description (the manager's, when their subcategory is known), to suggest categories. */
function expenseHistory(db: DB, propertyId: number, subcategory: string) {
  return db
    .select({ description: transactions.description, category: categories.name })
    .from(transactions)
    .innerJoin(categories, eq(categories.id, transactions.categoryId))
    .where(
      and(
        isNull(transactions.deletedAt),
        eq(transactions.propertyId, propertyId),
        eq(categories.kind, "expense"),
        subcategory ? eq(transactions.subcategory, subcategory) : undefined,
        sql`${transactions.description} <> ''`,
      ),
    )
    .limit(3000)
    .all();
}

/** A warning's "explained" key: from its id, so rewording keeps the marks and a changed amount asks again. */
const checkKey = (f: Finding) => `c:${createHash("sha1").update(f.id).digest("hex").slice(0, 16)}`;

function defaultManagerSubcategory(db: DB, propertyId: number): string {
  const row = db
    .select({ sub: transactions.subcategory })
    .from(transactions)
    .innerJoin(categories, eq(categories.id, transactions.categoryId))
    .where(
      and(
        isNull(transactions.deletedAt),
        eq(transactions.propertyId, propertyId),
        like(sql`lower(${categories.name})`, "management%"),
        sql`${transactions.subcategory} <> ''`,
      ),
    )
    .orderBy(desc(transactions.date), desc(transactions.id))
    .get();
  return row?.sub ?? "";
}

function ledgerRows(db: DB, propertyId: number, kind: "income" | "expense", from: string, to: string): LedgerRow[] {
  return db
    .select({
      id: transactions.id,
      date: transactions.date,
      amountCents: transactions.amountCents,
      categoryId: transactions.categoryId,
      subcategory: transactions.subcategory,
      description: transactions.description,
      reference: transactions.reference,
    })
    .from(transactions)
    .innerJoin(categories, eq(categories.id, transactions.categoryId))
    .where(
      and(
        isNull(transactions.deletedAt),
        eq(transactions.propertyId, propertyId),
        eq(categories.kind, kind),
        gte(transactions.date, from),
        lte(transactions.date, to),
        // The fee imports' fee and add-back rows (Stripe, Airbnb) are never deposits or invoice lines.
        notFeeImport,
      ),
    )
    .orderBy(transactions.date, transactions.id)
    .all();
}

/** The month a statement covers: the most common check-out month. */
export function statementMonth(statement: ParsedStatement): string {
  const counts = new Map<string, number>();
  for (const r of statement.reservations)
    counts.set(r.check_out.slice(0, 7), (counts.get(r.check_out.slice(0, 7)) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1))[0]![0];
}

/**
 * The month an invoice covers. Best evidence first: its Management line equals a statement's management-fee total
 * (true for every 2026 month); then a month named in an item ("September Cleaning"); then the issue date (invoices go
 * out early the next month, so one issued after the 15th covers its own month).
 */
export function invoiceMonth(invoice: Invoice, statements: { month: string; statement: ParsedStatement }[] = []) {
  const mgmt = invoice.lines.filter((l) => /^manage/.test(norm(l.item))).reduce((sum, l) => sum + cents(l.amount), 0);
  if (mgmt) {
    const hits = statements.filter((s) => cents(s.statement.totals.management_fee) === mgmt);
    if (hits.length === 1) return hits[0]!.month;
  }
  const year = invoice.issued?.slice(0, 4);
  for (const l of invoice.lines) {
    const named = MONTHS.findIndex((m) => new RegExp(`\\b${m}\\b`).test(l.item.toLowerCase()));
    if (named >= 0 && year) {
      const month = `${year}-${String(named + 1).padStart(2, "0")}`;
      // "December Cleaning" on an invoice issued in January belongs to the previous year.
      return invoice.issued && month > invoice.issued.slice(0, 7) ? `${Number(year) - 1}${month.slice(4)}` : month;
    }
  }
  if (invoice.issued)
    return Number(invoice.issued.slice(8, 10)) > 15 ? invoice.issued.slice(0, 7) : prevMonth(invoice.issued);
  return null;
}

/** Everything that doesn't depend on which month is viewed: parsed statements and the cross-month claims. */
export interface ManagerContext {
  propertyId: number;
  /** Every saved document, parsed (saved-paperwork.ts); the invoices are for the cross-month repeat check. */
  paperwork: Paperwork;
  claims: Claims;
}

/** Builds the context once per property (span `manager.context`). */
export function managerContext(db: DB, propertyId: number, extra?: ParsedStatement): ManagerContext {
  return withSpan("manager.context", { "app.property.id": propertyId }, () => parseContext(db, propertyId, extra));
}

function parseContext(db: DB, propertyId: number, extra?: ParsedStatement): ManagerContext {
  const paperwork = savedPaperwork(db, propertyId);
  const byId = new Map<string, Reservation>();
  for (const r of savedReservations(paperwork)) {
    const { month: _m, ...rest } = r;
    byId.set(r.reservation_id, rest);
  }
  // A statement passed in directly wins over a saved copy of the same reservations.
  for (const r of extra?.reservations ?? []) byId.set(r.reservation_id, r);
  const reservations = [...byId.values()];
  const window = depositWindow(reservations);
  const pool = window ? ledgerRows(db, propertyId, "income", window.from, window.to) : [];
  return { propertyId, paperwork, claims: claimDeposits(reservations, pool) };
}

function analyze(db: DB, input: PreviewInput, ctx?: ManagerContext): Analysis {
  const propertyId = ownPropertyId(db, input.property_id);
  const direct =
    input.statement_csv != null || input.statement != null || input.invoice_text != null || input.invoice != null;
  let statement: ParsedStatement | null = input.statement
    ? { reservations: input.statement.reservations, totals: totalsOf(input.statement.reservations), warnings: [] }
    : input.statement_csv != null
      ? parseStatementCsv(input.statement_csv)
      : null;
  let invoices: InvoiceInput[] = input.invoice
    ? [{ ...input.invoice, warnings: [], documentId: null }]
    : input.invoice_text != null
      ? [{ ...parseInvoiceText(input.invoice_text), documentId: null }]
      : [];
  const context =
    ctx && ctx.propertyId === propertyId && !statement ? ctx : managerContext(db, propertyId, statement ?? undefined);
  const month =
    input.month ??
    (statement
      ? statementMonth(statement)
      : invoices[0]
        ? invoiceMonth(invoices[0], context.paperwork.statements)
        : null);
  if (!month) throw badRequest("Couldn't tell which month this covers; pass month (YYYY-MM)");

  // Nothing passed in: review the month's saved documents.
  const documents = listDocuments(db, propertyId, { month });
  const warnings: string[] = [];
  if (!direct) {
    const saved = monthPaperwork(context.paperwork, month);
    if (!saved.saved) throw badRequest(`No saved statement or invoice for ${month}`, { code: NOTHING_SAVED });
    warnings.push(...saved.warnings);
    statement = saved.statement;
    invoices.push(...saved.invoices.map((i) => ({ ...i.invoice, documentId: i.docId })));
  }
  invoices = invoices.sort((a, b) => (a.issued ?? "").localeCompare(b.issued ?? ""));

  const subcategory = input.subcategory ?? defaultManagerSubcategory(db, propertyId);
  const allCats = listCategories(db, false);
  const categoryByName = new Map(allCats.map((c) => [c.name.toLowerCase(), c]));
  const incomeCategory = categoryByName.get("rental income") ?? allCats.find((c) => c.kind === "income") ?? null;
  warnings.push(...(statement?.warnings ?? []));
  for (const inv of invoices)
    warnings.push(...(inv.warnings ?? []).map((w) => (invoices.length > 1 ? `Invoice ${inv.number}: ${w}` : w)));

  const dismissed = dismissedPhrases(db, propertyId);
  const m = matchMonth({
    month,
    statement,
    invoices,
    claims: context.claims,
    monthIncome: statement ? ledgerRows(db, propertyId, "income", `${month}-01`, lastDayOfMonth(month)) : [],
    monthExpenses: invoices.length ? ledgerRows(db, propertyId, "expense", `${month}-01`, lastDayOfMonth(month)) : [],
    history: invoices.length ? expenseHistory(db, propertyId, subcategory) : [],
    categories: allCats,
    subcategory,
    savedInvoices: context.paperwork.invoices.map((s) => ({ ...s.invoice, month: s.month, documentId: s.docId })),
    dismissed: new Set(dismissed.keys()),
    fileWarnings: warnings,
    saved: !direct,
  });

  // What would be added might already be there under another name: same amount, within 3 days of the date it gets.
  const lookalikes = (date: string, amountCents: number) => {
    const found = possibleDuplicateRows(db, { propertyId, date, amountCents, excludeIds: [...m.claimed] }, 3);
    return found.total ? found : undefined;
  };
  for (const i of m.income)
    if (i.status === "missing") i.possible_duplicates = lookalikes(i.suggested_date!, cents(i.payout));
  for (const l of m.lines) if (l.status !== "exists") l.possible_duplicates = lookalikes(l.date, -cents(l.amount));

  const acks = new Map(
    db
      .select()
      .from(managerAcknowledgements)
      .where(and(eq(managerAcknowledgements.propertyId, propertyId), eq(managerAcknowledgements.month, month)))
      .all()
      .map((a) => [a.checkKey, a]),
  );
  const checks = m.findings.map((f): Check => {
    const c: Check = { kind: f.kind, level: f.level, text: checkText(f) };
    if (isCoverage(f)) c.code = f.kind === "payouts" ? "income" : "lines";
    else if (f.level === "warn") {
      c.key = checkKey(f);
      const ack = acks.get(c.key);
      if (ack) {
        c.level = "info";
        c.explained = { note: ack.note, at: ack.createdAt };
      }
    }
    if (f.kind === "repeat") c.phrase = f.phrase;
    return c;
  });

  return {
    findings: m.findings,
    propertyId,
    month,
    subcategory,
    statement,
    invoices,
    documents,
    saved: !direct,
    income: m.income,
    unlisted: m.unlisted,
    lines: m.lines,
    checks,
    incomeCategory,
    repeatDismissals: m.suppressed.map((phrase) => ({ id: dismissed.get(phrase)!, phrase })),
  };
}

/** The transaction the statement is attached to: the management fee's, else the first invoice line's. */
export function statementAnchor(lines: { key: string; item: string }[], lineTx: Map<string, number>): number | null {
  const mgmt = lines.find((l) => /^manage/.test(norm(l.item)));
  return (mgmt && lineTx.get(mgmt.key)) ?? lines.map((l) => lineTx.get(l.key)).find((id) => id != null) ?? null;
}

/**
 * Where a month's saved paperwork belongs, as [document, transaction]: each invoice on the transactions of its lines,
 * and the month's latest statement on the anchor transaction. Applying a month attaches these; the review counts them.
 */
export function paperworkTargets(
  documents: { id: number; kind: string }[],
  lineTransactions: { document_id: number | null; transaction_id: number }[],
  anchor: number | null,
): [number, number][] {
  const targets: [number, number][] = [];
  for (const lt of lineTransactions) if (lt.document_id) targets.push([lt.document_id, lt.transaction_id]);
  const statement = documents.filter((d) => d.kind === "statement").at(-1);
  if (statement && anchor) targets.push([statement.id, anchor]);
  return targets;
}

/**
 * Which saved documents are missing from a transaction they belong on, and how many transactions that is. "Missing" is
 * the rule `attachStored` uses to skip a file: the same checksum already on the same transaction.
 */
function missingPaperwork(db: DB, targets: [number, number][]) {
  if (!targets.length) return { transactions: 0, documents: [] as number[] };
  const checksum = new Map(
    db
      .select({ id: managerDocuments.id, sha: managerDocuments.sha256 })
      .from(managerDocuments)
      .where(ownedIds(db, managerDocuments, [...new Set(targets.map(([doc]) => doc))]))
      .all()
      .map((d) => [d.id, d.sha]),
  );
  // The transaction ids come from this review of the property's own month, so they are already in the portfolio.
  const attached = new Set(
    db
      .select({ tx: attachments.transactionId, sha: attachments.sha256 })
      .from(attachments)
      .where(inArray(attachments.transactionId, [...new Set(targets.map(([, t]) => t))]))
      .all()
      .map((r) => `${r.tx}:${r.sha}`),
  );
  const lacking = targets.filter(([doc, transaction]) => !attached.has(`${transaction}:${checksum.get(doc)}`));
  return { transactions: new Set(lacking.map(([, t]) => t)).size, documents: [...new Set(lacking.map(([d]) => d))] };
}

function view(db: DB, a: Analysis) {
  const toCheck = a.checks.filter(needsLook).length;
  const recorded = a.lines.filter((l) => l.status === "exists" && l.transaction_id != null);
  const toLink = a.saved
    ? missingPaperwork(
        db,
        paperworkTargets(
          a.documents,
          recorded.map((l) => ({ document_id: l.document_id, transaction_id: l.transaction_id! })),
          statementAnchor(a.lines, new Map(recorded.map((l) => [l.key, l.transaction_id!]))),
        ),
      )
    : { transactions: 0, documents: [] };
  const toAdd =
    a.income.filter((i) => i.status === "missing").length + a.lines.filter((l) => l.status !== "exists").length;
  return {
    property_id: a.propertyId,
    month: a.month,
    subcategory: a.subcategory,
    documents: a.documents,
    /** Parsed inputs, so a client can send them back to apply without re-uploading files. */
    statement: a.statement && { reservations: a.statement.reservations },
    invoices: a.invoices.map((inv) => ({
      number: inv.number,
      issued: inv.issued,
      paid: inv.paid,
      total: inv.total,
      document_id: inv.documentId,
    })),
    /** The first invoice, in the shape apply accepts (for single-invoice callers). */
    invoice:
      a.invoices.length === 1
        ? {
            number: a.invoices[0]!.number,
            issued: a.invoices[0]!.issued,
            paid: a.invoices[0]!.paid,
            total: a.invoices[0]!.total,
            lines: a.invoices[0]!.lines,
          }
        : null,
    totals: a.statement?.totals ?? null,
    income: a.income,
    unlisted_income: a.unlisted,
    lines: a.lines,
    checks: a.checks,
    /** The saved documents that aren't yet on a transaction they belong on (`summary.to_link` counts the transactions). */
    unlinked_documents: a.documents.filter((d) => toLink.documents.includes(d.id)),
    /** "Repeat charge" phrases that kept a repeat from being flagged this month (DELETE to flag it again). */
    repeat_dismissals: a.repeatDismissals,
    categories: listCategories(db, false)
      .filter((c) => c.kind === "expense")
      .map((c) => ({ id: c.id, name: c.name })),
    summary: {
      income_missing: a.income.filter((i) => i.status === "missing").length,
      lines_missing: a.lines.filter((l) => l.status !== "exists").length,
      to_add: toAdd,
      /** Recorded transactions that don't have the saved invoice or statement attached yet. */
      to_link: toLink.transactions,
      to_check: toCheck,
    },
  };
}

/** One month's review is its own span (`manager.month`): To do and the year view review every saved month. */
export function previewManagerMonth(db: DB, raw: unknown, ctx?: ManagerContext) {
  const input = previewInput.parse(raw);
  return withSpan(
    "manager.month",
    { "app.property.id": input.property_id, ...(input.month ? { "app.month": input.month } : {}) },
    () => view(db, analyze(db, input, ctx)),
  );
}

/** One row per month of the year: which documents are saved and what still needs doing. */
export function managerYear(db: DB, raw: { year: number; property_id: number }) {
  const propertyId = ownPropertyId(db, raw.property_id);
  const docs = listDocuments(db, propertyId, { year: raw.year });
  const ctx = managerContext(db, propertyId);
  const months = [];
  for (let m = 1; m <= 12; m++) {
    const month = `${raw.year}-${String(m).padStart(2, "0")}`;
    const mine = docs.filter((d) => d.month === month);
    const base = {
      month,
      statement: mine.find((d) => d.kind === "statement") ?? null,
      invoices: mine.filter((d) => d.kind === "invoice"),
    };
    if (!mine.length) {
      months.push({ ...base, status: "empty" as const, to_add: 0, to_check: 0, payouts: 0, invoice_total: 0 });
      continue;
    }
    try {
      const p = previewManagerMonth(db, { property_id: propertyId, month }, ctx);
      months.push({
        ...base,
        status: p.summary.to_add ? ("todo" as const) : p.summary.to_check ? ("check" as const) : ("done" as const),
        to_add: p.summary.to_add,
        to_check: p.summary.to_check,
        payouts: p.income.reduce((s, i) => s + cents(i.payout), 0) / 100,
        invoice_total: p.lines.reduce((s, l) => s + cents(l.amount), 0) / 100,
      });
    } catch (e) {
      months.push({
        ...base,
        status: "error" as const,
        error: (e as Error).message,
        to_add: 0,
        to_check: 0,
        payouts: 0,
        invoice_total: 0,
      });
    }
  }
  return { year: raw.year, property_id: propertyId, months };
}

// ======================= apply =======================

/** Whether an earlier save already flagged this deposit (recorded as `flagged` on its manager_statement audit row). */
function flaggedBefore(db: DB, transactionId: number) {
  return !!db.get<{ one: number }>(
    sql`SELECT 1 AS one FROM ${auditLog}, json_each(${auditLog.changes}, '$.flagged') j
        WHERE ${auditLog.entity} = 'manager_statement' AND j.value = ${transactionId} LIMIT 1`,
  );
}

export function applyManagerMonth(db: DB, actor: Actor, raw: unknown) {
  requireWrite(actor);
  const input = applyInput.parse(raw);
  return tx(db, () => {
    const a = analyze(db, input);
    const result = {
      month: a.month,
      tagged: [] as number[],
      /** Deposits flagged for review because they differ from the statement. */
      flagged: [] as number[],
      created_income: [] as number[],
      created_expenses: [] as number[],
      skipped: [] as string[],
      /** The management-fee row (else the first invoice line): where the statement CSV is attached. */
      anchor_transaction_id: null as number | null,
      /** Every invoice line's entry (existing or just created), in invoice order: the invoice PDF is each one's receipt. */
      invoice_transaction_ids: [] as number[],
      /** Same, with the saved invoice document each line came from. */
      line_transactions: [] as { key: string; document_id: number | null; transaction_id: number }[],
    };

    if (input.tag_income)
      for (const r of a.income) {
        // Only exact matches: tagging a "differs" guess would make it look settled on the next review.
        if (r.status !== "matched" || r.tagged) continue;
        for (const t of r.transactions ?? []) {
          const row = db
            .select({ d: transactions.description })
            .from(transactions)
            .where(ownedId(db, transactions, t.id))
            .get();
          // Only fill empty descriptions: never overwrite what someone wrote. Don't touch reference/external_id:
          // those drive duplicate detection and the Grist re-import.
          if (row && row.d === "") {
            const part =
              (r.transactions?.length ?? 0) > 1 ? (t === r.transactions![0] ? ", deposit" : ", balance") : "";
            updateTransaction(db, actor, t.id, {
              description: `Reservation ${r.reservation_id} (check-in ${r.check_in}${part})`,
            });
            result.tagged.push(t.id);
          }
        }
      }

    // A deposit that differs from the statement is flagged for review once (the audit log remembers it), so clearing
    // the flag by hand sticks on the next save.
    for (const r of a.income) {
      if (r.status !== "differs") continue;
      for (const t of r.transactions ?? []) {
        const row = db
          .select({ flagged: transactions.needsReview })
          .from(transactions)
          .where(ownedId(db, transactions, t.id))
          .get();
        if (!row || row.flagged || flaggedBefore(db, t.id)) continue;
        const fee = feeOnShortfall(r);
        updateTransaction(db, actor, t.id, {
          needs_review: true,
          review_note:
            `The owner statement shows ${usd(cents(r.payout))} for reservation ${r.reservation_id} (check-in ${r.check_in}); this deposit is ${differenceAmount(r)}. Ask the manager about the difference` +
            (fee ? ` (about ${usd(fee)} of the management fee may be on it).` : "."),
        });
        result.flagged.push(t.id);
      }
    }

    for (const id of input.create_income) {
      const r = a.income.find((i) => i.reservation_id === id);
      if (!r || r.status !== "missing") {
        result.skipped.push(`Reservation ${id}: already recorded`);
        continue;
      }
      if (!a.incomeCategory) throw badRequest("No income category exists to record the deposit under");
      const created = createTransaction(
        db,
        actor,
        {
          property_id: a.propertyId,
          date: r.suggested_date!,
          amount: r.payout,
          category_id: a.incomeCategory.id,
          vendor: /airbnb/i.test(r.channel) ? "Airbnb" : "",
          description: `Reservation ${r.reservation_id} (check-in ${r.check_in})`,
          needs_review: true,
          review_note:
            "Created from the owner statement; the deposit date is estimated (check-in + 2 days). Confirm against your bank.",
        },
        { source: "manager-statement" },
      );
      result.created_income.push(created.id);
    }

    const lineTx = new Map<string, number>();
    for (const l of a.lines) if (l.transaction_id) lineTx.set(l.key, l.transaction_id);
    const find = (k: number | string) => (typeof k === "number" ? a.lines[k] : a.lines.find((l) => l.key === k));
    for (const k of new Set(input.create_lines)) {
      const l = find(k);
      if (!l || l.status === "exists") {
        result.skipped.push(`Invoice line ${k}: ${l ? "already recorded" : "doesn't exist"}`);
        continue;
      }
      const o = input.overrides[l.key] ?? input.overrides[String(l.index)];
      const category = o?.category != null ? o.category : l.category_id;
      if (category == null) throw badRequest(`Invoice line "${l.item}" needs a category`);
      const created = createTransaction(
        db,
        actor,
        {
          property_id: a.propertyId,
          date: l.date,
          amount: -l.amount,
          category: typeof category === "number" ? undefined : category,
          category_id: typeof category === "number" ? category : undefined,
          subcategory: a.subcategory,
          description: o?.description ?? createdDescription(l),
          reference: createdReference(l.invoice),
        },
        { source: "manager-statement" },
      );
      result.created_expenses.push(created.id);
      lineTx.set(l.key, created.id);
    }

    result.line_transactions = a.lines.flatMap((l) =>
      lineTx.has(l.key) ? [{ key: l.key, document_id: l.document_id, transaction_id: lineTx.get(l.key)! }] : [],
    );
    result.invoice_transaction_ids = result.line_transactions.map((x) => x.transaction_id);
    result.anchor_transaction_id = statementAnchor(a.lines, lineTx);
    audit(db, actor, "import", "manager_statement", null, {
      month: a.month,
      tagged: result.tagged.length,
      flagged: result.flagged,
      created_income: result.created_income,
      created_expenses: result.created_expenses,
    });
    return result;
  });
}

// ======================= explained checks =======================

export const acknowledgeInput = z.object({
  property_id: z.number().int(),
  month: z.string().regex(MONTH, "Use YYYY-MM"),
  key: z.string().min(1).max(100).describe("The check's key from the month review"),
  note: z.string().trim().max(1000).default("").describe("Why it's fine, e.g. what the manager said"),
});

/** Mark a warning as explained so it stops counting as a to-do (the note shows on the month). */
export function acknowledgeCheck(db: DB, actor: Actor, raw: unknown) {
  requireWrite(actor);
  const i = acknowledgeInput.parse(raw);
  const propertyId = ownPropertyId(db, i.property_id);
  db.insert(managerAcknowledgements)
    .values({ propertyId, month: i.month, checkKey: i.key, note: i.note, createdBy: actor.user.id })
    .onConflictDoUpdate({
      target: [managerAcknowledgements.propertyId, managerAcknowledgements.month, managerAcknowledgements.checkKey],
      set: { note: i.note },
    })
    .run();
  audit(db, actor, "acknowledge", "manager_check", null, { month: i.month, key: i.key, note: i.note });
  return { month: i.month, key: i.key, explained: true };
}

export function unacknowledgeCheck(db: DB, actor: Actor, raw: unknown) {
  requireWrite(actor);
  const i = acknowledgeInput.omit({ note: true }).parse(raw);
  const propertyId = ownPropertyId(db, i.property_id);
  db.delete(managerAcknowledgements)
    .where(
      and(
        eq(managerAcknowledgements.propertyId, propertyId),
        eq(managerAcknowledgements.month, i.month),
        eq(managerAcknowledgements.checkKey, i.key),
      ),
    )
    .run();
  audit(db, actor, "unacknowledge", "manager_check", null, { month: i.month, key: i.key });
  return { month: i.month, key: i.key, explained: false };
}

/** Months (any year) whose saved paperwork has entries to add or warnings nobody has explained. For the to-do list. */
export function managerAttention(db: DB, opts: { propertyId?: number } = {}) {
  const props = opts.propertyId
    ? [opts.propertyId]
    : [
        ...new Set(
          db
            .selectDistinct({ id: managerDocuments.propertyId })
            .from(managerDocuments)
            .where(propertyScope(db, managerDocuments.propertyId))
            .all()
            .map((r) => r.id),
        ),
      ];
  const out: { property_id: number; month: string; to_add: number; to_check: number }[] = [];
  for (const propertyId of props) {
    const months = [
      ...new Set(
        db
          .selectDistinct({ month: managerDocuments.month })
          .from(managerDocuments)
          .where(eq(managerDocuments.propertyId, propertyId))
          .all()
          .map((r) => r.month),
      ),
    ].sort();
    if (!months.length) continue;
    const ctx = managerContext(db, propertyId);
    for (const month of months) {
      try {
        const p = previewManagerMonth(db, { property_id: propertyId, month }, ctx);
        if (p.summary.to_add || p.summary.to_check)
          out.push({ property_id: propertyId, month, to_add: p.summary.to_add, to_check: p.summary.to_check });
      } catch {
        out.push({ property_id: propertyId, month, to_add: 0, to_check: 1 });
      }
    }
  }
  return out;
}

/**
 * "Explained" marks made before checks had ids are keyed by a hash of the warning's wording at the time (`w:…`).
 * Runs at startup (db.ts, also for a restored backup; span `startup.rekey_explained`): reviews each month that has
 * such marks once and moves every mark to the key of each check it explained (several, when they read the same). A
 * mark whose warning no longer shows matched nothing before either; it is kept as `old:…` so its month isn't reviewed
 * again on every start. Not audited: no one did it, and there is nothing to undo. Delete this, and
 * `legacyDifferenceText`, once every database has been through it.
 */
export function rekeyExplainedChecks(db: DB): number {
  const legacy = db
    .select({
      id: managerAcknowledgements.id,
      propertyId: managerAcknowledgements.propertyId,
      month: managerAcknowledgements.month,
      key: managerAcknowledgements.checkKey,
      note: managerAcknowledgements.note,
      createdAt: managerAcknowledgements.createdAt,
      createdBy: managerAcknowledgements.createdBy,
      portfolioId: properties.portfolioId,
    })
    .from(managerAcknowledgements)
    .innerJoin(properties, eq(properties.id, managerAcknowledgements.propertyId)) // unscoped: every portfolio, at startup
    .where(like(managerAcknowledgements.checkKey, "w:%"))
    .all();
  if (!legacy.length) return 0;
  const oldKey = (f: Finding) =>
    `w:${createHash("sha1")
      .update(f.kind === "payout_differs" ? legacyDifferenceText(f.stay) : checkText(f))
      .digest("hex")
      .slice(0, 12)}`;
  const groups = new Map<string, typeof legacy>();
  for (const r of legacy) {
    const group = `${r.propertyId}|${r.month}`;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(r);
  }
  const contexts = new Map<number, ManagerContext>();
  let moved = 0;
  for (const rows of groups.values()) {
    const { propertyId, month, portfolioId } = rows[0]!;
    try {
      inPortfolio(portfolioId, () => {
        let a: Analysis | null = null;
        try {
          if (!contexts.has(propertyId)) contexts.set(propertyId, managerContext(db, propertyId));
          a = analyze(db, previewInput.parse({ property_id: propertyId, month }), contexts.get(propertyId));
        } catch (err) {
          // No saved paperwork for the month any more: its marks match nothing. Anything else is worth knowing.
          if (!(err instanceof AppError && err.status === 400)) throw err;
        }
        const newKeys = new Map<string, string[]>();
        for (const f of a?.findings ?? [])
          if (f.level === "warn" && !isCoverage(f))
            newKeys.set(oldKey(f), [...(newKeys.get(oldKey(f)) ?? []), checkKey(f)]);
        const taken = new Set(a?.checks.filter((c) => c.explained).map((c) => c.key));
        tx(db, () => {
          for (const r of rows) {
            const row = eq(managerAcknowledgements.id, r.id); // unscoped: a row found above, every portfolio
            const keys = (newKeys.get(r.key) ?? []).filter((k) => !taken.has(k));
            if (!keys.length) {
              db.update(managerAcknowledgements)
                .set({ checkKey: `old:${r.key}` })
                .where(row)
                .run();
              continue;
            }
            db.update(managerAcknowledgements).set({ checkKey: keys[0]! }).where(row).run();
            for (const key of keys.slice(1))
              db.insert(managerAcknowledgements)
                .values({
                  propertyId,
                  month,
                  checkKey: key,
                  note: r.note,
                  createdAt: r.createdAt,
                  createdBy: r.createdBy,
                })
                .run();
            for (const key of keys) taken.add(key);
            moved++;
          }
        });
      });
    } catch (err) {
      // One month's marks stay as they were (and are tried again on the next start); the others still move.
      log.warn(
        { err, property: propertyId, month },
        "couldn't move a month's explained manager warnings to their check ids",
      );
    }
  }
  return moved;
}

/** Applying a statement and explaining its warnings aren't undone from the history. */
export const managerStatementAudits = {
  "manager_statement:import": null,
  "manager_check:acknowledge": null,
  "manager_check:unacknowledge": null,
} satisfies Audits;
