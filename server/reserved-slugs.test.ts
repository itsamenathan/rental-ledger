/** A property whose web address became a reserved word (e.g. "help" when the Help page arrived) gets a new one. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "rental-test-"));

const { openDb, fillSlugs } = await import("./db.ts");
const { seedDefaults } = await import("./seed.ts");
const { TEST_CATEGORIES } = await import("./test-categories.ts");

describe("reserved property slugs", () => {
  it("renames a property whose slug is now reserved and leaves the rest", () => {
    const db = openDb(":memory:");
    seedDefaults(db, TEST_CATEGORIES);
    const c = db.$client;
    const portfolio = (c.prepare("SELECT portfolio_id AS p FROM properties LIMIT 1").get() as { p: number }).p;
    c.prepare("INSERT INTO properties (portfolio_id, name, slug) VALUES (?, 'Help', 'help')").run(portfolio);
    const before = c.prepare("SELECT id, slug FROM properties ORDER BY id").all() as { id: number; slug: string }[];
    fillSlugs(db);
    const after = c.prepare("SELECT id, slug FROM properties ORDER BY id").all() as { id: number; slug: string }[];
    expect(after.at(-1)!.slug).toBe("property-help");
    expect(after.slice(0, -1)).toEqual(before.slice(0, -1));
  });
});
