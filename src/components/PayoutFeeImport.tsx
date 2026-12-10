import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { api } from "../api.ts";
import { fmtDate, money, monthShort } from "../format.ts";
import type { FeeExport } from "../fee-exports.ts";
import { useProperty, useScopedPath, useSession, useToast } from "../hooks.ts";
import TodoRow from "./TodoRow.tsx";

// Mirrors server/services/payout-fees.ts (FeePayout) and the Stripe / Airbnb previews built on it.

interface Payout {
  payout_id: string | null;
  status: "ready" | "imported" | "unmatched" | "pending" | "refunded";
  date: string;
  gross: number;
  fees: number;
  net: number;
  guests: string[];
  deposit: { id: number; date: string; amount: number; category: string } | null;
  imported_ids: number[];
  notes: string[];
}

// Mirrors server/services/stripe-import.ts (RefundNotice).
interface Refund {
  kind: "check" | "counted_twice" | "never_paid";
  amount: number;
  refunded_date: string | null;
  charge_date: string;
  guest: string;
  reservation_id: string;
  entry: { date: string; amount: number } | null;
}

interface Preview {
  /** Stripe only */
  refunds?: Refund[];
  payouts: Payout[];
  years: { year: number; gross: number; fees: number; net: number; imported_fees: number; ready_fees: number }[];
  summary: { payouts: number; ready: number; imported: number; unmatched: number };
  warnings: string[];
  default_category: string;
}

/** Words that differ between the two exports */
const PROVIDERS: Record<
  FeeExport,
  { name: string; title: string; gross: string; fees: string; date: string; intro: string; again: string }
> = {
  stripe: {
    name: "Stripe",
    title: "Stripe card fees",
    gross: "Guests paid",
    fees: "Card fees",
    date: "Charged",
    intro: "Stripe deposits what guests paid minus its fees.",
    again: "income is what guests paid",
  },
  airbnb: {
    name: "Airbnb",
    title: "Airbnb host fees",
    gross: "Earned",
    fees: "Airbnb fees",
    date: "Sent",
    intro:
      "Airbnb deposits your earnings minus its host service fee. Taxes Airbnb collected and paid for you aren't income and are left out.",
    again: "income is your earnings before Airbnb's fee",
  },
};

interface Result {
  created: number;
  payouts: number;
  fees: number;
  audit_id: number | null;
  receipt_rule_set: boolean;
}

const STATUS: Record<Payout["status"], [string, string]> = {
  ready: ["To add", "badge direct"],
  imported: ["Added", "badge ok"],
  unmatched: ["No deposit found", "badge warn"],
  pending: ["Not in the bank yet", "badge muted"],
  refunded: ["Refunded", "badge muted"],
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Refunds the ledger needs a look at: what to do once at the top, then a row each. */
function RefundsCard({ refunds }: { refunds: Refund[] }) {
  const scoped = useScopedPath();
  if (!refunds.length) return null;
  return (
    <section className="card">
      <h2>
        Refunds to check <span className="nav-count inline">{refunds.length}</span>
      </h2>
      {refunds.some((r) => r.kind === "check") && (
        <p className="muted small">
          Look in your bank around each refund date. If the money left on its own and isn't in the ledger, add it as
          negative Rental Income. Otherwise do nothing.
        </p>
      )}
      <ul className="todo-list">
        {refunds.map((r, i) => (
          <TodoRow
            key={i}
            title={r.guest || "Guest"}
            when={r.refunded_date ? `refunded ${fmtDate(r.refunded_date)}` : "refunded"}
            amount={-r.amount}
            note={
              r.entry ? (
                <>
                  {r.kind === "counted_twice"
                    ? "A smaller deposit already counts this."
                    : "This money never reached your bank."}{" "}
                  Delete the {money(r.entry.amount)} entry on {fmtDate(r.entry.date)} if it's for this refund.
                </>
              ) : (
                <span className="muted small">
                  Charged {fmtDate(r.charge_date)}
                  {r.reservation_id && ` · reservation ${r.reservation_id}`}
                </span>
              )
            }
          >
            {r.entry && (
              <Link className="btn small" to={scoped(`/months/${r.entry.date.slice(0, 7)}`)}>
                Open {monthShort(r.entry.date.slice(0, 7))}
              </Link>
            )}
          </TodoRow>
        ))}
      </ul>
    </section>
  );
}

export default function PayoutFeeImport({
  kind,
  text,
  fileName,
  onReset,
}: {
  kind: FeeExport;
  text: string;
  fileName: string;
  onReset: () => void;
}) {
  const P = PROVIDERS[kind];
  const scoped = useScopedPath();
  const toast = useToast();
  const { overview } = useSession();
  const propertyId = useProperty().single;
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [category, setCategory] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const expense = overview.categories.filter((c) => c.kind === "expense" && !c.archived);

  const load = useCallback(
    () =>
      api<Preview>(`import/${kind}/preview`, {
        method: "POST",
        json: { text, property: propertyId || undefined },
      }).then(
        (p) => {
          setPreview(p);
          setError("");
          setPicked(new Set(p.payouts.filter((x) => x.status === "ready").map((x) => x.payout_id!)));
        },
        (e: Error) => setError(e.message),
      ),
    [kind, text, propertyId],
  );
  useEffect(() => void load(), [load]);
  // Until one is picked: the suggested category (Commissions) when this portfolio has it.
  const feeCategory =
    category || (preview && expense.some((e) => e.name === preview.default_category) ? preview.default_category : "");

  const chosen = preview?.payouts.filter((p) => p.status === "ready" && picked.has(p.payout_id!)) ?? [];
  const chosenFees = Math.round(chosen.reduce((a, p) => a + p.fees, 0) * 100) / 100;

  const add = async () => {
    setBusy(true);
    try {
      const r = await api<Result>(`import/${kind}/commit`, {
        method: "POST",
        json: {
          text,
          property: propertyId || undefined,
          payouts: chosen.map((p) => p.payout_id),
          category: feeCategory,
        },
      });
      setResult(r);
    } catch (e) {
      toast({ text: (e as Error).message, kind: "error" });
    } finally {
      setBusy(false);
    }
  };

  if (error)
    return (
      <section className="card">
        <div className="alert error">{error}</div>
        <button className="btn" onClick={onReset}>
          Choose another file
        </button>
      </section>
    );
  if (!preview) return <section className="card muted">Reading {fileName}…</section>;

  if (result)
    return (
      <section className="card imp-done">
        <div className="imp-done-icon" aria-hidden>
          ✓
        </div>
        <h2>
          Added {P.name} fees for {plural(result.payouts, "payout")}
        </h2>
        <p className="muted">
          {money(result.fees)} of fees as {feeCategory} expenses, and the same amount added back to income, so {P.again}
          . Your deposits weren't changed.
        </p>
        <div className="form-actions imp-done-actions">
          <Link className="btn primary" to={scoped(`/transactions?q=${P.name}`)}>
            View the entries
          </Link>
          <button className="btn" onClick={onReset}>
            Import another file
          </button>
          {result.audit_id != null && (
            <button
              className="btn"
              onClick={async () => {
                try {
                  await api(`audit/${result.audit_id}/undo`, { method: "POST" });
                  toast({ text: `Removed the ${result.created} fee entries`, kind: "ok" });
                  setResult(null);
                  void load();
                } catch (e) {
                  toast({ text: (e as Error).message, kind: "error" });
                }
              }}
            >
              Undo
            </button>
          )}
        </div>
      </section>
    );

  const toggle = (id: string) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  return (
    <>
      <section className="card">
        <h2>{P.title}</h2>
        <p className="muted">
          {fileName}: {plural(preview.summary.payouts, "payout")}. {P.intro} For each payout that matches a deposit,
          this adds the fees as an expense and the same amount back to income, on the deposit's date. The deposit itself
          isn't changed.
        </p>
        <table className="data-table">
          <thead>
            <tr>
              <th>Year</th>
              <th className="num">{P.gross}</th>
              <th className="num">{P.fees}</th>
              <th className="num">Deposited</th>
              <th className="num">Fees in the ledger</th>
            </tr>
          </thead>
          <tbody>
            {preview.years.map((y) => (
              <tr key={y.year}>
                <td>{y.year}</td>
                <td className="num">{money(y.gross)}</td>
                <td className="num">{money(y.fees)}</td>
                <td className="num">{money(y.net)}</td>
                <td className="num">{money(y.imported_fees)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {preview.warnings.length > 0 && (
          <div className="alert warn">
            {preview.warnings.map((w) => (
              <p key={w}>{w}</p>
            ))}
          </div>
        )}
      </section>

      <RefundsCard refunds={preview.refunds ?? []} />

      <section className="card">
        <table className="data-table">
          <thead>
            <tr>
              <th aria-label="Add" />
              <th>{P.date}</th>
              <th>Guests</th>
              <th className="num">{P.gross}</th>
              <th className="num">Fees</th>
              <th>Deposit</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {preview.payouts.map((p) => {
              const [label, cls] = STATUS[p.status];
              const guests = p.guests.join(", ");
              return (
                <tr key={p.payout_id ?? "unpaid"}>
                  <td>
                    {p.status === "ready" && (
                      <input
                        type="checkbox"
                        checked={picked.has(p.payout_id!)}
                        onChange={() => toggle(p.payout_id!)}
                        aria-label={`Add fees for the ${fmtDate(p.date)} payout`}
                      />
                    )}
                  </td>
                  <td>{fmtDate(p.date)}</td>
                  <td>
                    {guests || "—"}
                    {p.notes.map((n) => (
                      <div key={n} className="muted small">
                        {n}
                      </div>
                    ))}
                  </td>
                  <td className="num">{money(p.gross)}</td>
                  <td className="num">{money(p.fees)}</td>
                  <td>{p.deposit ? `${money(p.deposit.amount)} on ${fmtDate(p.deposit.date)}` : "—"}</td>
                  <td>
                    <span className={cls}>{label}</span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      <section className="card">
        <div className="form-actions">
          <label>
            Fee category{" "}
            <select value={feeCategory} onChange={(e) => setCategory(e.target.value)}>
              <option value="">Choose…</option>
              {expense.map((c) => (
                <option key={c.id} value={c.name}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <button className="btn primary" disabled={busy || !chosen.length || !feeCategory} onClick={() => void add()}>
            {chosen.length
              ? `Add fees for ${plural(chosen.length, "payout")} (${money(chosenFees)})`
              : "Nothing to add"}
          </button>
          <button className="btn" onClick={onReset}>
            Start over
          </button>
        </div>
      </section>
    </>
  );
}
