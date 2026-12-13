import { isDeepStrictEqual } from "node:util";
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { tx, type DB } from "../db.ts";
import { loans as l, mortgageStatements as s, transactions as t, categories as c } from "../db/schema.ts";
import { owned, ownedId } from "../ownership.ts";
import { ownPropertyId } from "../portfolio.ts";
import { audit, badRequest, notFound, requireWrite, type Actor } from "../context.ts";
import type { Audits } from "./reversal.ts";
import { notFeeImport } from "./fee-sources.ts";
import { isMortgagePayments } from "../worksheet.ts";
import { project, rankPayments } from "./mortgage-values.ts";

type Loan = typeof l.$inferSelect;
type Statement = typeof s.$inferSelect;
const id = z.int().positive(),
  cents = z.int().nonnegative(),
  rate = z.number().min(0).max(100);
export const loanInput = z.object({
  id: id.optional(),
  nickname: z.string().trim().min(1).max(120),
  lender: z.string().trim().max(120).nullish(),
  original_cents: cents.positive(),
  rate,
  term_months: id,
  first_payment: z.iso.date(),
  payment_cents: cents.positive(),
  closed: z.boolean().optional(),
});
export const loanRef = z.object({ loan_id: id });
export const statementRef = loanRef.extend({ id });
export const statementInput = loanRef.extend({
  id: id.optional(),
  date: z.iso.date(),
  total_cents: cents,
  principal_cents: cents,
  interest_cents: cents,
  escrow_cents: cents.nullish(),
  balance_cents: cents,
  escrow_balance_cents: z.int().nullish(),
  rate: rate.nullish(),
  extra_cents: cents.nullish(),
  fees_cents: cents.nullish(),
  transaction_id: id.nullish(),
});
export const paymentInput = statementInput.pick({ loan_id: true, date: true, total_cents: true, id: true });
export const projectionInput = loanRef.extend({ extra_cents: cents.optional() });

export function loans(db: DB, p: number) {
  ownPropertyId(db, p);
  return db
    .select()
    .from(l)
    .where(and(owned(db, l), eq(l.property_id, p)))
    .orderBy(l.closed, l.id)
    .all();
}
function loan(db: DB, p: number, key: number) {
  ownPropertyId(db, p);
  const row = db
    .select()
    .from(l)
    .where(and(ownedId(db, l, key), eq(l.property_id, p)))
    .get();
  if (!row) throw notFound("Loan");
  return row;
}
function rows(db: DB, p: number, key: number) {
  loan(db, p, key);
  return db
    .select()
    .from(s)
    .where(and(owned(db, s), eq(s.loan_id, key)))
    .orderBy(s.date)
    .all();
}
export function saveLoan(db: DB, actor: Actor, p: number, raw: unknown) {
  requireWrite(actor);
  const { id: key, ...fields } = loanInput.parse(raw);
  return tx(db, () => {
    ownPropertyId(db, p);
    const before = key ? loan(db, p, key) : null;
    const after = before
      ? db
          .update(l)
          .set(fields)
          .where(ownedId(db, l, before.id))
          .returning()
          .get()
      : db
          .insert(l)
          .values({ ...fields, property_id: p })
          .returning()
          .get();
    return { loan: after, audit_id: audit(db, actor, "save", "loan", after.id, { before, after }) };
  });
}
export function deleteLoan(db: DB, actor: Actor, p: number, key: number) {
  requireWrite(actor);
  return tx(db, () => {
    const before = loan(db, p, key);
    if (rows(db, p, key).length) throw badRequest("This loan has statements. Close it instead.");
    db.delete(l)
      .where(ownedId(db, l, key))
      .run();
    return { audit_id: audit(db, actor, "save", "loan", key, { before, after: null }) };
  });
}

export function payments(db: DB, p: number, q: z.infer<typeof paymentInput>) {
  const own = rows(db, p, q.loan_id).find((x) => x.id === q.id || (!q.id && x.month === q.date.slice(0, 7)));
  const start = q.date.slice(0, 7) + "-01";
  const entries = db
    .select({
      id: t.id,
      date: t.date,
      vendor: t.vendor,
      amount_cents: sql<number>`-${t.amountCents}`,
      name: c.name,
      kind: c.kind,
      linked: s.id,
    })
    .from(t)
    .innerJoin(c, eq(c.id, t.categoryId))
    .leftJoin(s, and(eq(s.transaction_id, t.id), owned(db, s)))
    .where(
      and(
        owned(db, t),
        owned(db, c),
        eq(t.propertyId, p),
        isNull(t.deletedAt),
        notFeeImport,
        lt(t.amountCents, 0),
        eq(c.kind, "expense"),
        sql`${t.date} >= date(${start},'-1 month') and ${t.date} < date(${start},'+2 months')`,
      ),
    )
    .all();
  return rankPayments(
    entries.filter((x) => isMortgagePayments(x) && (!x.linked || x.linked === own?.id)),
    q.date,
    q.total_cents,
  );
}
export function saveStatement(db: DB, actor: Actor, p: number, raw: unknown) {
  requireWrite(actor);
  const { id: key, ...fields } = statementInput.parse(raw);
  return tx(db, () => {
    const all = rows(db, p, fields.loan_id);
    const month = fields.date.slice(0, 7);
    const existing = all.find((x) => x.month === month);
    const before = key ? all.find((x) => x.id === key) : existing;
    if (key && !before) throw notFound("Mortgage statement");
    if (key && existing && existing.id !== key) throw badRequest("Edit the existing statement for that month instead.");
    if (
      fields.transaction_id &&
      fields.transaction_id !== before?.transaction_id &&
      !payments(db, p, { ...fields, id: key }).some((x) => x.id === fields.transaction_id)
    )
      throw badRequest("Choose an available mortgage payment for this property.");
    const values = { ...fields, month };
    const after = before
      ? db
          .update(s)
          .set(values)
          .where(ownedId(db, s, before.id))
          .returning()
          .get()
      : db.insert(s).values(values).returning().get();
    return {
      statement: after,
      updated: !!before,
      audit_id: audit(db, actor, "save", "mortgage_statement", after.id, {
        before: before ?? null,
        after,
        property_id: p,
      }),
    };
  });
}
export function deleteStatement(db: DB, actor: Actor, p: number, key: number, statementId: number) {
  requireWrite(actor);
  return tx(db, () => {
    const before = rows(db, p, key).find((x) => x.id === statementId);
    if (!before) throw notFound("Mortgage statement");
    db.delete(s)
      .where(ownedId(db, s, statementId))
      .run();
    return {
      audit_id: audit(db, actor, "save", "mortgage_statement", statementId, { before, after: null, property_id: p }),
    };
  });
}
export function statements(db: DB, p: number, key: number, extra = 0) {
  const terms = loan(db, p, key);
  let effective = terms.rate,
    principal_cents = 0,
    interest_cents = 0,
    year_interest_cents = 0;
  const year = String(new Date().getFullYear());
  const list = db
    .select({ row: s, amount: t.amountCents, vendor: t.vendor })
    .from(s)
    .leftJoin(t, and(eq(t.id, s.transaction_id), owned(db, t), eq(t.propertyId, p), isNull(t.deletedAt)))
    .where(and(owned(db, s), eq(s.loan_id, key)))
    .orderBy(s.date)
    .all()
    .map(({ row: r, amount, vendor }, i, all) => {
      effective = r.rate ?? effective;
      principal_cents += r.principal_cents;
      interest_cents += r.interest_cents;
      if (r.date.startsWith(year)) year_interest_cents += r.interest_cents;
      const prev = all[i - 1]?.row;
      const warnings: string[] = [];
      if (r.total_cents !== r.principal_cents + r.interest_cents + (r.escrow_cents ?? 0) + (r.fees_cents ?? 0))
        warnings.push("The payment parts don’t add up to the total.");
      if (prev && prev.balance_cents - r.principal_cents !== r.balance_cents)
        warnings.push("The balance doesn’t match the previous balance minus principal.");
      if (amount != null && -amount !== r.total_cents) warnings.push("The linked payment differs from the total.");
      return { ...r, effective_rate: effective, warnings, vendor, linked_cents: amount === null ? null : -amount };
    })
    .reverse();
  const latest = list[0];
  const forecast = (add: number) =>
    latest ? project(latest.balance_cents, effective, terms.payment_cents + add, latest.month) : null;
  const projection = forecast(0),
    what_if = extra ? forecast(extra) : projection;
  return {
    terms,
    list,
    principal_cents,
    interest_cents,
    year_interest_cents,
    projection,
    what_if,
    saved_cents: projection && what_if ? projection.interest_cents - what_if.interest_cents : null,
  };
}

export function annual(db: DB, p: number, year: number) {
  const months = new Set<string>();
  const details = loans(db, p).flatMap((x) => {
    const entries = rows(db, p, x.id).filter((r) => r.date.startsWith(year + "-"));
    entries.forEach((r) => months.add(r.month));
    const last = entries.at(-1);
    return last
      ? [
          {
            nickname: x.nickname,
            balance_cents: last.balance_cents,
            interest_cents: entries.reduce((sum, r) => sum + r.interest_cents, 0),
          },
        ]
      : [];
  });
  return { months: months.size, interest_cents: details.reduce((sum, x) => sum + x.interest_cents, 0), details };
}
export function exportMortgages(db: DB, p: number) {
  return loans(db, p).flatMap(({ id, ...terms }) => {
    const entries = rows(db, p, id);
    return (entries.length ? entries : [null]).map((r) => ({
      ...terms,
      loan_id: id,
      statement_id: r?.id ?? null,
      month: r?.month ?? null,
      date: r?.date ?? null,
      total_cents: r?.total_cents ?? null,
      principal_cents: r?.principal_cents ?? null,
      interest_cents: r?.interest_cents ?? null,
      escrow_cents: r?.escrow_cents ?? null,
      balance_cents: r?.balance_cents ?? null,
      escrow_balance_cents: r?.escrow_balance_cents ?? null,
      statement_rate: r?.rate ?? null,
      extra_cents: r?.extra_cents ?? null,
      fees_cents: r?.fees_cents ?? null,
      transaction_id: r?.transaction_id ?? null,
    }));
  });
}

export function clearMortgageLink(db: DB, key: number) {
  return db
    .update(s)
    .set({ transaction_id: null })
    .where(and(owned(db, s), eq(s.transaction_id, key)))
    .returning({ id: s.id })
    .get()?.id;
}
export function restoreMortgageLink(db: DB, key: number, statement: unknown) {
  if (typeof statement !== "number") return;
  const row = db
    .select({ property: l.property_id })
    .from(s)
    .innerJoin(l, eq(l.id, s.loan_id))
    .where(and(ownedId(db, s, statement), isNull(s.transaction_id)))
    .get();
  if (
    row &&
    db
      .select()
      .from(t)
      .where(and(ownedId(db, t, key), eq(t.propertyId, row.property), isNull(t.deletedAt)))
      .get() &&
    !db
      .select()
      .from(s)
      .where(and(owned(db, s), eq(s.transaction_id, key)))
      .get()
  )
    db.update(s)
      .set({ transaction_id: key })
      .where(ownedId(db, s, statement))
      .run();
}
export const mortgageAudits = {
  "loan:save": ({ changes }) => ({
    describe: "Undo loan change",
    run(db, actor) {
      const before = changes.before as Loan | null,
        after = changes.after as Loan | null;
      if (after && !isDeepStrictEqual(loan(db, after.property_id, after.id), after))
        throw badRequest("This loan has changed since then. Review its terms first.");
      if (!before) deleteLoan(db, actor, after!.property_id, after!.id);
      else if (after) saveLoan(db, actor, before.property_id, before);
      else {
        requireWrite(actor);
        ownPropertyId(db, before.property_id);
        db.insert(l).values(before).run();
        audit(db, actor, "save", "loan", before.id, { before: null, after: before });
      }
    },
  }),
  "mortgage_statement:save": ({ changes }) => ({
    describe: "Undo mortgage statement change",
    run(db, actor) {
      const before = changes.before as Statement | null,
        after = changes.after as Statement | null,
        p = changes.property_id as number;
      if (
        after &&
        !isDeepStrictEqual(
          rows(db, p, after.loan_id).find((x) => x.id === after.id),
          after,
        )
      )
        throw badRequest("This statement has changed since then. Review it first.");
      if (!before) deleteStatement(db, actor, p, after!.loan_id, after!.id);
      else if (after) saveStatement(db, actor, p, before);
      else {
        requireWrite(actor);
        if (rows(db, p, before.loan_id).some((x) => x.month === before.month))
          throw badRequest("This loan already has a statement for that month.");
        db.insert(s)
          .values({ ...before, transaction_id: null })
          .run();
        if (before.transaction_id) restoreMortgageLink(db, before.transaction_id, before.id);
        const restored = db
          .select()
          .from(s)
          .where(ownedId(db, s, before.id))
          .get();
        audit(db, actor, "save", "mortgage_statement", before.id, { before: null, after: restored, property_id: p });
      }
    },
  }),
} satisfies Audits;
