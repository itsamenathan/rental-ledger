/**
 * Matching a manager month against the ledger, with no database: the parsed paperwork and the candidate entries go
 * in (manager-statement.ts loads them), and the stays, invoice lines and checks come out. Each check is a `Finding`:
 * a kind, a stable `id` and the facts it is about. Its wording is manager-wording.ts, and whether someone marked it
 * as explained is decided by its id (manager-statement.ts), so a check can be reworded without losing those marks.
 */
import { cents } from "../context.ts";
import type { Category } from "./categories.ts";
import { findInvoiceRepeats, type RepeatInvoice } from "./invoice-repeats.ts";
import type { possibleDuplicateRows } from "./ledger.ts";
import {
  addDays,
  dayNumber,
  isAirbnb,
  lastDayOfMonth,
  type Invoice,
  type InvoiceLine,
  type ParsedStatement,
  type Reservation,
} from "./manager-parse.ts";

/** A candidate entry: an income or expense row of the property (never a fee import's row). */
export interface LedgerRow {
  id: number;
  date: string;
  amountCents: number;
  categoryId: number;
  subcategory: string;
  description: string;
  reference: string;
}

type PossibleDuplicates = ReturnType<typeof possibleDuplicateRows>;

export interface IncomeRowView extends Reservation {
  /** matched: the payout is in the ledger (one deposit, or a VRBO deposit + balance). differs: a deposit around the
   * stay is close but not equal. missing: nothing found (Airbnb). batched: a VRBO / direct-booking payout not tied to
   * a deposit; those are paid through Stripe, which can combine several bookings into one transfer. */
  status: "matched" | "differs" | "missing" | "batched";
  transaction_id?: number;
  transaction_date?: string;
  transactions?: { id: number; date: string; amount: number }[];
  /** Missing only: entries of the property that look like the one that would be added (same amount, within 3 days),
   * leaving out the deposits and invoice lines any saved statement or invoice already claims. */
  possible_duplicates?: PossibleDuplicates;
  /** Ledger amount minus statement payout, for "differs". */
  difference?: number;
  /** The reservation id is already noted on the ledger row(s). */
  tagged?: boolean;
  suggested_date?: string;
}

export interface LineView extends InvoiceLine {
  /** Stable id for create_lines / overrides: "<invoice number or document>#<line>". */
  key: string;
  index: number;
  invoice: string;
  document_id: number | null;
  category: string | null;
  category_id: number | null;
  status: "exists" | "missing" | "uncategorized";
  transaction_id?: number;
  /** Category of the existing row when it differs from the suggestion. */
  ledger_category?: string;
  /** Date the new row will get. */
  date: string;
  /** Not in the ledger yet: entries that look like the one that would be added (see `IncomeRowView`). */
  possible_duplicates?: PossibleDuplicates;
}

export interface InvoiceInput extends Invoice {
  documentId: number | null;
}

type Level = "ok" | "warn" | "info";
/** A fee both papers show: the invoice bills it, the statement collected or charged it. */
export type ComparedFee = "management_fee" | "cleaning_fee" | "insurance_waiver" | "commission";

/**
 * One check of the month. `id` names what the check is about, with the amounts in it where a changed amount should
 * ask again (a payout that differs by another amount is a new question); it never contains wording.
 */
export type Finding = { id: string; level: Level } & (
  | { kind: "payouts"; matched: number; total: number; missing: number }
  | { kind: "payout_differs"; stay: IncomeRowView }
  | { kind: "batched"; stays: IncomeRowView[] }
  | { kind: "unlisted"; month: string; deposits: { amount: number }[] }
  | { kind: "lines"; total: number; missing: number; missingCents: number; invoiceCents: number }
  | { kind: "invoice_total"; invoice: string | null; cents: number }
  | {
      kind: "manager_total";
      subcategory: string;
      month: string;
      pending: boolean;
      cents: number;
      invoiceCents: number;
      invoices: number;
      /** Every invoice's lines add up to its own total: a match is then one check, not this and `invoice_total`. */
      linesAddUp: boolean;
    }
  | { kind: "repeat"; text: string; phrase: string }
  | { kind: "invoice_paid"; invoice: string; paid: string; dated: string }
  | { kind: "fee"; fee: ComparedFee; invoiceCents: number; statementCents: number; stays: number }
  | { kind: "lodging_tax"; cents: number }
  | { kind: "file"; text: string }
  | { kind: "no_statement" | "no_invoice"; month: string }
);

/** The coverage checks (payouts, invoice lines): the page's headline already says them, and they can't be explained. */
export const isCoverage = (f: Pick<Finding, "kind">) => f.kind === "payouts" || f.kind === "lines";

export const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/\(.*?\)/g, "")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * Item → category when history has nothing to say. Matches on well-known words only; each rule tries the default
 * categories' names (server/seed.ts) first, then older names a portfolio may still use.
 */
const CATEGORY_RULES: [RegExp, string[]][] = [
  [/manage/, ["Management fees", "Management Fee"]],
  [/clean|hot ?tub|laundry|linen/, ["Cleaning and maintenance", "Cleaning"]],
  [/minut|noise|software|subscription|monitor/, ["Services", "Miscellaneous"]],
  [/propane|supplies|restock|consumable|toiletr/, ["Supplies"]],
  [/plumb|electric/, ["Plumbing and electrical", "Repairs", "Maintenance"]],
  [/repair|maint|handyman|dump|install|plow/, ["Repairs", "Maintenance"]],
  [/furnish|mattress|appliance/, ["Furnishings", "Supplies"]],
  [/commission|insurance waiver/, ["VRBO Fees", "Commissions"]],
];

export function suggestCategory(
  item: string,
  history: { description: string; category: string }[],
  byName: Map<string, Category>,
): Category | null {
  const n = norm(item);
  // An earlier row described exactly like this item wins outright.
  const exact = history.find((h) => norm(h.description) === n);
  if (exact && byName.get(exact.category.toLowerCase())) return byName.get(exact.category.toLowerCase())!;
  // Then history: a past row of this manager whose description is (part of) this item, or the reverse.
  const votes = new Map<string, number>();
  for (const h of history) {
    const d = norm(h.description);
    if (d.length >= 4 && n.length >= 4 && (n.includes(d) || d.includes(n)))
      votes.set(h.category, (votes.get(h.category) ?? 0) + 1);
  }
  const best = [...votes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (best && byName.get(best.toLowerCase())) return byName.get(best.toLowerCase())!;
  for (const [re, names] of CATEGORY_RULES) {
    if (!re.test(n)) continue;
    for (const name of names) if (byName.get(name.toLowerCase())) return byName.get(name.toLowerCase())!;
  }
  return null;
}

/** What `applyMonth` writes as the reference / description of an entry it creates from an invoice line. */
export const createdReference = (invoiceNumber: string | undefined) =>
  invoiceNumber ? `Invoice ${invoiceNumber}` : "";
export const createdDescription = (l: { description?: string; item: string }) => l.description || l.item;

// ---------- payout matching across every known statement ----------

export interface Claims {
  matched: Map<string, LedgerRow[]>;
  /** Reservations whose tagged rows don't add up to the payout. */
  taggedDiffers: Map<string, LedgerRow[]>;
  used: Set<number>;
  pool: LedgerRow[];
}

const otherTag = (p: LedgerRow) => /Reservation \S+/.test(p.description);
// VRBO pays roughly 30% around booking and the rest before check-in, so look back to the booking date.
// Without a booking date, look back a year: a ~30% part plus an exact balance is a strong enough signal.
const earliest = (r: Reservation) =>
  r.booked && r.booked < r.check_in ? addDays(r.booked, -30) : addDays(r.check_in, -365);
const nearStay = (p: LedgerRow, r: Reservation) =>
  p.date >= addDays(r.check_in, -3) && p.date <= addDays(r.check_out, 10);
const byCloseness = (r: Reservation) => {
  const target = dayNumber(addDays(r.check_in, 2));
  return (a: LedgerRow, b: LedgerRow) => Math.abs(dayNumber(a.date) - target) - Math.abs(dayNumber(b.date) - target);
};

/** The dates a deposit for any of these stays can fall on (the income rows `claimDeposits` needs), or null for none. */
export function depositWindow(reservations: Reservation[]): { from: string; to: string } | null {
  if (!reservations.length) return null;
  const first = reservations[0]!;
  return {
    from: reservations.reduce((m, r) => (earliest(r) < m ? earliest(r) : m), addDays(first.check_in, -3)),
    to: addDays(
      reservations.reduce((m, r) => (r.check_out > m ? r.check_out : m), first.check_out),
      10,
    ),
  };
}

/**
 * Exact matches (tagged rows, one exact deposit, a ~30% deposit + balance) for every reservation on every known
 * statement, in check-in order, so a deposit is claimed by the stay it really belongs to whichever month is viewed.
 * `pool` is the property's income rows in `depositWindow`.
 */
export function claimDeposits(reservations: Reservation[], pool: LedgerRow[]): Claims {
  const rs = [...reservations].sort((a, b) => a.check_in.localeCompare(b.check_in));
  const used = new Set<number>();
  const matched = new Map<string, LedgerRow[]>();
  const taggedDiffers = new Map<string, LedgerRow[]>();
  const take = (r: Reservation, rows: LedgerRow[]) => {
    for (const p of rows) used.add(p.id);
    matched.set(r.reservation_id, rows);
  };
  const free = (p: LedgerRow, r: Reservation) =>
    !used.has(p.id) && (p.description.includes(r.reservation_id) || !otherTag(p));
  const open = (r: Reservation) => !matched.has(r.reservation_id) && !taggedDiffers.has(r.reservation_id);

  // Pass 1: rows already tagged with this reservation. A tag isn't proof the amount is right, so they must add up.
  for (const r of rs) {
    const tagged = pool.filter((p) => !used.has(p.id) && p.description.includes(r.reservation_id));
    if (!tagged.length) continue;
    if (tagged.reduce((sum, p) => sum + p.amountCents, 0) === cents(r.payout)) take(r, tagged);
    else {
      for (const p of tagged) used.add(p.id);
      taggedDiffers.set(r.reservation_id, tagged);
    }
  }
  // Pass 2: one deposit of exactly the payout, around the stay.
  for (const r of rs) {
    if (!open(r)) continue;
    const hit = pool
      .filter((p) => free(p, r) && p.amountCents === cents(r.payout) && nearStay(p, r))
      .sort(byCloseness(r))[0];
    if (hit) take(r, [hit]);
  }
  // Pass 3 (VRBO-style): a ~30% deposit after booking plus the balance before the stay, adding up exactly.
  for (const r of rs) {
    if (!open(r)) continue;
    const target = cents(r.payout);
    const window = pool.filter((p) => free(p, r) && p.date >= earliest(r) && p.date <= addDays(r.check_out, 10));
    let best: [LedgerRow, LedgerRow] | null = null;
    const gap = (b: LedgerRow) => Math.abs(dayNumber(b.date) - dayNumber(r.check_in));
    for (const a of window) {
      if (a.amountCents < target * 0.28 || a.amountCents > target * 0.32) continue;
      const b = window.find((x) => x !== a && x.date >= a.date && x.amountCents === target - a.amountCents);
      if (b && (!best || gap(b) < gap(best[1]))) best = [a, b];
    }
    if (best) take(r, best);
  }
  return { matched, taggedDiffers, used, pool };
}

// ---------- one month ----------

export interface MonthInput {
  month: string;
  statement: ParsedStatement | null;
  /** In (issued) order. */
  invoices: InvoiceInput[];
  claims: Claims;
  /** The property's income rows dated in the month. */
  monthIncome: LedgerRow[];
  /** The property's expense rows dated in the month. */
  monthExpenses: LedgerRow[];
  /** Earlier expense rows (of the manager's subcategory, when there is one), for suggesting categories. */
  history: { description: string; category: string }[];
  categories: Category[];
  /** The manager's subcategory on their charges ("" when none is known). */
  subcategory: string;
  /** Every saved invoice of the property, for "billed again". */
  savedInvoices: RepeatInvoice[];
  /** "Repeat charge" phrases. */
  dismissed: Set<string>;
  /** Warnings from reading the paperwork, in order: shown as they are. */
  fileWarnings: string[];
  /** The month's saved documents are being reviewed (not paperwork passed in): say what isn't saved yet. */
  saved: boolean;
}

export interface MonthMatch {
  income: IncomeRowView[];
  unlisted: { id: number; date: string; amount: number }[];
  lines: LineView[];
  findings: Finding[];
  /** Entries spoken for (deposits matched to a stay, rows matched to an invoice line): never a possible duplicate. */
  claimed: Set<number>;
  /** "Repeat charge" phrases that hid a repeat this month. */
  suppressed: string[];
}

const sumCents = (xs: { amount: number }[]) => xs.reduce((s, x) => s + cents(x.amount), 0);

export function matchMonth(input: MonthInput): MonthMatch {
  const { month, statement, invoices, claims, subcategory } = input;
  const findings: Finding[] = [];
  /** Warnings, listed after every other check. */
  const warnings: Finding[] = input.fileWarnings.map((text) => ({
    kind: "file",
    level: "warn",
    id: `file:${text}`,
    text,
  }));
  const claimed = new Set<number>(claims.used);

  // ---------- income ----------
  const income: IncomeRowView[] = [];
  let unlisted: MonthMatch["unlisted"] = [];
  if (statement) {
    const rs = [...statement.reservations].sort((a, b) => a.check_in.localeCompare(b.check_in));
    // Pass 4, for this month only: one deposit around the stay that's close but not equal (an adjustment, refund or
    // resolution), from what no statement claimed exactly.
    const used = new Set(claims.used);
    const differs = new Map<string, LedgerRow[]>(
      rs
        .filter((r) => claims.taggedDiffers.has(r.reservation_id))
        .map((r) => [r.reservation_id, claims.taggedDiffers.get(r.reservation_id)!]),
    );
    for (const r of rs) {
      if (claims.matched.has(r.reservation_id) || differs.has(r.reservation_id)) continue;
      const target = cents(r.payout);
      const hit = claims.pool
        .filter(
          (p) => !used.has(p.id) && !otherTag(p) && nearStay(p, r) && Math.abs(p.amountCents - target) <= target * 0.25,
        )
        .sort(byCloseness(r))[0]; // the deposit right after check-in, as Airbnb pays
      if (hit) {
        used.add(hit.id);
        differs.set(r.reservation_id, [hit]);
      }
    }
    for (const rows of [...claims.matched.values(), ...differs.values()]) for (const h of rows) claimed.add(h.id);
    // A deposit already noted as another reservation's belongs to that stay.
    for (const p of claims.pool) if (otherTag(p)) claimed.add(p.id);
    const view = (rows: LedgerRow[]) => rows.map((h) => ({ id: h.id, date: h.date, amount: h.amountCents / 100 }));
    for (const r of rs) {
      const hits = claims.matched.get(r.reservation_id);
      const close = differs.get(r.reservation_id);
      if (hits)
        income.push({
          ...r,
          status: "matched",
          transaction_id: hits[0]!.id,
          transaction_date: hits[0]!.date,
          transactions: view(hits),
          tagged: hits.every((h) => h.description.includes(r.reservation_id)),
        });
      else if (close)
        income.push({
          ...r,
          status: "differs",
          transaction_id: close[0]!.id,
          transaction_date: close[0]!.date,
          transactions: view(close),
          difference: (close.reduce((sum, h) => sum + h.amountCents, 0) - cents(r.payout)) / 100,
          tagged: close.every((h) => h.description.includes(r.reservation_id)),
        });
      else if (isAirbnb(r)) income.push({ ...r, status: "missing", suggested_date: addDays(r.check_in, 2) });
      // Never offered for creation: the Stripe transfer that paid it is probably recorded already, mixed with others.
      else income.push({ ...r, status: "batched" });
    }
    // Deposits in this month that no statement explains (tagged ones belong to their reservation's statement).
    unlisted = input.monthIncome
      .filter((p) => !used.has(p.id) && !otherTag(p))
      .map((p) => ({ id: p.id, date: p.date, amount: p.amountCents / 100 }));

    const missing = income.filter((i) => i.status === "missing").length;
    findings.push({
      kind: "payouts",
      id: "payouts",
      level: missing ? "warn" : "ok",
      matched: income.filter((i) => i.status === "matched").length,
      total: income.length,
      missing,
    });
    // One warning per stay, so each can be marked as explained on its own.
    for (const stay of income.filter((x) => x.status === "differs"))
      warnings.push({
        kind: "payout_differs",
        level: "warn",
        // the amounts and the deposit's date: a changed payout or deposit asks again
        id: `payout_differs:${stay.reservation_id}:${cents(stay.payout)}:${cents(stay.difference!)}:${stay.transaction_date}`,
        stay,
      });
    const batched = income.filter((i) => i.status === "batched");
    if (batched.length) findings.push({ kind: "batched", id: "batched", level: "info", stays: batched });
    if (unlisted.length) findings.push({ kind: "unlisted", id: "unlisted", level: "info", month, deposits: unlisted });
  }

  // ---------- invoices ----------
  const lines: LineView[] = [];
  let suppressed: string[] = [];
  const date = lastDayOfMonth(month);
  const invoiceCents = invoices.reduce((sum, inv) => sum + sumCents(inv.lines), 0);
  if (invoices.length) {
    const categoryByName = new Map(input.categories.map((c) => [c.name.toLowerCase(), c]));
    const flat = invoices.flatMap((inv) => inv.lines.map((l, i) => ({ l, i, inv })));
    const pool = input.monthExpenses;
    const used = new Set<number>();
    const suggested = flat.map((f) => suggestCategory(f.l.item, input.history, categoryByName));
    const matchOf = new Map<number, LedgerRow>();
    // Own passes: an entry this page created from the line (`apply` writes the invoice number as its reference and the
    // line's text as its description), whatever category it was given afterwards. ownExact (reference and text) runs
    // for every line first, so two equal-amount lines on one invoice each get their own entry back; ownReference
    // (reference alone) then catches an entry whose description was edited since.
    // Strict pass: same amount and category. Loose pass: same amount on this manager's rows (category may differ);
    // without a manager subcategory there is nothing to tell their rows from any other purchase, so skip it.
    for (const pass of ["ownExact", "ownReference", "strict", ...(subcategory ? ["loose"] : [])] as const) {
      flat.forEach((f, n) => {
        if (matchOf.has(n)) return;
        const own = createdReference(f.inv.number);
        if (pass === "ownReference" && !own) return;
        const hit = pool.find(
          (p) =>
            !used.has(p.id) &&
            p.amountCents === -cents(f.l.amount) &&
            (pass === "ownExact"
              ? p.reference === own && p.description === createdDescription(f.l)
              : pass === "ownReference"
                ? p.reference === own
                : pass === "strict"
                  ? suggested[n] != null && p.categoryId === suggested[n]!.id
                  : p.subcategory === subcategory),
        );
        if (hit) {
          used.add(hit.id);
          matchOf.set(n, hit);
        }
      });
    }
    for (const id of used) claimed.add(id);
    const catById = new Map(input.categories.map((c) => [c.id, c]));
    flat.forEach((f, n) => {
      const hit = matchOf.get(n);
      const cat = suggested[n];
      const ledgerCat = hit ? catById.get(hit.categoryId)?.name : undefined;
      lines.push({
        ...f.l,
        key: `${f.inv.number || f.inv.documentId || "invoice"}#${f.i}`,
        index: n,
        invoice: f.inv.number,
        document_id: f.inv.documentId,
        category: cat?.name ?? null,
        category_id: cat?.id ?? null,
        status: hit ? "exists" : cat ? "missing" : "uncategorized",
        transaction_id: hit?.id,
        ledger_category: hit && ledgerCat && ledgerCat !== cat?.name ? ledgerCat : undefined,
        date,
      });
    });

    const todo = lines.filter((l) => l.status !== "exists");
    findings.push({
      kind: "lines",
      id: "lines",
      level: todo.length ? "warn" : "ok",
      total: lines.length,
      missing: todo.length,
      missingCents: sumCents(todo),
      invoiceCents,
    });
    const addsUp = (inv: InvoiceInput) => inv.total != null && cents(inv.total) === sumCents(inv.lines);
    // a mismatch is already a parse warning
    const linesAddUp = invoices.length > 0 && invoices.every(addsUp);
    // What the manager's transactions would total once the lines still to add are in (none without a manager name).
    const managerTotal = subcategory
      ? -pool.filter((p) => p.subcategory === subcategory).reduce((s, p) => s + p.amountCents, 0) + sumCents(todo)
      : null;
    // The invoice adding up and the manager's transactions matching it are one fact when both hold: one check says it.
    if (!(linesAddUp && managerTotal === invoiceCents))
      for (const inv of invoices.filter(addsUp))
        findings.push({
          kind: "invoice_total",
          id: `invoice_total:${inv.number || inv.documentId}`,
          level: "ok",
          invoice: invoices.length > 1 ? inv.number : null,
          cents: sumCents(inv.lines),
        });
    if (subcategory && managerTotal != null)
      findings.push({
        kind: "manager_total",
        // "would total" while lines are still to add: adding them asks again
        id: `manager_total:${managerTotal}:${invoiceCents}:${todo.length > 0 ? "pending" : "done"}`,
        level: managerTotal === invoiceCents ? "ok" : "warn",
        subcategory,
        month,
        pending: todo.length > 0,
        cents: managerTotal,
        invoiceCents,
        invoices: invoices.length,
        linesAddUp,
      });
    // Items billed again: compared with the property's earlier invoices (never later ones).
    const repeats = findInvoiceRepeats({
      month,
      current: invoices.map((inv) => ({ ...inv, month })),
      saved: input.savedInvoices,
      dismissed: input.dismissed,
    });
    for (const w of repeats.warnings)
      findings.push({ kind: "repeat", id: `repeat:${w.id}`, level: "warn", text: w.text, phrase: w.phrase });
    suppressed = repeats.suppressed;
    for (const inv of invoices)
      if (inv.paid)
        findings.push({
          kind: "invoice_paid",
          id: `invoice_paid:${inv.number}`,
          level: "info",
          invoice: inv.number,
          paid: inv.paid,
          dated: date,
        });
  }

  // ---------- statement vs invoice ----------
  if (statement && invoices.length) {
    const allLines = invoices.flatMap((inv) => inv.lines);
    const sumOf = (re: RegExp) => sumCents(allLines.filter((l) => re.test(norm(l.item))));
    const fee = (fee: ComparedFee, inv: number, csv: number, mismatch: Level) =>
      findings.push({
        kind: "fee",
        id: `fee:${fee}:${inv}:${csv}`,
        level: inv === csv ? "ok" : mismatch,
        fee,
        invoiceCents: inv,
        statementCents: csv,
        stays: statement.reservations.length,
      });
    const mgmt = sumOf(/^manage/);
    const mgmtCsv = cents(statement.totals.management_fee);
    if (mgmt && mgmtCsv) fee("management_fee", mgmt, mgmtCsv, "warn");
    // "Cleaning" / "September Cleaning" are the per-stay cleanings; a deep clean is an extra.
    const clean = sumCents(allLines.filter((l) => /\bcleaning\b/.test(norm(l.item)) && !/deep/.test(norm(l.item))));
    const cleanCsv = cents(statement.totals.cleaning_fee);
    if (clean && cleanCsv) fee("cleaning_fee", clean, cleanCsv, "info");
    // VRBO / direct bookings: the manager bills the damage waiver and the VRBO commission back on the invoice.
    for (const [key, re] of [
      ["insurance_waiver", /insurance waiver/],
      ["commission", /commission/],
    ] as const) {
      const inv = sumOf(re);
      const csv = cents(statement.totals[key]);
      if (inv || csv) fee(key, inv, csv, "warn");
    }
  }
  if (statement && statement.totals.taxes)
    findings.push({ kind: "lodging_tax", id: "lodging_tax", level: "info", cents: cents(statement.totals.taxes) });
  if (input.saved && !statement) warnings.push({ kind: "no_statement", id: "no_statement", level: "warn", month });
  if (input.saved && !invoices.length) warnings.push({ kind: "no_invoice", id: "no_invoice", level: "warn", month });

  return { income, unlisted, lines, findings: [...findings, ...warnings], claimed, suppressed };
}
