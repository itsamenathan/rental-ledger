import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { DB } from "../db.ts";
import { occupancy, properties, taxYears } from "../db/schema.ts";
import { propertyScope, ownPropertyId } from "../portfolio.ts";
import { audit, cents, diff, dollars, notFound, requireWrite, type Actor } from "../context.ts";
import { monthHasStays, occupancyRows } from "./owner-stays.ts";
import { putBack, type Audits } from "./reversal.ts";
import { ownedId } from "../ownership.ts";

// ======================= occupancy =======================

/**
 * A month's occupancy as sent: every field but the month is optional, and an omitted one keeps its saved value (or
 * starts empty for a new month), so a caller that doesn't know about a field can't erase it.
 */
export const occupancyInput = z.object({
  property_id: z.number().int(),
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM"),
  nights_available: z
    .number()
    .int()
    .min(0)
    .max(31)
    .nullable()
    .optional()
    .describe("Nights the property could be rented; null for every day of the month"),
  nights_booked: z.number().int().min(0).max(31).optional().describe("Nights rented to guests at fair rental price"),
  owner_nights: z
    .number()
    .int()
    .min(0)
    .max(31)
    .optional()
    .describe("Personal-use nights (owner, family, below-market)"),
  check_ins: z.number().int().min(0).optional(),
  notes: z.string().max(2000).optional(),
});

const occupancyCols = {
  id: occupancy.id,
  property_id: occupancy.propertyId,
  property: properties.name,
  month: occupancy.month,
  nights_available: occupancy.nightsAvailable,
  nights_booked: occupancy.nightsBooked,
  owner_nights: occupancy.ownerNights,
  check_ins: occupancy.checkIns,
  notes: occupancy.notes,
};

function selectOccupancy(db: DB) {
  return db.select(occupancyCols).from(occupancy).innerJoin(properties, eq(properties.id, occupancy.propertyId));
}

/**
 * Occupancy months, newest first, with owner_nights derived from owner stays where a month has any (see
 * services/owner-stays.ts). Rows with id null are months that only have owner stays.
 */
export function listOccupancy(db: DB, opts: { year?: number; property_id?: number }) {
  return occupancyRows(db, { year: opts.year, propertyId: opts.property_id });
}

function findOccupancy(db: DB, propertyId: number, month: string) {
  return selectOccupancy(db)
    .where(and(propertyScope(db, occupancy.propertyId, propertyId), eq(occupancy.month, month)))
    .get();
}

export function upsertOccupancy(db: DB, actor: Actor | null, raw: unknown) {
  if (actor) requireWrite(actor);
  const o = occupancyInput.parse(raw);
  const propertyId = ownPropertyId(db, o.property_id);
  const before = findOccupancy(db, propertyId, o.month);
  // While the month has owner stays its personal nights come from them; a typed number can't contradict them, so
  // keep the stored one (it comes back if the stays are removed).
  const locked = monthHasStays(db, propertyId, o.month);
  const values = {
    nightsAvailable:
      o.nights_available === undefined
        ? (before?.nights_available ?? daysInMonth(o.month))
        : (o.nights_available ?? daysInMonth(o.month)),
    nightsBooked: o.nights_booked ?? before?.nights_booked ?? 0,
    ownerNights: (locked ? undefined : o.owner_nights) ?? before?.owner_nights ?? 0,
    checkIns: o.check_ins ?? before?.check_ins ?? 0,
    notes: o.notes ?? before?.notes ?? "",
  };
  db.insert(occupancy)
    .values({ propertyId, month: o.month, ...values })
    .onConflictDoUpdate({ target: [occupancy.propertyId, occupancy.month], set: values })
    .run();
  const after = findOccupancy(db, propertyId, o.month)!;
  if (!before) audit(db, actor, "create", "occupancy", after.id, after);
  else {
    const changes = diff(before, after);
    // re-imports often save a month unchanged; don't clutter the audit log with empty edits
    if (Object.keys(changes).length) audit(db, actor, "update", "occupancy", after.id, changes);
  }
  return occupancyRows(db, { month: o.month, propertyId }).find((r) => r.id === after.id)!;
}

export function deleteOccupancy(db: DB, actor: Actor, id: number) {
  requireWrite(actor);
  const before = selectOccupancy(db)
    .where(ownedId(db, occupancy, id))
    .get();
  if (!before) throw notFound("Occupancy month");
  db.delete(occupancy)
    .where(ownedId(db, occupancy, id))
    .run();
  audit(db, actor, "delete", "occupancy", id, before);
}

export function daysInMonth(month: string) {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y!, m!, 0)).getUTCDate();
}

// ======================= per-year tax inputs =======================

export const taxYearInput = z.object({
  property_id: z.number().int(),
  year: z.number().int().min(2000).max(2100),
  mortgage_interest: z.number().min(0).nullable().optional().describe("Mortgage interest from Form 1098"),
  escrow_property_tax: z
    .number()
    .min(0)
    .nullable()
    .optional()
    .describe("Property tax paid from mortgage escrow (0 if none)"),
  escrow_insurance: z.number().min(0).nullable().optional().describe("Insurance paid from mortgage escrow (0 if none)"),
  notes: z.string().max(5000).optional(),
});

export interface TaxYear {
  property_id: number;
  year: number;
  mortgage_interest: number | null;
  escrow_property_tax: number | null;
  escrow_insurance: number | null;
  notes: string;
}

export function getTaxYear(db: DB, propertyId: number, year: number): TaxYear {
  ownPropertyId(db, propertyId);
  const r = db
    .select()
    .from(taxYears)
    .where(and(propertyScope(db, taxYears.propertyId, propertyId), eq(taxYears.year, year)))
    .get();
  return {
    property_id: propertyId,
    year,
    mortgage_interest: dollars(r?.mortgageInterestCents),
    escrow_property_tax: dollars(r?.escrowPropertyTaxCents),
    escrow_insurance: dollars(r?.escrowInsuranceCents),
    notes: r?.notes ?? "",
  };
}

export function setTaxYear(db: DB, actor: Actor | null, raw: unknown) {
  if (actor) requireWrite(actor);
  const i = taxYearInput.parse(raw);
  const propertyId = ownPropertyId(db, i.property_id);
  const before = getTaxYear(db, propertyId, i.year);
  const next = <K extends keyof TaxYear & keyof typeof i>(k: K) =>
    (i[k] !== undefined ? i[k] : before[k]) as TaxYear[K];
  const amount = (n: number | null) => (n == null ? null : cents(n));
  const values = {
    mortgageInterestCents: amount(next("mortgage_interest")),
    escrowPropertyTaxCents: amount(next("escrow_property_tax")),
    escrowInsuranceCents: amount(next("escrow_insurance")),
    notes: next("notes"),
  };
  db.insert(taxYears)
    .values({ propertyId, year: i.year, ...values })
    .onConflictDoUpdate({ target: [taxYears.propertyId, taxYears.year], set: values })
    .run();
  const after = getTaxYear(db, propertyId, i.year);
  audit(db, actor, "update", "tax_year", propertyId * 10000 + i.year, diff(before as never, after as never));
  return after;
}

// ======================= undo (reversal.ts) =======================

export const RESTORABLE_OCCUPANCY_FIELDS = [
  "nights_available",
  "nights_booked",
  "owner_nights",
  "check_ins",
  "notes",
] as const satisfies readonly (keyof z.output<typeof occupancyInput>)[];
/** Which month it is, not something about it. */
export const OCCUPANCY_FIELDS_NOT_RESTORED = ["property_id", "month"] as const satisfies readonly (keyof z.output<
  typeof occupancyInput
>)[];

export const rentalAudits = {
  "occupancy:create": ({ entityId: id }) =>
    id ? { describe: "Delete that month's occupancy", run: (db, a) => deleteOccupancy(db, a, id) } : null,
  "occupancy:update": ({ entityId: id, changes }) =>
    id
      ? putBack(changes, RESTORABLE_OCCUPANCY_FIELDS, "for the month", (db, a, patch) => {
          const cur = db
            .select()
            .from(occupancy)
            .where(ownedId(db, occupancy, id))
            .get();
          if (!cur) throw notFound("Occupancy month");
          upsertOccupancy(db, a, { property_id: cur.propertyId, month: cur.month, ...patch });
        })
      : null,
  // the whole row was recorded
  "occupancy:delete": ({ changes }) =>
    typeof changes.month === "string"
      ? {
          describe: `Re-create occupancy for ${changes.month}`,
          run: (db, a) => upsertOccupancy(db, a, changes),
        }
      : null,
  "tax_year:update": null,
} satisfies Audits;
