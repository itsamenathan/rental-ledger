import { apiUrl, PORTFOLIO_LOST_EVENT } from "./portfolio.ts";
import type { Category as ServerCategory } from "../server/services/categories.ts";
import type { Property as ServerProperty } from "../server/services/properties.ts";
import type { Transaction as ServerTransaction, TxLink as ServerTxLink } from "../server/services/ledger.ts";
import type { Attachment as ServerAttachment } from "../server/services/attachments.ts";
import type { FileLibrary as ServerFileLibrary, LibraryFile as ServerLibraryFile } from "../server/services/files.ts";
import type { RecurringAlert as ServerRecurringAlert, Series, Suggestion } from "../server/services/recurring.ts";

export type Allocation = "direct" | "indirect" | null;

export type Role = "admin" | "member" | "viewer";

export interface User {
  id: number;
  email: string;
  name: string;
  /** the role in this page's portfolio */
  role: Role;
  /** Runs the server: backups and restores (they hold every portfolio) */
  instance_admin?: boolean;
}

/** A person's own preferences (GET auth/me, PATCH auth/settings); see server/services/user-settings.ts. */
export interface UserSettings {
  /** First day of the calendar week: 0 = Sunday, 1 = Monday, 6 = Saturday */
  week_start: 0 | 1 | 6;
  striped_rows: boolean;
}

export const DEFAULT_SETTINGS: UserSettings = { week_start: 0, striped_rows: true };

/** A portfolio (several properties together) a login belongs to. */
export interface PortfolioRef {
  id: number;
  slug: string;
  name: string;
  archived: boolean;
  role: Role;
  /** active properties in it (auth/me) */
  property_count?: number;
}

/** GET auth/me */
export interface Me {
  user: User | null;
  can_write: boolean;
  settings?: UserSettings | null;
  /** this page's portfolio; `viewing` = the server's administrator looking in read-only */
  portfolio?: { slug: string; name: string; role: Role; viewing: boolean } | null;
  portfolio_error?: string | null;
  portfolios?: PortfolioRef[];
}

export type Category = ServerCategory;

/** A vendor/subcategory name that never needs a receipt. */
export interface ReceiptExclusion {
  id: number;
  name: string;
  note: string;
  matches: number;
}

export type Property = ServerProperty;

export type Transaction = ServerTransaction & {
  /** Entries linked with this one, both ways (lists and the single-entry read) */
  links?: TxLink[];
  /** Only in lists: an expense that should have a receipt and doesn't. */
  needs_receipt?: boolean;
};

export type TxLink = ServerTxLink;

export type Attachment = ServerAttachment;

/** How many entries each quick filter would show under the other filters (`counts=true` on the list). */
export interface TxCounts {
  all: number;
  income: number;
  expense: number;
  needs_review: number;
  needs_receipt: number;
}
export interface TxList {
  items: Transaction[];
  total: number;
  totals: { net: number; income: number; expense: number };
  /** only when asked for with counts=true */
  counts?: TxCounts;
  limit: number;
  offset: number;
}

export interface Overview {
  properties: Property[];
  categories: Category[];
  years: number[];
  /** default receipt threshold in dollars */
  receipt_min: number;
}

export class ApiError extends Error {
  status: number;
  /** The error body's `details` (e.g. the current entry on a 409 conflict). */
  details?: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export async function api<T = unknown>(
  path: string,
  init: RequestInit & { json?: unknown; portfolio?: string | null } = {},
): Promise<T> {
  const { json, portfolio, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (json !== undefined) headers.set("content-type", "application/json");
  const res = await fetch(portfolio === undefined ? apiUrl(path) : apiUrl(path, portfolio), {
    credentials: "same-origin",
    ...rest,
    headers,
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  });
  const text = await res.text();
  const data = text ? safeJson(text) : null;
  if (!res.ok) {
    const body = data as { error?: string; details?: unknown } | null;
    // A server fault names its trace (the `traceresponse` header's trace id, shortened) to look up in the traces.
    const ref = res.status >= 500 ? res.headers.get("traceresponse")?.split("-")[1]?.slice(0, 8) : undefined;
    const msg = (body?.error ?? `${res.status} ${res.statusText}`) + (ref ? ` (ref ${ref})` : "");
    if (res.status === 401 && !path.includes("/auth/")) window.dispatchEvent(new Event("auth:expired"));
    // Removed from this portfolio (or it was archived) while the page was open.
    if (res.status === 403 && (body?.details as { code?: string } | undefined)?.code === "no_access")
      window.dispatchEvent(new Event(PORTFOLIO_LOST_EVENT));
    throw new ApiError(res.status, msg, body?.details);
  }
  return data as T;
}

function safeJson(t: string) {
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
}

export const qs = (params: Record<string, string | number | boolean | null | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
};

export type LibraryFile = ServerLibraryFile;

export type FileLibrary = Omit<ServerFileLibrary, "missing"> & { missing: Transaction[] };

// ---------------- reports ----------------

export interface Totals {
  income: number;
  expense: number;
  net: number;
  direct: number;
  indirect: number;
  unallocated: number;
  count: number;
}

export type ChecklistState = "paid" | "missing" | "upcoming" | "skipped";

export type RecurringAlert = ServerRecurringAlert;

export interface ChecklistItem {
  series_id: number;
  label: string;
  category_id: number;
  category: string;
  vendor: string;
  subcategory: string;
  kind: "income" | "expense";
  cadence_label: string;
  typical_amount: number;
  fixed_amount: boolean;
  allocation: Allocation;
  property_id: number;
  expected_date: string;
  state: ChecklistState;
  amount: number | null;
  ids: number[];
  /** entries of the month in no bill that may be this payment (while it's unpaid) */
  candidates: { id: number; date: string; amount: number; vendor: string }[];
}

export interface MonthDetail {
  month: string;
  totals: Totals;
  compare: {
    previous_month: Totals & { month: string };
    same_month_last_year: Totals & { month: string };
    avg_12: { income: number; expense: number; net: number };
  };
  occupancy: { nights_booked: number; owner_nights: number; check_ins: number } | null;
  by_category: {
    category_id: number;
    category: string;
    kind: "income" | "expense";
    amount: number;
    count: number;
    last_year: number;
    avg_12: number;
  }[];
  recurring: { month: string; items: ChecklistItem[]; alerts: RecurringAlert[] };
}

export interface CategoryMonths {
  year: number;
  rows: {
    category_id: number;
    category: string;
    kind: "income" | "expense";
    subcategory: string;
    months: number[];
    counts: number[];
    total: number;
    prev_total: number;
  }[];
}

/** What a recurring bill looks like, worked out from its entries. */
export type RecurringCore = Omit<Series, "id" | "name" | "tracked" | "status" | "missing_months" | "history">;

/** A stored recurring bill: its entries carry `recurring_id` = `id`. */
export type RecurringSeries = Series;

/** A bill without its month-by-month history, as the To do list sends it (`GET /todo/list`). */
export type SeriesInfo = Omit<RecurringSeries, "history">;

/** Entries that look like a bill nobody has confirmed. Pass any of `transaction_ids` to `trackRecurring`. */
export type RecurringSuggestion = Suggestion;

export interface Recurring {
  today: string;
  series: RecurringSeries[];
  suggestions: RecurringSuggestion[];
  alerts: RecurringAlert[];
  dismissals: { id: number; series_id: number; month: string; note: string; created_at: string }[];
}

/** /add link that pre-fills a missing recurring payment. */
export function addLinkFor(
  s: {
    category_id: number;
    vendor: string;
    subcategory: string;
    kind: "income" | "expense";
    typical_amount: number;
    /** the bill (a series' `id`, a checklist item's `series_id`): the new entry is a payment of it */
    id?: number;
    series_id?: number;
  },
  date: string,
  back?: string,
) {
  return `/add${qs({
    recurring_id: s.series_id ?? s.id,
    kind: s.kind,
    category_id: s.category_id,
    vendor: s.vendor,
    subcategory: s.subcategory,
    amount: Math.abs(s.typical_amount).toFixed(2),
    date,
    back,
  })}`;
}

/** "Nothing was due" for one month of a bill. */
export const dismissRecurring = (series_id: number, month: string, note = "") =>
  api<{ id: number }>("recurring/dismissals", { method: "POST", json: { series_id, month, note } });

/** Confirm entries as a recurring bill, or with `tracked: false` as not one. */
export const trackRecurring = (
  transaction_id: number,
  opts: { cadence?: number; name?: string; tracked?: boolean } = {},
) => api<{ id: number; entries: number }>("recurring/series", { method: "POST", json: { transaction_id, ...opts } });

export const updateRecurring = (id: number, patch: { name?: string; cadence?: number; tracked?: boolean }) =>
  api<{ id: number }>(`recurring/series/${id}`, { method: "PATCH", json: patch });

/** Unlink a bill's entries and remove it (the entries stay). */
export const deleteRecurring = (id: number) => api<{ ok: true }>(`recurring/series/${id}`, { method: "DELETE" });
