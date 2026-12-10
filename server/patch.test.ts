/** The one reader for PATCH bodies: only what was sent becomes part of the patch. */
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import { parsePatch } from "./services/patch.ts";

const createSchema = z.object({
  name: z.string().trim().min(1),
  notes: z.string().default(""),
  archived: z.boolean().default(false),
  sort_order: z.number().int().default(0),
});

describe("parsePatch", () => {
  it("leaves out fields that weren't sent, even ones the create schema gives a default", () => {
    expect(parsePatch(createSchema, { archived: true })).toEqual({ archived: true });
  });

  it("keeps a sent value that equals the default", () => {
    expect(parsePatch(createSchema, { notes: "", sort_order: 0 })).toEqual({ notes: "", sort_order: 0 });
  });

  it("reads an empty body as an empty patch", () => {
    expect(parsePatch(createSchema, {})).toEqual({});
  });

  it("still checks the fields that were sent", () => {
    expect(() => parsePatch(createSchema, { name: "  " })).toThrow();
  });
});
