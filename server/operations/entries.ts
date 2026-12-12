import { z } from "zod";
import * as ledger from "../services/ledger.ts";
import { categoriesWithUse } from "../services/categories.ts";
import { transactionDetail } from "../services/attachments.ts";
import * as duplicateScan from "../services/duplicate-scan.ts";
import { uploadIds } from "../services/uploads.ts";
import { overview, overviewInput } from "../services/overview.ts";
import { transactionsCsv } from "../services/csv.ts";
import { csvDownload, defineOp, id, ref } from "./define.ts";

/** Fields only the web app sends with a save: staged receipts, and the outbox's "check this replay". */
const formFields = {
  upload_ids: uploadIds.optional().describe("Pending uploads (POST /api/uploads) to attach to the entry"),
  flag_if_duplicate: z
    .boolean()
    .optional()
    .describe("Saved offline: flag the entry for review if it looks like one already in the ledger"),
};
const WEB_ONLY = ["upload_ids", "flag_if_duplicate"];

export const getOverview = defineOp({
  name: "get_overview",
  area: "entries",
  description:
    "Which portfolio this key works in, its properties, categories (with kind/default allocation), years with data, and each active property's to-do counts (flagged = review queue). Call this first, and pick the property to work on from here.",
  readOnly: true,
  rest: {
    method: "GET",
    path: "/overview",
    doc: "who you are, the portfolio, properties, categories, years (todo=true adds to-do counts)",
  },
  input: overviewInput,
  // Agents start here and want the review queue; the web app loads this on every page and has its own To do page.
  mcp: { defaults: { include_archived: false, todo: true } },
  run: ({ db, actor }, input) => overview(db, actor, input),
});

export const listCategories = defineOp({
  name: "list_categories",
  area: "entries",
  description: "List transaction categories with their subcategories (and how many transactions use each).",
  input: z.object({ include_archived: z.boolean().default(true) }),
  readOnly: true,
  mcp: { defaults: { include_archived: false } },
  rest: { method: "GET", path: "/categories", doc: "with subcategories and how many entries use each" },
  run: ({ db }, { include_archived }) => categoriesWithUse(db, include_archived),
});

export const searchTransactions = defineOp({
  name: "search_transactions",
  area: "entries",
  description: "Search/filter transactions. Returns items plus totals for the whole filtered set.",
  input: ledger.transactionQuery,
  property: "scope",
  readOnly: true,
  rest: {
    method: "GET",
    path: "/transactions",
    doc:
      "?property_id=&year=&month=YYYY-MM&from=&to=&category=&kind=&allocation=direct|indirect|none&vendor=&q=" +
      "&amount=69.95|50-100|>500|~70&needs_review=true&has_attachment=false&sort=date_desc&limit=100&offset=0",
  },
  run: ({ db }, q) => ledger.listTransactions(db, q),
});

export const getTransaction = defineOp({
  name: "get_transaction",
  area: "entries",
  description:
    "Get one transaction with its attachments and linked entries (`links`: e.g. a Stripe or Airbnb deposit's fee and add-back).",
  input: z.object({ id }),
  readOnly: true,
  rest: { method: "GET", path: "/transactions/:id", doc: "includes attachments and linked entries" },
  run: ({ db }, { id }) => transactionDetail(db, id),
});

export const findPossibleDuplicates = defineOp({
  name: "find_possible_duplicates",
  area: "entries",
  description:
    "Entries that look like one you are about to add: same property, exactly the same signed amount (expenses negative, income positive), dated within 3 days either side. Read-only. Call it before add_expense / add_transaction and show any matches to the user; a match is a suspicion, not a reason to refuse (two real charges of one amount can fall a day apart).",
  input: ledger.similarQuery,
  property: "one",
  readOnly: true,
  rest: {
    method: "GET",
    path: "/transactions/similar",
    doc: "?property_id=&date=&amount= possible duplicates (same property and signed amount, ±3 days) of an entry you are about to add",
  },
  run: ({ db }, q) => ledger.similarTransactions(db, q),
});

const txInput = z.object({ ...ledger.txFields, ...formFields });
const bulkRows = z
  .array(
    z
      .object(ledger.txFields)
      .omit({ property_id: true, category_id: true })
      .extend({ category: ref.describe("Category name or id (see list_categories)") }),
  )
  .min(1)
  .max(5000);

/** MCP's smaller answer: only rows that need attention, plus the new ids. */
const bulkResultForAgents = (r: ReturnType<typeof ledger.bulkCreate>) => ({
  ...r,
  results: r.results.filter((x) => x.status === "duplicate" || x.status === "error" || x.duplicate_of?.length),
  created_ids: r.results.flatMap((x) => (x.id ? [x.id] : [])),
});

export const bulkAddTransactions = defineOp({
  name: "bulk_add_transactions",
  area: "entries",
  description:
    "Import many transactions at once (e.g. from a bank CSV). Detects duplicates by external_id, or the same bank line: same property+date+amount, and a reference that is missing or the same ignoring case and spacing. Use dry_run=true first.",
  input: ledger.bulkInput,
  // Agents get each row checked up front and preview by default; REST reports a bad row in its answer.
  mcp: { fields: { transactions: bulkRows }, defaults: { dry_run: true } },
  rest: {
    method: "POST",
    path: "/transactions/bulk",
    doc: "{transactions:[...], dry_run, skip_duplicates, needs_review}",
  },
  run: ({ db, actor }, input) => ledger.bulkCreate(db, actor, input),
  mcpView: bulkResultForAgents,
});

export const addTransaction = defineOp({
  name: "add_transaction",
  area: "entries",
  description: "Record any transaction with a signed amount (income +, expense −).",
  input: txInput,
  mcp: { omit: WEB_ONLY, fields: { category: ref.describe("Category name or id (see list_categories)") } },
  rest: {
    method: "POST",
    path: "/transactions",
    doc: "one object, or an array (bulk)",
    status: 201,
    arrayBody: { op: bulkAddTransactions, key: "transactions" },
  },
  run: ({ db, actor }, input) => ledger.createTransaction(db, actor, input),
});

export const addExpense = defineOp({
  name: "add_expense",
  area: "entries",
  description: "Record an expense. Pass the amount PAID as a positive number; it is stored as negative.",
  input: z.object({
    ...ledger.txFields,
    amount: z.number().positive().describe("Amount paid, positive dollars"),
  }),
  mcp: { fields: { category: ref.describe("Category name or id (see list_categories)") } },
  run: ({ db, actor }, input) => ledger.createTransaction(db, actor, { ...input, amount: -Math.abs(input.amount) }),
});

export const updateTransaction = defineOp({
  name: "update_transaction",
  area: "entries",
  description:
    "Change fields on a transaction. Only the given fields change. Setting needs_review=false clears the review note.",
  // The service's patch fields leave out the create defaults: zod 4 fills `.default()` values even in optional
  // fields, so the create fields would reset every field left out.
  input: z.object({ id, ...ledger.singleTransactionPatch.shape, upload_ids: formFields.upload_ids }),
  mcp: { omit: ["upload_ids", "start_cadence"] },
  rest: { method: "PATCH", path: "/transactions/:id" },
  run: ({ db, actor }, { id, ...patch }) => ledger.updateTransaction(db, actor, id, patch),
});

export const bulkUpdateTransactions = defineOp({
  name: "bulk_update_transactions",
  area: "entries",
  description:
    "Apply the same change to many transactions (e.g. recategorize). All or nothing: if any entry can't take the change, nothing is saved and the error lists each one.",
  input: z.object({
    ids: z.array(z.number().int()).min(1),
    ...ledger.transactionPatch
      .pick({
        property: true,
        category: true,
        subcategory: true,
        vendor: true,
        allocation: true,
        possible_depreciation: true,
        account: true,
        needs_review: true,
        review_note: true,
      })
      .extend({
        property: ledger.transactionPatch.shape.property.describe("Move them to this property"),
        possible_depreciation: ledger.transactionPatch.shape.possible_depreciation.describe(
          "Flag for the preparer, or false to clear",
        ),
      }).shape,
  }),
  // `before` is the app's Undo; an agent undoes with another bulk update, so keep the answer small
  run: ({ db, actor }, { ids, ...patch }) => ({ updated: ledger.bulkUpdate(db, actor, { ids, patch }).updated }),
  rest: [],
});

export const bulkUpdate = defineOp({
  name: "bulk_update",
  area: "entries",
  mcp: false,
  input: z.object({
    ids: z.array(z.number().int()).optional(),
    patch: ledger.transactionPatch.optional(),
    changes: z.array(z.object({ id: z.number().int(), patch: ledger.transactionPatch })).optional(),
  }),
  rest: {
    method: "POST",
    path: "/transactions/bulk-update",
    doc:
      "{ids:[...], patch:{...}} or {changes:[{id, patch}]}; all or nothing (400 details.failures = [{id, error}]); " +
      "returns before:[...] to undo",
  },
  run: ({ db, actor }, input) => ledger.bulkUpdate(db, actor, input),
});

export const bulkDelete = defineOp({
  name: "bulk_delete_transactions",
  area: "entries",
  mcp: false,
  input: z.object({ ids: z.array(z.number().int()).min(1).max(5000) }),
  rest: { method: "POST", path: "/transactions/bulk-delete", doc: "{ids:[...]}" },
  run: ({ db, actor }, { ids }) => ledger.bulkDelete(db, actor, ids),
});

export const deleteTransaction = defineOp({
  name: "delete_transaction",
  area: "entries",
  description:
    "Soft-delete a transaction (restorable from the audit log). A payout fee goes with its add-back (partner_id), and a deposit takes its imported fee rows along (linked_ids); restoring brings them back together.",
  input: z.object({ id, expected_updated_at: ledger.transactionPatch.shape.expected_updated_at }),
  destructive: true,
  rest: { method: "DELETE", path: "/transactions/:id", doc: "soft delete; POST /api/transactions/:id/restore to undo" },
  run: ({ db, actor }, { id, expected_updated_at }) => ledger.deleteTransaction(db, actor, id, expected_updated_at),
});

export const restoreTransaction = defineOp({
  name: "restore_transaction",
  area: "entries",
  mcp: false,
  input: z.object({ id }),
  rest: { method: "POST", path: "/transactions/:id/restore", doc: "undo a delete" },
  run: ({ db, actor }, { id }) => ledger.restoreTransaction(db, actor, id),
});

export const flagForReview = defineOp({
  name: "flag_for_review",
  area: "entries",
  description: "Flag a transaction for human review with a reason.",
  input: z.object({ id: z.number().int(), note: z.string() }),
  run: ({ db, actor }, { id, note }) =>
    ledger.updateTransaction(db, actor, id, { needs_review: true, review_note: note }),
});

export const suggestions = defineOp({
  name: "suggestions",
  area: "entries",
  mcp: false,
  readOnly: true,
  rest: { method: "GET", path: "/suggestions", doc: "vendors with last-used category, subcategories, accounts" },
  run: ({ db }) => ledger.suggestions(db),
});

export const listPossibleDuplicates = defineOp({
  name: "list_possible_duplicates",
  area: "entries",
  description:
    "Saved entries that may be the same one entered twice: groups of entries of one property with exactly the same signed amount dated within 3 days of each other (chains count as one group), newest group first, each with its entries. This is the To do page's \"Possible duplicates\" list, the same rule as find_possible_duplicates; a match is a suspicion, never proof. Read-only. Recurring bills' own duplicate alerts (get_todo alerts) are not repeated here. Show the entries to the user; delete one with delete_transaction only when they say it is a repeat, or call dismiss_possible_duplicates when they say they are separate.",
  input: duplicateScan.listQuery,
  property: "scope",
  readOnly: true,
  rest: {
    method: "GET",
    path: "/possible-duplicates",
    doc: "?limit= groups of saved entries (one property, same amount, within 3 days) with their entries",
  },
  run: ({ db }, { property_id, limit }) => duplicateScan.listPossibleDuplicates(db, { propertyId: property_id, limit }),
});

export const dismissPossibleDuplicates = defineOp({
  name: "dismiss_possible_duplicates",
  area: "entries",
  description:
    'Mark one group from list_possible_duplicates as "Not a duplicate": its entries stay as they are and the group leaves the To do list for good (until an edit or a new entry makes a different group). Ask the user first. Pass the group\'s entry ids.',
  input: duplicateScan.dismissInput,
  rest: { method: "POST", path: "/possible-duplicates/dismiss", doc: '{ids} "Not a duplicate" for one group' },
  run: ({ db, actor }, input) => duplicateScan.dismissPossibleDuplicates(db, actor, input),
});

export const restorePossibleDuplicates = defineOp({
  name: "restore_possible_duplicates",
  area: "entries",
  mcp: false,
  input: duplicateScan.dismissInput,
  rest: { method: "POST", path: "/possible-duplicates/restore", doc: "{ids} undoes a dismissal" },
  run: ({ db, actor }, input) => duplicateScan.restorePossibleDuplicates(db, actor, input),
});

export const exportTransactions = defineOp({
  name: "export_transactions",
  area: "entries",
  mcp: false,
  readOnly: true,
  input: ledger.transactionQuery.omit({ limit: true, offset: true }),
  property: "scope",
  rest: { method: "GET", path: "/export/transactions.csv", doc: "?year= and the other list filters" },
  run: ({ db }, q) =>
    csvDownload(transactionsCsv(ledger.listAllTransactions(db, q)), `transactions${q.year ? "-" + q.year : ""}.csv`),
});

export const entryOperations = [
  getOverview,
  listCategories,
  searchTransactions,
  // before `/transactions/:id`, which would take "similar" for an id
  findPossibleDuplicates,
  getTransaction,
  addExpense,
  addTransaction,
  bulkAddTransactions,
  updateTransaction,
  bulkUpdateTransactions,
  bulkUpdate,
  bulkDelete,
  deleteTransaction,
  restoreTransaction,
  flagForReview,
  suggestions,
  listPossibleDuplicates,
  dismissPossibleDuplicates,
  restorePossibleDuplicates,
  exportTransactions,
];
