/**
 * A property's saved manager paperwork (`manager_documents`), read for everything that needs it: the month review
 * (manager-statement.ts), saving documents (manager-documents.ts), the calendar's statement stays (and the occupancy
 * built from them), State tax and To do.
 *
 * - Each document is parsed once: results are kept per database handle and document row (a row's text never
 *   changes), so a To do load that asks for the same property's paperwork several times reads the rows again but
 *   parses nothing again, and a restore, which swaps the handle, starts afresh.
 * - Which copy wins is decided here only: in a month with several statements the latest upload is used, and a
 *   reservation on several statements (its deposit month and its stay month) is read from the latest statement, by
 *   month and then upload.
 * - A file that can't be read is left out of everything built from the paperwork; only its own month reports it.
 */
import { and, eq, inArray, like } from "drizzle-orm";
import type { DB } from "../db.ts";
import { managerDocuments } from "../db/schema.ts";
import { propertyScope } from "../portfolio.ts";
import { withSpan } from "../telemetry.ts";
import {
  parseInvoiceText,
  parseStatementCsv,
  type Invoice,
  type ParsedStatement,
  type Reservation,
} from "./manager-parse.ts";

export type DocKind = "statement" | "invoice";

export interface SavedDoc {
  id: number;
  month: string;
  kind: DocKind;
  filename: string;
  content_type: string;
  size: number;
  reference: string;
  created_at: string;
}

const docCols = {
  id: managerDocuments.id,
  month: managerDocuments.month,
  kind: managerDocuments.kind,
  filename: managerDocuments.filename,
  content_type: managerDocuments.contentType,
  size: managerDocuments.size,
  reference: managerDocuments.reference,
  created_at: managerDocuments.createdAt,
};

/** The property's saved documents (optionally one month or year), by month, kind and upload. */
export function listDocuments(db: DB, propertyId: number, opts: { month?: string; year?: number } = {}): SavedDoc[] {
  return db
    .select(docCols)
    .from(managerDocuments)
    .where(
      and(
        propertyScope(db, managerDocuments.propertyId, propertyId),
        opts.month ? eq(managerDocuments.month, opts.month) : undefined,
        opts.year ? like(managerDocuments.month, `${opts.year}-%`) : undefined,
      ),
    )
    .orderBy(managerDocuments.month, managerDocuments.kind, managerDocuments.id)
    .all();
}

// ---------- parsing, once per file ----------

type Parsed =
  | { kind: "statement"; statement: ParsedStatement }
  | { kind: "invoice"; invoice: Invoice }
  | { kind: DocKind; error: string };

/** Parsed documents by row id, per database handle. */
const cache = new WeakMap<DB, Map<number, Parsed>>();
const CACHE_LIMIT = 2000;

function deepFreeze<T>(v: T): T {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}

/** Read a document's text into its parsed form; an unreadable file is an `error`, never thrown. */
function parseDocument(kind: DocKind, text: string): Parsed {
  try {
    // Frozen: every caller shares the result, so none may change it.
    return deepFreeze(
      kind === "statement" ? { kind, statement: parseStatementCsv(text) } : { kind, invoice: parseInvoiceText(text) },
    );
  } catch (e) {
    return { kind, error: (e as Error).message };
  }
}

// ---------- a property's paperwork ----------

export interface SavedStatement {
  docId: number;
  month: string;
  statement: ParsedStatement;
}
export interface SavedInvoice {
  docId: number;
  month: string;
  invoice: Invoice;
}
export interface UnreadableDoc {
  docId: number;
  month: string;
  kind: DocKind;
  error: string;
}

export interface Paperwork {
  propertyId: number;
  /** every saved document, by month and then upload */
  documents: { id: number; month: string; kind: DocKind }[];
  /** the readable ones, in the same order */
  statements: SavedStatement[];
  invoices: SavedInvoice[];
  unreadable: UnreadableDoc[];
}

/** Every saved document of the property, each parsed once (span `manager.paperwork`). */
export function savedPaperwork(db: DB, propertyId: number): Paperwork {
  return withSpan("manager.paperwork", { "app.property.id": propertyId }, () => {
    const documents = db
      .select({ id: managerDocuments.id, month: managerDocuments.month, kind: managerDocuments.kind })
      .from(managerDocuments)
      .where(propertyScope(db, managerDocuments.propertyId, propertyId))
      .orderBy(managerDocuments.month, managerDocuments.id)
      .all();
    let saved = cache.get(db);
    if (!saved) cache.set(db, (saved = new Map()));
    // This call's results, so trimming the cache below can't drop one it is about to read.
    const mine = new Map<number, Parsed>();
    const unparsed: number[] = [];
    for (const d of documents) {
      const p = saved.get(d.id);
      if (p) mine.set(d.id, p);
      else unparsed.push(d.id);
    }
    for (let i = 0; i < unparsed.length; i += 500)
      for (const t of db
        .select({ id: managerDocuments.id, kind: managerDocuments.kind, text: managerDocuments.text })
        .from(managerDocuments)
        .where(inArray(managerDocuments.id, unparsed.slice(i, i + 500))) // unscoped: ids from the scoped query above
        .all())
        mine.set(t.id, parseDocument(t.kind, t.text));
    for (const id of unparsed) {
      if (saved.size >= CACHE_LIMIT) saved.delete(saved.keys().next().value!);
      saved.set(id, mine.get(id)!);
    }
    const out: Paperwork = { propertyId, documents: [], statements: [], invoices: [], unreadable: [] };
    for (const d of documents) {
      out.documents.push({ id: d.id, month: d.month, kind: d.kind });
      const p = mine.get(d.id)!;
      if ("error" in p) out.unreadable.push({ docId: d.id, month: d.month, kind: d.kind, error: p.error });
      else if (p.kind === "statement") out.statements.push({ docId: d.id, month: d.month, statement: p.statement });
      else out.invoices.push({ docId: d.id, month: d.month, invoice: p.invoice });
    }
    return out;
  });
}

/**
 * One month's paperwork as its review uses it: the latest statement uploaded for the month (the others are named in a
 * warning), every invoice, and a warning for each file that can't be read. `saved` is false when the month has no
 * document at all.
 */
export function monthPaperwork(p: Paperwork, month: string) {
  const docs = p.documents.filter((d) => d.month === month);
  const warnings: string[] = [];
  const statementDocs = docs.filter((d) => d.kind === "statement");
  if (statementDocs.length > 1)
    warnings.push(`${month} has ${statementDocs.length} statements saved; using the latest`);
  const latest = statementDocs.at(-1);
  let statement: ParsedStatement | null = null;
  if (latest) {
    const bad = p.unreadable.find((u) => u.docId === latest.id);
    if (bad) warnings.push(`The saved statement couldn't be read: ${bad.error}`);
    else statement = p.statements.find((s) => s.docId === latest.id)!.statement;
  }
  const invoices: SavedInvoice[] = [];
  for (const d of docs.filter((x) => x.kind === "invoice")) {
    const bad = p.unreadable.find((u) => u.docId === d.id);
    if (bad) warnings.push(`A saved invoice couldn't be read: ${bad.error}`);
    else invoices.push(p.invoices.find((i) => i.docId === d.id)!);
  }
  return { saved: docs.length > 0, statement, invoices, warnings };
}

/**
 * Every reservation on the property's saved statements, once per reservation id: a stay can show up on several
 * statements (a deposit month and a stay month), and the latest statement (by month, then upload) wins. `month` is
 * the statement it was read from.
 */
export function savedReservations(p: Pick<Paperwork, "statements">): (Reservation & { month: string })[] {
  const byId = new Map<string, Reservation & { month: string }>();
  for (const s of p.statements)
    for (const r of s.statement.reservations) byId.set(r.reservation_id, { ...r, month: s.month });
  return [...byId.values()];
}

/** Months with a saved statement document, readable or not. */
export const statementMonths = (p: Paperwork) =>
  new Set(p.documents.filter((d) => d.kind === "statement").map((d) => d.month));
