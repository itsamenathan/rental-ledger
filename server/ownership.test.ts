/**
 * Portfolio ownership per table (`ownership.ts`): every table has a rule or a reason to have none, and no service looks
 * a row of portfolio data up by id without it. Each rule is checked against two portfolios' rows in
 * `portfolios.test.ts`, which seeds a row of every kind in both.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { getTableName, is } from "drizzle-orm";
import { SQLiteTable } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vite-plus/test";
import * as schema from "./db/schema.ts";
import { NOT_OWNED, OWNED_TABLES } from "./ownership.ts";

const tablesByExport = new Map<string, string>(
  Object.entries(schema).flatMap(([name, v]) => (is(v, SQLiteTable) ? [[name, getTableName(v)] as const] : [])),
);
const owned = new Set<string>(OWNED_TABLES.map((t) => getTableName(t)));

describe("portfolio ownership", () => {
  it("has a rule, or a reason to have none, for every table", () => {
    const all = [...tablesByExport.values()].sort();
    expect(all.filter((t) => !owned.has(t) && !(t in NOT_OWNED))).toEqual([]);
    expect(all.filter((t) => owned.has(t) && t in NOT_OWNED)).toEqual([]);
    expect(Object.keys(NOT_OWNED).filter((t) => !all.includes(t))).toEqual([]);
  });

  it("is used for every lookup by id of portfolio data, or the line says why not", () => {
    expect(unscopedIdLookups()).toEqual([]);
  });
});

/**
 * `eq(<table>.id, value)` / `inArray(<table>.id, values)` on an owned table, in server code: those must be
 * `ownedId` / `ownedIds`, which scope the row, or carry `// unscoped: <why>`. A join (`eq(categories.id, t.categoryId)`)
 * is fine: it follows a row the query already scopes.
 */
function unscopedIdLookups() {
  const root = import.meta.dirname;
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) {
        if (f !== "db") walk(p);
      } else if (p.endsWith(".ts") && !p.endsWith(".test.ts") && f !== "ownership.ts") files.push(p);
    }
  };
  walk(root);
  const found: string[] = [];
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    // local name → table, through `import { transactions as t } from ".../schema.ts"` and `schema.x` / `s.x`
    const local = new Map<string, string>();
    for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*"[./]+(?:db\/)?schema\.ts"/g))
      for (const part of m[1]!.split(",")) {
        const [name, as] = part.trim().split(/\s+as\s+/);
        if (name && tablesByExport.has(name)) local.set(as ?? name, tablesByExport.get(name)!);
      }
    for (const m of src.matchAll(/\b(s|schema)\.([a-zA-Z]+)\b/g))
      if (tablesByExport.has(m[2]!)) local.set(`${m[1]}.${m[2]}`, tablesByExport.get(m[2]!)!);
    // `const t = transactions` and `const u = alias(users, "u")`
    for (const m of src.matchAll(/\bconst\s+(\w+)\s*=\s*(?:alias\(\s*)?([\w.]+)\s*[;,)]/g))
      if (local.has(m[2]!)) local.set(m[1]!, local.get(m[2]!)!);
    src.split("\n").forEach((line, i) => {
      if (line.includes("// unscoped:")) return;
      for (const m of line.matchAll(/\b(?:eq|inArray)\(\s*([A-Za-z_.]+)\.id\s*,\s*([^,)]+)/g)) {
        const table = local.get(m[1]!);
        if (!table || !owned.has(table)) continue;
        const other = m[2]!.trim();
        if (local.has(other.split(".").slice(0, -1).join("."))) continue;
        found.push(`${relative(root, file)}:${i + 1}: ${line.trim()}`);
      }
    });
  }
  return found;
}
