import { z } from "zod";
import { defineOp, yearField } from "./define.ts";
import * as m from "../services/mortgage.ts";
const common = { area: "mortgage", property: "one" } as const;
export const mortgageOperations = [
  defineOp({
    ...common,
    name: "list_loans",
    readOnly: true,
    description: "List active and closed loans with their terms.",
    input: z.object({}),
    rest: { method: "GET", path: "/mortgage/loans", doc: "List active and closed loans with their terms." },
    run: ({ db }, q) => m.loans(db, q.property_id),
  }),
  defineOp({
    ...common,
    name: "save_loan",
    description:
      "Add a loan or replace its terms by id. Set closed to close or reopen. Payment is monthly principal and interest in cents.",
    input: m.loanInput,
    rest: {
      method: "POST",
      path: "/mortgage/loans",
      doc: "Add a loan or replace its terms by id. Set closed to close or reopen. Payment is monthly principal and interest in cents.",
    },
    run: ({ db, actor }, q) => m.saveLoan(db, actor, q.property_id, q),
  }),
  defineOp({
    ...common,
    name: "delete_loan",
    destructive: true,
    description: "Delete an empty loan by loan_id.",
    input: m.loanRef,
    rest: { method: "POST", path: "/mortgage/loans/delete", doc: "Delete an empty loan by loan_id." },
    run: ({ db, actor }, q) => m.deleteLoan(db, actor, q.property_id, q.loan_id),
  }),
  defineOp({
    ...common,
    name: "list_mortgage_statements",
    readOnly: true,
    description:
      "List statements and payoff estimate by loan_id. Optional extra_cents models additional monthly principal without saving.",
    input: m.projectionInput,
    rest: {
      method: "GET",
      path: "/mortgage/statements",
      doc: "List statements and payoff estimate by loan_id. Optional extra_cents models additional monthly principal without saving.",
    },
    run: ({ db }, q) => m.statements(db, q.property_id, q.loan_id, q.extra_cents),
  }),
  defineOp({
    ...common,
    name: "save_mortgage_statement",
    description:
      "Save by loan_id and month or edit by id. All amounts in cents. Set transaction_id to link or null to unlink. Extra principal is included in principal.",
    input: m.statementInput,
    rest: {
      method: "POST",
      path: "/mortgage/statements",
      doc: "Save by loan_id and month or edit by id. All amounts in cents. Set transaction_id to link or null to unlink. Extra principal is included in principal.",
    },
    run: ({ db, actor }, q) => m.saveStatement(db, actor, q.property_id, q),
  }),
  defineOp({
    ...common,
    name: "delete_mortgage_statement",
    destructive: true,
    description: "Delete a mortgage statement by loan_id and statement id.",
    input: m.statementRef,
    rest: {
      method: "POST",
      path: "/mortgage/statements/delete",
      doc: "Delete a mortgage statement by loan_id and statement id.",
    },
    run: ({ db, actor }, q) => m.deleteStatement(db, actor, q.property_id, q.loan_id, q.id),
  }),
  defineOp({
    ...common,
    name: "mortgage_payments",
    readOnly: true,
    description: "Suggest payments by loan_id, date and total_cents. Include statement id when editing.",
    input: m.paymentInput,
    rest: {
      method: "GET",
      path: "/mortgage/payments",
      doc: "Suggest payments by loan_id, date and total_cents. Include statement id when editing.",
    },
    run: ({ db }, q) => m.payments(db, q.property_id, q),
  }),
  defineOp({
    ...common,
    name: "mortgage_interest",
    readOnly: true,
    description: "Interest and distinct months covered by statements for the requested year.",
    input: z.object({ year: yearField }),
    rest: {
      method: "GET",
      path: "/mortgage/interest",
      doc: "Interest and distinct months covered by statements for the requested year.",
    },
    run: ({ db }, q) => m.annual(db, q.property_id, q.year),
  }),
];
