import { z } from "zod";
import { type DB, tx } from "../db.ts";
import { badRequest, requireWrite, type Actor } from "../context.ts";
import { parseCsv } from "./csv.ts";
import { detectDelimiter } from "./csv-import.ts";
import { readDate, guessDateFormat, readMoney, readCents } from "./provider-values.ts";
import { billConflict } from "./utility-values.ts";
import { setup, propertyReadings, propertyAmounts, saveUtility, saveBill, saveMonths } from "./utilities.ts";

export const fileInput = z.object({ text: z.string().min(1).max(3000000) });
export const importInput = fileInput.extend({ mapping: z.array(z.string()).max(250) });
const parse = (text: string) => parseCsv(text, detectDelimiter(text)).filter((row) => row.some((s) => s.trim()));

function active(db: DB, propertyId: number) {
  const all = setup(db, propertyId);
  return { utilities: all.utilities.filter((x) => !x.archived), bills: all.bills.filter((x) => !x.archived), all };
}

/**
 * Guess what each column is. A "bill" word in the header means an amount ("Bill Electric", "City bill"); a bracketed
 * unit means usage ("Electric (kWh)"); a bare name is usage if a utility has it, otherwise an amount.
 */
export function inspect(db: DB, propertyId: number, text: string) {
  const { utilities, bills } = active(db, propertyId);
  const headers = parse(text)[0] ?? [];
  const columns = headers.map((header) => {
    const unit = header.match(/[([]([^\])]+)[\])]/)?.[1]?.trim() ?? "";
    const label = header.replace(/[([][^\])]+[\])]/g, "").trim();
    const billWord = /^bill\b|\bbill$/i.test(label);
    const name = label.replace(/^bill\s+|\s+bill$/i, "").trim();
    const special = /^(date|month|total)$/i.test(name);
    const same = (x: { name: string }) => x.name.toLowerCase() === name.toLowerCase();
    const utility = utilities.find(same);
    const bill = bills.find(same);
    let guess = "";
    if (/^(date|month)$/i.test(name)) guess = "date";
    else if (!special) {
      if (billWord) guess = bill ? "bill:" + bill.id : "";
      else if (unit) guess = utility ? "usage:" + utility.id : "";
      else guess = utility ? "usage:" + utility.id : bill ? "bill:" + bill.id : "";
    }
    return {
      header,
      name,
      unit,
      bill: billWord || !unit,
      guess,
      canCreateUtility: !!name && !special && !utility && !!unit && !billWord,
      canCreateBill: !!name && !special && !bill && (billWord || !unit),
    };
  });
  return { columns, mapping: columns.map((c) => c.guess) };
}

type Input = z.infer<typeof importInput>;
type Item = { kind: "usage" | "bill"; id: number; month: string; value: number };
type Proposed = { kind: "utility" | "bill"; name: string; unit: string; id: number };

export function preview(db: DB, propertyId: number, input: Input) {
  const { text, mapping } = importInput.parse(input);
  const { columns } = inspect(db, propertyId, text);
  const { utilities, bills, all } = active(db, propertyId);
  const date = mapping.indexOf("date");
  if (date < 0 || date !== mapping.lastIndexOf("date") || mapping.length !== columns.length)
    throw badRequest("Choose one date column.");
  const proposed: Proposed[] = [];
  const seenTarget = new Set<string>();
  const targets = mapping.map((key, i) => {
    if (!key || key === "date") return null;
    const column = columns[i]!;
    let kind: "usage" | "bill";
    let id: number | undefined;
    if (key.startsWith("usage:") || key.startsWith("bill:")) {
      kind = key.startsWith("usage:") ? "usage" : "bill";
      id = Number(key.split(":")[1]);
      if (!(kind === "usage" ? utilities : bills).some((x) => x.id === id))
        throw badRequest("Choose an active " + (kind === "usage" ? "utility" : "bill") + " for " + column.header + ".");
    } else if (key === "newu:" + i && column.canCreateUtility) {
      kind = "usage";
      id = reuse(proposed, "utility", column.name, column.unit);
    } else if (key === "newb:" + i && column.canCreateBill) {
      kind = "bill";
      id = reuse(proposed, "bill", column.name, "");
    } else throw badRequest("Check the choice for " + column.header + ".");
    const dest = kind + id;
    if (seenTarget.has(dest)) throw badRequest("Choose each usage or bill column only once.");
    seenTarget.add(dest);
    return { kind, id } as const;
  });
  if (!seenTarget.size) throw badRequest("Choose a usage or bill column.");
  const existingUsage = new Set(propertyReadings(db, propertyId).map((x) => x.month + "/" + x.utilityId));
  const history = propertyAmounts(db, propertyId);
  const existingAmounts = new Set(history.map((x) => x.month + "/" + x.billId));
  const seen = new Set<string>();
  const records = parse(text).slice(1);
  const format = guessDateFormat(records.map((x) => x[date] ?? ""));
  const rows = records.map((record, index) => {
    const raw = record[date]?.trim() ?? "";
    const month = readDate(/^\d{4}-\d\d$/.test(raw) ? raw + "-01" : raw, format)?.slice(0, 7);
    const result = (status: string, note: string, items: Item[] = []) => ({
      row: index + 2,
      month: month ?? raw,
      status,
      note,
      items,
    });
    if (!month || Number(month.slice(0, 4)) < 2000 || Number(month.slice(0, 4)) > 2100)
      return result("Error", "Check the date");
    if (seen.has(month)) return result("Repeated", "First row used");
    seen.add(month);
    const found: Item[] = [];
    for (const [i, target] of targets.entries()) {
      if (!target) continue;
      const n = (target.kind === "usage" ? readMoney : readCents)(record[i]);
      if (n === null) continue;
      if (!Number.isFinite(n) || n < 0) return result("Error", "Check " + columns[i]!.header);
      found.push({ kind: target.kind, id: target.id, month, value: n });
    }
    const items = found.filter((x) => !(x.kind === "usage" ? existingUsage : existingAmounts).has(month + "/" + x.id));
    const billed = new Set(items.filter((x) => x.kind === "bill").map((x) => x.id));
    for (const x of history) if (x.month === month) billed.add(x.billId);
    const conflict = billConflict(all.bills, all.utilities, billed);
    if (conflict) return result("Error", conflict + ". Keep an amount on only one of them.");
    const skipped = found.length - items.length;
    return result(
      items.length ? "New" : skipped ? "Existing" : "Empty",
      skipped ? skipped + " already entered, skipped" : "",
      items,
    );
  });
  return { rows, proposed };
}

function reuse(proposed: Proposed[], kind: Proposed["kind"], name: string, unit: string) {
  let next = proposed.find((x) => x.kind === kind && x.name.toLowerCase() === name.toLowerCase());
  if (!next) {
    next = { kind, name, unit, id: -proposed.length - 1 };
    proposed.push(next);
  }
  if (unit) next.unit = unit;
  return next.id;
}

export function commit(db: DB, actor: Actor, propertyId: number, input: Input) {
  requireWrite(actor);
  return tx(db, () => {
    const { rows, proposed } = preview(db, propertyId, input);
    const items = rows.flatMap((x) => x.items);
    if (!items.length) throw badRequest("No new months to import.");
    const created = new Map<number, number>();
    const used = new Set(items.map((x) => x.id));
    for (const p of proposed) {
      if (!used.has(p.id)) continue;
      const result =
        p.kind === "utility"
          ? saveUtility(db, actor, propertyId, { name: p.name, unit: p.unit }).utility!
          : saveBill(db, actor, propertyId, { name: p.name, covers: [] }).bill!;
      created.set(p.id, result.id);
    }
    const target = (x: Item) => created.get(x.id) ?? x.id;
    const result = saveMonths(db, actor, propertyId, {
      readings: items
        .filter((x) => x.kind === "usage")
        .map((x) => ({ utility_id: target(x), month: x.month, usage: x.value })),
      amounts: items
        .filter((x) => x.kind === "bill")
        .map((x) => ({ bill_id: target(x), month: x.month, amount_cents: x.value })),
    });
    return {
      ...result,
      count: items.length,
      billsToSet: proposed.filter((p) => p.kind === "bill" && created.has(p.id)).map((p) => p.name),
    };
  });
}
