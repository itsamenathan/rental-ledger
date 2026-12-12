import { z } from "zod";
import { type DB, tx } from "../db.ts";
import { badRequest, requireWrite, type Actor } from "../context.ts";
import { parseCsv } from "./csv.ts";
import { detectDelimiter } from "./csv-import.ts";
import { readDate, guessDateFormat, readMoney, readCents } from "./provider-values.ts";
import { billConflict, meters, propertyReadings, saveMeter, saveReadings, type readingInput } from "./utilities.ts";

export const fileInput = z.object({ text: z.string().min(1).max(3000000) });
export const importInput = fileInput.extend({ mapping: z.array(z.string()).max(250) });
const parse = (text: string) => parseCsv(text, detectDelimiter(text)).filter((row) => row.some((s) => s.trim()));
export function inspect(db: DB, propertyId: number, text: string) {
  const all = meters(db, propertyId).filter((x) => !x.archived);
  const headers = parse(text)[0] ?? [];
  const columns = headers.map((header) => {
    const unit = header.match(/[([]([^\])]+)[\])]/)?.[1]?.trim() ?? "";
    const label = header.replace(/[([][^\])]+[\])]/g, "").trim();
    const bill = /^bill\b|\bbill$/i.test(label);
    const name = label.replace(/^bill\s+|\s+bill$/i, "").trim();
    const meter = all.find((x) => x.name.toLowerCase() === name.toLowerCase());
    const special = /^(date|month|total)$/i.test(name);
    const guess = /^(date|month)$/i.test(name)
      ? "date"
      : meter && !special
        ? (bill || !meter.unit ? "bill:" : "usage:") + meter.id
        : "";
    return { header, name, unit, bill: bill || !unit, guess, canCreate: !!name && !special && !meter };
  });
  return { columns, mapping: columns.map((c) => c.guess) };
}
type Input = z.infer<typeof importInput>;
type Row = z.infer<typeof readingInput>;
export function preview(db: DB, propertyId: number, input: Input) {
  const { text, mapping } = importInput.parse(input);
  const { columns } = inspect(db, propertyId, text);
  const all = meters(db, propertyId).filter((x) => !x.archived);
  const date = mapping.indexOf("date");
  if (date < 0 || date !== mapping.lastIndexOf("date") || mapping.length !== columns.length)
    throw badRequest("Choose one date column.");
  const proposed: { name: string; unit: string; id: number }[] = [];
  const fields = new Set<string>();
  const targets = mapping.map((key, i) => {
    if (!key || key === "date") return null;
    const column = columns[i]!;
    let meter = all.find((x) => key === "usage:" + x.id || key === "bill:" + x.id) as
      | { id: number; unit: string }
      | undefined;
    let bill = key.startsWith("bill:");
    if (key === "new:" + i && column.canCreate) {
      bill = column.bill;
      let next = proposed.find((x) => x.name.toLowerCase() === column.name.toLowerCase());
      if (!next) {
        next = { name: column.name, unit: column.unit, id: -i - 1 };
        proposed.push(next);
      }
      if (column.unit) next.unit = column.unit;
      meter = next;
    }
    if (!meter || (!bill && !meter.unit)) throw badRequest("Choose a meter with a unit for usage.");
    const field = bill ? "bill_cents" : "usage";
    const dest = meter.id + field;
    if (fields.has(dest)) throw badRequest("Choose each usage or bill column only once.");
    fields.add(dest);
    return { id: meter.id, field } as const;
  });
  if (!fields.size) throw badRequest("Choose a usage or bill column.");
  const history = propertyReadings(db, propertyId);
  const existing = new Set(history.map((x) => x.month + "/" + x.meterId));
  const seen = new Set<string>();
  const records = parse(text).slice(1);
  const format = guessDateFormat(records.map((x) => x[date] ?? ""));
  const rows = records.map((record, index) => {
    const raw = record[date]?.trim() ?? "";
    const month = readDate(/^\d{4}-\d\d$/.test(raw) ? raw + "-01" : raw, format)?.slice(0, 7);
    const values = new Map<number, Row>();
    const result = (status: string, note: string, items: Row[] = []) => ({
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
    for (const [i, target] of targets.entries()) {
      if (!target) continue;
      const n = (target.field === "usage" ? readMoney : readCents)(record[i]);
      if (n === null) continue;
      if (!Number.isFinite(n) || n < 0) return result("Error", "Check " + columns[i]!.header);
      const row: Row = values.get(target.id) ?? { month, meter_id: target.id };
      row[target.field] = n;
      values.set(target.id, row);
    }
    const items = [...values.values()].filter((x) => !existing.has(month + "/" + x.meter_id));
    const billed = new Set(items.filter((x) => x.bill_cents != null).map((x) => x.meter_id));
    for (const x of history)
      if (x.month === month && (x.billCents !== null || x.transactionId !== null)) billed.add(x.meterId);
    if (billConflict(all, billed)) return result("Error", "Choose either the combined bill or separate bills.");
    const skipped = values.size - items.length;
    return result(
      items.length ? "New" : skipped ? "Existing" : "Empty",
      skipped ? skipped + " existing readings skipped" : "",
      items,
    );
  });
  return { rows, proposed };
}
export function commit(db: DB, actor: Actor, propertyId: number, input: Input) {
  requireWrite(actor);
  return tx(db, () => {
    const { rows, proposed } = preview(db, propertyId, input);
    const items = rows.flatMap((x) => x.items);
    if (!items.length) throw badRequest("No new readings to import.");
    for (const meter of proposed) {
      const matching = items.filter((x) => x.meter_id === meter.id);
      if (!matching.length) continue;
      const { name, unit } = meter;
      const created = saveMeter(db, actor, propertyId, { name, unit }).meter!;
      for (const item of matching) item.meter_id = created.id;
    }
    return { ...saveReadings(db, actor, propertyId, items), count: items.length };
  });
}
