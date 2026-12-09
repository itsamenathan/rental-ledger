/**
 * REST: every route comes from an operation's `rest` bindings (server/operations). This file only turns a request
 * into the operation's input and its result into a response.
 */
import { Hono, type Context } from "hono";
import { getDb } from "../db.ts";
import { AppError, badRequest } from "../context.ts";
import { Download, type Operation, type RestBinding, type UploadedFile } from "../operations/define.ts";
import { operations } from "../operations/index.ts";
import { execute, fromStrings } from "../operations/run.ts";
import { actorOf, requireAuth, type Env } from "./middleware.ts";

export const api = new Hono<Env>();
api.use("*", requireAuth);

async function jsonBody(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw badRequest("Expected a JSON body");
  }
}

async function formInput(c: Context) {
  const form = await c.req.formData();
  const out: Record<string, unknown> = {};
  for (const [k, v] of form.entries()) {
    if (v instanceof File) {
      const f: UploadedFile = { filename: v.name, contentType: v.type, data: new Uint8Array(await v.arrayBuffer()) };
      ((out[k] ??= []) as UploadedFile[]).push(f);
    } else out[k] = v;
  }
  return out;
}

/** Path parameters, by input name; an `:id` that isn't a positive whole number is a 400. */
function pathInput(c: Context, op: Operation, b: RestBinding) {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(c.req.param() as Record<string, string>)) {
    if (name === "id" && !/^[1-9]\d*$/.test(value)) throw badRequest("Invalid id");
    out[b.params?.[name] ?? name] = value;
  }
  return fromStrings(op, out);
}

/** The request as the operation's input: query string, then body, then path parameters and fixed values. */
async function restInput(c: Context, op: Operation, b: RestBinding): Promise<{ op: Operation; raw: unknown }> {
  const query = fromStrings(
    op,
    Object.fromEntries(Object.entries(c.req.query()).map(([k, v]) => [b.params?.[k] ?? k, v])),
  );
  const params = pathInput(c, op, b);
  let body: unknown = {};
  if (b.body === "text") body = { text: await c.req.text() };
  else if (b.body === "bytes")
    body = { data: Buffer.from(await c.req.arrayBuffer()), filename: c.req.header("x-filename") };
  else if (b.body === "multipart") body = await formInput(c);
  else if (b.method !== "GET") body = (await jsonBody(c)) ?? {};
  if (Array.isArray(body)) {
    if (!b.arrayBody) throw badRequest("Expected a JSON object");
    return { op: b.arrayBody.op, raw: { ...params, [b.arrayBody.key]: body } };
  }
  if (typeof body !== "object" || body === null) throw badRequest("Expected a JSON object");
  // A body's property_id / property, else the query string's, is the property `execute` resolves.
  const merged: Record<string, unknown> = { ...query, ...body, ...params, ...b.with };
  if (merged.property == null && merged.property_id != null) merged.property = merged.property_id;
  return { op, raw: merged };
}

function mount(op: Operation, b: RestBinding) {
  api.on(b.method, b.path, async (c) => {
    const actor = actorOf(c);
    if (op.browserOnly && actor.apiKeyId) throw new AppError(403, "Manage people from a browser session");
    b.before?.(actor);
    const { op: target, raw } = await restInput(c, op, b);
    const result = await execute(target, { db: getDb(), actor }, raw);
    if (result instanceof Download) return c.body(result.body as never, 200, result.headers);
    return c.json(result ?? { ok: true }, b.status ?? 200, b.headers);
  });
}

for (const op of operations) for (const b of op.rest) mount(op, b);
