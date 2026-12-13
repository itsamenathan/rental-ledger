import { z } from "zod";
import { defineOp, yearField } from "./define.ts";
import * as u from "../services/utilities.ts";
import * as csv from "../services/utility-import.ts";
const common = { area: "utilities", property: "one" } as const;
export const utilityOperations = [
  defineOp({
    ...common,
    name: "list_utilities",
    description:
      "List a property's utilities (what it measures, with a unit) and bills (what it pays, and which utilities each covers), archived included.",
    readOnly: true,
    input: z.object({}),
    rest: { method: "GET", path: "/utilities/setup", doc: "{utilities, bills} including archived" },
    run: ({ db }, q) => u.setup(db, q.property_id),
  }),
  defineOp({
    ...common,
    name: "save_utility",
    destructive: true,
    description:
      "Add or update a utility such as Electric in kWh. Archive one you stopped tracking. Remove only one with no usage.",
    input: u.utilityInput,
    rest: { method: "POST", path: "/utilities/utility", doc: "{id?, name?, unit?, archived?, remove?}" },
    run: ({ db, actor }, q) => u.saveUtility(db, actor, q.property_id, q),
  }),
  defineOp({
    ...common,
    name: "save_bill",
    destructive: true,
    description:
      "Add or update a bill and the utilities it covers (none for internet or trash). One bill can cover several utilities, such as electric and water on one city statement. Archive a bill you stopped paying. Remove only one with no amounts.",
    input: u.billInput,
    rest: { method: "POST", path: "/utilities/bill", doc: "{id?, name?, covers?, archived?, remove?}" },
    run: ({ db, actor }, q) => u.saveBill(db, actor, q.property_id, q),
  }),
  defineOp({
    ...common,
    name: "list_utility_months",
    description:
      "One year of monthly usage for each utility and the amount on each bill, with totals. Columns include archived utilities and bills that have something entered that year.",
    readOnly: true,
    input: z.object({ year: yearField }),
    rest: { method: "GET", path: "/utilities", doc: "?year=" },
    run: ({ db }, q) => u.yearGrid(db, q.property_id, q.year),
  }),
  defineOp({
    ...common,
    name: "set_utility_months",
    destructive: true,
    description:
      "Save monthly usage per utility and amounts per bill (positive cents, including taxes and fees). Omitted fields stay unchanged. Use null to clear a usage or amount, or to unlink a transaction. An archived utility or bill must be restored first.",
    input: u.monthsInput,
    rest: {
      method: "PUT",
      path: "/utilities",
      doc: "{readings?: [{utility_id, month, usage}], amounts?: [{bill_id, month, amount_cents?, transaction_id?}]}",
    },
    run: ({ db, actor }, q) => u.saveMonths(db, actor, q.property_id, q),
  }),
  defineOp({
    ...common,
    name: "utility_payments",
    description: "Suggest Utilities expenses near a bill's month, exact amounts first.",
    input: u.candidateInput,
    readOnly: true,
    rest: { method: "GET", path: "/utilities/payments", doc: "?month=&bill_id=&amount_cents=" },
    run: ({ db }, q) => u.candidates(db, q.property_id, q),
  }),
  defineOp({
    ...common,
    name: "inspect_utility_csv",
    mcp: false,
    input: csv.fileInput,
    readOnly: true,
    rest: { method: "POST", path: "/utilities/inspect", doc: "{text} Guess date, usage and bill columns" },
    run: ({ db }, q) => csv.inspect(db, q.property_id, q.text),
  }),
  defineOp({
    ...common,
    name: "preview_utility_csv",
    mcp: false,
    input: csv.importInput,
    readOnly: true,
    rest: { method: "POST", path: "/utilities/preview", doc: "{text, mapping} Check monthly usage and amounts" },
    run: ({ db }, q) => csv.preview(db, q.property_id, q),
  }),
  defineOp({
    ...common,
    name: "import_utility_csv",
    mcp: false,
    input: csv.importInput,
    rest: { method: "POST", path: "/utilities/commit", doc: "{text, mapping} Add months that are still empty" },
    run: ({ db, actor }, q) => csv.commit(db, actor, q.property_id, q),
  }),
];
