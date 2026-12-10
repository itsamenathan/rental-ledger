/**
 * What the Month page's Transactions card shows: the filter, search, category, sort and layout. They live in the
 * page's URL (so Back, Add entry and a shared link keep them) and are applied here in the browser to the month's
 * entries. The search and the filters mean the same as the API's `q`, `kind`, `needs_review`, `needs_receipt` and
 * `category`, so "Export CSV" can send them and download what is on screen.
 */
import type { Transaction, TxLink } from "./api.ts";
import { fmtDate, money } from "./format.ts";

export type Tx = Transaction;
export type TxShow = "all" | "income" | "expense" | "review" | "receipt";
export type TxLayout = "list" | "category";

export interface MonthView {
  show: TxShow;
  q: string;
  /** category id */
  cat: number | null;
  /** oldest first (default), newest first, or by signed amount like the API's `amount_desc` / `amount_asc` */
  sort: MonthSort;
  /** null = the saved choice for this device */
  layout: TxLayout | null;
}

export type MonthSort = "asc" | "desc" | "amount_desc" | "amount_asc";
const SORTS: MonthSort[] = ["asc", "desc", "amount_desc", "amount_asc"];
/** The API's name for each order (`asc` is the URL's default, so it's left out there). */
const API_SORT: Record<MonthSort, string> = {
  asc: "date_asc",
  desc: "date_desc",
  amount_desc: "amount_desc",
  amount_asc: "amount_asc",
};

const SHOWS: TxShow[] = ["all", "income", "expense", "review", "receipt"];
export const VIEW_KEYS = ["show", "q", "cat", "sort", "view"] as const;

export function readView(p: URLSearchParams): MonthView {
  const show = p.get("show") as TxShow;
  const view = p.get("view");
  const cat = Number(p.get("cat"));
  return {
    show: SHOWS.includes(show) ? show : "all",
    q: p.get("q") ?? "",
    cat: Number.isInteger(cat) && cat > 0 ? cat : null,
    sort: SORTS.includes(p.get("sort") as MonthSort) ? (p.get("sort") as MonthSort) : "asc",
    layout: view === "list" || view === "category" ? view : null,
  };
}

/** A copy of the params with the given parts of the view changed; defaults are left out of the URL. */
export function withView(p: URLSearchParams, patch: Partial<MonthView>): URLSearchParams {
  const v = { ...readView(p), ...patch };
  const next = new URLSearchParams(p);
  const set = (k: string, val: string | null) => (val ? next.set(k, val) : next.delete(k));
  set("show", v.show === "all" ? null : v.show);
  set("q", v.q.trim() ? v.q : null);
  set("cat", v.cat ? String(v.cat) : null);
  set("sort", v.sort === "asc" ? null : v.sort);
  set("view", v.layout);
  return next;
}

/** The view parts of the params as a query string ("?show=expense"), for links to other months. */
export function viewSearch(p: URLSearchParams): string {
  const keep = new URLSearchParams();
  for (const k of VIEW_KEYS) if (p.has(k)) keep.set(k, p.get(k)!);
  const s = keep.toString();
  return s ? `?${s}` : "";
}

/** Something other than "everything, oldest first" is narrowing the list. */
export const isNarrowed = (v: MonthView) => v.show !== "all" || v.q.trim() !== "" || v.cat != null;

const SHOW_TEST: Record<TxShow, (t: Tx) => boolean> = {
  all: () => true,
  income: (t) => t.kind === "income",
  expense: (t) => t.kind === "expense",
  review: (t) => t.needs_review,
  receipt: (t) => !!t.needs_receipt,
};
export const showCount = (items: Tx[], show: TxShow) => items.filter(SHOW_TEST[show]).length;

/** Same rules as the API search: text in the usual fields, an entry number, or "42.50" / "70" as an amount. */
export function matchesSearch(t: Tx, raw: string): boolean {
  const q = raw.trim();
  if (!q) return true;
  const lower = q.toLowerCase();
  const text = [t.description, t.vendor, t.subcategory, t.reference, t.category];
  if (text.some((f) => f.toLowerCase().includes(lower))) return true;
  if (String(t.id) === q) return true;
  if (/^\$?[\d,]*\.?\d+$/.test(q)) {
    const s = q.replace(/[$,\s]/g, "");
    const want = Math.round(Number(s) * 100);
    const have = Math.round(Math.abs(t.amount) * 100);
    return s.includes(".") ? have === want : have >= want && have <= want + 99;
  }
  return false;
}

export function applyView(items: Tx[], v: MonthView): Tx[] {
  const out = items.filter(
    (t) => SHOW_TEST[v.show](t) && (v.cat == null || t.category_id === v.cat) && matchesSearch(t, v.q),
  );
  // the month arrives oldest first; amounts are signed, ties go by entry number, as in the API
  if (v.sort === "desc") return out.reverse();
  if (v.sort === "amount_desc") return out.sort((a, b) => b.amount - a.amount || b.id - a.id);
  if (v.sort === "amount_asc") return out.sort((a, b) => a.amount - b.amount || a.id - b.id);
  return out;
}

/** The API filters for the same view (for the CSV export). */
export function exportFilters(v: MonthView): Record<string, string | undefined> {
  return {
    kind: v.show === "income" || v.show === "expense" ? v.show : undefined,
    needs_review: v.show === "review" ? "true" : undefined,
    needs_receipt: v.show === "receipt" ? "true" : undefined,
    category: v.cat ? String(v.cat) : undefined,
    q: v.q.trim() || undefined,
    sort: API_SORT[v.sort],
  };
}

/**
 * The pieces of an entry's name, without saying the same thing twice ("Airbnb · Airbnb · 4-night stay").
 * `subcategoryApart`: the list shows the subcategory in its own Category column, so the name leaves it out unless it's
 * all the entry has.
 */
export function txParts(
  t: Pick<Tx, "vendor" | "subcategory" | "description" | "category">,
  opts: { subcategoryApart?: boolean } = {},
): { main: string; rest: string[]; hasName: boolean } {
  if (opts.subcategoryApart) {
    const own = txParts({ ...t, subcategory: "" });
    if (own.hasName) return own;
  }
  const seen = new Set<string>();
  const parts = [t.vendor, t.subcategory, t.description].filter((x) => {
    const k = x.trim().toLowerCase();
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { main: parts[0] ?? t.category, rest: parts.slice(1), hasName: parts.length > 0 };
}

/** The fee imports' `source` values (server/services/fee-sources.ts) and the name shown for each. */
export const FEE_SOURCES: Record<string, string> = { stripe: "Stripe", airbnb: "Airbnb" };
const isFee = (x: { source: string }) => x.source in FEE_SOURCES;

/** One line of a payout: the deposit, the fee the provider kept, or that fee added back to income. */
export interface PayoutLine {
  id: number;
  date: string;
  amount: number;
  name: string;
  category: string;
  subcategory: string;
}

/**
 * A Stripe or Airbnb payout seen from any of its three entries (the deposit, its fee, the fee added back), or null
 * when the entry isn't part of one. `self` says which of the three `t` is; `gross` is the amount before fees;
 * `provider` is "Stripe" or "Airbnb".
 */
export function feePayout(
  t: Pick<Tx, "id" | "date" | "amount" | "category" | "subcategory" | "vendor" | "description" | "source" | "links">,
) {
  const links = t.links ?? [];
  const all = [{ ...t, relation: "self" as const }, ...links];
  const fee = all.find((x) => isFee(x) && x.amount < 0);
  const addBack = all.find((x) => isFee(x) && x.amount > 0 && x.source === fee?.source);
  const deposit = all.find((x) => !isFee(x));
  if (!fee || !deposit) return null;
  const line = (x: (typeof all)[number]): PayoutLine => ({
    id: x.id,
    date: x.date,
    amount: x.amount,
    name: txParts(x).main,
    category: x.category,
    subcategory: x.subcategory,
  });
  return {
    provider: FEE_SOURCES[fee.source]!,
    deposit: line(deposit),
    fee: line(fee),
    addBack: addBack ? line(addBack) : null,
    gross: Math.round((deposit.amount - fee.amount) * 100) / 100,
    // A refund came out of the payout, so `gross` is that much less than before fees. Mirrors server/services/payout-fees.ts.
    afterRefund: / \(after a refund\)$/.test(fee.description),
    self: t.id === deposit.id ? ("deposit" as const) : t.id === fee.id ? ("fee" as const) : ("addBack" as const),
  };
}

/** What the amount before fees is called: guests pay Stripe by card; Airbnb's is the host's gross earnings. */
export const grossLabel = (p: { provider: string; afterRefund: boolean }) =>
  p.afterRefund ? "left after a refund" : p.provider === "Stripe" ? "the guest paid" : "earned before fees";

/**
 * The plain-words line under an entry that belongs with others. `nested`: the row sits right under its deposit, so it
 * needn't name it.
 */
export function linkSummary(t: Parameters<typeof feePayout>[0], nested = false): string | null {
  const p = feePayout(t);
  if (p) {
    const payout = `the ${fmtDate(p.deposit.date)} ${p.deposit.name} payout`;
    const kept = `${p.provider} kept ${money(-p.fee.amount)}`;
    if (p.self === "deposit" && p.afterRefund) return `${money(p.gross)} after a refund, before fees; ${kept}`;
    if (p.self === "deposit")
      return p.provider === "Stripe"
        ? `Guest paid ${money(p.gross)} by card; ${kept}`
        : `Earned ${money(p.gross)}; ${kept}`;
    if (p.self === "fee") return nested ? `${p.provider}'s cut of this payout` : `${p.provider}'s cut of ${payout}`;
    return nested
      ? `Brings income up to the ${money(p.gross)} ${grossLabel(p)}`
      : `Brings ${payout} up to the ${money(p.gross)} ${grossLabel(p)}`;
  }
  const links = t.links ?? [];
  const name = (l: TxLink) => `${txParts(l).main} ${money(l.amount)}`;
  const parent = links.find((l) => l.relation === "parent");
  if (parent) return `Goes with ${name(parent)} on ${fmtDate(parent.date)}`;
  const children = links.filter((l) => l.relation === "child");
  return children.length ? `Goes with ${children.map(name).join(" · ")}` : null;
}

/**
 * Entries that belong with another entry on the same list move to just under it (expense first, then income), so a
 * deposit shows with its Stripe or Airbnb fee and add-back. `nested` marks the moved rows; the last one under a parent is "last".
 */
export function nestLinked<T extends Pick<Tx, "id" | "amount" | "linked_to">>(rows: T[]) {
  const ids = new Set(rows.map((r) => r.id));
  const kids = new Map<number, T[]>();
  for (const r of rows)
    if (r.linked_to != null && ids.has(r.linked_to)) kids.set(r.linked_to, [...(kids.get(r.linked_to) ?? []), r]);
  const nested = new Map<number, "mid" | "last">();
  if (!kids.size) return { rows, nested };
  const out: T[] = [];
  for (const r of rows) {
    if (r.linked_to != null && ids.has(r.linked_to)) continue;
    out.push(r);
    const under = (kids.get(r.id) ?? []).sort((a, b) => a.amount - b.amount || a.id - b.id);
    under.forEach((k, i) => {
      out.push(k);
      nested.set(k.id, i === under.length - 1 ? "last" : "mid");
    });
  }
  return { rows: out, nested };
}
