import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { tx, type DB } from "../db.ts";
import {
  utilities as u,
  utilityReadings as r,
  bills as b,
  billAmounts as a,
  transactions as t,
  categories as c,
} from "../db/schema.ts";
import { owned, ownedId, ownedIds } from "../ownership.ts";
import { ownPropertyId } from "../portfolio.ts";
import { z } from "zod";
import { audit, badRequest, notFound, requireWrite, type Actor } from "../context.ts";
import type { Audits } from "./reversal.ts";
import { mismatch, sum, rankBills, linkedAmount, billConflict } from "./utility-values.ts";
import { notFeeImport } from "./fee-sources.ts";

type Utility = typeof u.$inferSelect;
type Bill = typeof b.$inferSelect;
type Reading = typeof r.$inferSelect;
type Amount = typeof a.$inferSelect;
const id = z.number().int().positive();

function utilityRows(db: DB, property_id: number) {
  ownPropertyId(db, property_id);
  return db
    .select()
    .from(u)
    .where(and(owned(db, u), eq(u.propertyId, property_id)))
    .orderBy(u.position, u.id)
    .all();
}
function billRows(db: DB, property_id: number) {
  ownPropertyId(db, property_id);
  return db
    .select()
    .from(b)
    .where(and(owned(db, b), eq(b.propertyId, property_id)))
    .orderBy(b.position, b.id)
    .all();
}
function publicUtility({ propertyId, ...utility }: Utility) {
  return { ...utility, property_id: propertyId };
}
function publicBill({ propertyId, ...bill }: Bill) {
  return { ...bill, property_id: propertyId };
}

/** Everything set up for a property, archived included. */
export function setup(db: DB, property_id: number) {
  return {
    utilities: utilityRows(db, property_id).map(publicUtility),
    bills: billRows(db, property_id).map(publicBill),
  };
}

export const utilityInput = z.object({
  id: id.optional(),
  name: z.string().trim().min(1).max(100).optional(),
  unit: z.string().trim().min(1).max(40).optional(),
  archived: z.boolean().optional(),
  remove: z.boolean().optional(),
});

export function saveUtility(db: DB, actor: Actor, propertyId: number, raw: unknown) {
  requireWrite(actor);
  const input = utilityInput.parse(raw);
  return tx(db, () => {
    const all = utilityRows(db, propertyId);
    const before = all.find((x) => x.id === input.id);
    if ((input.id || input.remove) && !before) throw notFound("Utility");
    const name = input.name ?? before?.name;
    if (!name) throw badRequest("Give the utility a name");
    const unit = input.unit ?? before?.unit;
    if (!unit) throw badRequest("Give the utility a unit, such as kWh");
    if (all.some((x) => x.id !== input.id && x.name.toLowerCase() === name.toLowerCase()))
      throw badRequest("A utility already has that name");
    const used = before
      ? db
          .select({ id: r.id })
          .from(r)
          .where(and(owned(db, r), eq(r.utilityId, before.id)))
          .get()
      : undefined;
    if (before && unit !== before.unit && used)
      throw badRequest("This utility has usage. Add a new utility for a different unit.");
    let utility: Utility | null;
    if (before && input.remove) {
      const on = billRows(db, propertyId).find((x) => x.covers.includes(before.id));
      if (on) throw badRequest("Take " + before.name + " off " + on.name + " first.");
      if (used) throw badRequest("This utility has usage. Archive it instead.");
      db.delete(u)
        .where(ownedId(db, u, before.id))
        .run();
      utility = null;
    } else {
      const values = { name, unit, archived: input.archived ?? before?.archived ?? false };
      utility = before
        ? db
            .update(u)
            .set(values)
            .where(ownedId(db, u, before.id))
            .returning()
            .get()
        : db
            .insert(u)
            .values({ ...values, propertyId, position: (all.at(-1)?.position ?? -1) + 1 })
            .returning()
            .get();
    }
    return {
      utility: utility ? publicUtility(utility) : null,
      audit_id: audit(db, actor, "save", "utility", utility?.id ?? before!.id, {
        before: before ?? null,
        after: utility,
      }),
    };
  });
}

export const billInput = z.object({
  id: id.optional(),
  name: z.string().trim().min(1).max(100).optional(),
  covers: z.array(id).max(50).optional().describe("Utility ids this bill charges for. Empty for a bill-only expense."),
  archived: z.boolean().optional(),
  remove: z.boolean().optional(),
});

export function saveBill(db: DB, actor: Actor, propertyId: number, raw: unknown) {
  requireWrite(actor);
  const input = billInput.parse(raw);
  return tx(db, () => {
    const all = billRows(db, propertyId);
    const before = all.find((x) => x.id === input.id);
    if ((input.id || input.remove) && !before) throw notFound("Bill");
    const name = input.name ?? before?.name;
    if (!name) throw badRequest("Give the bill a name");
    if (all.some((x) => x.id !== input.id && x.name.toLowerCase() === name.toLowerCase()))
      throw badRequest("A bill already has that name");
    const covers = [...new Set(input.covers ?? before?.covers ?? [])];
    const known = new Set(utilityRows(db, propertyId).map((x) => x.id));
    if (covers.some((x) => !known.has(x))) throw badRequest("Choose utilities from this property.");
    let bill: Bill | null;
    if (before && input.remove) {
      if (
        db
          .select({ id: a.id })
          .from(a)
          .where(and(owned(db, a), eq(a.billId, before.id)))
          .get()
      )
        throw badRequest("This bill has amounts. Archive it instead.");
      db.delete(b)
        .where(ownedId(db, b, before.id))
        .run();
      bill = null;
    } else {
      const values = { name, covers, archived: input.archived ?? before?.archived ?? false };
      bill = before
        ? db
            .update(b)
            .set(values)
            .where(ownedId(db, b, before.id))
            .returning()
            .get()
        : db
            .insert(b)
            .values({ ...values, propertyId, position: (all.at(-1)?.position ?? -1) + 1 })
            .returning()
            .get();
      checkBills(db, propertyId);
    }
    return {
      bill: bill ? publicBill(bill) : null,
      audit_id: audit(db, actor, "save", "bill", bill?.id ?? before!.id, { before: before ?? null, after: bill }),
    };
  });
}

const month = z.string().regex(/^(?:20\d{2}|2100)-(0[1-9]|1[0-2])$/);
export const readingInput = z.object({
  utility_id: id,
  month,
  usage: z.number().nonnegative().nullable().describe("Amount used in the month. null clears it."),
});
export const amountInput = z.object({
  bill_id: id,
  month,
  amount_cents: z.number().int().nonnegative().nullable().optional(),
  transaction_id: id.nullable().optional(),
});
export const monthsInput = z
  .object({ readings: z.array(readingInput).max(5000).optional(), amounts: z.array(amountInput).max(5000).optional() })
  .refine((x) => x.readings?.length || x.amounts?.length, "Nothing to save");
type Change<T> = { before: T | null; after: T | null };

function propertyReadings(db: DB, propertyId: number) {
  const ids = utilityRows(db, propertyId).map((x) => x.id);
  return db
    .select()
    .from(r)
    .where(and(owned(db, r), inArray(r.utilityId, ids)))
    .all();
}
function propertyAmounts(db: DB, propertyId: number) {
  const ids = billRows(db, propertyId).map((x) => x.id);
  return db
    .select()
    .from(a)
    .where(and(owned(db, a), inArray(a.billId, ids)))
    .all();
}
export { propertyReadings, propertyAmounts };

/** No month may have an amount on two bills that cover the same utility: the cost would be counted twice. */
function checkBills(db: DB, propertyId: number) {
  const bills = billRows(db, propertyId);
  if (bills.every((x) => !x.covers.length)) return;
  const utilities = utilityRows(db, propertyId);
  const months = new Map<string, Set<number>>();
  for (const row of propertyAmounts(db, propertyId)) {
    const billed = months.get(row.month) ?? new Set<number>();
    billed.add(row.billId);
    months.set(row.month, billed);
  }
  for (const [m, billed] of months) {
    const conflict = billConflict(bills, utilities, billed);
    if (conflict) throw badRequest(`${m}: ${conflict}. Keep an amount on only one of them.`);
  }
}

export function saveMonths(db: DB, actor: Actor, propertyId: number, raw: unknown) {
  requireWrite(actor);
  const input = monthsInput.parse(raw);
  return tx(db, () => {
    const utilities = utilityRows(db, propertyId);
    const bills = billRows(db, propertyId);
    const readings: Change<Reading>[] = [];
    for (const row of input.readings ?? []) {
      const utility = utilities.find((x) => x.id === row.utility_id);
      if (!utility) throw notFound("Utility");
      if (utility.archived) throw badRequest("Restore " + utility.name + " before changing it.");
      const before =
        db
          .select()
          .from(r)
          .where(and(owned(db, r), eq(r.utilityId, utility.id), eq(r.month, row.month)))
          .get() ?? null;
      let after: Reading | null = null;
      if (row.usage === null) {
        if (!before) continue;
        db.delete(r)
          .where(ownedId(db, r, before.id))
          .run();
      } else
        after = before
          ? db
              .update(r)
              .set({ usage: row.usage })
              .where(ownedId(db, r, before.id))
              .returning()
              .get()
          : db.insert(r).values({ utilityId: utility.id, month: row.month, usage: row.usage }).returning().get();
      readings.push({ before, after });
    }
    const amounts: Change<Amount>[] = [];
    for (const row of input.amounts ?? []) {
      const bill = bills.find((x) => x.id === row.bill_id);
      if (!bill) throw notFound("Bill");
      if (bill.archived) throw badRequest("Restore " + bill.name + " before changing it.");
      const before =
        db
          .select()
          .from(a)
          .where(and(owned(db, a), eq(a.billId, bill.id), eq(a.month, row.month)))
          .get() ?? null;
      let amount = row.amount_cents === undefined ? (before?.amountCents ?? null) : row.amount_cents;
      const transactionId = row.transaction_id === undefined ? (before?.transactionId ?? null) : row.transaction_id;
      if (transactionId != null && transactionId !== before?.transactionId) {
        const match = candidates(db, propertyId, { month: row.month, bill_id: bill.id }).find(
          (x) => x.id === transactionId,
        );
        if (!match) throw badRequest("Choose a Utilities payment for this property near the month");
        amount = linkedAmount(amount, before?.transactionId ?? null, match);
      }
      let after: Amount | null = null;
      if (amount === null && transactionId === null) {
        if (!before) continue;
        db.delete(a)
          .where(ownedId(db, a, before.id))
          .run();
      } else {
        const values = { billId: bill.id, month: row.month, amountCents: amount, transactionId };
        after = before
          ? db
              .update(a)
              .set(values)
              .where(ownedId(db, a, before.id))
              .returning()
              .get()
          : db.insert(a).values(values).returning().get();
      }
      amounts.push({ before, after });
    }
    checkBills(db, propertyId);
    return { audit_id: audit(db, actor, "save", "utility_data", propertyId, { readings, amounts }) };
  });
}

/**
 * One year for the grid. A column is there while it is in use; an archived utility or bill stays only for a year that
 * has something entered, read-only, so history is never dropped from the totals.
 */
export function yearGrid(db: DB, propertyId: number, year: number) {
  const everyUtility = utilityRows(db, propertyId);
  const everyBill = billRows(db, propertyId);
  const readings = propertyReadings(db, propertyId);
  const amounts = propertyAmounts(db, propertyId);
  const prefix = year + "-";
  const utilities = everyUtility.filter(
    (x) => !x.archived || readings.some((v) => v.utilityId === x.id && v.month.startsWith(prefix)),
  );
  const bills = everyBill.filter(
    (x) => !x.archived || amounts.some((v) => v.billId === x.id && v.month.startsWith(prefix)),
  );
  const paid = new Map(
    db
      .select({ id: t.id, amount: t.amountCents })
      .from(t)
      .innerJoin(a, eq(a.transactionId, t.id))
      .where(and(owned(db, t), owned(db, a), eq(t.propertyId, propertyId), isNull(t.deletedAt)))
      .all()
      .map((x) => [x.id, -x.amount]),
  );
  const usage = new Map(readings.map((x) => [x.month + "/" + x.utilityId, x.usage]));
  const amount = new Map(amounts.map((x) => [x.month + "/" + x.billId, x]));
  const months = Array.from({ length: 12 }, (_, i) => {
    const suffix = "-" + String(i + 1).padStart(2, "0");
    const m = year + suffix;
    const usageCells = utilities.map((x) => ({
      month: m,
      utility_id: x.id,
      usage: usage.get(m + "/" + x.id) ?? null,
      previous: usage.get(year - 1 + suffix + "/" + x.id) ?? null,
    }));
    const amountCells = bills.map((x) => {
      const row = amount.get(m + "/" + x.id);
      const amount_cents = row?.amountCents ?? null;
      const transaction_id = row?.transactionId ?? null;
      const linked = transaction_id ? (paid.get(transaction_id) ?? null) : null;
      return {
        month: m,
        bill_id: x.id,
        amount_cents,
        transaction_id,
        linked,
        mismatch: mismatch(amount_cents, linked),
      };
    });
    return { month: m, usage: usageCells, amounts: amountCells, total: sum(amountCells.map((x) => x.amount_cents)) };
  });
  const known = new Map(everyUtility.map((x) => [x.id, x.name]));
  return {
    empty: !everyUtility.length && !everyBill.length,
    years: [...new Set([...readings, ...amounts].map((x) => Number(x.month.slice(0, 4))))],
    utilities: utilities.map(publicUtility),
    bills: bills.map((x) => ({ ...publicBill(x), covered: x.covers.flatMap((v) => known.get(v) ?? []) })),
    months,
    total: sum(months.map((x) => x.total)),
    totals: {
      usage: utilities.map((_, i) => sum(months.map((x) => x.usage[i]!.usage))),
      amount: bills.map((_, i) => sum(months.map((x) => x.amounts[i]!.amount_cents))),
    },
  };
}

function reverseData(changes: { readings?: Change<Reading>[]; amounts?: Change<Amount>[] }, propertyId: number) {
  return {
    describe: "Undo utility changes",
    run(db: DB, actor: Actor) {
      requireWrite(actor);
      for (const { before, after } of [...(changes.amounts ?? [])].reverse()) {
        if (after) {
          const current = db
            .select()
            .from(a)
            .where(ownedId(db, a, after.id))
            .get();
          if (JSON.stringify(current) !== JSON.stringify(after)) continue;
          db.delete(a)
            .where(ownedId(db, a, after.id))
            .run();
        }
        if (!before) continue;
        const bill = db
          .select()
          .from(b)
          .where(ownedId(db, b, before.billId))
          .get();
        if (!bill) throw badRequest("Restore the bill before undoing this amount.");
        // A payment can move or go to trash after someone unlinks it.
        const payment =
          before.transactionId === null
            ? null
            : db
                .select({ id: t.id })
                .from(t)
                .where(
                  and(ownedId(db, t, before.transactionId), eq(t.propertyId, bill.propertyId), isNull(t.deletedAt)),
                )
                .get();
        db.insert(a)
          .values({ ...before, transactionId: payment?.id ?? null })
          .run();
      }
      for (const { before, after } of [...(changes.readings ?? [])].reverse()) {
        if (after) {
          const current = db
            .select()
            .from(r)
            .where(ownedId(db, r, after.id))
            .get();
          if (JSON.stringify(current) !== JSON.stringify(after)) continue;
          db.delete(r)
            .where(ownedId(db, r, after.id))
            .run();
        }
        if (!before) continue;
        const utility = db
          .select({ id: u.id })
          .from(u)
          .where(ownedId(db, u, before.utilityId))
          .get();
        if (!utility) throw badRequest("Restore the utility before undoing this usage.");
        db.insert(r).values(before).run();
      }
      checkBills(db, propertyId);
    },
  };
}

export const utilityAudits = {
  "utility:save": ({ changes, entityId }) => ({
    describe: "Undo utility change",
    run(db, actor) {
      const before = changes.before as Utility | null;
      const utility = (before ?? changes.after) as Utility;
      ownPropertyId(db, utility.propertyId);
      if (!changes.after) {
        db.insert(u).values(before!).run();
      } else if (!before) saveUtility(db, actor, utility.propertyId, { id: entityId, remove: true });
      else
        saveUtility(db, actor, utility.propertyId, {
          id: before.id,
          name: before.name,
          unit: before.unit,
          archived: before.archived,
        });
    },
  }),
  "bill:save": ({ changes, entityId }) => ({
    describe: "Undo bill change",
    run(db, actor) {
      const before = changes.before as Bill | null;
      const bill = (before ?? changes.after) as Bill;
      ownPropertyId(db, bill.propertyId);
      if (!changes.after) db.insert(b).values(before!).run();
      else if (!before) saveBill(db, actor, bill.propertyId, { id: entityId, remove: true });
      else
        saveBill(db, actor, bill.propertyId, {
          id: before.id,
          name: before.name,
          covers: before.covers,
          archived: before.archived,
        });
    },
  }),
  "utility_data:save": ({ changes, entityId }) =>
    reverseData(changes as { readings?: Change<Reading>[]; amounts?: Change<Amount>[] }, entityId!),
} satisfies Audits;

export const candidateInput = z.object({
  month,
  bill_id: id,
  amount_cents: z.number().int().nonnegative().nullable().optional(),
});

/** Utilities expenses from the month before through the month after, best first. */
export function candidates(db: DB, propertyId: number, q: z.infer<typeof candidateInput>) {
  const bill = billRows(db, propertyId).find((x) => x.id === q.bill_id);
  if (!bill) throw notFound("Bill");
  const names = [
    bill.name,
    ...utilityRows(db, propertyId)
      .filter((x) => bill.covers.includes(x.id))
      .map((x) => x.name),
  ];
  const start = q.month + "-01";
  const rows = db
    .select({
      id: t.id,
      date: t.date,
      vendor: t.vendor,
      subcategory: t.subcategory,
      amount_cents: sql<number>`-${t.amountCents}`,
    })
    .from(t)
    .innerJoin(c, eq(c.id, t.categoryId))
    .where(
      and(
        owned(db, t),
        owned(db, c),
        eq(t.propertyId, propertyId),
        isNull(t.deletedAt),
        notFeeImport,
        lt(t.amountCents, 0),
        eq(c.kind, "expense"),
        sql`lower(${c.name})='utilities' and ${t.date} >= date(${start},'-1 month') and ${t.date} < date(${start},'+2 months')`,
      ),
    )
    .all();
  return rankBills(rows, q.month, names, q.amount_cents);
}

/** Moving or trashing a payment unlinks the amounts that pointed at it, and returns their ids for undo. */
export function clearUtilityLinks(db: DB, id: number) {
  return db
    .update(a)
    .set({ transactionId: null })
    .where(and(owned(db, a), eq(a.transactionId, id)))
    .returning({ id: a.id })
    .all()
    .map((x) => x.id);
}

// Undo only recovers still-unlinked amounts in the payment's own books.
export function restoreUtilityLinks(db: DB, transactionId: number, ids: unknown) {
  if (!Array.isArray(ids) || !ids.length) return;
  const entry = db
    .select({ propertyId: t.propertyId })
    .from(t)
    .where(and(ownedId(db, t, transactionId), isNull(t.deletedAt)))
    .get();
  if (!entry) return;
  db.update(a)
    .set({ transactionId })
    .where(
      and(
        ownedIds(db, a, ids),
        isNull(a.transactionId),
        inArray(
          a.billId,
          billRows(db, entry.propertyId).map((x) => x.id),
        ),
      ),
    )
    .run();
}

/** The bills a transaction pays, for its "Goes with" panel. */
export function usageLinks(db: DB, id: number) {
  return db
    .select({ name: b.name, month: a.month })
    .from(a)
    .innerJoin(b, eq(b.id, a.billId))
    .where(and(owned(db, a), eq(a.transactionId, id)))
    .orderBy(a.month)
    .all();
}
