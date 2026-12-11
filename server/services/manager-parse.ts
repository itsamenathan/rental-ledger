/**
 * Reading the property manager's paperwork: the owner-statement CSV (one row per reservation, with the payout the
 * manager collected for you) and the invoice text (what you owe the manager). Pure parsing, no database: what is
 * saved is read in saved-paperwork.ts and reconciled with the ledger in manager-statement.ts.
 */
import { z } from "zod";
import { badRequest, cents } from "../context.ts";
import { parseCsv } from "./csv.ts";
import { readCents, readDate, rowReader, unreadable } from "./provider-values.ts";
import { channelKind } from "./provider-words.ts";

// ======================= small helpers (shared with the reconciliation) =======================

export const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
export const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

export const dayNumber = (iso: string) => Math.round(Date.parse(iso + "T00:00:00Z") / 86_400_000);
export const addDays = (iso: string, n: number) =>
  new Date((dayNumber(iso) + n) * 86_400_000).toISOString().slice(0, 10);
export const lastDayOfMonth = (month: string) => {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};
export const prevMonth = (iso: string) => {
  const [y, m] = iso.slice(0, 7).split("-").map(Number) as [number, number];
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
};

export const usd = (c: number) =>
  `${c < 0 ? "-" : ""}$${(Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const isAirbnb = (r: { channel: string }) => channelKind(r.channel) === "airbnb";
export const channelLabel = (rs: { channel: string }[]) =>
  [
    ...new Set(
      rs.map((r) => {
        const kind = channelKind(r.channel);
        return kind === "vrbo" ? "VRBO" : kind === "direct" ? "direct-booking" : r.channel || "other";
      }),
    ),
  ].join("/");
export const shortDate = (iso: string) =>
  `${MONTHS[Number(iso.slice(5, 7)) - 1]!.slice(0, 1).toUpperCase()}${MONTHS[Number(iso.slice(5, 7)) - 1]!.slice(1, 3)} ${Number(iso.slice(8, 10))}`;

// ======================= statement CSV =======================

export const reservationSchema = z.object({
  reservation_id: z.string().min(1).max(100),
  channel: z.string().max(100).default(""),
  guest: z.string().max(200).default(""),
  check_in: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  check_out: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  nights: z.number().int().min(0).default(0),
  /** What the manager collected for you (after the booking channel's fee), before their own charges. */
  payout: z.number(),
  /** Cleaning fee the guest paid (the manager may bill you a different amount). */
  cleaning_fee: z.number().default(0),
  management_fee: z.number().default(0),
  channel_fee: z.number().default(0),
  /** VRBO / direct-booking extras. The manager bills the waiver and VRBO commission back on the invoice. */
  insurance_waiver: z.number().default(0),
  commission: z.number().default(0),
  /** Lodging tax collected from the guest (included in the payout). */
  taxes: z.number().default(0),
  processing_fee: z.number().default(0),
  /** Booking date. VRBO pays part of the payout around then. */
  booked: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .default(null),
  /** Not a stay: 0 nights, or a cancellation payout with no rent. Payouts still reconcile; the calendar skips it. */
  cancelled: z.boolean().default(false),
});
export type Reservation = z.infer<typeof reservationSchema>;

const TOTAL_KEYS = [
  "payout",
  "cleaning_fee",
  "management_fee",
  "channel_fee",
  "insurance_waiver",
  "commission",
  "taxes",
] as const;
export type StatementTotals = Record<(typeof TOTAL_KEYS)[number], number>;

export function totalsOf(rs: Reservation[]): StatementTotals {
  const out = {} as StatementTotals;
  for (const k of TOTAL_KEYS) out[k] = rs.reduce((sum, r) => sum + cents(r[k]), 0) / 100;
  return out;
}

export interface ParsedStatement {
  reservations: Reservation[];
  totals: StatementTotals;
  warnings: string[];
}

/** Columns are matched by suffix so the manager's name prefix (e.g. "XxxOwnerPayout") is never hard-coded. */
export function parseStatementCsv(text: string): ParsedStatement {
  const rows = parseCsv(text);
  const header = rows[0]?.map((h) => h.trim()) ?? [];
  const find = (re: RegExp) => header.findIndex((h) => re.test(h));
  const col = {
    id: find(/^reservation id$/i),
    checkIn: find(/^check-?in( date)?$/i),
    checkOut: find(/^check-?out( date)?$/i),
    payout: find(/ownerpayout$/i),
    channel: find(/^channel$/i),
    guest: find(/^guest$/i),
    nights: find(/^nights$/i),
    cleaning: find(/cleaningfee$/i),
    management: find(/managementfee$/i),
    rent: find(/rent$/i),
    channelFee: find(/^host channel fee$/i),
    resort: find(/^resort fee/i),
    waiver: find(/insurancewaiver$/i),
    commission: find(/commission$/i),
    taxes: find(/taxes$/i),
    processing: find(/processing fees?$/i),
    booked: find(/^reservation date$/i),
  };
  // read only to tell the calendar a row wasn't a stay; still unmodeled, so a nonzero amount is still a warning
  const cancellationCol = find(/^cancell?ation payout$/i);
  const missing = (
    [
      ["Reservation ID", col.id],
      ["Check-in date", col.checkIn],
      ["Check-out date", col.checkOut],
      ["...OwnerPayout", col.payout],
    ] as const
  )
    .filter(([, i]) => i < 0)
    .map(([n]) => n);
  if (missing.length)
    throw badRequest(`This doesn't look like an owner statement CSV: missing column(s) ${missing.join(", ")}`);

  const modeled = new Set(Object.values(col).filter((i) => i >= 0));
  const warnings: string[] = [];
  const reservations: Reservation[] = [];
  let totalsPayout: number | null = null;
  for (const r of rows.slice(1)) {
    const first = (r[0] ?? "").trim();
    if (/^totals?$/i.test(first)) {
      const total = readCents(r[col.payout]);
      if (unreadable(total))
        warnings.push(`The TOTALS row's payout "${(r[col.payout] ?? "").trim()}" can't be read, so it wasn't checked.`);
      else totalsPayout ??= total;
      continue;
    }
    const id = (r[col.id] ?? "").trim();
    if (!id) continue; // spacer / portfolio total rows
    const cell = (i: number) => (i >= 0 ? r[i] : undefined);
    // A date or amount that can't be read leaves the reservation out (and says so) rather than counting it as 0.
    const read = rowReader();
    const checkIn = read.date("check-in", cell(col.checkIn), { required: true });
    const checkOut = read.date("check-out", cell(col.checkOut), { required: true });
    const payoutRaw = (cell(col.payout) ?? "").trim();
    const payoutDollars = read.money("payout", payoutRaw);
    if (!payoutRaw) read.bad.push('payout ""');
    const fees = {
      cleaning_fee: read.money("cleaning fee", cell(col.cleaning)),
      management_fee: read.money("management fee", cell(col.management)),
      channel_fee: read.money("channel fee", cell(col.channelFee)),
      insurance_waiver: read.money("insurance waiver", cell(col.waiver)),
      commission: read.money("commission", cell(col.commission)),
      taxes: read.money("taxes", cell(col.taxes)),
      processing_fee: read.money("processing fee", cell(col.processing)),
    };
    const rent = read.money("rent", cell(col.rent));
    const cancellation = read.money("cancellation payout", cell(cancellationCol));
    const booked = read.date("reservation date", cell(col.booked));
    const problem = read.problem(`Reservation ${id}`);
    if (problem || !checkIn || !checkOut) {
      warnings.push(problem!);
      continue;
    }
    // Anything money-like in a column we don't model (pet fees, discounts, cancellations...) needs a human look.
    const extra: string[] = [];
    header.forEach((h, i) => {
      if (modeled.has(i) || !/^\(?-?\$/.test((r[i] ?? "").trim())) return;
      const c = readCents(r[i]);
      if (unreadable(c)) extra.push(`"${h}" "${(r[i] ?? "").trim()}"`);
      else if (c) extra.push(`"${h}" ${usd(c)}`);
    });
    if (extra.length) warnings.push(`Reservation ${id}: amounts in columns that aren't modeled: ${extra.join(", ")}`);
    reservations.push({
      reservation_id: id,
      channel: (r[col.channel] ?? "").trim(),
      guest: (r[col.guest] ?? "").trim(),
      check_in: checkIn,
      check_out: checkOut,
      nights: col.nights >= 0 ? Number(r[col.nights] ?? 0) || 0 : Math.max(0, dayNumber(checkOut) - dayNumber(checkIn)),
      payout: cents(payoutDollars) / 100,
      ...fees,
      booked,
      cancelled:
        (col.nights >= 0 && (r[col.nights] ?? "").trim() !== "" && Number(r[col.nights]) === 0) ||
        (cancellation !== 0 && (col.rent < 0 || rent === 0)),
    });
  }
  if (!reservations.length) throw badRequest("No reservations found in the statement CSV");

  const totals = totalsOf(reservations);
  if (totalsPayout != null && totalsPayout !== cents(totals.payout))
    warnings.push(
      `The statement's TOTALS row (${usd(totalsPayout)}) doesn't equal the sum of its reservations (${usd(cents(totals.payout))})`,
    );
  const ids = new Set<string>();
  for (const r of reservations) {
    if (ids.has(r.reservation_id)) warnings.push(`Reservation ${r.reservation_id} appears more than once`);
    ids.add(r.reservation_id);
  }
  return { reservations, totals, warnings };
}

// ======================= invoice text =======================

export const invoiceLineSchema = z.object({
  item: z.string().trim().min(1).max(300),
  description: z.string().max(2000).default(""),
  quantity: z.number().default(1),
  unit_price: z.number().optional(),
  amount: z.number(),
});
export type InvoiceLine = z.infer<typeof invoiceLineSchema>;

export const invoiceSchema = z.object({
  number: z.string().max(100).default(""),
  issued: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .default(null),
  paid: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .default(null),
  total: z.number().nullable().default(null),
  lines: z.array(invoiceLineSchema).min(1).max(200),
});
export type Invoice = z.infer<typeof invoiceSchema> & { warnings?: string[] };

/** "November 6, 2026" in an invoice's text → 2026-11-06; null when there's none or it isn't on the calendar. */
const longDate = (raw: string | undefined) => readDate(raw?.match(/[A-Za-z]+\.?\s+\d{1,2},\s*\d{4}/)?.[0]);

/**
 * Parses the text of an invoice laid out as "Item  Qty  $Price  $Total" rows, each optionally followed by detail lines.
 * Pass the text of all pages joined: items can span a page break.
 */
export function parseInvoiceText(text: string): Invoice {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const warnings: string[] = [];
  const itemRe = /^(.+?) (\d+(?:\.\d+)?) \$([\d,]+\.\d{2}) \$([\d,]+\.\d{2})$/;
  const items: { item: string; quantity: number; unit: number; total: number; details: string[] }[] = [];
  let current: (typeof items)[number] | null = null;

  for (const line of lines) {
    if (/^Subtotal\b/i.test(line)) break;
    // Browser print header/footer ("11/15/26, 8:58 AM Invoice #2061 - ...") and "<Name>: $total" page banners.
    if (/^\d{1,2}\/\d{1,2}\/\d{2,4},/.test(line) || /^[^$]{1,80}:\s*\$[\d,]+\.\d{2}$/.test(line)) continue;
    if (/^ITEM\b.*\bTOTAL$/i.test(line)) continue;
    const m = line.match(itemRe);
    if (m) {
      current = {
        item: m[1]!,
        quantity: Number(m[2]),
        unit: readCents(m[3])! / 100,
        total: readCents(m[4])! / 100,
        details: [],
      };
      items.push(current);
    } else if (current) current.details.push(line);
  }
  if (!items.length)
    throw badRequest(
      "Couldn't find any invoice line items (expected rows like 'Cleaning 1 $165.00 $165.00'). If this is the PDF from the manager portal's Download PDF button, open the invoice in your browser instead, print it to PDF (Save as PDF) and upload that",
    );

  const parsedLines: InvoiceLine[] = items.map((i) => {
    if (Math.abs(i.quantity * i.unit - i.total) > 0.005)
      warnings.push(`"${i.item}": ${i.quantity} × ${usd(cents(i.unit))} isn't ${usd(cents(i.total))}`);
    // A trailing "... $168.51" on a detail line is the manager restating the line total; drop that summary line.
    const details = i.details.filter((d) => {
      const t = d.match(/\$([\d,]+\.\d{2})$/);
      return !(t && readCents(t[1]) === cents(i.total));
    });
    return {
      item: i.item,
      description: details.join("; ").slice(0, 2000),
      quantity: i.quantity,
      unit_price: i.unit,
      amount: i.total,
    };
  });

  const joined = lines.join("\n");
  const totalM = joined.match(/(?<![A-Za-z])Total:\s*\$([\d,]+\.\d{2})/);
  const total = totalM ? readCents(totalM[1])! / 100 : null;
  const sum = parsedLines.reduce((s, l) => s + cents(l.amount), 0);
  if (total == null) warnings.push("No invoice Total found; line items could not be verified");
  else if (cents(total) !== sum)
    warnings.push(`Line items add up to ${usd(sum)} but the invoice total is ${usd(cents(total))}`);

  return {
    number: joined.match(/\bInvoice\s+#?\s*(\d+)/i)?.[1] ?? "",
    issued: longDate(joined.match(/Issued\s+([A-Za-z]+\.?\s+\d{1,2},\s*\d{4})/)?.[1]),
    // Capital-P "Payment received" is the settled payment; "Pending payment received" is the earlier authorization.
    paid: longDate(joined.match(/Payment received\s+([A-Za-z]+\.?\s+\d{1,2},\s*\d{4})/)?.[1]),
    total,
    lines: parsedLines,
    warnings,
  };
}
