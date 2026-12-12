import { useState, type FormEvent } from "react";
import type {
  loans,
  statements,
  payments,
  saveLoan,
  saveStatement,
  deleteLoan,
} from "../../server/services/mortgage.ts";
import { project, rankPayments } from "../../server/services/mortgage-values.ts";
import { api } from "../api.ts";
import { useApi, useProperty, useSession, useToast } from "../hooks.ts";
import { useAuditedWrite } from "../audited-write.ts";
import { money, monthTitle } from "../format.ts";
import { Modal } from "../lib.tsx";
import HelpLink from "../components/HelpLink.tsx";
import { CumulativeChart } from "../components/Charts.tsx";
import "./mortgage.css";

type Loan = ReturnType<typeof loans>[number];
type Detail = ReturnType<typeof statements>;
type Statement = Detail["list"][number];
type Editor = { kind: "loan"; loan?: Loan } | { kind: "statement"; row?: Statement; data: Detail };
const dollars = (n: number | null) => money(n === null ? null : n / 100);
const inputAmount = (n?: number | null) => (n == null ? "" : (n / 100).toFixed(2));
function cents(value: string) {
  if (!value) return null;
  if (!/^-?(?:\d+|\d*\.\d{1,2})$/.test(value)) throw Error("Enter amounts in dollars and cents.");
  return Math.round(Number(value) * 100);
}
export default function Mortgage() {
  const { property, id } = useProperty();
  if (!property?.track_mortgage)
    return (
      <div className="page">
        <h1>
          Mortgage <HelpLink topic="mortgage" />
        </h1>
        <p className="muted">
          {id ? "Turn on Track mortgage in property settings." : "Choose a property to see its mortgages."}
        </p>
      </div>
    );
  return <Book key={property.id} />;
}
function Book() {
  const { qs } = useProperty(),
    { canWrite } = useSession(),
    toast = useToast();
  const all = useApi<Loan[]>("mortgage/loans?" + qs);
  const [selected, pick] = useState<number>();
  const [editor, open] = useState<Editor | null>(null);
  const [busy, setBusy] = useState(false);
  const active = all.data?.filter((x) => !x.closed) ?? [],
    closed = all.data?.filter((x) => x.closed) ?? [];
  const loan = all.data?.find((x) => x.id === selected) ?? active[0];
  const path = loan ? "mortgage/statements?" + qs + "&loan_id=" + loan.id : null;
  const result = useApi<Detail>(path);
  const detail = path && result.dataPath === path ? result.data : null;
  const saved = useAuditedWrite(() => Promise.all([all.reload(), result.reload()]));
  const removedLoan = useAuditedWrite(all.reload);
  async function write(endpoint: string, json: unknown, message: string) {
    setBusy(true);
    try {
      const r = await api<ReturnType<typeof saveLoan | typeof saveStatement | typeof deleteLoan>>(
        "mortgage/" + endpoint + "?" + qs,
        { method: "POST", json },
      );
      if ("loan" in r) pick(r.loan.closed ? undefined : r.loan.id);
      open(null);
      const notify = endpoint === "loans/delete" ? removedLoan : saved;
      notify(
        r.audit_id,
        "updated" in r && r.updated ? "Updated the existing statement for " + monthTitle(r.statement.month) : message,
      );
    } catch (e) {
      toast({ kind: "error", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }
  const close = () => open(null);
  return (
    <div className="page mortgage">
      <header className="page-head">
        <h1>
          Mortgage <HelpLink topic="mortgage" />
        </h1>
        <div className="head-actions">
          {active.length > 0 && (active.length > 1 || loan?.closed) && (
            <select aria-label="Loan" value={loan?.id} onChange={(e) => pick(Number(e.target.value))}>
              {[...active, ...closed].map((x) => (
                <option key={x.id} value={x.id}>
                  {x.nickname}
                  {x.closed ? " (closed)" : ""}
                </option>
              ))}
            </select>
          )}
          {canWrite && (
            <button className={loan ? "btn" : "btn primary"} onClick={() => open({ kind: "loan" })}>
              Add a mortgage
            </button>
          )}
          {canWrite && detail && !loan?.closed && (
            <button className="btn primary" onClick={() => open({ kind: "statement", data: detail })}>
              Add statement
            </button>
          )}
        </div>
      </header>
      {(all.error || result.error) && <div className="alert error">{all.error || result.error}</div>}
      {(!all.data || (loan && !detail)) && !all.error && !result.error && <p className="muted">Loading…</p>}
      {all.data?.length === 0 && (
        <div className="card">
          <h2>Add a mortgage</h2>
          <p>
            Enter the loan terms and monthly statements to track principal, interest, escrow and the estimated payoff
            date.
          </p>
        </div>
      )}
      {loan && detail && (
        <LoanView
          key={loan.id}
          data={detail}
          open={open}
          busy={busy}
          toggle={() =>
            void write("loans", { ...loan, closed: !loan.closed }, loan.closed ? "Loan reopened" : "Loan closed")
          }
        />
      )}
      {closed.length > 0 && (
        <details className="card">
          <summary>Paid off / closed ({closed.length})</summary>
          {closed.map((x) => (
            <p key={x.id}>
              <button className="link" onClick={() => pick(x.id)}>
                {x.nickname}
              </button>
            </p>
          ))}
        </details>
      )}
      {editor && <EditorModal editor={editor} close={close} write={write} busy={busy} />}
    </div>
  );
}
function LoanView({
  data,
  open,
  toggle,
  busy,
}: {
  data: Detail;
  open: (e: Editor) => void;
  toggle: () => void;
  busy: boolean;
}) {
  const { canWrite } = useSession();
  const { terms: x, list, projection } = data,
    latest = list[0];
  const [extra, setExtra] = useState("");
  const extraCents = Math.round(Number(extra) * 100);
  const alternative =
    latest && extraCents > 0 && Number.isSafeInteger(extraCents)
      ? project(latest.balance_cents, latest.effective_rate, x.payment_cents + extraCents, latest.month)
      : null;
  const history = [...list].reverse();
  return (
    <>
      <section className="card">
        <div className="mortgage-line">
          <h2>
            {x.nickname}
            {x.closed ? " · Closed" : ""}
          </h2>
          {canWrite && (
            <div className="actions">
              <button className="btn small" onClick={() => open({ kind: "loan", loan: x })}>
                Edit loan
              </button>
              <button className="btn small" disabled={busy} onClick={toggle}>
                {x.closed ? "Reopen" : latest?.balance_cents === 0 ? "Mark paid off" : "Close loan"}
              </button>
            </div>
          )}
        </div>
        <p className="muted">
          {[
            x.lender,
            dollars(x.original_cents) + " original",
            x.rate + "% starting rate",
            x.term_months + " months",
            "First payment " + x.first_payment,
            dollars(x.payment_cents) + " monthly principal and interest",
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
        {latest ? (
          <>
            <dl className="mortgage-summary">
              {Object.entries({
                "Loan balance": dollars(latest.balance_cents),
                "Principal paid": dollars(data.principal_cents),
                "Interest paid": dollars(data.interest_cents),
                "Interest this year": dollars(data.year_interest_cents),
                "Escrow balance": dollars(latest.escrow_balance_cents),
                "Estimated payoff": !latest.balance_cents
                  ? "Paid off"
                  : x.closed || !projection
                    ? "—"
                    : monthTitle(projection.payoff_month),
              }).map(([label, value]) => (
                <div key={label}>
                  <dt className="muted small">{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
            {!x.closed && latest.balance_cents > 0 && (
              <>
                <p>
                  As of {latest.date} at {latest.effective_rate}% ·{" "}
                  {projection
                    ? projection.months + " months left · " + dollars(projection.interest_cents) + " interest remaining"
                    : "This payment doesn’t pay the loan down."}
                </p>
                <div className="mortgage-line">
                  <label>
                    What if I add this much each month? ($)
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      placeholder="0.00"
                      value={extra}
                      onChange={(e) => setExtra(e.target.value)}
                    />
                  </label>
                  <output aria-live="polite">
                    {alternative
                      ? monthTitle(alternative.payoff_month) +
                        (projection
                          ? " · Save " +
                            dollars(projection.interest_cents - alternative.interest_cents) +
                            " in interest"
                          : "")
                      : extraCents > 0
                        ? "This payment doesn’t pay the loan down."
                        : "Try an extra payment without saving it."}
                  </output>
                </div>
              </>
            )}
          </>
        ) : (
          <p>Add the first statement to see balances and a payoff estimate.</p>
        )}
      </section>
      {latest && (
        <>
          <section className="card">
            <h2>Balance over time</h2>
            <CumulativeChart
              balanceHistory
              key={list.length}
              monthlyLabel="Mortgage balance"
              months={history.map((r) => r.month)}
              series={[{ role: "current", label: "Balance", values: history.map((r) => r.balance_cents / 100) }]}
            />
          </section>
          <section className="card">
            <h2>Statements</h2>
            <table className="data-table mortgage-list">
              <thead>
                <tr>
                  {["Date", "Payment", "Principal", "Interest", "Escrow", "Balance", "Details"].map((label) => (
                    <th key={label}>{label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {list.map((r) => (
                  <tr key={r.id}>
                    <td data-label="Date">{r.date}</td>
                    {Object.entries({
                      Payment: r.total_cents,
                      Principal: r.principal_cents,
                      Interest: r.interest_cents,
                      Escrow: r.escrow_cents,
                      Balance: r.balance_cents,
                    }).map(([label, value]) => (
                      <td className="num" data-label={label} key={label}>
                        {dollars(value)}
                      </td>
                    ))}
                    <td>
                      <div className="actions">
                        <details>
                          <summary>
                            {r.effective_rate}%{r.transaction_id ? " · Linked" : ""}
                          </summary>
                          <p>
                            Escrow balance {dollars(r.escrow_balance_cents)} · Extra principal {dollars(r.extra_cents)}{" "}
                            · Fees {dollars(r.fees_cents)}
                          </p>
                          {r.transaction_id && (
                            <p>
                              {r.vendor} · {dollars(r.linked_cents)}
                            </p>
                          )}
                        </details>
                        {canWrite && (
                          <button className="btn small" onClick={() => open({ kind: "statement", row: r, data })}>
                            Edit
                          </button>
                        )}
                      </div>
                      {r.warnings.map((w) => (
                        <p className="small" role="status" key={w}>
                          {w}
                        </p>
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </>
      )}
    </>
  );
}

function EditorModal({
  editor,
  close,
  write,
  busy,
}: {
  editor: Editor;
  close: () => void;
  write: (endpoint: string, json: unknown, message: string) => Promise<void>;
  busy: boolean;
}) {
  const loan = editor.kind === "loan" ? editor.loan : undefined;
  const row = editor.kind === "statement" ? editor.row : undefined;
  const [error, fail] = useState("");
  const [date, setDate] = useState(row?.date ?? "");
  const [total, setTotal] = useState(inputAmount(row?.total_cents));
  const data = editor.kind === "statement" ? editor.data : null;
  const existing = data?.list.find((r) => r.month === date.slice(0, 7));
  const previous = data?.list.find((r) => r.month < date.slice(0, 7) && r.id !== row?.id);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const value = (name: string) => {
      const field = form.get(name);
      return typeof field === "string" ? field.trim() : "";
    };
    const amount = (name: string) => {
      const n = cents(value(name));
      if (n !== null && n < 0 && name !== "held") throw Error("Only the escrow balance can be negative.");
      return n;
    };
    try {
      if (data && Number(total) < 0) throw Error("Enter the payment as a positive amount.");
      if (!data)
        void write(
          "loans",
          {
            id: loan?.id,
            nickname: value("nickname"),
            lender: value("lender") || null,
            original_cents: amount("original"),
            payment_cents: amount("payment"),
            rate: Number(value("rate")),
            term_months: Number(value("term")),
            first_payment: value("first"),
          },
          "Loan saved",
        );
      else
        void write(
          "statements",
          {
            id: row?.id,
            loan_id: data.terms.id,
            date,
            total_cents: cents(total),
            principal_cents: amount("principal"),
            interest_cents: amount("interest"),
            escrow_cents: amount("escrow"),
            balance_cents: amount("balance"),
            escrow_balance_cents: amount("held"),
            extra_cents: amount("extra"),
            fees_cents: amount("fees"),
            rate: value("rate") ? Number(value("rate")) : null,
            transaction_id: form.has("payment_id") ? Number(value("payment_id")) || null : undefined,
          },
          "Statement saved",
        );
    } catch (e) {
      fail((e as Error).message);
    }
  };
  const field = (label: string, name: string, n?: number | null, optional = false) => (
    <label>
      {label} ($)
      <input name={name} required={!optional} inputMode="decimal" defaultValue={inputAmount(n)} />
    </label>
  );
  return (
    <Modal
      title={data ? (row ? "Edit statement" : "Add statement") : loan ? "Edit loan" : "Add a mortgage"}
      onClose={close}
    >
      <form onSubmit={submit}>
        {error && <div className="alert error">{error}</div>}
        {!data ? (
          <>
            <label>
              Nickname
              <input name="nickname" required maxLength={120} defaultValue={loan?.nickname} />
            </label>
            <label>
              Lender (optional)
              <input name="lender" maxLength={120} defaultValue={loan?.lender ?? ""} />
            </label>
            <div className="row-2">
              {field("Original loan", "original", loan?.original_cents)}
              <label>
                Starting rate (%)
                <input type="number" step="any" required min="0" max="100" name="rate" defaultValue={loan?.rate} />
              </label>
            </div>
            <div className="row-2">
              <label>
                Term (months)
                <input name="term" type="number" min="1" required defaultValue={loan?.term_months} />
              </label>
              <label>
                First payment
                <input name="first" type="date" required defaultValue={loan?.first_payment} />
              </label>
            </div>
            {field("Monthly principal and interest", "payment", loan?.payment_cents)}
          </>
        ) : (
          <>
            <div className="row-2">
              <label>
                Statement date
                <input type="date" required value={date} onChange={(e) => setDate(e.target.value)} />
              </label>
              <label>
                Total payment ($)
                <input inputMode="decimal" required value={total} onChange={(e) => setTotal(e.target.value)} />
              </label>
            </div>
            {existing && !row && <p role="status">Saving replaces the statement for {monthTitle(existing.month)}.</p>}
            <div className="row-2">
              {field("Principal, including extra", "principal", row?.principal_cents)}
              {field("Interest", "interest", row?.interest_cents)}
            </div>
            {field("Ending loan balance", "balance", row?.balance_cents)}
            <h3>Optional details</h3>
            <div className="row-2">
              {field("Escrow deposit", "escrow", row?.escrow_cents, true)}
              {field("Escrow balance", "held", row?.escrow_balance_cents, true)}
            </div>
            <div className="row-2">
              {field("Extra principal", "extra", row?.extra_cents, true)}
              {field("Fees", "fees", row?.fees_cents, true)}
            </div>
            <label>
              Interest rate (%)
              <input
                type="number"
                name="rate"
                min="0"
                max="100"
                step="any"
                placeholder={String(previous?.effective_rate ?? data.terms.rate)}
                defaultValue={row?.rate ?? ""}
              />
            </label>
            {date && <PaymentPicker key={date} date={date} total={total} loan={data.terms} row={row ?? existing} />}
          </>
        )}
        <div className="form-actions">
          {(loan || row) && (
            <button
              type="button"
              className="btn danger"
              disabled={busy}
              onClick={() =>
                void (row
                  ? write("statements/delete", { loan_id: row.loan_id, id: row.id }, "Statement deleted")
                  : write("loans/delete", { loan_id: loan!.id }, "Loan deleted"))
              }
            >
              Delete
            </button>
          )}
          <span className="spacer" />
          <button className="btn" type="button" onClick={close}>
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

function PaymentPicker({ date, total, loan, row }: { date: string; total: string; loan: Loan; row?: Statement }) {
  const { qs } = useProperty();
  const { data, error } = useApi<ReturnType<typeof payments>>(
    "mortgage/payments?" +
      qs +
      "&loan_id=" +
      loan.id +
      "&date=" +
      date +
      "&total_cents=0" +
      (row ? "&id=" + row.id : ""),
  );
  const [chosen, choose] = useState(row?.transaction_id ?? 0);
  const radio = (id: number, label: string) => (
    <label key={id} className="check">
      <input type="radio" name="payment_id" value={id} checked={chosen === id} onChange={() => choose(id)} />
      {label}
    </label>
  );
  return (
    <fieldset>
      <legend>Link a payment (optional)</legend>
      {radio(0, "No link")}
      {row?.transaction_id &&
        !data?.some((x) => x.id === row.transaction_id) &&
        radio(row.transaction_id, (row.vendor ?? "Linked payment") + " · " + dollars(row.linked_cents))}
      {error && <p className="alert error">{error}</p>}
      {data &&
        rankPayments(data, date, Math.round(Number(total) * 100)).map((x) =>
          radio(x.id, x.date + " · " + x.vendor + " · " + dollars(x.amount_cents)),
        )}
      {data?.length === 0 && <p className="muted">No available mortgage payments nearby.</p>}
    </fieldset>
  );
}
