/**
 * On-screen text keeps to `GLOSSARY.md`: the words a term lists under _Avoid_ don't appear in labels, buttons, toasts,
 * Help or server messages. Only words that mean nothing else in a sentence are listed here (an `entry` is also a
 * programming word, so it is left to review). A line that has to use one says why: `// glossary: ok <why>` on the
 * line or the one above. Add a word here when review finds one that got through.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vite-plus/test";

/** Avoided word or phrase (a regular expression) → what to say instead (the glossary term). */
const AVOID: Record<string, string> = {
  "(in|from|to) the ledger": 'transactions (the app is Rental Ledger; the data isn\'t "in the ledger")',
  "vendors?": "payee",
  "merchants?": "payee",
  "recurring bills?": "recurring transaction",
  "(weekly|monthly|quarterly|yearly|annual) bills?": "recurring transaction",
  "platforms?": "channel",
  "lodging tax": "state sales tax",
  "occupancy tax": "state sales tax",
  "guest stay": "reservation",
  "landlords?": "owner",
  "workspaces?": "portfolio",
  inbox: "to do",
  "(activity|audit) log": "change history",
};

const root = join(import.meta.dirname, "..");
const SCANNED = ["src", "server/services"];

describe("glossary", () => {
  it("keeps avoided words off the screen", () => {
    const found = onScreenText().flatMap(({ file, line, text }) =>
      Object.entries(AVOID)
        .filter(([word]) => new RegExp(`(?<![\\w-])(${word})(?![\\w-])`, "i").test(text))
        .map(([word, say]) => `${file}:${line} says "${word}", use ${say}`),
    );
    expect(found).toEqual([]);
  });

  it("finds the text it is meant to check", () => {
    const text = onScreenText().map((t) => t.text);
    expect(text.some((t) => t.includes("Remove this document?"))).toBe(true);
    expect(text.length).toBeGreaterThan(500);
  });
});

/** JSX text, string literals and template literals of the app and its services (comments, tests and imports left out). */
function onScreenText() {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f)) files.push(p);
    }
  };
  for (const d of SCANNED) walk(join(root, d));
  const out: { file: string; line: number; text: string }[] = [];
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    const okLines = new Set<number>();
    src.split("\n").forEach((l, i) => l.includes("glossary: ok") && okLines.add(i + 1));
    const code = blankComments(src);
    const lineAt = (offset: number) => code.slice(0, offset).split("\n").length;
    const add = (offset: number, raw: string, isString: boolean) => {
      // a lone word in quotes is a key or a class name, not a sentence; JSX text is always shown
      if (isString && !/\s/.test(raw.trim())) return;
      if (!/[A-Za-z]/.test(raw)) return;
      // a `>` closing a type argument or an arrow runs on into code: JSX text has no `;` or `=`
      if (!isString && /[;=]/.test(raw)) return;
      const start = lineAt(offset);
      const end = start + (raw.match(/\n/g)?.length ?? 0);
      for (let l = start - 1; l <= end; l++) if (okLines.has(l)) return;
      out.push({ file: relative(root, file), line: start, text: raw });
    };
    scanStrings(code, add);
    if (file.endsWith(".tsx"))
      for (const m of code.matchAll(/>([^<>{}]*[A-Za-z][^<>{}]*)</g)) add(m.index, m[1]!, false);
  }
  return out;
}

/** The source with comments (and import/export paths) turned into spaces, so offsets and line numbers still match. */
function blankComments(src: string) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|\s)\/\/[^\n]*/g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/^\s*(import|export)\b[^;]*?from\s*"[^"]*";/gm, (m) => m.replace(/[^\n]/g, " "));
}

/**
 * Every quoted string and the literal parts of every template string, nested templates included (`${...}` code is
 * skipped; a template inside it is read on its own).
 */
function scanStrings(code: string, add: (offset: number, text: string, isString: boolean) => void) {
  const quoted = /"((?:[^"\n\\]|\\.)*)"|'((?:[^'\n\\]|\\.)*)'/y;
  const template = (start: number): number => {
    let i = start + 1;
    let from = i;
    const flush = (to: number) => add(from, code.slice(from, to), true);
    while (i < code.length) {
      const ch = code[i];
      if (ch === "\\") i += 2;
      else if (ch === "`") {
        flush(i);
        return i + 1;
      } else if (ch === "$" && code[i + 1] === "{") {
        flush(i);
        i = expression(i + 2);
        from = i;
      } else i++;
    }
    return i;
  };
  /** Past the `}` that closes a `${`, reading strings and templates inside it. */
  const expression = (start: number): number => {
    let i = start;
    let depth = 1;
    while (i < code.length && depth > 0) {
      const ch = code[i];
      if (ch === "`") i = template(i);
      else if (ch === '"' || ch === "'") {
        quoted.lastIndex = i;
        const m = quoted.exec(code);
        if (m) add(i + 1, m[1] ?? m[2] ?? "", true);
        i += m ? m[0].length : 1;
      } else {
        if (ch === "{") depth++;
        else if (ch === "}") depth--;
        i++;
      }
    }
    return i;
  };
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "`") i = template(i);
    else if (ch === '"' || ch === "'") {
      quoted.lastIndex = i;
      const m = quoted.exec(code);
      if (m) add(i + 1, m[1] ?? m[2] ?? "", true);
      i += m ? m[0].length : 1;
    } else i++;
  }
}
