import type { z } from "zod";

/**
 * Read a PATCH body against the schema that creates the thing. zod 4 still fills in `.default()` values inside
 * `.partial()`, which would reset every field that wasn't sent (e.g. a receipt-rule change clearing a category's
 * default allocation), so only the keys that were sent are kept. Every update that takes its fields from a create
 * schema reads its patch here; an operation's input schema does the same with `patchOf` (`operations/define.ts`).
 */
export function parsePatch<T extends z.ZodObject>(schema: T, raw: unknown): Partial<z.output<T>> {
  const parsed = schema.partial().parse(raw) as Record<string, unknown>;
  const sent = raw && typeof raw === "object" ? raw : {};
  return Object.fromEntries(Object.entries(parsed).filter(([k]) => k in sent)) as Partial<z.output<T>>;
}
