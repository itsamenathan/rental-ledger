import { z } from "zod";
import * as manager from "../services/manager-statement.ts";
import * as docs from "../services/manager-documents.ts";
import * as repeats from "../services/invoice-repeats.ts";
import { badRequest } from "../context.ts";
import { defineOp, flag, id, storedFile, uploadedFiles } from "./define.ts";

/** The month review without the parsed statement (the agent sent it, or it's saved). */
const reviewForAgents = ({ statement: _s, ...r }: ReturnType<typeof manager.previewManagerMonth>) => r;

export const listManagerMonths = defineOp({
  name: "list_manager_months",
  area: "manager",
  description:
    "The manager paperwork saved for a year: per month, the saved owner statement and invoices and a status (done, todo = entries to add, check = something to look at, empty = nothing saved).",
  input: z.object({ year: z.number().int().min(2000).max(2100).optional().describe("Default: this year") }),
  property: "one",
  readOnly: true,
  rest: { method: "GET", path: "/manager/months", doc: "?year= per month: saved documents and what still needs doing" },
  run: ({ db }, { year, property_id }) =>
    manager.managerYear(db, { year: year ?? new Date().getFullYear(), property: property_id }),
});

export const previewManagerMonth = defineOp({
  name: "preview_manager_month",
  area: "manager",
  description:
    "Reconcile the property manager's monthly paperwork against the ledger WITHOUT writing. Pass just `month` to review that month's saved documents (see list_manager_months), or pass the owner-statement CSV text and/or the invoice text (all pages; read the PDF yourself) or parsed invoice lines. Shows which reservation payouts are recorded (Airbnb: one deposit; VRBO: deposit + balance, or batched in Stripe transfers), which invoice lines are missing, and cross-checks (management fee, cleaning, waiver, commission, totals). A missing row with `possible_duplicates` looks like an entry already in the ledger (same amount within 3 days, not matched to anything else): show it to the user before creating it. Run this before apply_manager_month.",
  input: manager.previewInput,
  property: "one",
  readOnly: true,
  rest: {
    method: "GET",
    path: "/manager/months/:month",
    doc: "a month reviewed from its saved documents (?subcategory= overrides the manager name)",
  },
  run: ({ db }, input) => manager.previewManagerMonth(db, input),
  mcpView: reviewForAgents,
});

export const applyManagerMonth = defineOp({
  name: "apply_manager_month",
  area: "manager",
  description:
    "Write what preview_manager_month proposed. Takes the same inputs plus which missing income rows (create_income: reservation ids) and invoice lines (create_lines: line keys from the preview) to create; overrides sets a category for a line the preview couldn't categorize. Matched income rows get the reservation id noted in an empty description; a deposit that differs from the statement is flagged for review (once). Already-recorded items are never duplicated. With only `month`, the saved documents are used and attached to the entries. Ask the user before creating income rows, and before creating any row the preview showed with `possible_duplicates` (applying never checks again).",
  input: manager.applyInput.extend({
    attach: z.boolean().optional().describe("With saved documents: attach them to the entries (default true)"),
  }),
  property: "one",
  mcp: { omit: ["attach"] },
  rest: {
    method: "POST",
    path: "/manager/months/:month/apply",
    doc: "{create_income, create_lines, overrides} from the saved documents",
  },
  run: ({ db, actor }, input) => docs.applyMonth(db, actor, input),
});

export const explainManagerCheck = defineOp({
  name: "explain_manager_check",
  area: "manager",
  description:
    "Mark a warning from a manager-month review as explained (e.g. the manager confirmed a refund), so it no longer counts as a to-do; the note shows on the month. Pass the check's key from preview_manager_month. undo=true reopens it. Ask the user first.",
  input: manager.acknowledgeInput.extend({ undo: z.boolean().optional() }),
  property: "one",
  rest: [
    { method: "POST", path: "/manager/months/:month/explained", doc: "{key, note} the warning is explained" },
    { method: "DELETE", path: "/manager/months/:month/explained", with: { undo: true }, doc: "{key} reopens it" },
  ],
  run: ({ db, actor }, { undo, ...input }) =>
    undo ? manager.unacknowledgeCheck(db, actor, input) : manager.acknowledgeCheck(db, actor, input),
});

export const listInvoiceRepeatDismissals = defineOp({
  name: "list_invoice_repeat_dismissals",
  area: "manager",
  description:
    'Invoice phrases the user said legitimately recur ("this recurs"), so they are never flagged as billed again on this property\'s manager invoices.',
  property: "one",
  readOnly: true,
  rest: { method: "GET", path: "/manager/repeat-dismissals" },
  run: ({ db }, { property_id }) => repeats.listRepeatDismissals(db, { property: property_id }),
});

export const dismissInvoiceRepeat = defineOp({
  name: "dismiss_invoice_repeat",
  area: "manager",
  description:
    '"This recurs": stop flagging an invoice phrase (the `phrase` of a repeat warning from preview_manager_month) as billed again, for this property only. Ask the user first.',
  input: repeats.repeatDismissInput,
  property: "one",
  rest: { method: "POST", path: "/manager/repeat-dismissals", status: 201, doc: "{phrase, note?}" },
  run: ({ db, actor }, input) => repeats.dismissRepeat(db, actor, input),
});

export const removeInvoiceRepeatDismissal = defineOp({
  name: "remove_invoice_repeat_dismissal",
  area: "manager",
  description: "Flag a remembered invoice phrase as a repeat again (id from list_invoice_repeat_dismissals).",
  input: z.object({ id: z.number().int() }),
  rest: { method: "DELETE", path: "/manager/repeat-dismissals/:id" },
  run: ({ db, actor }, { id }) => repeats.undismissRepeat(db, actor, id),
});

export const saveManagerDocument = defineOp({
  name: "save_manager_document",
  area: "manager",
  description:
    "Save an owner-statement CSV or a manager invoice so its month can be reviewed later. Give the text (CSV, or the invoice's text) or the original file as base64 (a PDF is read automatically). The kind and month are detected; pass month to override. A different file for a month's statement (or the same invoice number) is reported as a conflict unless replace=true.",
  input: z.object({
    filename: z.string(),
    text: z.string().optional(),
    base64: z.string().optional(),
    month: z.string().optional(),
    replace: z.boolean().optional(),
  }),
  property: "one",
  run: ({ db, actor }, { property_id, ...input }) =>
    docs.saveDocumentFrom(db, actor, { ...input, property: property_id }),
});

export const uploadManagerDocuments = defineOp({
  name: "upload_manager_documents",
  area: "manager",
  mcp: false,
  input: z.object({ file: uploadedFiles, month: z.string().optional(), replace: z.string().optional() }),
  property: "one",
  rest: {
    method: "POST",
    path: "/manager/documents",
    body: "multipart",
    doc: 'statements / invoices: multipart, any number of "file" fields (kind and month are detected)',
  },
  run: ({ db, actor }, { file, month, replace, property_id }) => {
    if (!file.length) throw badRequest('Send multipart/form-data with one or more "file" fields');
    return docs.saveDocuments(db, actor, file, {
      property: property_id,
      replace: replace === "true",
      month: month || undefined,
    });
  },
});

export const managerDocumentFile = defineOp({
  name: "manager_document_file",
  area: "manager",
  mcp: false,
  readOnly: true,
  input: z.object({ id, download: flag }),
  rest: { method: "GET", path: "/manager/documents/:id/file", doc: "the saved file; ?download saves it" },
  run: async ({ db }, { id, download }) => {
    const { meta, data } = await docs.readDocument(db, id);
    return storedFile(meta, new Uint8Array(data), meta.content_type === "application/pdf" && !download);
  },
});

export const updateManagerDocument = defineOp({
  name: "update_manager_document",
  area: "manager",
  mcp: false,
  input: z.object({ id, ...docs.documentPatch.shape }),
  rest: { method: "PATCH", path: "/manager/documents/:id", doc: "{month} when detection got it wrong" },
  run: ({ db, actor }, { id, ...patch }) => docs.updateDocument(db, actor, id, patch),
});

export const deleteManagerDocument = defineOp({
  name: "delete_manager_document",
  area: "manager",
  mcp: false,
  input: z.object({ id }),
  rest: { method: "DELETE", path: "/manager/documents/:id" },
  run: ({ db, actor }, { id }) => docs.deleteDocument(db, actor, id),
});

export const managerOperations = [
  listManagerMonths,
  previewManagerMonth,
  applyManagerMonth,
  explainManagerCheck,
  listInvoiceRepeatDismissals,
  dismissInvoiceRepeat,
  removeInvoiceRepeatDismissal,
  saveManagerDocument,
  uploadManagerDocuments,
  managerDocumentFile,
  updateManagerDocument,
  deleteManagerDocument,
];
