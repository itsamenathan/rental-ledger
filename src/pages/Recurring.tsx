import { useState } from "react";
import { Link } from "react-router";
import {
  api,
  deleteRecurring,
  trackRecurring,
  updateRecurring,
  type Recurring,
  type RecurringSeries,
  type RecurringSuggestion,
  type Transaction,
  type TxList,
} from "../api.ts";
import { fmtDate, money, monthLabel, monthShort, shiftMonth, thisMonth, todoCount } from "../format.ts";
import { useApi, useConfirm, useSession, useToast, useScopedPath, useProperty } from "../hooks.ts";
import { Modal } from "../lib.tsx";
import TodoBanner from "../components/TodoBanner.tsx";
import HelpLink from "../components/HelpLink.tsx";
import RecurringSuggestionRow from "../components/RecurringSuggestionRow.tsx";

const STATUS: Record<RecurringSeries["status"], { text: string; cls: string }> = {
  ok: { text: "Up to date", cls: "ok" },
  due: { text: "Due now", cls: "info" },
  missing: { text: "Missing", cls: "warn" },
  stopped: { text: "Stopped?", cls: "muted" },
  ignored: { text: "Not tracked", cls: "muted" },
};

/** Last 12 months for one series: paid, missing, not expected. */
function Strip({ s }: { s: RecurringSeries }) {
  const scoped = useScopedPath();
  const end = thisMonth();
  const months = Array.from({ length: 12 }, (_, i) => shiftMonth(end, i - 11));
  const paid = new Map(s.history.map((h) => [h.month, h]));
  const expected = new Set(s.expected_months);
  const missing = new Set(s.missing_months);
  return (
    <span className="strip" aria-label="Last 12 months">
      {months.map((m) => {
        const h = paid.get(m);
        const cls = h ? "paid" : missing.has(m) ? "missing" : expected.has(m) ? "expected" : "none";
        const title = `${monthShort(m)}: ${h ? money(h.amount) : cls === "missing" ? "missing" : cls === "expected" ? "expected" : "not due"}`;
        return (
          <Link key={m} to={scoped(`/months/${m}`)} className={`dot ${cls}`} title={title}>
            <span>{monthLabel(m).slice(0, 1)}</span>
          </Link>
        );
      })}
    </span>
  );
}

export default function RecurringPage() {
  const { path: scoped, qs: pq, key: scope } = useProperty();
  const { overview } = useSession();
  const { data, error, reload } = useApi<Recurring>(`recurring?${pq}`);
  const { canWrite } = useSession();
  const toast = useToast();
  const [editing, setEditing] = useState<RecurringSeries | null>(null);
  const [creating, setCreating] = useState(false);

  const tracked = data?.series.filter((s) => s.status !== "ignored" && s.status !== "stopped") ?? [];
  const inactive = data?.series.filter((s) => s.status === "ignored" || s.status === "stopped") ?? [];
  const suggestions = data?.suggestions ?? [];
  const label = (id: number | null) => data?.series.find((s) => s.id === id)?.label ?? "A recurring transaction";
  const monthDismissals = data?.dismissals.filter((d) => d.month) ?? [];
  const propName = (id: number) => (scope === "all" ? overview.properties.find((p) => p.id === id)?.name : undefined);

  /** Run a change; say so, with Undo, and reload. */
  const act = async (run: () => Promise<unknown>, text: string, undo: () => Promise<unknown>) => {
    try {
      await run();
      toast({
        text,
        kind: "ok",
        action: {
          label: "Undo",
          run: () =>
            void undo().then(
              () => reload(),
              (e) => toast({ text: (e as Error).message, kind: "error" }),
            ),
        },
      });
      void reload();
    } catch (e) {
      toast({ text: (e as Error).message, kind: "error" });
    }
  };
  const setTracked = (s: RecurringSeries, on: boolean) =>
    act(
      () => updateRecurring(s.id, { tracked: on }),
      on ? `Tracking ${s.label} again` : `Stopped tracking ${s.label}`,
      () => updateRecurring(s.id, { tracked: !on }),
    );
  const track = async (s: RecurringSuggestion, asBill: boolean) => {
    let id = 0;
    await act(
      async () => {
        id = (await trackRecurring(s.transaction_ids[0]!, { cadence: s.cadence, tracked: asBill })).id;
      },
      asBill ? `Tracking ${s.label}` : `OK, ${s.label} isn't recurring`,
      () => deleteRecurring(id),
    );
  };
  const undo = async (id: number) => {
    await api(`recurring/dismissals/${id}`, { method: "DELETE" });
    void reload();
  };

  return (
    <div className="page">
      <header className="page-head">
        <h1>
          Recurring <HelpLink topic="recurring" />
        </h1>
        {canWrite && (
          <div className="head-actions">
            <button className="btn primary" onClick={() => setCreating(true)}>
              New recurring transaction
            </button>
          </div>
        )}
      </header>
      <p className="page-intro">
        Transactions you've confirmed, expected on a steady schedule (monthly, quarterly, yearly…). If an expected
        payment doesn't show up, it's flagged here and on To do.
      </p>
      {error && <div className="alert error">{error}</div>}

      {data && data.alerts.length > 0 && (
        <TodoBanner
          items={[todoCount(data.alerts.length, "recurring transaction to check", "recurring transactions to check")]}
        />
      )}

      {data && canWrite && suggestions.length > 0 && (
        <section className="card">
          <h2>Might be recurring</h2>
          <p className="muted small">These payments follow a steady schedule but aren't confirmed yet.</p>
          <ul className="todo-list">
            {suggestions.map((s) => (
              <RecurringSuggestionRow
                key={s.transaction_ids[0]}
                sug={s}
                property={propName(s.property_id)}
                onTrack={(asBill) => void track(s, asBill)}
              />
            ))}
          </ul>
        </section>
      )}

      {data && (
        <section className="card table-card">
          <table className="data-table recurring-table">
            <thead>
              <tr>
                <th>Recurring transaction</th>
                <th>Schedule</th>
                <th className="num">Usually</th>
                <th className="hide-sm">Last</th>
                <th className="hide-sm">Next</th>
                <th className="hide-sm">Last 12 months</th>
                <th>Status</th>
                {canWrite && <th />}
              </tr>
            </thead>
            <tbody>
              {tracked.map((s) => (
                <tr key={s.id}>
                  <td className="rt-name">
                    <Link
                      to={scoped(
                        `/transactions?year=all&category=${s.category_id}${s.vendor ? `&vendor=${encodeURIComponent(s.vendor)}` : ""}`,
                      )}
                    >
                      {s.label}
                    </Link>
                  </td>
                  <td className="nowrap rt-cadence">{s.cadence_label}</td>
                  <td className="num nowrap rt-amount">
                    {s.fixed_amount ? "" : "≈ "}
                    {money(Math.abs(s.typical_amount))}
                  </td>
                  <td className="hide-sm nowrap muted">{fmtDate(s.last_date)}</td>
                  <td className="hide-sm nowrap">{fmtDate(s.next_due)}</td>
                  <td className="hide-sm">
                    <Strip s={s} />
                  </td>
                  <td className="rt-status">
                    <span className={`badge ${STATUS[s.status].cls}`}>{STATUS[s.status].text}</span>
                  </td>
                  {canWrite && (
                    <td className="nowrap rt-edit">
                      <button className="btn small" onClick={() => setEditing(s)}>
                        Edit
                      </button>
                    </td>
                  )}
                </tr>
              ))}
              {tracked.length === 0 && (
                <tr>
                  <td colSpan={8} className="empty">
                    No recurring transactions yet. Payments on a steady schedule show up above for you to confirm.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </section>
      )}

      {data && (inactive.length > 0 || monthDismissals.length > 0) && (
        <section className="card">
          <h2>What you've told it</h2>
          <ul className="plain-list">
            {inactive.map((s) => (
              <li key={s.id}>
                <span>
                  <strong>{s.label}</strong>{" "}
                  <span className="muted small">
                    {s.status === "ignored" ? "not tracked" : `looks like it stopped after ${fmtDate(s.last_date)}`}
                  </span>
                </span>
                {canWrite && (
                  <span className="actions">
                    {s.status === "ignored" ? (
                      <button className="btn small" onClick={() => void setTracked(s, true)}>
                        Track again
                      </button>
                    ) : (
                      <button className="btn small" onClick={() => void setTracked(s, false)}>
                        Stop tracking
                      </button>
                    )}
                    <button className="btn small" onClick={() => setEditing(s)}>
                      Edit
                    </button>
                  </span>
                )}
              </li>
            ))}
            {monthDismissals.map((d) => (
              <li key={d.id}>
                <span>
                  <strong>{label(d.series_id)}</strong>{" "}
                  <span className="muted small">{monthShort(d.month)} marked as fine</span>
                </span>
                {canWrite && (
                  <button className="btn small" onClick={() => void undo(d.id)}>
                    Undo
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {creating && (
        <NewBill
          pq={pq}
          onClose={() => setCreating(false)}
          onDone={() => {
            setCreating(false);
            void reload();
          }}
        />
      )}
      {editing && (
        <EditBill
          bill={editing}
          onClose={() => setEditing(null)}
          onStopTracking={() => {
            setEditing(null);
            void setTracked(editing, !editing.tracked);
          }}
          onDone={() => {
            setEditing(null);
            void reload();
          }}
        />
      )}
    </div>
  );
}

const CADENCES: [number, string][] = [
  [1, "Monthly"],
  [2, "Every 2 months"],
  [3, "Quarterly"],
  [4, "Every 4 months"],
  [6, "Twice a year"],
  [12, "Yearly"],
];

/** A bill's name and schedule; stop tracking it, or delete it (its payments stay). */
function EditBill({
  bill,
  onClose,
  onStopTracking,
  onDone,
}: {
  bill: RecurringSeries;
  onClose: () => void;
  onStopTracking: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  // the name as it shows; saved only when it differs from the latest payment's (else it keeps following it)
  const auto = bill.name ? null : bill.label;
  const [name, setName] = useState(bill.name || bill.label);
  const [cadence, setCadence] = useState(bill.cadence);
  const [busy, setBusy] = useState(false);
  const fail = (e: unknown) => toast({ text: (e as Error).message, kind: "error" });

  const save = async () => {
    const before = { name: bill.name, cadence: bill.cadence };
    setBusy(true);
    try {
      await updateRecurring(bill.id, { name: name.trim() === auto ? "" : name.trim(), cadence });
      toast({
        text: "Saved",
        kind: "ok",
        action: { label: "Undo", run: () => void updateRecurring(bill.id, before).then(onDone, fail) },
      });
      onDone();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (
      !(await confirm({
        title: `Delete ${bill.label}?`,
        message:
          'Your payments stay in Transactions. Deleting the schedule unlinks them and removes its "nothing was due" notes. If they still follow a schedule, they\'re suggested again. To stop being reminded, use Stop tracking instead.',
        confirm: "Delete",
        danger: true,
      }))
    )
      return;
    try {
      await deleteRecurring(bill.id);
      toast({ text: `Deleted ${bill.label}`, kind: "ok" });
      onDone();
    } catch (e) {
      fail(e);
    }
  };

  return (
    <Modal title="Recurring transaction" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <div className="row-2">
          <label>
            Name
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder={bill.label} maxLength={100} />
            <small className="muted">Leave empty to name it after its latest payment.</small>
          </label>
          <label>
            Schedule
            <select value={cadence} onChange={(e) => setCadence(Number(e.target.value))}>
              {CADENCES.map(([c, l]) => (
                <option key={c} value={c}>
                  {l}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="form-actions">
          <button type="button" className="btn danger-outline" onClick={() => void remove()}>
            Delete
          </button>
          <button type="button" className="btn" onClick={onStopTracking}>
            {bill.tracked ? "Stop tracking" : "Track again"}
          </button>
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy}>
            {busy ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** The name a bill takes from an entry, like the server's `labelOf`: vendor · subcategory, else the category. */
function entryLabel(t: Transaction) {
  const parts = [t.vendor.trim(), t.subcategory.trim()].filter(Boolean);
  if (parts.length === 2 && parts[0]!.toLowerCase() === parts[1]!.toLowerCase()) parts.pop();
  return parts.length ? parts.join(" · ") : t.category;
}

/**
 * Start a bill from one of its payments: pick the entry (the ones with the same property, category, vendor and
 * subcategory come along), then its schedule and name.
 */
function NewBill({ pq, onClose, onDone }: { pq: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<Transaction | null>(null);
  const [name, setName] = useState("");
  const [cadence, setCadence] = useState(1);
  const [busy, setBusy] = useState(false);
  const list = useApi<TxList>(
    `transactions?${pq}${q.trim() ? `&q=${encodeURIComponent(q.trim())}` : ""}&sort=date_desc&limit=12`,
  );

  const pick = (t: Transaction) => {
    setPicked(t);
    setName(entryLabel(t));
  };
  const create = async () => {
    if (!picked) return;
    setBusy(true);
    try {
      const auto = entryLabel(picked);
      const { id, entries } = await trackRecurring(picked.id, {
        cadence,
        name: name.trim() === auto ? "" : name.trim(),
      });
      toast({
        text: `Tracking ${name.trim() || auto} (${entries} ${entries === 1 ? "payment" : "payments"})`,
        kind: "ok",
        action: {
          label: "Undo",
          run: () => void deleteRecurring(id).then(onDone, (e) => toast({ text: (e as Error).message, kind: "error" })),
        },
      });
      onDone();
    } catch (e) {
      toast({ text: (e as Error).message, kind: "error" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="New recurring transaction" onClose={onClose} wide>
      {!picked ? (
        <>
          <p className="muted small">
            Pick one of its payments. Other payments with the same category, payee and subcategory join it too.
          </p>
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search name, category, note or amount"
            aria-label="Search transactions"
          />
          <ul className="pick-entries">
            {list.data?.items.map((t) => (
              <li key={t.id}>
                <button type="button" disabled={t.recurring_id != null} onClick={() => pick(t)}>
                  <span className="muted small nowrap">{fmtDate(t.date)}</span>
                  <span className="pick-name">
                    {entryLabel(t)}
                    {t.recurring_id != null && (
                      <small className="muted"> · already a recurring transaction's payment</small>
                    )}
                  </span>
                  <span className="nowrap">{money(t.amount)}</span>
                </button>
              </li>
            ))}
            {list.data && list.data.items.length === 0 && <li className="muted small">No transactions match.</li>}
          </ul>
        </>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <p className="small">
            From <strong>{entryLabel(picked)}</strong>, {money(picked.amount)} on {fmtDate(picked.date)}.{" "}
            <button type="button" className="link small" onClick={() => setPicked(null)}>
              Pick another
            </button>
          </p>
          <div className="row-2">
            <label>
              Name
              <input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} required />
            </label>
            <label>
              Schedule
              <select value={cadence} onChange={(e) => setCadence(Number(e.target.value))}>
                {CADENCES.map(([c, l]) => (
                  <option key={c} value={c}>
                    {l}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="form-actions">
            <span className="spacer" />
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button className="btn primary" disabled={busy}>
              {busy ? "Saving…" : "Create"}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
