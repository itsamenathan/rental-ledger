import { Fragment, useState } from "react";
import { apiUrl } from "../portfolio.ts";
import { Link } from "react-router";
import { api, qs } from "../api.ts";
import { money, THIS_YEAR } from "../format.ts";
import { useApi, usePersistentState, useSession, useToast, useScopedPath, useProperty } from "../hooks.ts";
import { YearSelect } from "../lib.tsx";

interface Line {
  category_id: number;
  category: string;
  amount: number;
  count: number;
}
interface Row {
  line: string;
  category_id: number | null;
  direct: number | null;
  indirect: number | null;
  notes: { column: "direct" | "indirect"; text: string }[];
}
interface Inputs {
  mortgage_interest: number | null;
  escrow_property_tax: number | null;
  escrow_insurance: number | null;
  rental_days_override: number | null;
  personal_days_override: number | null;
  notes: string;
}
interface TaxReport {
  year: number;
  property: { id: number; name: string; address: string };
  inputs: Inputs;
  general: { label: string; value: string }[];
  income: { total: number; by_category: Line[]; by_payer: { payer: string; amount: number; count: number }[] };
  worksheet: { lines: Row[]; other: Row[]; totals: { direct: number; indirect: number } };
  unallocated: { total: number; by_category: Line[] };
  mortgage: {
    payments_recorded: number;
    categories: string[];
    interest_1098: number | null;
    escrow_property_tax: number | null;
    escrow_insurance: number | null;
    remainder: number | null;
  };
  checks: { level: "error" | "warning" | "info"; code: string; message: string; ids?: number[] }[];
  disclaimer: string;
}

const LEVEL = {
  error: { icon: "✕", label: "Fix" },
  warning: { icon: "!", label: "Check" },
  info: { icon: "i", label: "Note" },
};

/** Before April, default to last year's return. Read once at load. */
const DEFAULT_TAX_YEAR = THIS_YEAR - (new Date().getMonth() < 3 ? 1 : 0);

export default function Reports() {
  const { canWrite } = useSession();
  const [year, setYear] = usePersistentState("tax-year", DEFAULT_TAX_YEAR);
  const { single: propertyId, settingsPath } = useProperty();
  const scoped = useScopedPath();
  const { data: r, error, reload } = useApi<TaxReport>(`reports/tax${qs({ year, property_id: propertyId })}`);

  return (
    <div className="page report">
      <header className="page-head no-print">
        <h1>Tax report</h1>
        <div className="head-actions">
          <YearSelect value={year} onChange={setYear} />
          <a
            className="btn primary"
            href={apiUrl(`/api/reports/tax-package.zip${qs({ year, property_id: propertyId })}`)}
            title="The filled rental worksheet (PDF), summary, tax CSV, all transactions and receipts for the year, in one zip"
          >
            Download for preparer
          </a>
          <button className="btn" onClick={() => window.print()}>
            Print / PDF
          </button>
        </div>
      </header>
      {error && <div className="alert error">{error}</div>}
      {r && (
        <>
          <div className="print-only print-title">
            <h1>
              {r.property.name} — {r.year} rental income &amp; expenses
            </h1>
            {r.property.address && <p>{r.property.address}</p>}
          </div>

          {r.checks.length > 0 && (
            <section className="card no-print-break">
              <h2>Before you file</h2>
              <ul className="checks">
                {r.checks.map((c) => (
                  <li key={c.code} className={`check-item ${c.level}`}>
                    <span className="status-icon" aria-hidden="true">
                      {LEVEL[c.level].icon}
                    </span>
                    <span>
                      <strong>{LEVEL[c.level].label}: </strong>
                      {c.message}{" "}
                      {c.ids && c.ids.length > 0 && (
                        <Link className="no-print" to={scoped(checkLink(c.code, r.year))}>
                          Show
                        </Link>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className="card">
            <div className="section-head">
              <h2>General information</h2>
              <Link className="link small no-print" to={settingsPath}>
                Property details
              </Link>
            </div>
            <dl className="kv">
              {r.general.map((g) => (
                <Fragment key={g.label}>
                  <dt>{g.label}</dt>
                  <dd>{g.value}</dd>
                </Fragment>
              ))}
            </dl>
          </section>

          <section className="card">
            <h2>Income</h2>
            <dl className="kv">
              <dt>Rents received</dt>
              <dd>
                <strong>{money(r.income.total)}</strong>
              </dd>
            </dl>
            <LineTable lines={r.income.by_category} total={r.income.total} year={r.year} />
            {r.income.by_payer.length > 0 && (
              <>
                <h3>By payer</h3>
                <p className="muted small">
                  Compare with each platform's Form 1099-K. Payouts are usually net of platform fees.
                </p>
                <table className="data-table">
                  <tbody>
                    {r.income.by_payer.map((p) => (
                      <tr key={p.payer}>
                        <td>{p.payer}</td>
                        <td className="muted">{p.count} payouts</td>
                        <td className="num">{money(p.amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
          </section>

          <section className="card">
            <h2>Expenses</h2>
            <p className="muted small">
              In the order of your preparer's rental worksheet, at full amounts. Direct: only for the rental. Indirect:
              the whole property.
            </p>
            <table className="data-table worksheet">
              <thead>
                <tr>
                  <th>Line</th>
                  <th className="num">Direct</th>
                  <th className="num">Indirect</th>
                </tr>
              </thead>
              <tbody>
                {r.worksheet.lines.map((l) => (
                  <WorksheetRow key={l.line} row={l} year={r.year} />
                ))}
                {r.worksheet.other.length > 0 && (
                  <tr>
                    <th colSpan={3}>Other</th>
                  </tr>
                )}
                {r.worksheet.other.map((l) => (
                  <WorksheetRow key={`other-${l.line}`} row={l} year={r.year} />
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td>Total</td>
                  <td className="num">{money(r.worksheet.totals.direct)}</td>
                  <td className="num">{money(r.worksheet.totals.indirect)}</td>
                </tr>
              </tfoot>
            </table>
          </section>

          {r.unallocated.by_category.length > 0 && (
            <section className="card">
              <h2>Not yet marked direct or indirect</h2>
              <p className="muted small">These aren't on the lines above.</p>
              <LineTable
                lines={r.unallocated.by_category}
                total={r.unallocated.total}
                year={r.year}
                allocation="none"
              />
            </section>
          )}

          {(r.mortgage.payments_recorded > 0 || r.mortgage.interest_1098 != null) && (
            <section className="card">
              <h2>Mortgage</h2>
              <dl className="kv">
                <dt>
                  Payments recorded
                  {r.mortgage.categories.length > 0 && ` (${r.mortgage.categories.join(", ")})`}
                </dt>
                <dd>{money(r.mortgage.payments_recorded)}</dd>
                <dt>Interest from Form 1098</dt>
                <dd>{entered(r.mortgage.interest_1098)}</dd>
                <dt>Property tax paid from escrow</dt>
                <dd>{entered(r.mortgage.escrow_property_tax)}</dd>
                <dt>Insurance paid from escrow</dt>
                <dd>{entered(r.mortgage.escrow_insurance)}</dd>
                {r.mortgage.remainder != null && (
                  <>
                    <dt>Rest of the payments (principal and other)</dt>
                    <dd>{money(r.mortgage.remainder)}</dd>
                  </>
                )}
              </dl>
            </section>
          )}

          {r.inputs.notes && (
            <section className="card print-only">
              <h2>Notes</h2>
              <p className="pre-wrap">{r.inputs.notes}</p>
            </section>
          )}

          <TaxInputs
            key={`${r.property.id}-${r.year}-${JSON.stringify(r.inputs)}`}
            year={r.year}
            propertyId={r.property.id}
            inputs={r.inputs}
            payments={r.mortgage.payments_recorded}
            canWrite={canWrite}
            onSaved={reload}
          />
          <p className="disclaimer">{r.disclaimer}</p>
        </>
      )}
    </div>
  );
}

function checkLink(code: string, year: number) {
  const q: Record<string, string> = {
    needs_review: `/todo`,
    unallocated: `/transactions?year=${year}&kind=expense&allocation=none`,
    missing_receipts: `/transactions?year=${year}&needs_receipt=true`,
  };
  return q[code] ?? `/transactions?year=${year}`;
}

const entered = (n: number | null) => (n == null ? "Not entered" : money(n));

function WorksheetRow({ row, year }: { row: Row; year: number }) {
  const scoped = useScopedPath();
  const cell = (allocation: "direct" | "indirect") => {
    const n = row[allocation];
    if (n == null) return null;
    if (row.category_id == null) return money(n);
    return <Link to={scoped(`/transactions${qs({ year, category: row.category_id, allocation })}`)}>{money(n)}</Link>;
  };
  return (
    <tr>
      <td>
        {row.line}
        {row.notes.map((n) => (
          <small key={n.text} className="muted worksheet-note">
            {n.text}
          </small>
        ))}
      </td>
      <td className="num">{cell("direct")}</td>
      <td className="num">{cell("indirect")}</td>
    </tr>
  );
}

function LineTable({
  lines,
  total,
  year,
  allocation,
}: {
  lines: Line[];
  total: number;
  year: number;
  allocation?: string;
}) {
  const scoped = useScopedPath();
  if (!lines.length) return <p className="muted">None.</p>;
  return (
    <table className="data-table">
      <tbody>
        {lines.map((l) => (
          <tr key={l.category_id}>
            <td>
              <Link to={scoped(`/transactions${qs({ year, category: l.category_id, allocation })}`)}>{l.category}</Link>
            </td>
            <td className="muted num">{l.count}</td>
            <td className="num">{money(l.amount)}</td>
          </tr>
        ))}
      </tbody>
      <tfoot>
        <tr>
          <td>Total</td>
          <td />
          <td className="num">{money(total)}</td>
        </tr>
      </tfoot>
    </table>
  );
}

function TaxInputs({
  year,
  propertyId,
  inputs,
  payments,
  canWrite,
  onSaved,
}: {
  year: number;
  propertyId: number;
  inputs: Inputs;
  payments: number;
  canWrite: boolean;
  onSaved: () => void;
}) {
  const text = (n: number | null) => n?.toString() ?? "";
  const [form, setForm] = useState({
    mortgage_interest: text(inputs.mortgage_interest),
    escrow_property_tax: text(inputs.escrow_property_tax),
    escrow_insurance: text(inputs.escrow_insurance),
    rental_days_override: text(inputs.rental_days_override),
    personal_days_override: text(inputs.personal_days_override),
  });
  const [notes, setNotes] = useState(inputs.notes);
  const toast = useToast();
  const num = (s: string) => (s.trim() === "" ? null : Number(s.replace(/[$,]/g, "")));
  const field = (key: keyof typeof form, label: string, placeholder = "", mode: "decimal" | "numeric" = "decimal") => (
    <label>
      {label}
      <input
        inputMode={mode}
        value={form[key]}
        onChange={(e) => setForm({ ...form, [key]: e.target.value })}
        disabled={!canWrite}
        placeholder={placeholder}
      />
    </label>
  );
  const save = async () => {
    try {
      await api(`tax-years/${year}`, {
        method: "PUT",
        json: {
          property_id: propertyId,
          ...Object.fromEntries(Object.entries(form).map(([k, v]) => [k, num(v)])),
          notes,
        },
      });
      toast({ text: "Tax inputs saved", kind: "ok" });
      onSaved();
    } catch (e) {
      toast({ text: (e as Error).message, kind: "error" });
    }
  };
  return (
    <section className="card no-print">
      <h2>{year} tax inputs</h2>
      <div className="row-3">
        {field("mortgage_interest", "Mortgage interest (Form 1098)", payments ? `Payments: ${money(payments)}` : "")}
        {field("escrow_property_tax", "Property tax paid from escrow", "0 if none")}
        {field("escrow_insurance", "Insurance paid from escrow", "0 if none")}
      </div>
      <p className="muted small">
        From your lender's year-end statements. Don't also add entries for bills escrow paid, or they'd count twice.
      </p>
      <div className="row-3">
        {field("rental_days_override", "Days rented override", "From occupancy", "numeric")}
        {field("personal_days_override", "Personal use days override", "From occupancy", "numeric")}
      </div>
      <label>
        Notes for your preparer
        <textarea rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} disabled={!canWrite} />
      </label>
      {canWrite && (
        <button className="btn primary" onClick={() => void save()}>
          Save inputs
        </button>
      )}
    </section>
  );
}
