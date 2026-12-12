import { and, eq, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { tx, type DB } from "../db.ts";
import { meters as m, readings as r, transactions as t, categories as c } from "../db/schema.ts";
import { owned, ownedId, ownedIds } from "../ownership.ts";
import { ownPropertyId } from "../portfolio.ts";
import { z } from "zod";
import { audit, badRequest, notFound, requireWrite, type Actor } from "../context.ts";
import type { Audits } from "./reversal.ts";
import { metrics, sum, rankBills, linkedBill } from "./utility-values.ts";
import { notFeeImport } from "./fee-sources.ts";

function meterRows(db: DB, property_id: number) {
  ownPropertyId(db, property_id);
  return db
    .select()
    .from(m)
    .where(and(owned(db, m), eq(m.propertyId, property_id)))
    .orderBy(m.position)
    .all();
}

function publicMeter({ propertyId, ...meter }: Meter) {
  return { ...meter, property_id: propertyId };
}

export function meters(db: DB, property_id: number) {
  return meterRows(db, property_id).map(publicMeter);
}

export function ensureMeters(db: DB, id: number) {
  if (!meters(db, id).length)
    db.insert(m)
      .values(
        (
          [
            ["Electric", "kWh"],
            ["Water", "TGAL"],
            ["Gas", "therms"],
          ] as const
        ).map(([name, unit], position) => ({ name, unit, position, propertyId: id })),
      )
      .run();
}

type Meter = typeof m.$inferSelect;
type Reading = typeof r.$inferSelect;
const id = z.number().int().positive();

export const meterInput = z.object({
  id: id.optional(),
  name: z.string().trim().min(1).max(100).optional(),
  covers: z.array(id).optional().describe("Meter ids included in a single combined bill. Leave the unit blank."),
  unit: z.string().trim().max(40).optional(),
  archived: z.boolean().optional(),
  remove: z.boolean().optional(),
});

export function saveMeter(
  db: DB,
  actor: Actor,
  propertyId: number,
  raw: unknown,
): { meter: ReturnType<typeof publicMeter> | null; audit_id: number } {
  requireWrite(actor);
  const input = meterInput.parse(raw);
  return tx(db, () => {
    const all = meterRows(db, propertyId);
    const before = all.find((x) => x.id === input.id);
    if ((input.id || input.remove) && !before) throw notFound("Meter");
    const name = input.name ?? before?.name;
    if (!name) throw badRequest("Give the meter a name");
    if (all.some((x) => x.id !== input.id && x.name.toLowerCase() === name.toLowerCase()))
      throw badRequest("A meter already has that name");
    const values = {
      name,
      covers: input.covers ?? before?.covers ?? [],
      unit: input.unit ?? before?.unit ?? "",
      archived: input.archived ?? before?.archived ?? false,
    };
    const coveredBy = all.find(
      (x) =>
        before && x.covers.includes(before.id) && (input.remove || !values.unit || (!x.archived && values.archived)),
    );
    if (coveredBy) throw badRequest("Remove this meter from " + coveredBy.name + " first.");
    if (!input.remove && values.covers.length) {
      if (values.unit || new Set(values.covers).size !== values.covers.length || values.covers.length < 2)
        throw badRequest("Choose at least two different meters for a combined bill and leave its unit blank.");
      for (const member of values.covers) {
        const meter = all.find((x) => x.id === member && x.id !== before?.id && x.unit);
        if (!meter || (!values.archived && meter.archived))
          throw badRequest("Choose active meters from this property.");
        const other = all.find((x) => x.id !== before?.id && !x.archived && x.covers.includes(member));
        if (!values.archived && other) throw badRequest(meter.name + " is already on " + other.name + ".");
      }
    }
    if (
      before &&
      values.unit !== before.unit &&
      db
        .select({ id: r.id })
        .from(r)
        .where(and(owned(db, r), eq(r.meterId, before.id), isNotNull(r.usage)))
        .get()
    )
      throw badRequest("This meter has usage. Add a new meter for a different unit.");
    let meter: Meter | null;
    if (before && input.remove) {
      if (
        db
          .select()
          .from(r)
          .where(and(owned(db, r), eq(r.meterId, before.id)))
          .get()
      )
        throw badRequest("This meter has readings. Archive it instead.");
      db.delete(m)
        .where(ownedId(db, m, before.id))
        .run();
      meter = null;
    } else
      meter = before
        ? db
            .update(m)
            .set(values)
            .where(ownedId(db, m, before.id))
            .returning()
            .get()
        : db
            .insert(m)
            .values({ ...values, propertyId, position: (all.at(-1)?.position ?? -1) + 1 })
            .returning()
            .get();
    if (meter?.covers.length && !meter.archived) checkBills(db, propertyId);
    return {
      meter: meter ? publicMeter(meter) : null,
      audit_id: audit(db, actor, "save", "meter", meter?.id ?? before!.id, { before: before ?? null, after: meter }),
    };
  });
}

export const readingInput = z.object({
  meter_id: id,
  month: z.string().regex(/^(?:20\d{2}|2100)-(0[1-9]|1[0-2])$/),
  transaction_id: id.nullable().optional(),
  usage: z.number().nonnegative().nullable().optional(),
  bill_cents: z.number().int().nonnegative().nullable().optional(),
});

export const rowsInput = z.array(readingInput).min(1).max(5000);
type Change = { before: Reading | null; after: Reading | null };

// An older month can have separate bills. Never add a combined amount on top of them.
export function billConflict(all: ReturnType<typeof meters>, billed: Set<number>) {
  return all.some((b) => !b.archived && billed.has(b.id) && b.covers.some((id) => billed.has(id)));
}
function checkBills(db: DB, propertyId: number) {
  const all = meters(db, propertyId);
  if (!all.some((meter) => meter.covers.length && !meter.archived)) return;
  const months = new Map<string, Set<number>>();
  for (const row of propertyReadings(db, propertyId)) {
    if (row.billCents === null && row.transactionId === null) continue;
    const billed = months.get(row.month) ?? new Set<number>();
    billed.add(row.meterId);
    months.set(row.month, billed);
  }
  for (const [month, billed] of months)
    if (billConflict(all, billed))
      throw badRequest("Use either the combined bill or separate bills for " + month + ".");
}

export function saveReadings(db: DB, actor: Actor, propertyId: number, raw: unknown) {
  requireWrite(actor);
  const rows = rowsInput.parse(raw);
  return tx(db, () => {
    const all = meters(db, propertyId);
    const changes: Change[] = [];
    for (const row of rows) {
      const meter = all.find((x) => x.id === row.meter_id);
      if (!meter) throw notFound("Meter");
      const before =
        db
          .select()
          .from(r)
          .where(and(owned(db, r), eq(r.meterId, meter.id), eq(r.month, row.month)))
          .get() ?? null;
      const usage = row.usage === undefined ? (before?.usage ?? null) : row.usage;
      let billCents = row.bill_cents === undefined ? (before?.billCents ?? null) : row.bill_cents;
      if (!meter.unit && row.usage != null) throw badRequest("Add a unit before entering usage");
      const transactionId = row.transaction_id === undefined ? (before?.transactionId ?? null) : row.transaction_id;
      if (transactionId != null && transactionId !== before?.transactionId) {
        const match = candidates(db, propertyId, row).find((x) => x.id === transactionId);
        if (!match) throw badRequest("Choose a Utilities payment for this property near the reading month");
        billCents = linkedBill(billCents, before?.transactionId ?? null, match);
      }
      const values = { meterId: meter.id, month: row.month, usage, billCents, transactionId };
      let after: Reading | null = null;
      if (usage === null && billCents === null) {
        if (!before) continue;
        db.delete(r)
          .where(ownedId(db, r, before.id))
          .run();
      } else
        after = before
          ? db
              .update(r)
              .set(values)
              .where(ownedId(db, r, before.id))
              .returning()
              .get()
          : db.insert(r).values(values).returning().get();
      changes.push({ before, after });
    }
    checkBills(db, propertyId);
    return { audit_id: audit(db, actor, "save", "reading", propertyId, { changes }) };
  });
}

export function propertyReadings(db: DB, propertyId: number) {
  const ids = meters(db, propertyId).map((x) => x.id);
  return db
    .select()
    .from(r)
    .where(and(owned(db, r), inArray(r.meterId, ids)))
    .all();
}

export function yearGrid(db: DB, propertyId: number, year: number) {
  const active = meters(db, propertyId).filter((x) => !x.archived);
  const amounts = new Map(
    db
      .select({ id: t.id, amount: t.amountCents })
      .from(t)
      .innerJoin(r, eq(r.transactionId, t.id))
      .where(and(owned(db, t), owned(db, r), eq(t.propertyId, propertyId), isNull(t.deletedAt)))
      .all()
      .map((x) => [x.id, -x.amount]),
  );
  const data = new Map(propertyReadings(db, propertyId).map((x) => [x.month + "/" + x.meterId, x]));
  const months = Array.from({ length: 12 }, (_, i) => {
    const suffix = "-" + String(i + 1).padStart(2, "0");
    const month = year + suffix;
    const hiddenBills = new Set<number>();
    for (const bill of active) {
      if (!bill.covers.length) continue;
      const separate = bill.covers.some((id) => {
        const x = data.get(month + "/" + id);
        return x?.billCents != null || x?.transactionId != null;
      });
      if (separate) hiddenBills.add(bill.id);
      else for (const id of bill.covers) hiddenBills.add(id);
    }
    const cells = active.map((meter) => {
      const row = data.get(month + "/" + meter.id);
      const previous = data.get(year - 1 + suffix + "/" + meter.id)?.usage ?? null;
      const usage = row?.usage ?? null,
        bill_cents = row?.billCents ?? null;
      const transaction_id = row?.transactionId ?? null,
        linked = transaction_id ? (amounts.get(transaction_id) ?? null) : null;
      return {
        month,
        meter_id: meter.id,
        show_bill: !hiddenBills.has(meter.id),
        usage,
        bill_cents,
        previous,
        transaction_id,
        linked,
        ...metrics(usage, bill_cents, previous, linked),
      };
    });
    return { month, cells, total: sum(cells.map((x) => x.bill_cents)) };
  });
  return {
    years: [...new Set([...data.values()].map((x) => Number(x.month.slice(0, 4))))],
    meters: active,
    months,
    total: sum(months.map((x) => x.total)),
    totals: active.map((_, i) => ({
      usage: sum(months.map((x) => x.cells[i]!.usage)),
      bill_cents: sum(months.map((x) => x.cells[i]!.bill_cents)),
    })),
  };
}

function reverseReadings(changes: Change[], propertyId: number) {
  return {
    describe: "Undo utility readings",
    run(db: DB, actor: Actor) {
      requireWrite(actor);
      for (const { before, after } of [...changes].reverse()) {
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
        const meter = db
          .select()
          .from(m)
          .where(ownedId(db, m, before.meterId))
          .get();
        if (!meter) throw badRequest("Restore the meter before undoing this reading.");
        // A payment can move or go to trash after someone unlinks it.
        const payment =
          before.transactionId === null
            ? null
            : db
                .select({ id: t.id })
                .from(t)
                .where(
                  and(ownedId(db, t, before.transactionId), eq(t.propertyId, meter.propertyId), isNull(t.deletedAt)),
                )
                .get();
        db.insert(r)
          .values({ ...before, transactionId: payment?.id ?? null })
          .run();
      }
      checkBills(db, propertyId);
    },
  };
}

export const utilityAudits = {
  "meter:save": ({ changes, entityId }) => ({
    describe: "Undo meter change",
    run(db, actor) {
      const before = changes.before as Meter | null;
      const meter = (before ?? changes.after) as Meter;
      ownPropertyId(db, meter.propertyId);
      if (!changes.after) {
        // Revalidate membership in case a meter joined another bill since removal.
        db.insert(m)
          .values({ ...meter, covers: [] })
          .run();
        if (meter.covers?.length) saveMeter(db, actor, meter.propertyId, meter);
      } else saveMeter(db, actor, meter.propertyId, before ?? { id: entityId, remove: true });
    },
  }),
  "reading:save": ({ changes, entityId }) => reverseReadings(changes.changes as Change[], entityId!),
} satisfies Audits;

export const candidateInput = readingInput.pick({ month: true, meter_id: true, bill_cents: true });

export function candidates(db: DB, propertyId: number, q: z.infer<typeof candidateInput>) {
  const meter = meters(db, propertyId).find((x) => x.id === q.meter_id);
  if (!meter) throw notFound("Meter");
  const start = q.month + "-01";
  const rows = db
    .select({
      id: t.id,
      date: t.date,
      vendor: t.vendor,
      subcategory: t.subcategory,
      bill_cents: sql<number>`-${t.amountCents}`,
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
  return rankBills(rows, q.month, meter.name, q.bill_cents);
}

export function clearUtilityLinks(db: DB, id: number) {
  return db
    .update(r)
    .set({ transactionId: null })
    .where(and(owned(db, r), eq(r.transactionId, id)))
    .returning({ id: r.id })
    .all()
    .map((x) => x.id);
}

// Undo only recovers still-unlinked readings in the payment's own books.
export function restoreUtilityLinks(db: DB, transactionId: number, ids: unknown) {
  if (!Array.isArray(ids) || !ids.length) return;
  const entry = db
    .select({ propertyId: t.propertyId })
    .from(t)
    .where(and(ownedId(db, t, transactionId), isNull(t.deletedAt)))
    .get();
  if (!entry) return;
  db.update(r)
    .set({ transactionId })
    .where(
      and(
        ownedIds(db, r, ids),
        isNull(r.transactionId),
        inArray(
          r.meterId,
          meters(db, entry.propertyId).map((x) => x.id),
        ),
      ),
    )
    .run();
}

export function usageLinks(db: DB, id: number) {
  return db
    .select({ name: m.name, month: r.month })
    .from(r)
    .innerJoin(m, eq(m.id, r.meterId))
    .where(and(owned(db, r), eq(r.transactionId, id)))
    .orderBy(r.month)
    .all();
}
