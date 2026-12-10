/** What both adapters share: the schema each operation validates with, and running it. */
import { z } from "zod";
import type { DB } from "../db.ts";
import { and, eq } from "drizzle-orm";
import { trace, type Span } from "@opentelemetry/api";
import { properties } from "../db/schema.ts";
import { requestPortfolioId } from "../portfolio.ts";
import { resolvePropertyId, resolvePropertyScope } from "../services/properties.ts";
import { setRequestAttributes, withSpan } from "../telemetry.ts";
import { ref, type OpContext, type Operation } from "./define.ts";

const one = ref
  .optional()
  .describe("Property name or id (see get_overview). May be left out only while there is one active property.");
const scope = ref
  .optional()
  .describe(
    'Property name or id, or "all" to add up every property. May be left out only while there is one active property.',
  );

const schemas = new WeakMap<Operation, z.ZodObject>();
const mcpSchemas = new WeakMap<Operation, z.ZodObject>();

type Shape = Record<string, z.ZodType>;
const without = (shape: z.ZodRawShape, keys: string[]): Shape =>
  Object.fromEntries(Object.entries(shape as Shape).filter(([k]) => !keys.includes(k)));

/**
 * The schema an operation's input is validated with on every surface: its own, with `property` (name or id, or "all"
 * for a scope) in place of the service's property fields.
 */
export function inputSchema(op: Operation): z.ZodObject {
  let s = schemas.get(op);
  if (!s) {
    const shape = op.property ? without(op.input.shape, ["property", "property_id"]) : op.input.shape;
    s = op.property ? z.object({ ...shape, property: op.property === "one" ? one : scope }) : op.input;
    schemas.set(op, s);
  }
  return s;
}

/**
 * What MCP advertises: the same schema, without the id twins of name-or-id fields (an agent passes `category` as a
 * name or id, never `category_id`) and the fields only the web app sends, with the defaults and stricter fields the
 * operation sets for agents.
 */
export function mcpInputSchema(op: Operation): z.ZodObject {
  let s = mcpSchemas.get(op);
  if (!s) {
    const base = inputSchema(op).shape;
    const twins = ["category", "property"].filter((k) => k in base && `${k}_id` in base).map((k) => `${k}_id`);
    const omit = [...((op.mcp && op.mcp.omit) || []), ...twins];
    for (const k of omit) if (!(k in base)) throw new Error(`${op.name}: mcp omits unknown field ${k}`);
    const shape = without(base, omit);
    for (const [k, v] of Object.entries(((op.mcp && op.mcp.fields) || {}) as Shape)) {
      if (!shape[k]) throw new Error(`${op.name}: mcp field for unknown field ${k}`);
      shape[k] = v;
    }
    const defaults = (op.mcp && op.mcp.defaults) || {};
    for (const [k, v] of Object.entries(defaults)) {
      const field = shape[k];
      if (!field) throw new Error(`${op.name}: mcp default for unknown field ${k}`);
      const inner = field instanceof z.ZodDefault || field instanceof z.ZodOptional ? field.unwrap() : field;
      shape[k] = (inner as z.ZodType).default(v as never);
      if (field.description) shape[k] = shape[k]!.describe(field.description);
    }
    s = z.object(shape);
    mcpSchemas.set(op, s);
  }
  return s;
}

/**
 * Validate raw input and resolve its property: what the operation's `run` gets. The only place a property name or id
 * from a caller becomes an id: `one` gets the property's id, `scope` the id or undefined for "all" (every property of
 * the current portfolio). Missing means the sole active property, and with several it's a 400. `property_id` is read
 * as `property` when that isn't given (the web app sends ids).
 */
export function resolveInput(op: Operation, db: DB, raw: unknown): Record<string, unknown> {
  const r = raw as Record<string, unknown> | null;
  const withRef =
    r && typeof r === "object" && r.property == null && r.property_id != null ? { ...r, property: r.property_id } : raw;
  const parsed = inputSchema(op).parse(withRef) as Record<string, unknown>;
  // Without `op.property`, a `property` in the schema is the service's to read (an entry's own, the imports).
  if (!op.property) return parsed;
  const { property, ...input } = parsed;
  const given = property as number | string | undefined;
  input.property_id = op.property === "one" ? resolvePropertyId(db, given) : resolvePropertyScope(db, given);
  return input;
}

/**
 * Run an adapter's handling of one operation (reading the request, `execute`, the answer) inside its span:
 * `op <name>`, with the operation and the request's portfolio, so REST and MCP traces read the same. The request's
 * span gets `app.operation` too, for searching (`POST /mcp` says nothing on its own).
 */
export function traced<T>(op: Operation, fn: () => T): T {
  const pid = requestPortfolioId();
  setRequestAttributes({ "app.operation": op.name });
  return withSpan(
    `op ${op.name}`,
    { "app.operation": op.name, "app.readonly": !!op.readOnly, ...(pid != null ? { "app.portfolio.id": pid } : {}) },
    fn,
  );
}

/** How many things an answer holds, for `app.result.count`: a list's length, or the first list among its fields. */
function resultCount(result: unknown): number | undefined {
  if (Array.isArray(result)) return result.length;
  if (result && typeof result === "object")
    for (const v of Object.values(result)) if (Array.isArray(v)) return v.length;
  return undefined;
}

/** The property an operation resolved, on its span: its id and name, or "all". The name costs one query (counted). */
function traceProperty(db: DB, span: Span, propertyId: unknown) {
  if (!span.isRecording()) return;
  if (typeof propertyId !== "number") return void span.setAttribute("app.property.id", "all");
  const pid = requestPortfolioId();
  const row = db
    .select({ name: properties.name })
    .from(properties)
    // unscoped: only names the property on the trace; resolveInput already checked it, and pid is null outside a request
    .where(and(eq(properties.id, propertyId), pid != null ? eq(properties.portfolioId, pid) : undefined)) // unscoped: see above
    .get();
  span.setAttributes({ "app.property.id": propertyId, ...(row ? { "app.property.name": row.name } : {}) });
}

/** Validate raw input, resolve its property, and run the operation. A write that returns nothing answers {ok: true}. */
export async function execute(op: Operation, ctx: OpContext, raw: unknown) {
  const input = resolveInput(op, ctx.db, raw);
  const span = trace.getActiveSpan();
  if (span && op.property) traceProperty(ctx.db, span, input.property_id);
  const result = (await (op.run as (ctx: OpContext, input: unknown) => unknown)(ctx, input)) ?? { ok: true };
  const count = resultCount(result);
  if (span && count !== undefined) span.setAttribute("app.result.count", count);
  return result;
}

type JsonSchema = {
  type?: string | string[];
  anyOf?: JsonSchema[];
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
};
const jsonSchemas = new WeakMap<Operation, Record<string, JsonSchema>>();

/** Each input field's JSON Schema, to read query strings and path parameters by type. */
function fieldTypes(op: Operation) {
  let t = jsonSchemas.get(op);
  if (!t) {
    const js = z.toJSONSchema(inputSchema(op), { io: "input", unrepresentable: "any" }) as JsonSchema;
    t = js.properties ?? {};
    jsonSchemas.set(op, t);
  }
  return t;
}

const types = (s: JsonSchema | undefined): string[] =>
  !s ? [] : s.anyOf ? s.anyOf.flatMap(types) : Array.isArray(s.type) ? s.type : s.type ? [s.type] : [];

function coerce(s: JsonSchema | undefined, v: string): unknown {
  const t = types(s);
  if ((t.includes("integer") || t.includes("number")) && /^-?\d+(\.\d+)?$/.test(v.trim())) return Number(v);
  if (t.includes("boolean") && (v === "true" || v === "false")) return v === "true";
  if (t.includes("array") && !t.includes("string"))
    return v
      .split(",")
      .filter(Boolean)
      .map((x) => coerce(s?.items ?? s?.anyOf?.find((a) => a.items)?.items, x));
  return v;
}

/** Query-string or path values typed by the operation's schema: "2026" for a number is 2026, "true" a boolean. */
export function fromStrings(op: Operation, values: Record<string, string>): Record<string, unknown> {
  const t = fieldTypes(op);
  return Object.fromEntries(Object.entries(values).map(([k, v]) => [k, coerce(t[k], v)]));
}
