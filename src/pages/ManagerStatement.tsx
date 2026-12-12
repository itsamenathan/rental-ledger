import { Fragment, useState, type DragEvent } from "react";
import { apiUrl } from "../portfolio.ts";
import { Link, useNavigate, useParams } from "react-router";
import { api } from "../api.ts";
import { fmtDate, money, monthTitle } from "../format.ts";
import { useApi, useSession, useToast, useScopedPath, useProperty, useWorkingYear, useConfirm } from "../hooks.ts";
import TxEditModal from "../components/TxEditModal.tsx";
import { DuplicateNotice } from "../components/PossibleDuplicates.tsx";
import { MonthNav } from "../components/MonthPicker.tsx";
import { YearSelect } from "../lib.tsx";
import HelpLink from "../components/HelpLink.tsx";
import TodoRow from "../components/TodoRow.tsx";
import type { managerYear, previewManagerMonth } from "../../server/services/manager-statement.ts";
import type { SavedDoc } from "../../server/services/saved-paperwork.ts";
import type { applySavedMonth, SaveResult } from "../../server/services/manager-documents.ts";
import { checkPlace, needsLook, NOTHING_SAVED, type Check } from "../../server/services/manager-check.ts";
import { channelKind } from "../../server/services/provider-words.ts";
import { keepPicks, nextTicks } from "../review-ticks.ts";

// ---------------- types (from the server) ----------------

type Doc = SavedDoc;
type MonthRow = ReturnType<typeof managerYear>["months"][number];
type Review = ReturnType<typeof previewManagerMonth>;
type Applied = ReturnType<typeof applySavedMonth>;
/** What a button adds: the payouts, the invoice lines, or only links the saved files to transactions already there. */
type AddKind = "income" | "lines" | "link";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const CHANNEL_NAMES = { airbnb: "Airbnb", vrbo: "VRBO", direct: "Booked direct", other: null };
const channelName = (c: string) => CHANNEL_NAMES[channelKind(c)] ?? c;
const fileUrl = (d: Doc) => apiUrl(`/api/manager/documents/${d.id}/file`);
const docLabel = (d: Doc) =>
  d.kind === "statement" ? "Owner statement" : `Invoice${d.reference ? ` #${d.reference}` : ""}`;
/** "A", "A and B", "A, B and C". */
const listOf = (items: string[]) =>
  items.length < 3 ? items.join(" and ") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** What an apply did, in the parts that happened: "Added 2 transactions and linked the manager paperwork". */
function doneText(done: Applied) {
  const added = done.created_income.length + done.created_expenses.length;
  const text = listOf(
    [
      added ? `added ${plural(added, "transaction")}` : "",
      done.tagged.length ? `noted the reservation on ${plural(done.tagged.length, "deposit")}` : "",
      done.flagged.length
        ? `flagged ${plural(done.flagged.length, "deposit")} that ${done.flagged.length === 1 ? "differs" : "differ"} from the statement`
        : "",
      done.attachments ? "linked the manager paperwork" : "",
    ].filter(Boolean),
  );
  return capitalize(text);
}

/** The checks that need no action, as a short list under the list they are about. */
function Notes({ checks }: { checks: Check[] }) {
  return checks.length ? (
    <ul className="ms-checks">
      {checks.map((c, i) => (
        <li key={i}>
          <span className={`badge ${c.level}`}>{c.level === "ok" ? "OK" : c.level === "info" ? "Note" : "Check"}</span>{" "}
          {c.text}
        </li>
      ))}
    </ul>
  ) : null;
}

/** The property in the URL; manager paperwork is always per property. */
function useMsProperty() {
  const id = useProperty().single;
  return { id, qs: `property_id=${id}` };
}

const STATUS: Record<MonthRow["status"], { badge: string; text: (m: MonthRow) => string }> = {
  empty: { badge: "muted", text: () => "Nothing saved" },
  done: { badge: "ok", text: () => "All recorded" },
  todo: { badge: "warn", text: (m) => `${plural(m.to_add, "transaction", "transactions")} to add` },
  check: { badge: "warn", text: (m) => `${plural(m.to_check, "thing")} to check` },
  error: { badge: "err", text: () => "Can't read" },
};

// ---------------- upload ----------------

/** Drop zone + file picker that saves files and reports what happened to each. */
function Upload({ month, onSaved }: { month?: string; onSaved: () => void }) {
  const toast = useToast();
  const property = useMsProperty();
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const [results, setResults] = useState<(SaveResult & { file: File })[]>([]);

  const send = async (files: File[], replace = false) => {
    if (!files.length) return;
    setBusy(true);
    try {
      const form = new FormData();
      for (const f of files) form.append("file", f);
      if (replace) form.append("replace", "true");
      if (month) form.append("month", month);
      const res = await api<SaveResult[]>(`manager/documents?${property.qs}`, {
        method: "POST",
        body: form,
      });
      const byName = new Map(files.map((f) => [f.name, f]));
      setResults((prev) => [
        ...prev.filter((p) => !res.some((r) => r.filename === p.filename)),
        ...res.map((r) => ({ ...r, file: byName.get(r.filename)! })),
      ]);
      onSaved();
    } catch (e) {
      toast({ text: (e as Error).message, kind: "error" });
    } finally {
      setBusy(false);
    }
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    void send([...e.dataTransfer.files]);
  };

  return (
    <div>
      <label
        className={`ms-drop${over ? " over" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={onDrop}
      >
        <input
          type="file"
          multiple
          accept=".csv,text/csv,.pdf,application/pdf,.txt,text/plain"
          onChange={(e) => {
            void send([...(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
        <strong>{busy ? "Saving…" : month ? "Add a file to this month" : "Add statements and invoices"}</strong>
        <span className="muted small">
          {month
            ? "Drop the owner statement (CSV) or invoice (PDF) here, or click to choose."
            : "Drop any number of owner statements (CSV) and invoices (PDF) here, or click to choose. Each one is filed under the month it covers."}
        </span>
      </label>
      {results.length > 0 && (
        <ul className="ms-results">
          {results.map((r) => (
            <li key={r.filename}>
              <span className={`badge ${r.status === "error" ? "err" : r.status === "conflict" ? "warn" : "ok"}`}>
                {r.status === "duplicate" ? "Already saved" : r.status[0]!.toUpperCase() + r.status.slice(1)}
              </span>{" "}
              <span className="ms-fname">{r.filename}</span> <span className="muted">{r.message}</span>
              {r.status === "conflict" && (
                <button className="btn small" disabled={busy} onClick={() => void send([r.file], true)}>
                  Replace
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ---------------- year view ----------------

function YearView() {
  const scoped = useScopedPath();
  const { canWrite } = useSession();
  const navigate = useNavigate();
  const [year, setYear] = useWorkingYear();
  const property = useMsProperty();
  const months = useApi<{ months: MonthRow[] }>(`manager/months?year=${year}&${property.qs}`);
  const rows = months.data?.months ?? [];
  const saved = rows.filter((m) => m.status !== "empty");
  const open = saved.filter((m) => m.status !== "done");

  return (
    <div className="page ms">
      <header className="page-head">
        <h1>
          Manager statements <HelpLink topic="manager" />
        </h1>
        <div className="head-actions">
          <YearSelect value={year} onChange={setYear} />
        </div>
      </header>

      {canWrite && (
        <section className="card">
          <Upload onSaved={() => void months.reload()} />
        </section>
      )}

      {saved.length > 0 && (
        <section className={`ms-verdict ${open.length ? "warn" : "ok"}`}>
          <div>
            <h2>
              {open.length
                ? `${plural(open.length, "month")} need${open.length === 1 ? "s" : ""} attention`
                : `${plural(saved.length, "month")} checked: everything is recorded`}
            </h2>
            <p>
              {money(saved.reduce((s, m) => s + m.payouts, 0))} in owner payouts and{" "}
              {money(saved.reduce((s, m) => s + m.invoice_total, 0))} in invoices across the saved months.
            </p>
          </div>
        </section>
      )}

      <section className="card table-card">
        <table className="data-table ms-months">
          <thead>
            <tr>
              <th>Month</th>
              <th>Files</th>
              <th className="num">Owner payouts</th>
              <th className="num">Invoice</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((m) => (
              <tr
                key={m.month}
                className={m.status === "empty" ? "excluded" : "clickable"}
                onClick={() => m.status !== "empty" && navigate(scoped(`/statement/${m.month}`))}
              >
                <td>
                  {m.status === "empty" ? (
                    monthTitle(m.month)
                  ) : (
                    <Link to={scoped(`/statement/${m.month}`)}>{monthTitle(m.month)}</Link>
                  )}
                </td>
                <td className="muted small">
                  {[m.statement ? "Statement" : "", m.invoices.length ? plural(m.invoices.length, "invoice") : ""]
                    .filter(Boolean)
                    .join(" + ") || "—"}
                </td>
                <td className="num">{m.status === "empty" ? "" : money(m.payouts)}</td>
                <td className="num">{m.status === "empty" ? "" : money(m.invoice_total)}</td>
                <td>
                  <span
                    className={`badge ${STATUS[m.status].badge}`}
                    title={m.status === "error" ? m.error : undefined}
                  >
                    {STATUS[m.status].text(m)}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {months.error && <p className="neg ms-foot">{months.error}</p>}
      </section>
    </div>
  );
}

// ---------------- month view ----------------

function MonthView({ month }: { month: string }) {
  const scoped = useScopedPath();
  const { canWrite } = useSession();
  const toast = useToast();
  const confirm = useConfirm();
  const [subcategory, setSubcategory] = useState("");
  const [applied, setApplied] = useState("");
  const property = useMsProperty();
  const query = [property.qs, applied ? `subcategory=${encodeURIComponent(applied)}` : ""].filter(Boolean).join("&");
  const review = useApi<Review>(`manager/months/${month}${query ? `?${query}` : ""}`);
  const p = review.data;
  const documents = p?.documents ?? [];

  const [incomeSel, setIncomeSel] = useState<Set<string>>(new Set());
  const [lineSel, setLineSel] = useState<Set<string>>(new Set());
  const [lineCat, setLineCat] = useState<Record<string, number>>({});
  const [attach, setAttach] = useState(true);
  const [busy, setBusy] = useState<AddKind | null>(null);
  const [done, setDone] = useState<Applied | null>(null);
  const [moving, setMoving] = useState<Record<number, string>>({});
  const [openTx, setOpenTx] = useState<number | null>(null);
  const [explaining, setExplaining] = useState<{ key: string } | null>(null);
  const explain = async (key: string, note: string | null) => {
    try {
      await api(`manager/months/${month}/explained?${property.qs}`, {
        method: note === null ? "DELETE" : "POST",
        json: note === null ? { key } : { key, note },
      });
      setExplaining(null);
      reload();
    } catch (e) {
      toast({ text: (e as Error).message, kind: "error" });
    }
  };
  /** "Repeat charge" (phrase) or flag it again (id). */
  const recurs = async (target: { phrase: string } | { id: number }) => {
    try {
      if ("id" in target) await api(`manager/repeat-dismissals/${target.id}`, { method: "DELETE" });
      else await api(`manager/repeat-dismissals?${property.qs}`, { method: "POST", json: target });
      reload();
    } catch (e) {
      toast({ text: (e as Error).message, kind: "error" });
    }
  };
  /** A badge that opens the transaction it refers to. */
  const txLink = (id: number | undefined, tone: string, text: string, key?: number) =>
    id ? (
      <button
        key={key}
        type="button"
        className={`badge ${tone} ms-link`}
        onClick={() => setOpenTx(id)}
        title="Open transaction"
      >
        {text}
      </button>
    ) : (
      <span key={key} className={`badge ${tone}`}>
        {text}
      </span>
    );

  // The first review ticks everything that's missing. A later one (after an Add) keeps what you unticked and the
  // categories you picked, so adding one section doesn't undo your choices in the other.
  const [ticked, setTicked] = useState<Review | null>(null);
  if (p && p !== ticked) {
    setTicked(p);
    const incomeOpen = (r: Review) => r.income.filter((i) => i.status === "missing").map((i) => i.reservation_id);
    const linesOpen = (r: Review) => r.lines.filter((l) => l.status !== "exists").map((l) => l.key);
    setIncomeSel(nextTicks(ticked && new Set(incomeOpen(ticked)), incomeSel, incomeOpen(p)));
    setLineSel(
      nextTicks(
        ticked && new Set(linesOpen(ticked)),
        lineSel,
        linesOpen(p),
        p.lines.filter((l) => l.status === "missing").map((l) => l.key),
      ),
    );
    setLineCat(keepPicks(lineCat, linesOpen(p)));
    setSubcategory((s) => s || p.subcategory);
  }

  const reload = () => void review.reload();
  const toggle = <T,>(set: Set<T>, v: T, on: boolean) => {
    const n = new Set(set);
    if (on) n.add(v);
    else n.delete(v);
    return n;
  };

  const apply = async (kind: AddKind) => {
    if (!p) return;
    const lineKeys = kind === "lines" ? [...lineSel] : [];
    const needCat = p.lines.filter((l) => lineKeys.includes(l.key) && !l.category_id && !lineCat[l.key]);
    if (needCat.length)
      return toast({ text: `Pick a category for "${needCat[0]!.item}" (or untick it)`, kind: "error" });
    setBusy(kind);
    try {
      const overrides: Record<string, { category: number }> = {};
      for (const k of lineKeys) if (lineCat[k]) overrides[k] = { category: lineCat[k]! };
      const res = await api<Applied>(`manager/months/${month}/apply`, {
        method: "POST",
        json: {
          property_id: property.id,
          subcategory: p.subcategory,
          attach: kind === "link" || attach,
          create_income: kind === "income" ? [...incomeSel] : [],
          create_lines: lineKeys,
          overrides,
        },
      });
      setDone(res);
      const added = res.created_expenses.length + res.created_income.length;
      toast({
        text:
          kind === "link"
            ? `Linked manager paperwork to ${plural(p.summary.to_link, "transaction")}`
            : `Added ${plural(added, "transaction")}`,
        kind: "ok",
      });
      reload();
    } catch (e) {
      toast({ text: (e as Error).message, kind: "error" });
    } finally {
      setBusy(null);
    }
  };

  const removeDoc = async (d: Doc) => {
    if (
      !(await confirm({
        title: "Remove this document?",
        message: `${d.filename} will be removed. Transactions already added stay as they are.`,
        confirm: "Remove",
        danger: true,
      }))
    )
      return;
    try {
      await api(`manager/documents/${d.id}`, { method: "DELETE" });
      reload();
    } catch (e) {
      toast({ text: (e as Error).message, kind: "error" });
    }
  };
  const moveDoc = async (d: Doc) => {
    const to = moving[d.id];
    if (!to || to === d.month) return;
    try {
      await api(`manager/documents/${d.id}`, { method: "PATCH", json: { month: to } });
      toast({ text: `Moved to ${monthTitle(to)}`, kind: "ok" });
      setMoving({});
      reload();
    } catch (e) {
      toast({ text: (e as Error).message, kind: "error" });
    }
  };

  const income = p?.income ?? [];
  const recorded = income.filter((i) => i.status !== "missing");
  const lines = p?.lines ?? [];
  const linesDone = lines.filter((l) => l.status === "exists");
  const missingCount = p?.summary.to_add ?? 0;
  const toLink = p?.summary.to_link ?? 0;
  const unlinked = p?.unlinked_documents ?? [];
  const toLook = (p?.checks ?? []).filter(needsLook);
  const explained = (p?.checks ?? []).filter((c) => c.explained);
  const recurring = p?.repeat_dismissals ?? [];
  // Checks that need no action sit under the list they are about (manager-check.ts says which, or none).
  const quiet = (p?.checks ?? []).filter((c) => !needsLook(c) && !c.explained);
  const payoutChecks = quiet.filter((c) => checkPlace(c.kind) === "payouts");
  const invoiceChecks = quiet.filter((c) => checkPlace(c.kind) === "invoice");
  const multiInvoice = (p?.invoices.length ?? 0) > 1;

  return (
    <div className="page ms">
      <header className="page-head">
        <MonthNav ym={month} to={(m) => scoped(`/statement/${m}`)} help="manager" />
        <div className="head-actions">
          <Link to={scoped("/statement")} className="btn">
            All months
          </Link>
        </div>
      </header>

      <section className="card">
        <h2>Files</h2>
        {documents.length ? (
          <ul className="ms-docs">
            {documents.map((d) => (
              <li key={d.id}>
                <div>
                  <a href={fileUrl(d)} target="_blank" rel="noreferrer">
                    {docLabel(d)}
                  </a>
                  <div className="muted small">
                    {d.filename} · saved {fmtDate(d.created_at.slice(0, 10))}
                  </div>
                </div>
                {canWrite && (
                  <div className="ms-doc-actions">
                    <input
                      type="month"
                      aria-label={`Month for ${d.filename}`}
                      value={moving[d.id] ?? d.month}
                      onChange={(e) => setMoving({ ...moving, [d.id]: e.target.value })}
                    />
                    {moving[d.id] && moving[d.id] !== d.month && (
                      <button className="btn small" onClick={() => void moveDoc(d)}>
                        Move
                      </button>
                    )}
                    <button className="btn small danger-outline" onClick={() => void removeDoc(d)}>
                      Remove
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">Nothing saved for this month yet.</p>
        )}
        {canWrite && <Upload month={month} onSaved={reload} />}
      </section>

      {review.error && review.errorCode !== NOTHING_SAVED && <div className="alert error">{review.error}</div>}

      {p && documents.length > 0 && (
        <>
          <section className={`ms-verdict ${missingCount || toLook.length ? "warn" : "ok"}`} aria-live="polite">
            <div>
              <h2>
                {missingCount
                  ? `${plural(missingCount, "transaction")} to add`
                  : toLook.length
                    ? `Recorded, with ${plural(toLook.length, "thing")} to check`
                    : "Everything is recorded"}
              </h2>
              <p>
                {[
                  income.length ? `${recorded.length} of ${plural(income.length, "deposit")} recorded` : "",
                  lines.length ? `${linesDone.length} of ${plural(lines.length, "invoice line")} recorded` : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
              {canWrite && missingCount > 0 && (
                <p className="small">Tick what to add in each list, then use the button at the bottom of that list.</p>
              )}
            </div>
          </section>

          {done && (
            <div className="alert ok">
              <p>{doneText(done)}.</p>
            </div>
          )}

          {toLook.length > 0 && (
            <section className="card">
              <h2>Needs a look</h2>
              <ul className="todo-list">
                {toLook.map((c, i) => (
                  <TodoRow
                    key={c.key ?? i}
                    note={c.text}
                    below={
                      explaining?.key === c.key && (
                        <ExplainForm
                          onSave={(note) => void explain(c.key!, note)}
                          onCancel={() => setExplaining(null)}
                        />
                      )
                    }
                  >
                    {canWrite && c.key && explaining?.key !== c.key && (
                      <button className="btn small" onClick={() => setExplaining({ key: c.key! })}>
                        Mark as explained
                      </button>
                    )}
                    {canWrite && c.phrase && explaining?.key !== c.key && (
                      <button
                        className="btn small"
                        title={`Never flag “${c.phrase}” as billed again on this property's invoices`}
                        onClick={() => void recurs({ phrase: c.phrase! })}
                      >
                        Repeat charge
                      </button>
                    )}
                  </TodoRow>
                ))}
              </ul>
            </section>
          )}

          {(explained.length > 0 || recurring.length > 0) && (
            <section className="card">
              <h2>Explained</h2>
              <ul className="todo-list">
                {recurring.map((r) => (
                  <TodoRow
                    key={`recurs-${r.id}`}
                    note={
                      <>
                        <span className="muted">
                          “{r.phrase}” was billed again, and you marked it as a repeat charge.
                        </span>{" "}
                        Not flagged on this property's invoices.
                      </>
                    }
                  >
                    {canWrite && (
                      <button className="btn small" onClick={() => void recurs({ id: r.id })}>
                        Flag again
                      </button>
                    )}
                  </TodoRow>
                ))}
                {explained.map((c) => (
                  <TodoRow
                    key={c.key}
                    note={
                      <>
                        <span className="muted">{c.text}</span>
                        <br />
                        {c.explained!.note ? `“${c.explained!.note}”` : "Marked as explained"} ·{" "}
                        {fmtDate(c.explained!.at.slice(0, 10))}
                      </>
                    }
                  >
                    {canWrite && (
                      <button className="btn small" onClick={() => void explain(c.key!, null)}>
                        Reopen
                      </button>
                    )}
                  </TodoRow>
                ))}
              </ul>
            </section>
          )}

          {income.length > 0 && (
            <section className="card table-card">
              <details className="ms-block" open={income.length > recorded.length}>
                <summary>
                  <span className="ms-title">Owner payouts</span>
                  <span className="ms-sum">
                    {recorded.length} of {plural(income.length, "deposit")} recorded ·{" "}
                    {money(income.reduce((s, i) => s + i.payout, 0))}
                  </span>
                </summary>
                <table className="data-table">
                  <tbody>
                    {income.map((r) => (
                      <Fragment key={r.reservation_id}>
                        <tr>
                          <td className="ms-pick">
                            {r.status === "missing" && canWrite && (
                              <input
                                type="checkbox"
                                aria-label={`Add the deposit for the reservation starting ${r.check_in}`}
                                checked={incomeSel.has(r.reservation_id)}
                                onChange={(e) => setIncomeSel(toggle(incomeSel, r.reservation_id, e.target.checked))}
                              />
                            )}
                          </td>
                          <td>
                            {fmtDate(r.check_in)} – {fmtDate(r.check_out)}
                            <div className="muted small">
                              {plural(r.nights, "night")} · {channelName(r.channel)} · #{r.reservation_id}
                            </div>
                          </td>
                          <td className="num">{money(r.payout)}</td>
                          <td className="ms-status">
                            {r.status === "matched" &&
                              r.transactions?.map((t, i) =>
                                txLink(
                                  t.id,
                                  "ok",
                                  r.transactions!.length > 1
                                    ? `${i === 0 ? "Deposit" : "Balance"} ${fmtDate(t.date)}`
                                    : `Recorded ${fmtDate(t.date)}`,
                                  t.id,
                                ),
                              )}
                            {r.status === "differs" &&
                              txLink(
                                r.transactions?.[0]?.id,
                                "warn",
                                `${money(r.transactions?.[0]?.amount)} deposited ${fmtDate(r.transaction_date ?? "")} (${r.difference! > 0 ? "+" : ""}${money(r.difference)})`,
                              )}
                            {r.status === "missing" && (
                              <span className={`badge ${incomeSel.has(r.reservation_id) ? "warn" : "err"}`}>
                                {incomeSel.has(r.reservation_id) ? "Will add" : "Not found"}
                              </span>
                            )}
                            {r.status === "batched" && (
                              <span
                                className="badge muted"
                                title="Paid through Stripe, combined with other reservations"
                              >
                                Paid via Stripe
                              </span>
                            )}
                          </td>
                        </tr>
                        {r.possible_duplicates && (
                          <tr className="ms-dup">
                            <td />
                            <td colSpan={3}>
                              <DuplicateNotice found={r.possible_duplicates} onOpen={setOpenTx} action="add it" />
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </details>
              <Notes checks={payoutChecks} />
              {income.some((i) => i.status === "missing") && (
                <p className="muted small ms-foot">
                  New deposits are dated two days after check-in and flagged for review, because the statement doesn't
                  say when the money arrived.
                </p>
              )}
              {p.unlisted_income.length > 0 && (
                <p className="muted small ms-foot">
                  Deposits in {monthTitle(month)} that no saved statement explains:{" "}
                  {p.unlisted_income.map((u) => `${fmtDate(u.date)} ${money(u.amount)}`).join(", ")}.
                </p>
              )}
              {canWrite && income.some((i) => i.status === "missing") && (
                <div className="ms-add">
                  <button
                    className="btn small primary"
                    disabled={busy !== null || incomeSel.size === 0}
                    onClick={() => void apply("income")}
                  >
                    {busy === "income" ? "Adding…" : `Add ${plural(incomeSel.size, "transaction")}`}
                  </button>
                </div>
              )}
            </section>
          )}

          {lines.length > 0 && (
            <section className="card table-card">
              <details className="ms-block" open={lines.length > linesDone.length}>
                <summary>
                  <span className="ms-title">
                    {multiInvoice ? "Invoices" : `Invoice${p.invoices[0]?.number ? ` #${p.invoices[0].number}` : ""}`}
                  </span>
                  <span className="ms-sum">
                    {linesDone.length} of {lines.length} recorded · {money(lines.reduce((s, l) => s + l.amount, 0))}
                    {!multiInvoice && p.invoices[0]?.paid ? ` · paid ${fmtDate(p.invoices[0].paid)}` : ""}
                  </span>
                </summary>
                <table className="data-table">
                  <tbody>
                    {lines.map((l) => (
                      <Fragment key={l.key}>
                        <tr className={l.status === "exists" ? "excluded" : ""}>
                          <td className="ms-pick">
                            {l.status !== "exists" && canWrite && (
                              <input
                                type="checkbox"
                                aria-label={`Add ${l.item}`}
                                checked={lineSel.has(l.key)}
                                onChange={(e) => setLineSel(toggle(lineSel, l.key, e.target.checked))}
                              />
                            )}
                          </td>
                          <td>
                            {l.item}
                            {multiInvoice && <span className="muted small"> · #{l.invoice}</span>}
                            {l.description && <div className="muted small">{l.description}</div>}
                          </td>
                          <td className="num">{money(l.amount)}</td>
                          <td className="ms-status">
                            {l.status === "exists" ? (
                              txLink(l.transaction_id, "ok", `Recorded · ${l.ledger_category ?? l.category}`)
                            ) : (
                              <select
                                value={lineCat[l.key] ?? l.category_id ?? ""}
                                onChange={(e) => setLineCat({ ...lineCat, [l.key]: Number(e.target.value) })}
                                aria-label={`Category for ${l.item}`}
                              >
                                <option value="">Choose a category…</option>
                                {p.categories.map((c) => (
                                  <option key={c.id} value={c.id}>
                                    {c.name}
                                  </option>
                                ))}
                              </select>
                            )}
                          </td>
                        </tr>
                        {l.possible_duplicates && (
                          <tr className="ms-dup">
                            <td />
                            <td colSpan={3}>
                              <DuplicateNotice found={l.possible_duplicates} onOpen={setOpenTx} action="add it" />
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </details>
              <Notes checks={invoiceChecks} />
              {lineSel.size > 0 && (
                <p className="muted small ms-foot">
                  New lines are dated {fmtDate(lines[0]?.date ?? "")}, the end of the month.
                </p>
              )}
              {canWrite && (
                <div className="ms-add">
                  <div className="ms-settings">
                    <label>
                      Filed under
                      <input
                        value={subcategory}
                        placeholder="The manager's name"
                        onChange={(e) => setSubcategory(e.target.value)}
                      />
                    </label>
                    {subcategory !== p.subcategory && (
                      <button className="btn small" onClick={() => setApplied(subcategory)}>
                        Check again
                      </button>
                    )}
                    <label className="check">
                      <input type="checkbox" checked={attach} onChange={(e) => setAttach(e.target.checked)} /> Attach
                      the invoice and statement to their transactions
                    </label>
                  </div>
                  {lines.some((l) => l.status !== "exists") && (
                    <button
                      className="btn small primary"
                      disabled={busy !== null || lineSel.size === 0}
                      onClick={() => void apply("lines")}
                    >
                      {busy === "lines" ? "Adding…" : `Add ${plural(lineSel.size, "transaction")}`}
                    </button>
                  )}
                </div>
              )}
            </section>
          )}

          {canWrite && toLink > 0 && (
            <section className="card ms-link-card">
              <span>
                {capitalize(
                  listOf(unlinked.map((d) => (d.kind === "statement" ? "the owner statement" : docLabel(d)))),
                )}{" "}
                {unlinked.length === 1 ? "isn't" : "aren't"} linked to {plural(toLink, "transaction")} yet.
              </span>
              <button className="btn small primary" disabled={busy !== null} onClick={() => void apply("link")}>
                {busy === "link" ? "Linking…" : `Link manager paperwork to ${plural(toLink, "transaction")}`}
              </button>
            </section>
          )}
        </>
      )}
      {openTx && <TxEditModal id={openTx} onClose={() => setOpenTx(null)} onChanged={reload} />}
    </div>
  );
}

function ExplainForm({ onSave, onCancel }: { onSave: (note: string) => void; onCancel: () => void }) {
  const [note, setNote] = useState("");
  return (
    <form
      className="ms-explain-form"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(note.trim());
      }}
    >
      <input
        autoFocus
        placeholder="What's the explanation? (optional)"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        aria-label="Explanation"
      />
      <button className="btn small primary">Save</button>
      <button type="button" className="btn small" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

export default function ManagerStatement() {
  const { month } = useParams();
  return month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? <MonthView key={month} month={month} /> : <YearView />;
}
