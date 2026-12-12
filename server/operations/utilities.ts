import { z } from "zod";
import { defineOp, yearField } from "./define.ts";
import * as u from "../services/utilities.ts";
import * as csv from "../services/utility-import.ts";
const common = { area: "utilities", property: "one" } as const;
export const utilityOperations = [
  defineOp({
    ...common,
    name: "list_meters",
    description: "List utility meters, including archived meters.",
    readOnly: true,
    input: z.object({}),
    rest: { method: "GET", path: "/utilities/meters", doc: "Includes archived meters" },
    run: ({ db }, q) => u.meters(db, q.property_id),
  }),
  defineOp({
    ...common,
    name: "save_meter",
    destructive: true,
    description:
      "Add or update a meter. For a combined bill set covers to the meter ids and omit the unit. Remove only unused meters.",
    input: u.meterInput,
    rest: { method: "POST", path: "/utilities/meters", doc: "{id?, name?, unit?, covers?, archived?, remove?}" },
    run: ({ db, actor }, q) => u.saveMeter(db, actor, q.property_id, q),
  }),
  defineOp({
    ...common,
    name: "list_readings",
    description: "Monthly utility readings, positive bill cents, rates and totals for one year.",
    readOnly: true,
    input: z.object({ year: yearField }),
    rest: { method: "GET", path: "/utilities", doc: "?year=" },
    run: ({ db }, q) => u.yearGrid(db, q.property_id, q.year),
  }),
  defineOp({
    ...common,
    name: "set_readings",
    destructive: true,
    description:
      "Save one or more monthly meter readings. Omitted fields stay unchanged. Use null to clear a value or unlink a transaction.",
    input: z.object({ rows: u.rowsInput }),
    rest: {
      method: "PUT",
      path: "/utilities",
      doc: "{rows: [{month, meter_id, usage?, bill_cents?, transaction_id?}]}",
    },
    run: ({ db, actor }, q) => u.saveReadings(db, actor, q.property_id, q.rows),
  }),
  defineOp({
    ...common,
    name: "utility_payments",
    description: "Suggest Utilities expenses near a reading month, exact amounts first.",
    input: u.candidateInput,
    readOnly: true,
    rest: { method: "GET", path: "/utilities/payments", doc: "?month=&meter_id=&bill_cents=" },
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
    rest: { method: "POST", path: "/utilities/preview", doc: "{text, mapping} Check monthly readings" },
    run: ({ db }, q) => csv.preview(db, q.property_id, q),
  }),
  defineOp({
    ...common,
    name: "import_utility_csv",
    mcp: false,
    input: csv.importInput,
    rest: { method: "POST", path: "/utilities/commit", doc: "{text, mapping} Add new readings only" },
    run: ({ db, actor }, q) => csv.commit(db, actor, q.property_id, q),
  }),
];
