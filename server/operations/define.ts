/**
 * One declaration per operation: its input schema, how it takes a property, whether it changes anything, its REST
 * routes and MCP tool, and any smaller answer MCP gives. `server/http/api-routes.ts`, `server/http/mcp.ts` and the
 * guide's tool and endpoint lists (`server/guide.ts`) are adapters that read these; business logic stays in
 * `server/services/*`, which `run` calls.
 */
import { z } from "zod";
import type { DB } from "../db.ts";
import { badRequest, type Actor } from "../context.ts";

/** Areas, in the order the guide lists them. `tools` follows the area's MCP tools in the guide: how they fit together. */
export const AREAS = {
  entries: { title: "Entries" },
  csv: {
    title: "Importing a CSV export",
    tools:
      "inspect_csv suggests a column mapping, preview_csv_import checks each row against existing transactions without " +
      "writing, then bulk_add_transactions adds the rows; a profile keeps a mapping per bank or provider layout.",
  },
  fees: {
    title: "Payout fees",
    tools:
      "From a Stripe payments export or an Airbnb earnings export: each payout's fees and the matching add-back to " +
      "its deposit. Preview first, then import.",
  },
  files: { title: "Receipts and files" },
  categories: { title: "Categories" },
  properties: { title: "Properties" },
  utilities: { title: "Utilities" },
  mortgage: { title: "Mortgage" },
  occupancy: { title: "Occupancy and owner stays" },
  calendar: { title: "Booking calendar" },
  manager: {
    title: "Manager paperwork",
    tools:
      "Save the owner-statement CSV or invoice, preview a month (nothing is written), then apply it. Invoice " +
      "phrases that legitimately recur are remembered with dismiss_invoice_repeat.",
  },
  reports: { title: "Reports and tax" },
  todo: { title: "To do and recurring bills" },
  history: { title: "History" },
  people: { title: "This portfolio, its people and API keys" },
  server: { title: "The whole server (its administrator)" },
} as const;
export type AreaId = keyof typeof AREAS;

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** A file the client receives (REST only). */
export interface UploadedFile {
  filename: string;
  contentType: string;
  data: Uint8Array;
}

export interface RestBinding {
  method: Method;
  /** Under /api. `:name` path parameters go into the input under the same name (or `params[name]`). */
  path: string;
  /** The guide's line for this route: what to send and what comes back (query parameters, body). */
  doc?: string;
  /** Path or query parameter → input field, when they differ (e.g. `{ id: "series_id" }`, `{ from: "from_month" }`). */
  params?: Record<string, string>;
  /** Fixed input values for this route, e.g. `{ undo: true }` for the DELETE twin of a POST. */
  with?: Record<string, unknown>;
  /**
   * How the request body becomes input. json (default): its fields, merged over the query string; an array body runs
   * `arrayBody` instead. text: `{ text }`. multipart: each field by name, files as arrays of UploadedFile. bytes:
   * `{ data, filename }` (filename from the X-Filename header).
   */
  body?: "json" | "text" | "multipart" | "bytes";
  /** A JSON array body runs this operation instead, with the array as `input[key]`. */
  arrayBody?: { op: Operation; key: string };
  status?: 200 | 201;
  headers?: Record<string, string>;
  /** Checked before the body is read (e.g. who may send a large upload). */
  before?: (actor: Actor) => void;
}

/** How an operation takes a property. one: writes and per-property reads; scope: reads that can add up ("all"). */
export type PropertyMode = "one" | "scope";

/** Where an MCP tool's schema deliberately differs from the operation's: kept few, and named here. */
export interface McpOptions {
  /** Fields only the web app sends (REST), left out of the tool: e.g. the outbox's `flag_if_duplicate`. */
  omit?: string[];
  /** A field's default for agents (e.g. dry_run=true, so an agent previews first). */
  defaults?: Record<string, unknown>;
  /**
   * A stricter schema for a field agents send (an existing field only): e.g. typed rows where REST reports a bad row
   * in its answer, or `category` required where the service also takes `category_id`.
   */
  fields?: z.ZodRawShape;
}

export interface OpContext {
  db: DB;
  actor: Actor;
}

type WithProperty<P> = P extends "one"
  ? { property_id: number }
  : P extends "scope"
    ? { property_id: number | undefined }
    : unknown;
type Input<S extends z.ZodObject, P> = Omit<z.output<S>, "property" | "property_id"> & WithProperty<P>;

export interface Operation {
  /** snake_case; the MCP tool's name */
  name: string;
  area: AreaId;
  /** What it does, for agents (the MCP tool description). Required unless `mcp: false`. */
  description?: string;
  /** The schema both surfaces validate with, usually the service's own. `property`/`property_id` come from `property`. */
  input: z.ZodObject;
  property?: PropertyMode;
  readOnly?: boolean;
  destructive?: boolean;
  /** Only from a browser session, not with an API key (managing people). */
  browserOnly?: boolean;
  /** false: REST only. Otherwise how the tool's schema differs for agents (see McpOptions). */
  mcp?: false | McpOptions;
  rest: RestBinding[];
  run: (ctx: OpContext, input: never) => unknown;
  /** MCP's smaller answer: a named projection of the result, declared beside the operation. */
  mcpView?: (result: never) => unknown;
}

export function defineOp<
  S extends z.ZodObject = z.ZodObject<{}>,
  P extends PropertyMode | undefined = undefined,
  R = unknown,
>(def: {
  name: string;
  area: AreaId;
  description?: string;
  input?: S;
  property?: P;
  readOnly?: boolean;
  destructive?: boolean;
  browserOnly?: boolean;
  mcp?: false | McpOptions;
  rest?: RestBinding | RestBinding[];
  run: (ctx: OpContext, input: Input<S, P>) => R;
  mcpView?: (result: Awaited<R>) => unknown;
}): Operation {
  return {
    ...def,
    input: def.input ?? z.object({}),
    rest: def.rest ? (Array.isArray(def.rest) ? def.rest : [def.rest]) : [],
  } as Operation;
}

/** A response that is a file, not JSON (REST only). */
export class Download {
  body: ReadableStream | Uint8Array | string;
  headers: Record<string, string>;
  constructor(body: ReadableStream | Uint8Array | string, headers: Record<string, string>) {
    this.body = body;
    this.headers = headers;
  }
}

/**
 * Content-Disposition for a download. Header values must be Latin-1, so the plain `filename` gets an ASCII stand-in
 * and the real name goes in `filename*` (RFC 6266), which every current browser prefers.
 */
export const disposition = (type: "inline" | "attachment", filename: string) => {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
};

/** A stored file (receipt, manager document): shown inline when the browser can, else saved. */
export const storedFile = (meta: { content_type: string; filename: string }, data: Uint8Array, inline: boolean) =>
  new Download(data, {
    "Content-Type": meta.content_type,
    "Content-Disposition": disposition(inline ? "inline" : "attachment", meta.filename),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    "Cache-Control": "private, max-age=3600",
  });

export const zipDownload = (z: { stream: ReadableStream; filename: string }) =>
  new Download(z.stream, {
    "Content-Type": "application/zip",
    "Content-Disposition": disposition("attachment", z.filename),
    "Cache-Control": "no-store",
  });

export const csvDownload = (csv: string, filename: string) =>
  new Download(csv, {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": disposition("attachment", filename),
  });

// ---- schema pieces shared by several operations ----

/** A name or an id. */
export const ref = z.union([z.number().int(), z.string()]);
export const id = z.number().int().positive();
export const yearField = z.number().int().min(2000).max(2100);
/** A year that reads may leave out, meaning this year. */
export const yearOrThis = yearField.optional().describe("Default: this year");
export const thisYear = (y: number | undefined) => y ?? new Date().getFullYear();
export const monthField = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM");
/** Files of a multipart field. */
export const uploadedFiles = z.array(z.custom<UploadedFile>()).default([]);
/** An upload that came without any "file" field. */
export const noFiles = () => badRequest('Send multipart/form-data with one or more "file" fields');
/** Present in a query string: `?download` (any value) asks for the file to be saved rather than shown. */
export const flag = z.preprocess((v) => (v === "false" ? false : v != null && v !== false), z.boolean()).optional();

/**
 * A PATCH body's schema: every field optional and without its default, so fields left out stay out (zod 4 fills
 * `.default()` values even inside `.partial()`, which would reset them). The service reads the same body with
 * `parsePatch` (`services/patch.ts`).
 */
export function patchOf<T extends z.ZodObject>(schema: T) {
  const shape = Object.fromEntries(
    Object.entries(schema.shape).map(([k, v]) => {
      const field = v as z.ZodType;
      const inner = field instanceof z.ZodDefault ? (field.unwrap() as z.ZodType) : field;
      const out = inner.optional();
      return [k, field.description ? out.describe(field.description) : out];
    }),
  );
  return z.object(shape) as unknown as ReturnType<T["partial"]>;
}
