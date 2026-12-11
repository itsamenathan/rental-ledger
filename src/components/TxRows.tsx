import {
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { apiUrl } from "../portfolio.ts";
import { api, type Attachment } from "../api.ts";
import { fmtDate } from "../format.ts";
import { useApi, useSession, useToast, type TxSelection } from "../hooks.ts";
import { AllocationBadge, Amount } from "../lib.tsx";
import BulkEdit from "./BulkEdit.tsx";
import { bulkUpdate, undoAction } from "../bulk-update.ts";
import { linkSummary, txParts, type Tx } from "../month-view.ts";

/**
 * One entry as a list row, shared by the Month page and the Transactions page: date, name (with its memo and flag
 * note), category, tax treatment and amount, then flag / receipt icons that each open a small popover. On a narrow
 * screen the name and amount share the first line and the date and category go on one line under the name.
 */
export interface RowCtx {
  canWrite: boolean;
  /** the list adds up several properties, so say which one each entry is in */
  showProperty: boolean;
  onOpen: (id: number) => void;
  onChanged: () => void;
  /** changes saved offline and not yet synced, by entry (the row still shows the server's copy until then) */
  pending?: Map<number, string>;
  /** false = a picker: tapping the row is the whole action, with no flag/receipt buttons */
  actions?: boolean;
  /** dropping files on a row attaches them (the Files page's "Needs a receipt" list) */
  onDropFiles?: (t: Tx, files: File[]) => void;
  /**
   * Ticking rows to change several at once (`useTxSelection`): a checkbox per row (shift-click ticks a range), a long
   * press on a phone ticks the row, and while anything is ticked a tap on a phone toggles the row instead of opening it.
   */
  select?: {
    selected: Set<number>;
    toggle: (id: number, range?: (from: number, to: number) => number[]) => void;
    active: boolean;
  };
}

/** A phone or tablet: no hover, so rows show their checkboxes only while selecting. */
const coarse = () => typeof matchMedia === "function" && matchMedia("(hover: none)").matches;

/** The ids of the selectable rows drawn between two rows of the same card, both included, in screen order. */
function rangeIn(el: Element) {
  return (from: number, to: number) => {
    const scope = el.closest(".card") ?? document;
    const ids = [...scope.querySelectorAll<HTMLElement>(".tx-row.selectable[data-id]")].map((r) =>
      Number(r.dataset.id),
    );
    const a = ids.indexOf(from);
    const b = ids.indexOf(to);
    if (a < 0 || b < 0) return [];
    return ids.slice(Math.min(a, b), Math.max(a, b) + 1);
  };
}

/** A long press on a touch screen ticks the row (and the click that follows is swallowed). */
function useLongPress(onPress: (() => void) | undefined) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);
  const cancel = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => cancel, []);
  if (!onPress) return { handlers: {}, swallow: () => false };
  return {
    handlers: {
      onPointerDown: (e: ReactPointerEvent) => {
        if (e.pointerType !== "touch") return;
        fired.current = false;
        start.current = { x: e.clientX, y: e.clientY };
        cancel();
        timer.current = setTimeout(() => {
          fired.current = true;
          navigator.vibrate?.(15);
          onPress();
        }, 450);
      },
      onPointerMove: (e: ReactPointerEvent) => {
        const s = start.current;
        if (s && Math.hypot(e.clientX - s.x, e.clientY - s.y) > 10) cancel();
      },
      onPointerUp: cancel,
      onPointerCancel: cancel,
      onContextMenu: (e: ReactMouseEvent) => {
        if (fired.current || timer.current) e.preventDefault();
      },
    },
    /** true once: the click that ends a long press */
    swallow: () => {
      const f = fired.current;
      fired.current = false;
      return f;
    },
  };
}

const PENDING_TEXT: Record<string, string> = {
  delete: "Delete waiting to sync",
  attach: "Receipt waiting to sync",
};

function TxLabel({ t, withCategory, nested }: { t: Tx; withCategory?: boolean; nested?: boolean }) {
  const { main, rest } = txParts(t, { subcategoryApart: withCategory });
  // no payee or note: the name would only repeat the Category column, so a dash there (a phone has no such column
  // and keeps the name)
  const bare = withCategory && !t.vendor.trim() && !t.description.trim();
  return (
    <>
      {bare ? (
        <>
          <span className="tx-bare muted" aria-hidden="true">
            —
          </span>
          <span className="tx-bare-name">{main}</span>
        </>
      ) : (
        main
      )}
      {rest.map((r) => (
        <small key={r} className="tx-sub">
          {r}
        </small>
      ))}
      <LinkLine t={t} nested={nested} />
      {t.needs_review && <small className="tx-note">⚑ {t.review_note || "Flagged for review"}</small>}
    </>
  );
}

function LinkLine({ t, nested }: { t: Tx; nested?: boolean }) {
  const text = linkSummary(t, nested);
  return text ? <small className="tx-sub tx-link">{text}</small> : null;
}

export function TxRow({
  t,
  ctx,
  withCategory,
  note,
  nested,
}: {
  t: Tx;
  ctx: RowCtx;
  withCategory?: boolean;
  /** Sits under the entry it belongs with (`nestLinked`); "last" ends the group. */
  nested?: "mid" | "last";
  /** a short extra, e.g. where the change came from: after the name, or on the date line on a phone */
  note?: string;
}) {
  const subcategory = t.subcategory.trim();
  // with a category column the category always shows, and the subcategory with it (the name leaves it out)
  const category = withCategory ? [t.category, subcategory].filter(Boolean).join(" › ") : null;
  const where = [category, ctx.showProperty ? t.property : null].filter(Boolean);
  const pending = ctx.pending?.get(t.id);
  const sel = ctx.select;
  const selected = sel?.selected.has(t.id) ?? false;
  const [over, setOver] = useState(false);
  const press = useLongPress(sel ? () => sel.toggle(t.id) : undefined);
  const drop = ctx.onDropFiles
    ? {
        onDragOver: (e: DragEvent) => {
          e.preventDefault();
          setOver(true);
        },
        onDragLeave: () => setOver(false),
        onDrop: (e: DragEvent) => {
          e.preventDefault();
          setOver(false);
          if (e.dataTransfer.files.length) ctx.onDropFiles!(t, [...e.dataTransfer.files]);
        },
      }
    : {};
  const cls = [
    "tx-row",
    sel && "selectable",
    sel?.active && "selecting",
    selected && "selected",
    ctx.actions === false && "no-actions",
    over && "drop-over",
    nested && `tx-nested ${nested}`,
  ].filter(Boolean);
  return (
    <li className={cls.join(" ")} data-id={t.id} {...drop}>
      {sel && (
        <label
          className="tx-check"
          // shift-click would also select the text between the two rows
          onMouseDown={(e) => e.shiftKey && e.preventDefault()}
        >
          <input
            type="checkbox"
            checked={selected}
            onChange={() => {}}
            onClick={(e) => sel.toggle(t.id, e.shiftKey ? rangeIn(e.currentTarget) : undefined)}
            aria-label={`Select ${txParts(t).main}, ${fmtDate(t.date)}`}
          />
        </label>
      )}
      <button
        type="button" // a row can sit inside a form (the duplicate warning in the entry form): tapping it must not submit it
        className="row-btn"
        {...press.handlers}
        onClick={() => {
          if (press.swallow()) return;
          // on a phone, once you're selecting a tap ticks rows; with a mouse the row still opens and the box ticks
          if (sel?.active && coarse()) sel.toggle(t.id);
          else ctx.onOpen(t.id);
        }}
      >
        <span className="tx-date">{fmtDate(t.date)}</span>
        <span className="tx-name">
          <TxLabel t={t} withCategory={withCategory} nested={!!nested} />
          {where.length > 0 && !withCategory && <small className="tx-where"> · {where.join(" · ")}</small>}
          {note && <small className="tx-where"> · {note}</small>}
          {pending && (
            <small className="tx-pending" title="Saved on this device; syncs when you're back online">
              {PENDING_TEXT[pending] ?? "Changes waiting to sync"}
            </small>
          )}
          {/* a narrow screen has no date or category column: both go on one line under the name */}
          <small className="tx-meta">{[fmtDate(t.date), ...where, note].filter(Boolean).join(" · ")}</small>
        </span>
        {withCategory && (
          <span className="tx-cat muted small">
            <span>{t.category}</span>
            {subcategory && <small className="tx-subcat">{subcategory}</small>}
            {ctx.showProperty && <small>{t.property}</small>}
          </span>
        )}
        <AllocationBadge value={t.allocation} />
        <Amount value={t.amount} />
      </button>
      {ctx.actions !== false && <RowActions t={t} ctx={ctx} />}
    </li>
  );
}
export type SortColumn = "date" | "amount";
export interface HeaderSort {
  by: SortColumn | null;
  dir: "asc" | "desc";
  /** a click on a column: the page picks the order (the other way round when it's already the one sorted on) */
  onSort: (by: SortColumn) => void;
}

/**
 * Column names over a flat list of `TxRow withCategory` rows (hidden on a narrow screen, where there are no columns).
 * It is laid out like a row, with the select box's and the icons' columns left empty, so the names sit over their
 * columns. With `sort`, Date and Amount are buttons that set the list's order.
 */
export function TxHeader({
  ctx,
  sort,
  sel,
  ids,
}: {
  ctx: RowCtx;
  sort?: HeaderSort;
  /** with `ids` (the rows listed): a box that ticks all of them */
  sel?: TxSelection;
  ids?: number[];
}) {
  const cls = [
    "tx-row",
    "tx-head",
    ctx.select && "selectable",
    ctx.select?.active && "selecting",
    ctx.actions === false && "no-actions",
  ];
  const col = (by: SortColumn, label: string) => {
    if (!sort) return <span aria-hidden="true">{label}</span>;
    const on = sort.by === by;
    const now = on ? (sort.dir === "asc" ? "ascending" : "descending") : "not sorted";
    return (
      <button
        type="button"
        className={`tx-sort ${on ? "on" : ""}`}
        onClick={() => sort.onSort(by)}
        aria-label={`Sort by ${label.toLowerCase()} (${now})`}
      >
        {label}
        {on && <span aria-hidden="true">{sort.dir === "asc" ? " ↑" : " ↓"}</span>}
      </button>
    );
  };
  return (
    <div className={cls.filter(Boolean).join(" ")}>
      {ctx.select && (sel && ids ? <SelectAll sel={sel} ids={ids} /> : <span />)}
      <div className="row-btn">
        {col("date", "Date")}
        <span aria-hidden="true">Name</span>
        <span aria-hidden="true">Category</span>
        <span aria-hidden="true" className="tx-head-tax">
          Tax
        </span>
        {col("amount", "Amount")}
      </div>
      {ctx.actions !== false && <span />}
    </div>
  );
}

const Clip = () => (
  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
    <path
      d="M21 11.5l-8.6 8.6a5 5 0 0 1-7.1-7.1l9-9a3.3 3.3 0 0 1 4.7 4.7l-9 9a1.7 1.7 0 0 1-2.4-2.4l8.3-8.3"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/**
 * An entry's flag and receipt as two icons (amber = needs attention, green = receipt attached, faint = nothing yet).
 * Each opens a small popover that shows what's there and offers the action (receipts: the files and "add"; flag: the
 * reason, with a way to change or clear it).
 */
function RowActions({ t, ctx }: { t: Tx; ctx: RowCtx }) {
  const [open, setOpen] = useState<"receipt" | "flag" | null>(null);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(null);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(null);
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  const receipts = t.attachment_count;
  const receiptClass = t.needs_receipt ? "need" : receipts ? "has" : "idle";
  const receiptLabel = t.needs_receipt
    ? "Needs a receipt"
    : receipts
      ? `${receipts} ${receipts === 1 ? "receipt" : "receipts"} attached`
      : "Add a receipt";
  const clip = (
    <>
      <Clip />
      {receipts > 0 && <small>{receipts}</small>}
    </>
  );

  if (!ctx.canWrite) {
    return (
      <span className="row-actions">
        {(t.needs_receipt || receipts > 0) && (
          <span className={`act-btn ${receiptClass}`} title={receiptLabel}>
            {clip}
          </span>
        )}
      </span>
    );
  }
  const icon = (kind: "receipt" | "flag", cls: string, label: string, content: ReactNode) => (
    <button
      className={`act-btn ${cls} ${open === kind ? "open" : ""}`}
      aria-haspopup="dialog"
      aria-expanded={open === kind}
      aria-label={label}
      title={label}
      onClick={() => setOpen(open === kind ? null : kind)}
    >
      {content}
    </button>
  );
  const flagLabel = t.needs_review
    ? `Flagged for review${t.review_note ? `: ${t.review_note}` : ""}`
    : "Flag for review";
  return (
    <span className="row-actions" ref={box}>
      {icon("flag", t.needs_review ? "flagged" : "idle", flagLabel, "⚑")}
      {icon("receipt", receiptClass, receiptLabel, clip)}
      {open === "receipt" && <ReceiptPop t={t} ctx={ctx} onDone={() => setOpen(null)} />}
      {open === "flag" && <FlagPop t={t} ctx={ctx} onDone={() => setOpen(null)} />}
    </span>
  );
}

/** Runs a change from a popover: busy state, a toast, a reload. */
function useRowChange(ctx: RowCtx, onDone: () => void) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const run = async (work: () => Promise<unknown>, done: string, action?: { label: string; run: () => void }) => {
    setBusy(true);
    try {
      await work();
      toast({ text: done, kind: "ok", action });
      ctx.onChanged();
      onDone();
    } catch (e) {
      toast({ text: (e as Error).message, kind: "error" });
      setBusy(false);
    }
  };
  return { busy, run };
}

function ReceiptPop({ t, ctx, onDone }: { t: Tx; ctx: RowCtx; onDone: () => void }) {
  const files = useApi<Attachment[]>(`transactions/${t.id}/attachments`);
  const { busy, run } = useRowChange(ctx, onDone);
  const input = useRef<HTMLInputElement>(null);
  const attach = (picked: FileList | null) => {
    if (!picked?.length) return;
    const form = new FormData();
    for (const f of picked) form.append("file", f);
    void run(() => api(`transactions/${t.id}/attachments`, { method: "POST", body: form }), "Receipt attached");
  };
  return (
    <div className="row-pop" role="dialog" aria-label="Receipts">
      {files.error ? (
        <p className="muted small">{files.error}</p>
      ) : !files.data ? (
        <p className="muted small">Loading…</p>
      ) : files.data.length === 0 ? (
        <p className="small">
          {t.needs_receipt ? "This expense needs a receipt and has none." : "No receipt attached."}
        </p>
      ) : (
        <ul className="pop-files">
          {files.data.map((f) => (
            <li key={f.id}>
              <span title={f.filename}>{f.filename}</span>
              <a className="link small" href={apiUrl(`/api/attachments/${f.id}`)} target="_blank" rel="noreferrer">
                View
              </a>
            </li>
          ))}
        </ul>
      )}
      <div className="pop-actions">
        <button className="btn small" disabled={busy} onClick={() => input.current?.click()}>
          {files.data?.length ? "Add another…" : "Choose file…"}
        </button>
        <button className="link small" onClick={() => ctx.onOpen(t.id)}>
          Open transaction
        </button>
      </div>
      <input
        ref={input}
        type="file"
        hidden
        multiple
        accept="image/*,application/pdf,text/plain,text/csv,.heic,.heif"
        onChange={(e) => {
          attach(e.target.files);
          e.target.value = "";
        }}
      />
    </div>
  );
}

function FlagPop({ t, ctx, onDone }: { t: Tx; ctx: RowCtx; onDone: () => void }) {
  const { busy, run } = useRowChange(ctx, onDone);
  const [note, setNote] = useState(t.review_note);
  const patch = (json: Record<string, unknown>) =>
    api(`transactions/${t.id}`, { method: "PATCH", json: { ...json, expected_updated_at: t.updated_at } });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const text = note.trim();
    if (!t.needs_review) void run(() => patch({ needs_review: true, review_note: text }), "Flagged for review");
    else if (text !== t.review_note) void run(() => patch({ review_note: text }), "Note saved");
    else onDone();
  };
  return (
    <form className="row-pop" role="dialog" aria-label="Flag for review" onSubmit={submit}>
      <label className="small">
        {t.needs_review ? "Why it's flagged" : "Why flag it? (optional)"}
        <input
          autoFocus
          value={note}
          maxLength={2000}
          placeholder="e.g. check the amount against the statement"
          onChange={(e) => setNote(e.target.value)}
        />
      </label>
      <div className="pop-actions">
        <button className="btn small primary" disabled={busy}>
          {t.needs_review ? "Save note" : "Flag"}
        </button>
        {t.needs_review && (
          <button
            type="button"
            className="btn small"
            disabled={busy}
            onClick={() =>
              void run(() => patch({ needs_review: false }), "Flag cleared", {
                // clearing a flag also clears its note, so offer to put both back
                label: "Undo",
                run: () =>
                  void api(`transactions/${t.id}`, {
                    method: "PATCH",
                    json: { needs_review: true, review_note: t.review_note },
                  }).then(ctx.onChanged),
              })
            }
          >
            Clear flag
          </button>
        )}
      </div>
    </form>
  );
}

/**
 * "Select" for a touch screen, which has no hover to show the rows' checkboxes (a long press on a row does the same).
 * Hidden with a mouse, where the boxes show on hover and the column heading has select-all.
 */
export function SelectToggle({ sel }: { sel: TxSelection }) {
  const { canWrite } = useSession();
  if (!canWrite || sel.active) return null;
  return (
    <button className="btn small select-toggle" onClick={sel.start}>
      <span aria-hidden="true">☑</span> Select
    </button>
  );
}

/** A box that ticks every row listed (`ids`), or none when they all are; half-ticked when some are. */
export function SelectAll({ sel, ids, label }: { sel: TxSelection; ids: number[]; label?: ReactNode }) {
  const ref = useRef<HTMLInputElement>(null);
  const chosen = ids.filter((id) => sel.selected.has(id)).length;
  const all = ids.length > 0 && chosen === ids.length;
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = chosen > 0 && !all;
  }, [chosen, all]);
  return (
    <label className="tx-check">
      <input
        ref={ref}
        type="checkbox"
        checked={all}
        disabled={!ids.length}
        onChange={() =>
          sel.setSelected((s) => {
            const n = new Set(s);
            for (const id of ids) {
              if (all) n.delete(id);
              else n.add(id);
            }
            return n;
          })
        }
        aria-label={all ? "Untick all" : `Select all ${ids.length}`}
      />
      {label}
    </label>
  );
}

/**
 * Shows while entries are ticked, held at the bottom of the screen: how many and their total, then Edit… (the
 * `BulkEdit` dialog), Mark reviewed and Delete, each with Undo. Acts only on the ticked entries that are on screen
 * (`rows`), so a filter that hides a ticked row also leaves it alone.
 */
export function BulkBar({ sel, rows, onChanged }: { sel: TxSelection; rows: Tx[]; onChanged: () => void }) {
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const chosen = rows.filter((t) => sel.selected.has(t.id));
  const show = sel.active;
  // the toasts move up while the bar is there, so an Undo never hides under it
  useEffect(() => {
    if (!show) return;
    document.documentElement.classList.add("has-bulk-bar");
    return () => document.documentElement.classList.remove("has-bulk-bar");
  }, [show]);
  if (!show) return null;
  const ids = rows.map((t) => t.id);
  const total = chosen.reduce((sum, t) => sum + Math.round(t.amount * 100), 0) / 100;
  const flagged = chosen.filter((t) => t.needs_review);
  const n = (k: number) => `${k} ${k === 1 ? "transaction" : "transactions"}`;

  const markReviewed = async () => {
    setBusy(true);
    try {
      const before = await bulkUpdate(
        flagged.map((t) => t.id),
        { needs_review: false },
      );
      toast({ text: `${n(flagged.length)} marked reviewed`, kind: "ok", action: undoAction(before, toast, onChanged) });
      onChanged();
    } catch (e) {
      toast({ text: (e as Error).message, kind: "error" });
    } finally {
      setBusy(false);
    }
  };
  // no question first: deleted entries go to the trash, and Undo brings them back (like deleting one entry)
  const remove = async () => {
    const gone = chosen.map((t) => t.id);
    setBusy(true);
    try {
      await api("transactions/bulk-delete", { method: "POST", json: { ids: gone } });
      toast({
        text: `${n(gone.length)} deleted`,
        kind: "ok",
        action: {
          label: "Undo",
          run: () =>
            void Promise.all(gone.map((id) => api(`transactions/${id}/restore`, { method: "POST" }))).then(
              onChanged,
              (e: Error) => toast({ text: e.message, kind: "error" }),
            ),
        },
      });
      sel.clear();
      onChanged();
    } catch (e) {
      toast({ text: (e as Error).message, kind: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="bulk-bar tx-bulk" role="region" aria-label="Selected transactions">
        <SelectAll
          sel={sel}
          ids={ids}
          label={
            <strong>
              {chosen.length ? `${chosen.length} selected` : `Select all ${ids.length}`}
              {chosen.length > 0 && (
                <span className="tx-bulk-total">
                  {" "}
                  · <Amount value={total} />
                </span>
              )}
            </strong>
          }
        />
        <span className="spacer" />
        <button className="btn small primary" disabled={!chosen.length || busy} onClick={() => setEditing(true)}>
          Edit…
        </button>
        {flagged.length > 0 && (
          <button className="btn small" disabled={busy} onClick={() => void markReviewed()}>
            Mark reviewed{flagged.length < chosen.length ? ` (${flagged.length})` : ""}
          </button>
        )}
        <button className="btn small danger-outline" disabled={!chosen.length || busy} onClick={() => void remove()}>
          Delete
        </button>
        <button className="icon-btn" onClick={sel.clear} aria-label="Stop selecting (Esc)" title="Stop selecting (Esc)">
          ×
        </button>
      </div>
      {editing && (
        <BulkEdit
          rows={chosen}
          onClose={() => setEditing(false)}
          onSaved={(before, text, left) => {
            setEditing(false);
            toast({ text, kind: "ok", action: undoAction(before, toast, onChanged) });
            // the ticks stay for another change; when some were left out, only those stay ticked, to look at
            if (left.length) sel.setSelected(new Set(left));
            onChanged();
          }}
        />
      )}
    </>
  );
}
