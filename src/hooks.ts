import { signOut } from "./sign-out.ts";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  ApiError,
  type Category,
  type Overview,
  type PortfolioRef,
  type Property,
  type Role,
  type User,
  type UserSettings,
} from "./api.ts";
import type { OutboxEntry } from "./outbox.ts";
import { THIS_YEAR } from "./format.ts";
import { scopePath } from "./scope.ts";

// ---------------- session + reference data ----------------

export interface Session {
  user: User;
  canWrite: boolean;
  /** This page's portfolio (`viewing`: the server's administrator looking in, read-only) */
  portfolio: { slug: string; name: string; role: Role; viewing: boolean };
  /** Every portfolio this login belongs to */
  portfolios: PortfolioRef[];
  /** The signed-in person's own preferences (every key has a value) */
  settings: UserSettings;
  /** Save some preferences; rejects (message for a toast) when the server can't be reached or refuses */
  updateSettings: (patch: Partial<UserSettings>) => Promise<void>;
  overview: Overview;
  /** Fetch the overview again; `then` runs in the same render (e.g. a navigation that needs the new list) */
  reloadOverview: (then?: () => void) => Promise<void>;
  category: (id: number) => Category | undefined;
  logout: () => Promise<void>;
}

export const SessionCtx = createContext<Session | null>(null);
export const useSession = () => {
  const s = useContext(SessionCtx);
  if (!s) throw new Error("No session");
  return s;
};

// ---------------- data hook ----------------

export function useApi<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  /** the path `data` was loaded from: until a new path's answer arrives, `data` is still the old one's */
  const [dataPath, setDataPath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** the failed answer's `details.code`, for an error a page handles itself */
  const [errorCode, setErrorCode] = useState<string | null>(null);
  // loading until this path's request is answered, and again during a reload
  const request = useMemo(() => ({ path }), [path]);
  const [answered, setAnswered] = useState<object | null>(null);
  const [reloading, setReloading] = useState(false);
  const seq = useRef(0);
  // `.then` rather than `await`: lint only sees that nothing is set during the effect when it's in a callback
  const load = useCallback((): Promise<void> => {
    if (!path) return Promise.resolve();
    const n = ++seq.current;
    return api<T>(path)
      .then(
        (d) => {
          if (n === seq.current) {
            setData(d);
            setDataPath(path);
            setError(null);
            setErrorCode(null);
          }
        },
        (e: Error) => {
          if (n !== seq.current) return;
          setError(e.message);
          const code = e instanceof ApiError ? (e.details as { code?: unknown } | undefined)?.code : undefined;
          setErrorCode(typeof code === "string" ? code : null);
        },
      )
      .finally(() => {
        if (n === seq.current) {
          setAnswered(request);
          setReloading(false);
        }
      });
  }, [path, request]);
  useEffect(() => {
    void load();
  }, [load]);
  const reload = useCallback(() => {
    if (path) setReloading(true);
    return load();
  }, [path, load]);
  const loading = path !== null && (answered !== request || reloading);
  return { data, dataPath, error, errorCode, loading, reload, setData };
}

// ---------------- toasts ----------------

export type Toast = { id: number; text: string; kind: "ok" | "error"; action?: { label: string; run: () => void } };
export const ToastCtx = createContext<(t: Omit<Toast, "id">) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

/** A question before something that can't be undone; anything that can be undone acts at once and offers Undo. */
export interface ConfirmOptions {
  title?: string;
  message: string;
  /** the button that goes ahead, e.g. "Revoke key" */
  confirm: string;
  /** red button: something is deleted or stops working */
  danger?: boolean;
}
export const ConfirmCtx = createContext<(o: ConfirmOptions) => Promise<boolean>>(async (o) =>
  window.confirm(o.message),
);
/** `if (!(await confirm({ message, confirm: "Remove" }))) return;` shows the app's own dialog, not the browser's. */
export const useConfirm = () => useContext(ConfirmCtx);

// ---------------- persisted UI state ----------------

/** `opened`, when given (e.g. from a link's ?month=), wins over the saved value and becomes the new one. */
export function usePersistentState<T>(key: string, initial: T, opened?: T) {
  const [v, setV] = useState<T>(() => {
    if (opened !== undefined) return opened;
    try {
      const s = localStorage.getItem(key);
      return s ? (JSON.parse(s) as T) : initial;
    } catch {
      return initial;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(v));
    } catch {
      /* storage unavailable */
    }
  }, [key, v]);
  return [v, setV] as const;
}

// ---------------- offline outbox ----------------

export interface OutboxState {
  entries: OutboxEntry[];
  online: boolean;
  syncing: boolean;
  syncNow: () => void;
}
export const OutboxCtx = createContext<OutboxState>({
  entries: [],
  online: true,
  syncing: false,
  syncNow: () => {},
});
export const useOutbox = () => useContext(OutboxCtx);

// ---------------- property scope (from the URL: /<property slug>/… or /all/…) ----------------

export interface PropertyScope {
  /** Sent as property_id and remembered: a property id, or "all" */
  key: string;
  /** In the URL: the property's slug, or "all" */
  segment: string;
  /** The property id, or null in the all-properties view */
  id: number | null;
  property: Property | null;
  /** A single property for things that need one: the current one, else the one used last */
  single: number;
  /** That property's own settings page */
  settingsPath: string;
  /** More than one active property (otherwise the app hides the switcher) */
  many: boolean;
  /** Query parameter for API calls: `property_id=<key>` */
  qs: string;
  /** App path → the same page for this property ("/transactions?x" → "/harbor-view/transactions?x"); /settings stays */
  path: (to: string) => string;
}

export const PropertyCtx = createContext<PropertyScope | null>(null);
export const useProperty = () => {
  const s = useContext(PropertyCtx);
  if (!s) throw new Error("No property scope");
  return s;
};
/** Link helper: `to={scoped("/months/2026-10")}`. */
export const useScopedPath = () => useProperty().path;

/** Link helper for one property's pages whatever scope is showing: `at(tx.property_id, "/months/2026-10")`. */
export function usePropertyPath() {
  const { properties } = useSession().overview;
  return useCallback(
    (propertyId: number, to: string) =>
      scopePath(properties.find((p) => p.id === propertyId)?.slug ?? String(propertyId), to),
    [properties],
  );
}

/** Edits, deletes and receipts saved offline and not yet synced, by entry id (new entries have no row yet). */
export function usePendingByEntry(): Map<number, string> {
  const outbox = useOutbox();
  return new Map(outbox.entries.filter((e) => e.tx_id != null && e.op !== "create").map((e) => [e.tx_id!, e.op]));
}

/**
 * Ticking entries in a list to change several at once. There is no mode to turn on: every row has a checkbox (shown
 * on hover with a mouse; on a phone after a long press or "Select"), and the bulk bar shows while anything is ticked.
 * `active` = ticked something among `shown` (the rows listed), or pressed "Select" on a phone. `ctx` is the `select` part of a RowCtx, left out for
 * people who can't change entries.
 */
export function useTxSelection(canWrite: boolean, shown: number[]) {
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [picking, setPicking] = useState(false);
  // the row last ticked by hand: shift-click ticks everything between it and the next one
  const anchor = useRef<number | null>(null);
  // only ticks on rows still listed count: one that a filter now hides (after Mark reviewed, say) keeps its tick
  // but doesn't hold the bar open
  const active = picking || shown.some((id) => selected.has(id));
  const clear = useCallback(() => {
    setPicking(false);
    setSelected(new Set());
    anchor.current = null;
  }, []);
  /** `range` = the ids drawn between the last ticked row and this one (shift-click), all set the way this one goes */
  const toggle = (id: number, range?: (from: number, to: number) => number[]) => {
    const from = anchor.current;
    anchor.current = id;
    setSelected((s) => {
      const n = new Set(s);
      const on = !n.has(id);
      const ids = range && from != null && from !== id ? range(from, id) : [id];
      for (const x of ids.length ? ids : [id]) {
        if (on) n.add(x);
        else n.delete(x);
      }
      return n;
    });
  };
  // Esc lets go of the selection, unless a dialog is open (it closes first)
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector(".modal-backdrop")) clear();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, clear]);
  return {
    active,
    selected,
    setSelected,
    clear,
    /** a phone's "Select": shows the checkboxes before anything is ticked */
    start: () => setPicking(true),
    ctx: canWrite ? { selected, toggle, active } : undefined,
  };
}
export type TxSelection = ReturnType<typeof useTxSelection>;

/**
 * The year you're working in, shared by Overview, Categories, Occupancy, Transactions and the Manager list, so
 * picking 2025 on one page carries to the next. The tax report keeps its own (it starts at last year on purpose).
 * `opened` (a link's ?year=) wins and becomes the shared year. Kept under the Overview's old key, so it's not lost.
 */
export function useWorkingYear(opened?: number) {
  return usePersistentState("dash-year", THIS_YEAR, opened && opened > 1900 ? opened : undefined);
}

export type Act = (run: () => Promise<unknown>, text: string, undo?: () => Promise<unknown>) => Promise<void>;

/** Run a change, say so in a toast (with Undo when there's a way back), then reload. */
export function useAct(onChanged: () => void): Act {
  const toast = useToast();
  return async (run, text, undo) => {
    try {
      await run();
      toast({
        text,
        kind: "ok",
        action: undo && {
          label: "Undo",
          run: () => void undo().then(onChanged, (e: Error) => toast({ text: e.message, kind: "error" })),
        },
      });
      onChanged();
    } catch (e) {
      toast({ text: (e as Error).message, kind: "error" });
    }
  };
}

export const CacheFailureCtx = createContext<() => void>(() => {});

export function useSignOut(userId: number | undefined, onLogout: () => void) {
  const confirm = useConfirm();
  const toast = useToast();
  const cleanupFailed = useContext(CacheFailureCtx);
  const busy = useRef(false);
  return async () => {
    if (userId == null || busy.current) return;
    busy.current = true;
    try {
      const result = await signOut(userId, confirm);
      if (result === "cleanup-failed") cleanupFailed();
      else if (result === "signed-out") onLogout();
    } catch {
      toast({ kind: "error", text: "Couldn’t sign out. Check your connection and try again." });
    } finally {
      busy.current = false;
    }
  };
}
