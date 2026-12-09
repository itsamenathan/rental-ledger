import { useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  api,
  ApiError,
  type Allocation,
  type Attachment,
  type Recurring,
  type Transaction,
  trackRecurring,
} from "../api.ts";
import { fmtDate, fmtDayDate, money, today } from "../format.ts";
import { useApi, useSession, useProperty, useConfirm } from "../hooks.ts";
import {
  asText,
  editQueued,
  enqueue,
  enqueueUpdate,
  isUnreachable,
  newClientId,
  SAVE_TIMEOUT_MS,
  timeout,
  toOutboxFiles,
  uploadOrQueue,
  type OutboxEntry,
  type OutboxFile,
} from "../outbox.ts";
import { useReceiptUploads } from "../receipt-uploads.ts";
import ReceiptPicker from "./ReceiptPicker.tsx";
import { DuplicateNotice } from "./PossibleDuplicates.tsx";
import { usePossibleDuplicates } from "../possible-duplicates.ts";
import type { ScanResult } from "../scanner/Scanner.tsx";
import { readReceipt } from "../scanner/receipt-total.ts";

/** What reading a scanned receipt found, shown under the amount. */
type ScanRead =
  | { status: "reading"; downloading: boolean }
  | { status: "failed" }
  | { status: "done"; total: number | null; date: string | null; filled: boolean; dateSet: boolean };

interface Suggestions {
  vendors: { vendor: string; category: string; subcategory: string; allocation: Allocation; uses: number }[];
  subcategories: { category: string; subcategory: string; uses: number }[];
  accounts: { account: string; uses: number }[];
  category_use: { category_id: number; uses: number }[];
}

/** The cadences offered for starting a bill from one entry (the Recurring page can change it later). */
const NEW_BILL_CADENCES = [
  [1, "monthly"],
  [3, "quarterly"],
  [6, "twice-a-year"],
  [12, "yearly"],
] as const;

/** Category chips shown before "More…". */
const CATEGORY_CHIPS = 6;

export interface TxPrefill {
  kind?: "expense" | "income";
  amount?: number;
  date?: string;
  category_id?: number;
  vendor?: string;
  subcategory?: string;
  allocation?: Allocation;
  description?: string;
  /** The recurring bill the new entry is a payment of (from a missing bill's "Add it") */
  recurring_id?: number;
}

interface Props {
  existing?: Transaction & { attachments?: Attachment[] };
  /** Starting values for a new entry (ignored when editing) */
  prefill?: TxPrefill;
  onSaved: (t: Transaction, opts: { another: boolean }) => void;
  /** Work was kept on this device to send later (no connection), or a waiting entry was changed. */
  onQueued?: (message: string) => void;
  /** Edit a new entry that is still waiting on this device (not yet on the server). */
  queued?: OutboxEntry;
  onDelete?: () => void;
  /** Shown at the end of the form, above Delete / Save (e.g. the edit dialog's Stripe payout breakdown) */
  extra?: ReactNode;
  /**
   * A new entry warns about possible duplicates (same property and amount, a few days apart) when this is given: it
   * opens one of them without closing the form, so what was typed stays. Change `duplicatesRev` to ask again.
   */
  onOpenEntry?: (id: number) => void;
  duplicatesRev?: number;
}

/** Fields the form edits, as sent to the server (also what an offline edit compares against). */
type Seed = Pick<
  Transaction,
  | "kind"
  | "amount"
  | "date"
  | "category_id"
  | "vendor"
  | "subcategory"
  | "allocation"
  | "description"
  | "account"
  | "property_id"
  | "needs_review"
  | "review_note"
  | "possible_depreciation"
  | "depreciation_note"
  | "recurring_id"
>;

/** A waiting entry's saved payload, in the shape the form starts from. */
function seedFromPayload(p: Record<string, unknown>, kindOf: (categoryId: number) => "income" | "expense"): Seed {
  return {
    kind: kindOf(Number(p.category_id)),
    amount: Number(p.amount),
    date: asText(p.date),
    category_id: Number(p.category_id),
    vendor: asText(p.vendor),
    subcategory: asText(p.subcategory),
    allocation: (p.allocation ?? null) as Allocation,
    description: asText(p.description),
    account: asText(p.account),
    property_id: Number(p.property_id),
    needs_review: !!p.needs_review,
    review_note: asText(p.review_note),
    possible_depreciation: !!p.possible_depreciation,
    depreciation_note: asText(p.depreciation_note),
    recurring_id: typeof p.recurring_id === "number" ? p.recurring_id : null,
  };
}

const PATCH_KEYS = [
  "property_id",
  "date",
  "amount",
  "category_id",
  "vendor",
  "subcategory",
  "allocation",
  "description",
  "account",
  "needs_review",
  "review_note",
  "possible_depreciation",
  "depreciation_note",
  "recurring_id",
] as const;

/** Only the fields that differ from the entry as loaded, so a later "keep mine" can't undo other changes. */
function changedFields(before: Seed, payload: Record<string, unknown>) {
  const patch: Record<string, unknown> = {};
  for (const k of PATCH_KEYS) {
    if (k === "recurring_id" && !(k in payload)) continue; // sent only when picked in the form
    const was = before[k];
    const now = payload[k];
    const same = k === "amount" ? Math.round(Number(was) * 100) === Math.round(Number(now) * 100) : was === now;
    if (!same) patch[k] = now;
  }
  if ("amount" in patch || "category_id" in patch) patch.refund = payload.refund;
  return patch;
}

export default function TxForm({
  existing,
  queued,
  prefill = {},
  onSaved,
  onQueued,
  onDelete,
  extra,
  onOpenEntry,
  duplicatesRev,
}: Props) {
  const { overview, user } = useSession();
  const confirm = useConfirm();
  const sugg = useApi<Suggestions>("suggestions");
  const currentProperty = useProperty().single;
  /** The direct/indirect an expense in this category starts with. */
  const defaultAllocation = (id: number | null | undefined): Allocation => {
    const c = overview.categories.find((x) => x.id === id);
    return c?.kind === "expense" ? c.default_allocation : null;
  };
  const [seed] = useState<Seed | undefined>(() =>
    existing
      ? existing
      : queued?.payload
        ? seedFromPayload(queued.payload, (id) => overview.categories.find((c) => c.id === id)?.kind ?? "expense")
        : undefined,
  );

  const [kind, setKind] = useState<"expense" | "income">(seed?.kind ?? prefill.kind ?? "expense");
  const [amount, setAmount] = useState(
    seed ? Math.abs(seed.amount).toFixed(2) : prefill.amount ? Math.abs(prefill.amount).toFixed(2) : "",
  );
  const [date, setDate] = useState(seed?.date ?? prefill.date ?? today());
  const [categoryId, setCategoryId] = useState<number | null>(seed?.category_id ?? prefill.category_id ?? null);
  const [vendor, setVendor] = useState(seed?.vendor ?? prefill.vendor ?? "");
  const [subcategory, setSubcategory] = useState(seed?.subcategory ?? prefill.subcategory ?? "");
  const [allocation, setAllocation] = useState<Allocation>(
    seed
      ? seed.allocation
      : prefill.allocation !== undefined
        ? prefill.allocation
        : defaultAllocation(prefill.category_id),
  );
  // Whether direct/indirect was chosen for this entry. Until it is, it follows the category's default.
  const [allocTouched, setAllocTouched] = useState(() =>
    seed
      ? seed.allocation !== null && seed.allocation !== defaultAllocation(seed.category_id)
      : prefill.allocation !== undefined && prefill.allocation !== defaultAllocation(prefill.category_id),
  );
  const [description, setDescription] = useState(seed?.description ?? prefill.description ?? "");
  const [account, setAccount] = useState(seed?.account ?? "");
  const [propertyId, setPropertyId] = useState<number>(seed?.property_id ?? currentProperty);
  const [refund, setRefund] = useState(seed ? (seed.kind === "expense" ? seed.amount > 0 : seed.amount < 0) : false);
  const [needsReview, setNeedsReview] = useState(seed?.needs_review ?? false);
  const [reviewNote, setReviewNote] = useState(seed?.review_note ?? "");
  const [flagged, setFlagged] = useState(seed?.possible_depreciation ?? false);
  /** The recurring bill picked in the form; undefined = left as it is */
  const [recurringId, setRecurringId] = useState<number | null | undefined>(
    existing || queued ? undefined : prefill.recurring_id,
  );
  /** "New … bill" picked: after saving, the entry starts a recurring bill with this cadence */
  const [newCadence, setNewCadence] = useState<number | null>(null);
  const bills = useApi<Recurring>(existing && !queued ? `recurring?property=${existing.property_id}` : null);
  const [depNote, setDepNote] = useState(seed?.depreciation_note ?? "");
  const receipts = useReceiptUploads({ stage: !queued });
  const [attachments, setAttachments] = useState<Attachment[]>(existing?.attachments ?? []);
  // "More" starts open only for what changes or flags the entry; the account shows in its closed row.
  const [showMore, setShowMore] = useState(() => !!(seed?.needs_review || seed?.possible_depreciation || refund));
  const [queuedFiles, setQueuedFiles] = useState<OutboxFile[]>(queued?.files ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const anotherRef = useRef(false);
  // Idempotency key for this entry: kept across retries of the same form (so a resubmit after a lost response or a
  // refused receipt returns the entry already saved) and renewed once it has been saved or queued.
  const clientIdRef = useRef(newClientId());
  const amountRef = useRef<HTMLInputElement>(null);
  // The subcategory a known payee filled in: it goes again if another category is picked.
  const filledSub = useRef("");
  // After "Save & add another": the saved entry's payee, while its category is only carried over (not chosen for the
  // new entry). A different payee then replaces the category.
  const carried = useRef<string | null>(null);
  // The date shows as words until someone types into it, when the field's own segments are needed.
  const [typingDate, setTypingDate] = useState(false);
  const [scanRead, setScanRead] = useState<ScanRead | null>(null);
  // Bumped when the form is cleared for another entry, so a slow OCR result can't land in the next one.
  const scanSeq = useRef(0);
  const dateTouched = useRef(!!prefill.date); // a date given by the caller (e.g. a bill) is kept
  // A new entry: other entries of this property with this exact signed amount a few days either side (warn only).
  const typedAmount = Number(amount.replace(/[$,\s]/g, ""));
  const lookalikes = usePossibleDuplicates(
    !seed && onOpenEntry && typedAmount > 0
      ? {
          propertyId,
          date,
          amount: (kind === "expense" ? -1 : 1) * (refund ? -1 : 1) * typedAmount,
          rev: duplicatesRev,
        }
      : null,
  );

  /**
   * A new entry's scanned receipt: read its text on this device and fill the amount (and date) if they're still
   * untouched. Never overwrites what was typed, and saving never waits for it.
   */
  const readScan = (scan: ScanResult) => {
    if (seed) return;
    const seq = ++scanSeq.current;
    setScanRead({ status: "reading", downloading: false });
    import("../scanner/ocr.ts")
      .then(async (m) => {
        if (!(await m.textReaderCached()) && seq === scanSeq.current)
          setScanRead({ status: "reading", downloading: true });
        return m.readText(scan.ocrPages);
      })
      .then((text) => {
        const input = amountRef.current;
        if (seq !== scanSeq.current || !input) return; // cleared, or the form closed
        const guess = readReceipt(text, today());
        const fill = guess.total !== null && !input.value.trim();
        if (fill) setAmount(guess.total!.toFixed(2));
        const dateSet = !!guess.date && !dateTouched.current;
        if (dateSet) setDate(guess.date!);
        setScanRead({ status: "done", total: guess.total, date: guess.date, filled: fill, dateSet });
      })
      .catch(() => {
        if (seq === scanSeq.current) setScanRead({ status: "failed" });
      });
  };

  const categories = overview.categories.filter((c) => c.kind === kind && (!c.archived || c.id === categoryId));
  // Most-used categories first, as quick-pick chips.
  const ranked = useMemo(() => {
    const use = new Map(sugg.data?.category_use.map((u) => [u.category_id, u.uses]));
    return [...categories].sort((a, b) => (use.get(b.id) ?? 0) - (use.get(a.id) ?? 0) || a.sort_order - b.sort_order);
  }, [categories, sugg.data]);
  // The chosen category is always a chip, however rarely it's used.
  const chips = ranked.filter((c, i) => i < CATEGORY_CHIPS || c.id === categoryId);
  const otherCategories = ranked.filter((c) => !chips.includes(c));
  const category = overview.categories.find((c) => c.id === categoryId);
  const severalProperties = overview.properties.filter((p) => !p.archived).length > 1;
  const lastBy = existing?.updated_by ?? existing?.created_by;
  const subOptions =
    sugg.data?.subcategories.filter((s) => s.category === category?.name).map((s) => s.subcategory) ?? [];

  const pickCategory = (id: number) => {
    carried.current = null;
    setCategoryId(id);
    if (id !== categoryId && subcategory && subcategory === filledSub.current) setSubcategory("");
    if (!allocTouched) setAllocation(defaultAllocation(id));
  };

  /** What a known payee's last entry says, if its category fits the Expense/Income side being entered. */
  const payeeHistory = (v: string) => {
    const hit = sugg.data?.vendors.find((x) => x.vendor.toLowerCase() === v.trim().toLowerCase());
    const c = hit && overview.categories.find((x) => x.name === hit.category);
    return hit && c && c.kind === kind ? { hit, category: c } : null;
  };

  const pickVendor = (v: string) => {
    setVendor(v);
    const known = payeeHistory(v);
    const replace = carried.current !== null;
    if (!known || seed || (categoryId != null && !replace)) return;
    const { hit, category: c } = known;
    setCategoryId(c.id);
    if (replace) setAllocTouched(false);
    if (replace || !allocTouched) setAllocation(hit.allocation ?? defaultAllocation(c.id));
    if (replace || !subcategory) {
      filledSub.current = hit.subcategory;
      setSubcategory(hit.subcategory);
    }
  };

  /**
   * Done typing the payee: if it's a different one from the entry just saved and nothing is known about it, drop the
   * carried-over category. Says whether it did.
   */
  const settlePayee = () => {
    const was = carried.current;
    const now = vendor.trim().toLowerCase();
    if (was === null || !now || now === was.trim().toLowerCase()) return false;
    carried.current = null;
    if (payeeHistory(vendor)) return false; // filled in as it was typed
    setCategoryId(null);
    setSubcategory("");
    setAllocation(null);
    setAllocTouched(false);
    return true;
  };

  const switchKind = (k: "expense" | "income") => {
    setKind(k);
    if (category && category.kind !== k) {
      carried.current = null;
      setCategoryId(null);
    }
    if (k === "income") {
      setAllocation(null);
      setAllocTouched(false);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const value = Number(amount.replace(/[$,\s]/g, ""));
    if (!value || value <= 0) return setError("Enter an amount greater than zero");
    // Enter in the payee field saves without leaving it.
    if (settlePayee() || !categoryId) return setError("Pick a category");
    const sign = (kind === "expense" ? -1 : 1) * (refund ? -1 : 1);
    const payload = {
      property_id: propertyId,
      date,
      amount: sign * value,
      category_id: categoryId,
      vendor,
      subcategory,
      allocation: kind === "income" ? null : allocation,
      description,
      account,
      refund,
      needs_review: needsReview,
      review_note: needsReview ? reviewNote : "",
      possible_depreciation: kind === "expense" && flagged,
      depreciation_note: kind === "expense" && flagged ? depNote : "",
      // only when changed: sending the current one with a new property would be refused
      ...(recurringId !== undefined && recurringId !== existing?.recurring_id ? { recurring_id: recurringId } : {}),
    };
    const label = `${category?.name ?? "Entry"}${vendor ? ` (${vendor})` : ""} · ${money(sign * value)}`;
    const resetForAnother = () => {
      clientIdRef.current = newClientId();
      scanSeq.current++;
      setScanRead(null);
      setAmount("");
      setDescription("");
      setRefund(false);
      setNeedsReview(false);
      setReviewNote("");
      setFlagged(false);
      setDepNote("");
      setRecurringId(undefined); // a bill from "Add it" was for the first entry only
      carried.current = vendor;
      amountRef.current?.focus();
    };
    setBusy(true);
    try {
      // Receipts upload as soon as they're picked; a save made while one is still going waits for it.
      const picked = await receipts.settle();
      if (picked.failed.length)
        throw new Error(
          `${picked.failed[0]!.file.name} couldn't be uploaded: ${picked.failed[0]!.error}. Remove it or try again.`,
        );
      if (queued) {
        // Still on this device: change what will be sent.
        const kept = [...queuedFiles, ...(await toOutboxFiles(picked.allFiles))];
        await editQueued(queued.id, { payload, files: kept, label, date });
        receipts.clear({ saved: true });
        onQueued?.(`Updated ${label} (still waiting to sync)`);
        return;
      }
      // Kept for the outbox if the save can't reach the server (staged uploads are then dropped on the server).
      const files = picked.allFiles;
      const upload_ids = picked.uploadIds.length ? picked.uploadIds : undefined;
      let saved: Transaction;
      try {
        saved = existing
          ? await api<Transaction>(`transactions/${existing.id}`, {
              method: "PATCH",
              // The form may show a saved (offline) copy: never overwrite a newer version with it.
              json: { ...payload, upload_ids, expected_updated_at: existing.updated_at },
              signal: timeout(SAVE_TIMEOUT_MS),
            })
          : await api<Transaction>("transactions", {
              method: "POST",
              json: { ...payload, upload_ids, client_id: clientIdRef.current },
              signal: timeout(SAVE_TIMEOUT_MS), // a weak signal queues the entry instead of hanging
            });
      } catch (err) {
        if (err instanceof ApiError && err.status === 409)
          throw new Error(
            "This entry was changed since you opened it. Close and reopen it to see the latest, then make your change again.",
          );
        if (!isUnreachable(err)) throw err;
        if (!existing) {
          await enqueue({ id: clientIdRef.current, userId: user.id, payload, files, label, date });
          receipts.clear({ saved: false });
          resetForAnother();
          onQueued?.(`No connection: ${label} is saved on this device and syncs when you're back online`);
          return;
        }
        const { attachments: _a, ...base } = existing;
        const patch = changedFields(existing, payload);
        if (!Object.keys(patch).length && !files.length)
          throw new Error("Can't reach the server, and nothing changed.");
        await enqueueUpdate({ userId: user.id, base, patch, files, label });
        receipts.clear({ saved: false });
        onQueued?.(`No connection: your changes to ${label} are saved on this device and sync when you're back online`);
        return;
      }
      // The uploaded receipts were attached with the save (saved.attachment_count includes them).
      receipts.clear({ saved: true });
      // Receipts picked while the connection was down go up now, or wait on this device.
      const local = picked.localFiles;
      let uploaded = local.length;
      if (local.length) {
        try {
          if ((await uploadOrQueue(user.id, { id: saved.id, date, label }, local)) === "queued") {
            onQueued?.("Entry saved; the receipt is kept on this device and uploads when you reconnect");
            uploaded = 0;
          }
        } catch (err) {
          // The entry is saved. Saving again returns it (same client_id); add the receipt to it from Transactions.
          throw new Error(
            `The entry was saved, but the receipt was refused: ${(err as Error).message}. Open the entry from Transactions to attach another file.`,
          );
        }
      }
      if (newCadence && existing) {
        try {
          await trackRecurring(saved.id, { cadence: newCadence });
          saved = { ...saved, recurring_id: (await api<Transaction>(`transactions/${saved.id}`)).recurring_id };
        } catch (err) {
          throw new Error(`The entry was saved, but it couldn't start a recurring bill: ${(err as Error).message}`);
        }
      }
      onSaved({ ...saved, attachment_count: saved.attachment_count + uploaded }, { another: anotherRef.current });
      clientIdRef.current = newClientId();
      if (anotherRef.current) resetForAnother();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const removeAttachment = async (id: number) => {
    if (
      !(await confirm({
        title: "Delete this receipt?",
        message: "The file is removed from this entry.",
        confirm: "Delete",
        danger: true,
      }))
    )
      return;
    await api(`attachments/${id}`, { method: "DELETE" });
    setAttachments((a) => a.filter((x) => x.id !== id));
  };

  return (
    <form className="tx-form" onSubmit={submit}>
      <div className="ef-hero">
        <div className="segmented accent" role="radiogroup" aria-label="Type">
          {(["expense", "income"] as const).map((k) => (
            <button
              type="button"
              role="radio"
              key={k}
              aria-checked={kind === k}
              className={kind === k ? "on" : ""}
              onClick={() => switchKind(k)}
            >
              {k === "expense" ? "Expense" : "Income"}
            </button>
          ))}
        </div>
        <label className="hero-amount">
          <span>$</span>
          <input
            ref={amountRef}
            inputMode="decimal"
            autoFocus={!seed}
            required
            placeholder="0.00"
            aria-label="Amount"
            style={{ width: `${Math.max(4, amount.length) + 0.5}ch` }}
            value={amount}
            onChange={(e) => {
              setAmount(e.target.value);
              if (scanRead?.status === "done" && scanRead.filled) setScanRead(null);
            }}
          />
        </label>
        {scanRead && (
          <small className="hint scan-hint" role="status">
            <ScanHint
              read={scanRead}
              amount={amount}
              onUse={(total) => {
                setAmount(total.toFixed(2));
                if (scanRead.status === "done") setScanRead({ ...scanRead, filled: true });
              }}
            />
          </small>
        )}
        {refund && (
          <small className="hint">
            Recorded as {money((kind === "expense" ? 1 : -1) * (Number(amount) || 0))} (
            {kind === "expense" ? "refund" : "reversal"})
          </small>
        )}
        <label className="hero-date">
          <input
            type="date"
            required
            aria-label="Date"
            className={typingDate ? "typing" : ""}
            onKeyDown={(e) => e.key !== "Tab" && e.key !== "Enter" && setTypingDate(true)}
            onBlur={() => setTypingDate(false)}
            value={date}
            onClick={(e) => {
              try {
                e.currentTarget.showPicker();
              } catch {
                // Not offered here: the field itself still takes typing.
              }
            }}
            onChange={(e) => {
              dateTouched.current = true;
              setDate(e.target.value);
            }}
          />
          <span aria-hidden>{date ? fmtDayDate(date) : "Pick a date"} ▾</span>
        </label>
      </div>

      <div className="ef-rows">
        <label className="ef-row">
          <span className="ef-k">{kind === "expense" ? "Paid to" : "Paid by"}</span>
          <input
            list="vendor-list"
            value={vendor}
            onChange={(e) => pickVendor(e.target.value)}
            onBlur={settlePayee}
            placeholder="Add"
          />
          <datalist id="vendor-list">
            {sugg.data?.vendors.map((v) => (
              <option key={v.vendor} value={v.vendor} />
            ))}
            {kind === "income" && ["Airbnb", "VRBO", "Direct booking"].map((v) => <option key={v} value={v} />)}
          </datalist>
        </label>

        <div className="ef-row stack" role="group" aria-label="Category">
          <span className="ef-k">Category</span>
          <div className="chips">
            {chips.map((c) => (
              <button
                type="button"
                key={c.id}
                className={`chip ${c.id === categoryId ? "on" : ""}`}
                onClick={() => pickCategory(c.id)}
                aria-pressed={c.id === categoryId}
              >
                {c.name}
              </button>
            ))}
            {otherCategories.length > 0 && (
              <select value="" onChange={(e) => pickCategory(Number(e.target.value))} aria-label="More categories">
                <option value="">More…</option>
                {otherCategories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>

        {category && (
          <div className="ef-row stack" role="group" aria-label="Subcategory">
            <span className="ef-k">Subcategory</span>
            <div className="chips">
              {subOptions.map((s) => (
                <button
                  type="button"
                  key={s}
                  className={`chip ${s === subcategory ? "on" : ""}`}
                  aria-pressed={s === subcategory}
                  onClick={() => {
                    carried.current = null;
                    setSubcategory(s === subcategory ? "" : s);
                  }}
                >
                  {s}
                </button>
              ))}
              <input
                className="chip-input"
                value={subOptions.includes(subcategory) ? "" : subcategory}
                onChange={(e) => {
                  carried.current = null;
                  setSubcategory(e.target.value);
                }}
                placeholder={
                  subOptions.length ? "Other…" : kind === "income" ? "e.g. Cleaning fee" : "e.g. Electric, Hot tub"
                }
                aria-label="Subcategory name"
              />
            </div>
          </div>
        )}

        {kind === "expense" && category && (
          <TaxChoice
            value={allocation}
            usual={category.default_allocation}
            onChange={(a) => {
              carried.current = null;
              setAllocation(a);
              setAllocTouched(a !== category.default_allocation);
            }}
          />
        )}

        <label className="ef-row">
          <span className="ef-k">Note</span>
          <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Add" />
        </label>

        <ReceiptPicker
          uploads={receipts}
          attachments={attachments}
          onRemoveAttachment={(id) => void removeAttachment(id)}
          queuedFiles={queuedFiles}
          onRemoveQueued={(i) => setQueuedFiles((q) => q.filter((_, j) => j !== i))}
          onScanned={readScan}
        />

        <details className="ef-more" open={showMore} onToggle={(e) => setShowMore(e.currentTarget.open)}>
          <summary className="ef-row">
            <span className="ef-k">More</span>
            <span className="ef-more-list">
              {account ? <span className="ef-more-value">{account} · </span> : null}
              {account ? "" : kind === "expense" ? "Paid from, " : "Deposited to, "}
              {severalProperties ? "property, " : ""}
              {existing && bills.data?.series.length ? "recurring, " : ""}flags
            </span>
          </summary>
          <div className="more-body">
            <label className="ef-row">
              <span className="ef-k">{kind === "expense" ? "Paid from" : "Deposited to"}</span>
              <input
                list="account-list"
                value={account}
                onChange={(e) => setAccount(e.target.value)}
                placeholder="e.g. Checking"
              />
              <datalist id="account-list">
                {sugg.data?.accounts.map((a) => (
                  <option key={a.account} value={a.account} />
                ))}
              </datalist>
            </label>
            {severalProperties && (
              <label className="ef-row">
                <span className="ef-k">Property</span>
                <select value={propertyId} onChange={(e) => setPropertyId(Number(e.target.value))}>
                  {overview.properties.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {existing && bills.data && propertyId === existing.property_id && (
              <label className="ef-row">
                <span className="ef-k">Recurring</span>
                <select
                  value={
                    newCadence
                      ? `new:${newCadence}`
                      : String(recurringId === undefined ? (existing.recurring_id ?? "") : (recurringId ?? ""))
                  }
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v.startsWith("new:")) {
                      setNewCadence(Number(v.slice(4)));
                      // out of its current bill first; the new one takes it after the save
                      setRecurringId(existing.recurring_id != null ? null : undefined);
                    } else {
                      setNewCadence(null);
                      setRecurringId(v ? Number(v) : null);
                    }
                  }}
                >
                  <option value="">Not a recurring bill</option>
                  {bills.data.series.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.label}
                      {b.tracked ? "" : " (not tracked)"} · {b.cadence_label.toLowerCase()}
                    </option>
                  ))}
                  <optgroup label="Start a new recurring bill">
                    {NEW_BILL_CADENCES.map(([c, name]) => (
                      <option key={c} value={`new:${c}`}>
                        New {name} bill
                      </option>
                    ))}
                  </optgroup>
                </select>
              </label>
            )}
            <div className="ef-row stack" role="group" aria-label="Flags">
              <span className="ef-k">Flags</span>
              <div className="chips">
                <button
                  type="button"
                  className={`chip ${refund ? "on" : ""}`}
                  aria-pressed={refund}
                  onClick={() => setRefund(!refund)}
                >
                  {kind === "expense" ? "Refund" : "Reversal"}
                </button>
                <button
                  type="button"
                  className={`chip ${needsReview ? "on" : ""}`}
                  aria-pressed={needsReview}
                  onClick={() => setNeedsReview(!needsReview)}
                >
                  Needs review
                </button>
                {kind === "expense" && (
                  <button
                    type="button"
                    className={`chip ${flagged ? "on" : ""}`}
                    aria-pressed={flagged}
                    onClick={() => setFlagged(!flagged)}
                  >
                    Possibly depreciable
                  </button>
                )}
              </div>
              {flagged && (
                <small className="ef-help">
                  The preparer decides whether to depreciate it; the totals don't change.
                </small>
              )}
            </div>
            {needsReview && (
              <label className="ef-row">
                <span className="ef-k">To check</span>
                <input
                  placeholder="What needs checking?"
                  value={reviewNote}
                  onChange={(e) => setReviewNote(e.target.value)}
                />
              </label>
            )}
            {kind === "expense" && flagged && (
              <label className="ef-row">
                <span className="ef-k">Why</span>
                <input
                  placeholder="e.g. couch for the rental, carpet replacement"
                  value={depNote}
                  onChange={(e) => setDepNote(e.target.value)}
                />
              </label>
            )}
          </div>
        </details>
      </div>

      {lookalikes && onOpenEntry && <DuplicateNotice found={lookalikes} onOpen={onOpenEntry} />}
      {extra}
      <div className="form-actions ef-foot">
        {error && <div className="alert error">{error}</div>}
        {onDelete && (
          <button type="button" className="btn danger-outline" onClick={onDelete}>
            Delete
          </button>
        )}
        {existing && (
          <span
            className="meta ef-meta"
            title={[
              existing.created_by && `added by ${existing.created_by}`,
              existing.updated_by && `last edited by ${existing.updated_by}`,
            ]
              .filter(Boolean)
              .join(" · ")}
          >
            #{existing.id} · {existing.source}
            {lastBy
              ? ` · ${existing.updated_by ? "edited" : "added"} by ${lastBy === user.email ? "you" : lastBy}`
              : ""}
          </span>
        )}
        <span className="spacer" />
        {!seed && (
          <button className="btn" disabled={busy} onClick={() => (anotherRef.current = true)}>
            Save &amp; add another
          </button>
        )}
        <button className="btn primary" disabled={busy} onClick={() => (anotherRef.current = false)}>
          {busy ? (receipts.uploading ? "Uploading receipt…" : "Saving…") : seed ? "Save changes" : "Save"}
        </button>
      </div>
    </form>
  );
}

/** The line under the amount after a scan: what was read, and any date it set (the date picks the month). */
function ScanHint({ read, amount, onUse }: { read: ScanRead; amount: string; onUse: (total: number) => void }) {
  if (read.status === "reading")
    return read.downloading ? (
      <>Getting the text reader (about 4.5 MB, first time only), then reading the scan…</>
    ) : (
      <>Reading the scan…</>
    );
  if (read.status === "failed") return <>Couldn't read the scan's text.</>;
  const dated = read.dateSet && read.date ? `date set to ${fmtDate(read.date)}` : "";
  if (read.total === null) return <>No total found on the scan{dated ? `; ${dated}` : ""}.</>;
  if (read.filled) return <>From the scan{dated ? `, ${dated}` : ""}. Check it.</>;
  const typed = Math.round(Number(amount.replace(/[$,\s]/g, "")) * 100);
  if (typed === Math.round(read.total * 100)) return <>Matches the scan{dated ? `; ${dated}` : ""}.</>;
  return (
    <>
      Scan shows {money(read.total)}
      {dated ? ` (${dated})` : ""} ·{" "}
      <button type="button" className="link" onClick={() => onUse(read.total!)}>
        use it
      </button>
    </>
  );
}

const TAX_HELP = {
  direct: "Only for the rental (guests, cleaning, booking fees).",
  indirect: "Benefits the whole property (mortgage, insurance, property tax).",
};

/** Direct or indirect for this entry, starting from the category's default. */
/** Direct / Indirect chips with what each means; also the bulk edit's (`note` replaces the explanation). */
export function TaxChoice({
  value,
  usual,
  onChange,
  note,
}: {
  value: Allocation;
  usual: Allocation;
  onChange: (a: "direct" | "indirect") => void;
  note?: string;
}) {
  return (
    <div className="ef-row stack">
      <span className="ef-k">Tax</span>
      <div className="ef-v">
        <div className="chips" role="radiogroup" aria-label="Tax treatment">
          {(["direct", "indirect"] as const).map((a) => (
            <button
              type="button"
              role="radio"
              key={a}
              aria-checked={value === a}
              className={`chip ${value === a ? "on" : ""}`}
              onClick={() => onChange(a)}
            >
              {a === "direct" ? "Direct" : "Indirect"}
              {usual === a && (
                <>
                  {" "}
                  <span className="optional">default</span>
                </>
              )}
            </button>
          ))}
        </div>
        <small className="ef-help">
          {note ?? (value ? TAX_HELP[value] : "Not set: only for the rental, or the whole property?")}
        </small>
      </div>
    </div>
  );
}
