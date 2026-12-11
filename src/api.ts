import { apiUrl, PORTFOLIO_LOST_EVENT } from "./portfolio.ts";
import type { Category as ServerCategory } from "../server/services/categories.ts";
import type { Property as ServerProperty } from "../server/services/properties.ts";
import type {
  listTransactions,
  Transaction as ServerTransaction,
  TxLink as ServerTxLink,
} from "../server/services/ledger.ts";
import type { Attachment as ServerAttachment } from "../server/services/attachments.ts";
import type { FileLibrary as ServerFileLibrary, LibraryFile as ServerLibraryFile } from "../server/services/files.ts";
import type {
  recurring,
  RecurringAlert as ServerRecurringAlert,
  Series,
  Suggestion,
} from "../server/services/recurring.ts";
import type { User as ServerUser } from "../server/context.ts";
import type { UserSettings as ServerUserSettings } from "../server/services/user-settings.ts";
import type { myPortfolios } from "../server/services/portfolios.ts";
import type { ReceiptExclusion as ServerReceiptExclusion } from "../server/services/receipts.ts";
import type { overview } from "../server/services/overview.ts";
import type { categoryMonths, monthDetail } from "../server/services/reports.ts";

export type Allocation = "direct" | "indirect" | null;

export type Role = ServerUser["role"];

export type User = ServerUser;

/** A person's own preferences (GET auth/me, PATCH auth/settings); see server/services/user-settings.ts. */
export type UserSettings = ServerUserSettings;

export const DEFAULT_SETTINGS: UserSettings = { week_start: 0, striped_rows: true };

/** A portfolio (several properties together) a login belongs to. */
export type PortfolioRef = ReturnType<typeof myPortfolios>[number];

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
export type ReceiptExclusion = ServerReceiptExclusion;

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
export type TxCounts = NonNullable<TxList["counts"]>;
export type TxList = Omit<ReturnType<typeof listTransactions>, "items"> & { items: Transaction[] };

export type Overview = ReturnType<typeof overview>;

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

/**
 * Fired on window after any write through `api()` succeeds (not signing in or out), so what shows saved data elsewhere on screen (the nav's To
 * do badge) can reload without each page remembering to say so.
 */
export const SAVED_EVENT = "api:saved";

export async function api<T = unknown>(
  path: string,
  init: RequestInit & { json?: unknown; portfolio?: string | null } = {},
): Promise<T> {
  const { json, portfolio, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (json !== undefined) headers.set("content-type", "application/json");
  const url = portfolio === undefined ? apiUrl(path) : apiUrl(path, portfolio);
  const res = await fetch(url, {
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
    if (res.status === 401 && !url.startsWith("/api/auth/")) window.dispatchEvent(new Event("auth:expired"));
    // Removed from this portfolio (or it was archived) while the page was open.
    if (res.status === 403 && (body?.details as { code?: string } | undefined)?.code === "no_access")
      window.dispatchEvent(new Event(PORTFOLIO_LOST_EVENT));
    throw new ApiError(res.status, msg, body?.details);
  }
  const method = (rest.method ?? "GET").toUpperCase();
  // signing in or out isn't a save, and after signing out the badge can't be read anyway
  if (method !== "GET" && method !== "HEAD" && !url.startsWith("/api/auth/"))
    window.dispatchEvent(new Event(SAVED_EVENT));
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

export type Totals = MonthDetail["totals"];

export type ChecklistState = ChecklistItem["state"];

export type RecurringAlert = ServerRecurringAlert;

export type ChecklistItem = MonthDetail["recurring"]["items"][number];

export type MonthDetail = ReturnType<typeof monthDetail>;

export type CategoryMonths = ReturnType<typeof categoryMonths>;

/** What a recurring bill looks like, worked out from its entries. */
export type RecurringCore = Omit<Series, "id" | "name" | "tracked" | "status" | "missing_months" | "history">;

/** A stored recurring bill: its entries carry `recurring_id` = `id`. */
export type RecurringSeries = Series;

/** A bill without its month-by-month history, as the To do list sends it (`GET /todo/list`). */
export type SeriesInfo = Omit<RecurringSeries, "history">;

/** Entries that look like a bill nobody has confirmed. Pass any of `transaction_ids` to `trackRecurring`. */
export type RecurringSuggestion = Suggestion;

export type Recurring = ReturnType<typeof recurring>;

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
