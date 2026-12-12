import { z } from "zod";
import * as csvImport from "../services/csv-import.ts";
import * as stripeImport from "../services/stripe-import.ts";
import * as airbnbImport from "../services/airbnb-import.ts";
import { feeCommitInput, feePreviewInput } from "../services/payout-fees.ts";
import { defineOp, id } from "./define.ts";

// ---- projections: MCP's smaller answers ----

/** A few samples per column, and no parsed rows (the agent has the file). */
const inspectionForAgents = ({ rows: _rows, ...r }: ReturnType<typeof csvImport.inspectCsv>) => ({
  ...r,
  columns: r.columns.map((c) => ({ ...c, samples: c.samples.slice(0, 3) })),
});

/** Rows as bulk_add_transactions takes them: the property's id as `property`, without the raw cells. */
const previewForAgents = (r: ReturnType<typeof csvImport.previewImport>) => ({
  summary: r.summary,
  rows: r.rows.map(({ category_id: _c, cells: _cells, property_id, external_id, ...x }) => ({
    ...x,
    property: property_id,
    external_id: external_id ?? undefined,
  })),
});

const stripeForAgents = (r: ReturnType<typeof stripeImport.previewStripe>) => ({
  ...r,
  payouts: r.payouts.map(({ charges, ...p }) => ({
    ...p,
    charges: charges.map((c) => ({
      id: c.id,
      date: c.date,
      amount: c.amount,
      fee: c.fee,
      guest: c.guest,
      reservation_id: c.reservation_id,
    })),
  })),
});

const airbnbForAgents = (r: ReturnType<typeof airbnbImport.previewAirbnb>) => ({
  ...r,
  payouts: r.payouts.map(({ lines, ...p }) => ({
    ...p,
    lines: lines.map((l) => ({
      type: l.type,
      confirmation_code: l.confirmation_code,
      guest: l.guest,
      start: l.start,
      end: l.end,
      amount: l.amount,
      service_fee: l.service_fee,
      gross: l.gross,
    })),
  })),
});

// ---- CSV import ----

export const inspectCsv = defineOp({
  name: "inspect_csv",
  area: "csv",
  description:
    "Look at a CSV export (any bank, card or provider) before importing: delimiter, header row, a sample of each column, and a suggested column mapping (a saved import profile with the same headers when there is one). Pass the mapping, adjusted if needed, to preview_csv_import.",
  input: csvImport.inspectInput,
  readOnly: true,
  rest: { method: "POST", path: "/import/inspect", doc: "{text} layout, columns and a suggested mapping" },
  run: ({ db }, input) => csvImport.inspectCsv(db, input),
  mcpView: inspectionForAgents,
});

export const previewCsvImport = defineOp({
  name: "preview_csv_import",
  area: "csv",
  description:
    "Apply a column mapping to a CSV and check each row against existing transactions WITHOUT writing. Statuses: new, duplicate (same transaction id, or same day + amount), possible (same amount within window_days: ask the user), error, skipped (matched one of mapping.skip_rules [{column, contains}], e.g. money-market sweeps). Each row has a guessed `category` (from the file or vendor history; null = ask). To add rows, pass them to bulk_add_transactions as {date, amount, category, subcategory, vendor, reference, description, account, external_id, property, refund: true} with skip_duplicates=false (the preview already decided).",
  input: csvImport.previewInput,
  readOnly: true,
  rest: {
    method: "POST",
    path: "/import/preview",
    doc: "{text, mapping, property?} each row checked against existing transactions",
  },
  run: ({ db }, input) => csvImport.previewImport(db, input),
  mcpView: previewForAgents,
});

export const commitCsvImport = defineOp({
  name: "commit_csv_import",
  area: "csv",
  mcp: false,
  input: csvImport.commitInput,
  rest: { method: "POST", path: "/import/commit", doc: "{transactions} the rows kept; returns audit_id to undo" },
  run: ({ db, actor }, input) => csvImport.commitImport(db, actor, input),
});

export const listImportProfiles = defineOp({
  name: "list_import_profiles",
  area: "csv",
  description: "Saved CSV column mappings, one per bank/provider export layout.",
  readOnly: true,
  rest: { method: "GET", path: "/import/profiles" },
  run: ({ db }) => csvImport.listProfiles(db),
});

export const saveImportProfile = defineOp({
  name: "save_import_profile",
  area: "csv",
  description:
    "Save a CSV column mapping under a name (replaces a profile with the same name). `headers` is the file's header row, used to pick the profile automatically next time.",
  input: csvImport.profileInput,
  rest: { method: "POST", path: "/import/profiles", doc: "{name, headers, mapping}" },
  run: ({ db, actor }, input) => csvImport.saveProfile(db, actor, input),
});

export const deleteImportProfile = defineOp({
  name: "delete_import_profile",
  area: "csv",
  mcp: false,
  input: z.object({ id }),
  rest: { method: "DELETE", path: "/import/profiles/:id" },
  run: ({ db, actor }, { id }) => csvImport.deleteProfile(db, actor, id),
});

// ---- payout fees ----

const csvText = { text: z.string().min(1).max(5_000_000).describe("The CSV file's text") };

export const previewStripeFees = defineOp({
  name: "preview_stripe_fees",
  area: "fees",
  description:
    "Read a Stripe payments export (Payments → Export, all columns) WITHOUT writing: charges grouped by payout, each matched to its Rental Income deposit (the net amount: charges minus fees). Status per payout: ready (fee entries can be added), imported, unmatched (no deposit found), pending (not paid out yet), refunded (given back before it was paid out: no deposit is coming, never add one). Also totals per year (what guests paid, fees, deposited), `refunds` and warnings. A payout with no deposit of that amount can still match one smaller by refunds made around then (its notes say so: that refund is already counted, never enter it again). `refunds` lists those needing a look: kind check (nothing accounts for it: enter it as negative Rental Income only if the money left the bank as its own withdrawal and isn't entered), counted_twice or never_paid (`entry` is a negative entry that probably shouldn't be there; ask the user before deleting). Disputes are in warnings.",
  input: feePreviewInput.extend(csvText),
  readOnly: true,
  rest: { method: "POST", path: "/import/stripe/preview", doc: "{text, property?} Stripe payments export" },
  run: ({ db }, input) => stripeImport.previewStripe(db, input),
  mcpView: stripeForAgents,
});

export const importStripeFees = defineOp({
  name: "import_stripe_fees",
  area: "fees",
  description:
    "For each chosen ready payout from preview_stripe_fees, add the card fees as an expense (category default Commissions, subcategory Stripe) and the same amount back as income (subcategory Stripe fees), dated like the deposit. The deposit itself is not changed. Importing again adds nothing.",
  input: feeCommitInput.extend({
    ...csvText,
    payouts: feeCommitInput.shape.payouts.describe("Payout ids (po_…) with status ready"),
  }),
  rest: { method: "POST", path: "/import/stripe/commit", doc: "{text, property?, payouts, category?}" },
  run: ({ db, actor }, input) => stripeImport.commitStripe(db, actor, input),
});

export const previewAirbnbFees = defineOp({
  name: "preview_airbnb_fees",
  area: "fees",
  description:
    'Read an Airbnb earnings export (Earnings → Paid → Export CSV, everything under "What to include") WITHOUT writing: each payout (by reference code) with the reservations and adjustments it paid, matched to its Rental Income deposit (exact Paid out amount). Fees = the host service fee (+ fast pay fee); gross = paid out + fees. Status per payout: ready, imported, unmatched (no deposit found), pending (on its way or not paid out yet). Also totals per year. Airbnb remitted tax is not income and is left out.',
  input: feePreviewInput.extend(csvText),
  readOnly: true,
  rest: { method: "POST", path: "/import/airbnb/preview", doc: "{text, property?} Airbnb earnings export" },
  run: ({ db }, input) => airbnbImport.previewAirbnb(db, input),
  mcpView: airbnbForAgents,
});

export const importAirbnbFees = defineOp({
  name: "import_airbnb_fees",
  area: "fees",
  description:
    "For each chosen ready payout from preview_airbnb_fees, add Airbnb's fees as an expense (category default Commissions, subcategory Airbnb) and the same amount back as income (subcategory Airbnb fees), dated like the deposit. The deposit itself is not changed. Importing again adds nothing.",
  input: feeCommitInput.extend({
    ...csvText,
    payouts: feeCommitInput.shape.payouts.describe("Payout reference codes (M-…) with status ready"),
  }),
  rest: { method: "POST", path: "/import/airbnb/commit", doc: "{text, property?, payouts, category?}" },
  run: ({ db, actor }, input) => airbnbImport.commitAirbnb(db, actor, input),
});

export const importOperations = [
  inspectCsv,
  previewCsvImport,
  commitCsvImport,
  listImportProfiles,
  saveImportProfile,
  deleteImportProfile,
  previewStripeFees,
  importStripeFees,
  previewAirbnbFees,
  importAirbnbFees,
];
