import { ensureMeters } from "./utilities.ts";
import { tx } from "../db.ts";
/**
 * Properties: the separate books within a portfolio, their tax worksheet details, and resolving a caller's property
 * (name, id or "all") to an id.
 */
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { DB } from "../db.ts";
import { RESERVED_PROPERTY_SLUGS, slugProblem, uniqueSlug } from "../slugs.ts";
import { PROPERTY_TYPES } from "../worksheet.ts";
import { properties } from "../db/schema.ts";
import { audit, badRequest, diff, notFound, requireWrite, type Actor } from "../context.ts";
import { currentPortfolioId } from "../portfolio.ts";
import { byName } from "./fields.ts";
import { parsePatch } from "./patch.ts";
import { putBack, type Audits } from "./reversal.ts";
import { owned, ownedId } from "../ownership.ts";

/**
 * What the tax worksheet asks about a property beyond its name and street address. All optional; stored
 * together in `properties.worksheet_details`, sent and returned as plain property fields.
 */
const worksheetDetails = {
  city: z.string().trim().max(100).default(""),
  state: z.string().trim().max(50).default(""),
  zip: z.string().trim().max(20).default(""),
  property_type: z
    .number()
    .int()
    .refine((n) => n in PROPERTY_TYPES, "Unknown property type")
    .nullable()
    .default(null)
    .describe(
      `Tax worksheet property type: ${Object.entries(PROPERTY_TYPES)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ")}`,
    ),
};
const detailsSchema = z.object(worksheetDetails);
type WorksheetDetails = z.output<typeof detailsSchema>;
const NO_DETAILS = detailsSchema.parse({});
const DETAIL_KEYS = Object.keys(worksheetDetails) as (keyof WorksheetDetails)[];

export const propertyInput = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    // "all" means every property in API/MCP filters, and a bare number would be read as an id
    .refine((n) => n.toLowerCase() !== "all" && !/^\d+$/.test(n), 'Pick another name (not "all" or a number)'),
  /** Web address within the portfolio (/<portfolio>/<slug>/…); made from the name when left out, kept on rename */
  slug: z.string().trim().toLowerCase().max(64).optional(),
  address: z.string().trim().max(300).default("").describe("Street address"),
  ...worksheetDetails,
  notes: z.string().max(5000).default(""),
  archived: z.boolean().default(false),
  track_utilities: z.boolean().default(false),
  state_tax_location_id: z
    .string()
    .trim()
    .max(50)
    .default("")
    .describe("The state sales-tax Location ID this property's quarterly return is filed under"),
});

type PropertyRow = typeof properties.$inferSelect;

const toProperty = (r: PropertyRow) => ({
  id: r.id,
  name: r.name,
  slug: r.slug,
  address: r.address,
  ...NO_DETAILS,
  ...(r.worksheetDetails as Partial<WorksheetDetails>),
  notes: r.notes,
  archived: r.archived,
  track_utilities: r.trackUtilities,
  state_tax_location_id: r.stateTaxLocationId,
});
export type Property = ReturnType<typeof toProperty>;

/** The details to store when any was sent: the stored ones with the sent ones over them, blanks left out. */
function detailValues(p: Partial<WorksheetDetails>, current: Partial<WorksheetDetails>) {
  if (!DETAIL_KEYS.some((k) => p[k] !== undefined)) return undefined;
  return Object.fromEntries(
    DETAIL_KEYS.map((k) => [k, p[k] !== undefined ? p[k] : current[k]] as const).filter(
      ([k, v]) => v !== undefined && v !== NO_DETAILS[k],
    ),
  );
}

const propertyValues = (p: Partial<z.infer<typeof propertyInput>>, current: Partial<WorksheetDetails> = {}) => ({
  worksheetDetails: detailValues(p, current),
  name: p.name,
  slug: p.slug,
  address: p.address,
  notes: p.notes,
  archived: p.archived,
  trackUtilities: p.track_utilities,
  stateTaxLocationId: p.state_tax_location_id,
});

/** Properties of the current portfolio. */

const propertyBySlug = (db: DB, slug: string) =>
  db
    .select({ id: properties.id })
    .from(properties)
    .where(and(eq(properties.slug, slug), owned(db, properties)))
    .get();

/** A typed web address for property `id` (null = new): well formed, not a portfolio page, not another property's. */
function checkPropertySlug(db: DB, id: number | null, slug: string) {
  const why = slugProblem(slug, RESERVED_PROPERTY_SLUGS);
  if (why) throw badRequest(why);
  const other = propertyBySlug(db, slug);
  if (other && other.id !== id) throw badRequest("Another property already uses that web address");
}

export function listProperties(db: DB) {
  return db
    .select()
    .from(properties)
    .where(owned(db, properties))
    .orderBy(properties.archived, properties.name)
    .all()
    .map(toProperty);
}

export function getProperty(db: DB, id: number) {
  const r = db
    .select()
    .from(properties)
    .where(ownedId(db, properties, id))
    .get();
  if (!r) throw notFound("Property");
  return toProperty(r);
}

export function createProperty(db: DB, actor: Actor | null, raw: unknown) {
  if (actor) requireWrite(actor);
  const p = propertyInput.parse(raw);
  if (
    db
      .select({ id: properties.id })
      .from(properties)
      .where(and(byName(properties.name, p.name), owned(db, properties)))
      .get()
  )
    throw badRequest("A property with that name already exists");
  if (p.slug != null) checkPropertySlug(db, null, p.slug);
  const slug = p.slug ?? uniqueSlug(p.name, RESERVED_PROPERTY_SLUGS, (s) => !!propertyBySlug(db, s), "property");
  return tx(db, () => {
    const { id } = db
      .insert(properties)
      .values({ ...propertyValues(p), name: p.name, slug, portfolioId: currentPortfolioId(db) })
      .returning({ id: properties.id })
      .get();
    if (p.track_utilities) ensureMeters(db, id);
    audit(db, actor, "create", "property", id, p);
    return getProperty(db, id);
  });
}

export function updateProperty(db: DB, actor: Actor, id: number, raw: unknown) {
  requireWrite(actor);
  return tx(db, () => {
    const before = getProperty(db, id);
    const p = parsePatch(propertyInput, raw);
    if (p.slug != null) checkPropertySlug(db, id, p.slug);
    if (Object.keys(p).length)
      db.update(properties)
        .set(propertyValues(p, before))
        .where(ownedId(db, properties, id))
        .run();
    if (p.track_utilities && !before.track_utilities) ensureMeters(db, id);
    const after = getProperty(db, id);
    audit(db, actor, "update", "property", id, diff(before, after));
    return after;
  });
}

/** The word that asks a read for every property added up (`property=all`). */
export const ALL_PROPERTIES = "all";

const isAll = (ref: unknown) => typeof ref === "string" && ref.trim().toLowerCase() === ALL_PROPERTIES;

/**
 * One property, from a numeric id or a (case-insensitive) name. When none is given and only one active property
 * exists, that one is used; with several, the caller must say which (400). Every write and every per-property read
 * (calendar, occupancy, tax year, manager paperwork, tax report) goes through this.
 */
export function resolvePropertyId(db: DB, ref: number | string | null | undefined): number {
  if (ref == null || ref === "") {
    const rows = db
      .select({ id: properties.id })
      .from(properties)
      .where(and(eq(properties.archived, false), owned(db, properties)))
      .orderBy(properties.id)
      .all();
    if (rows.length === 1) return rows[0]!.id;
    if (rows.length === 0) throw badRequest("No properties exist yet; create one first");
    throw badRequest("Several properties exist; pass property (name or id). See get_overview / GET /api/properties");
  }
  if (isAll(ref)) throw badRequest('This works on one property at a time; pass a property name or id, not "all"');
  const row = db
    .select({ id: properties.id })
    .from(properties)
    .where(
      typeof ref === "number" || /^\d+$/.test(ref)
        ? ownedId(db, properties, Number(ref))
        : and(byName(properties.name, ref), owned(db, properties)),
    )
    .get();
  if (!row) throw badRequest(`Unknown property: ${ref}`);
  return row.id;
}

/**
 * Scope for reads that can add up every property (totals, transaction lists, To do, recurring, files): a property
 * id, or undefined for all of them, which must be asked for with "all". Missing works like resolvePropertyId (the
 * sole active property, else 400), so nothing is summed across properties by accident.
 */
export function resolvePropertyScope(db: DB, ref: number | string | null | undefined): number | undefined {
  return isAll(ref) ? undefined : resolvePropertyId(db, ref);
}

// ---------- undo (reversal.ts) ----------

export const RESTORABLE_PROPERTY_FIELDS = [
  "name",
  "address",
  "city",
  "state",
  "zip",
  "property_type",
  "notes",
  "archived",
  "track_utilities",
  "state_tax_location_id",
  "slug",
] as const satisfies readonly (keyof z.output<typeof propertyInput>)[];

export const propertyAudits = {
  "property:create": null,
  "property:update": ({ entityId: id, changes }) =>
    id
      ? putBack(changes, RESTORABLE_PROPERTY_FIELDS, "on the property", (db, a, patch) =>
          updateProperty(db, a, id, patch),
        )
      : null,
} satisfies Audits;
