/** Schema bits and lookups shared by properties, categories and Entries. */
import { eq, sql, type AnyColumn } from "drizzle-orm";
import { z } from "zod";

export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .refine((s) => !Number.isNaN(Date.parse(s + "T00:00:00Z")), "Invalid date");

export const money = z
  .number()
  .finite()
  .refine((n) => Math.abs(n) < 1e9, "Amount too large");

export const allocation = z.enum(["direct", "indirect"]).nullable();

/** A row whose `col` is `name`, ignoring case and surrounding spaces. */
export const byName = (col: AnyColumn, name: string) => eq(sql`lower(${col})`, name.trim().toLowerCase());
