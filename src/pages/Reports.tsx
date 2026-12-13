import type { annual } from "../../server/services/mortgage.ts";
import { Fragment, useEffect, useRef, useState } from "react";
import { apiUrl } from "../portfolio.ts";
import { Link } from "react-router";
import { api, qs } from "../api.ts";
import { money, THIS_YEAR } from "../format.ts";
import { useApi, usePersistentState, useSession, useToast, useScopedPath, useProperty } from "../hooks.ts";
import { YearSelect } from "../lib.tsx";
import HelpLink from "../components/HelpLink.tsx";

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
  notes: string;
}
interface TaxReport {
  year: number;
  property: { id: number; name: string; address: string; city: string; state: string; zip: string };
  use: { rental_days: number; personal_days: number };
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
        <h1>
          Tax report <HelpLink topic="taxes" />
        </h1>
        <div className="head-actions">
          <YearSelect value={year} onChange={setYear} />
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

          <SheetCard r={r} />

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
                      {(c.ids?.length || c.code === "missing_occupancy" || c.code === "calendar_nights_differ") && (
                        <Link className="link no-print" to={scoped(checkLink(c.code, r.year))}>
                          Show
                        </Link>
                      )}
                      {canWrite && lenderField(c.code, r.inputs) && (
                        <button
                          type="button"
                          className="link no-print"
                          onClick={() => goToField(lenderField(c.code, r.inputs)!)}
                        >
                          Enter ↓
                        </button>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <GeneralInfo
            key={`${r.property.id}-${r.year}-${JSON.stringify(r.inputs)}`}
            report={r}
            settingsPath={settingsPath}
            canWrite={canWrite}
            onSaved={reload}
          />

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
                  Compare with each channel's Form 1099-K. Deposits are usually net of payout fees.
                </p>
                <table className="data-table">
                  <tbody>
                    {r.income.by_payer.map((p) => (
                      <tr key={p.payer}>
                        <td>{p.payer}</td>
                        <td className="muted">{`${p.count} deposit${p.count === 1 ? "" : "s"}`}</td>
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

          <MortgageCheck mortgage={r.mortgage} />

          {r.inputs.notes && (
            <section className="card print-only">
              <h2>Notes</h2>
              <p className="pre-wrap">{r.inputs.notes}</p>
            </section>
          )}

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
    missing_occupancy: `/occupancy?year=${year}`,
    calendar_nights_differ: `/occupancy?year=${year}`,
    missing_receipts: `/transactions?year=${year}&needs_receipt=true`,
  };
  return q[code] ?? `/transactions?year=${year}`;
}

type LenderKey = "mortgage_interest" | "escrow_property_tax" | "escrow_insurance";

/** The box a "Before you file" item is waiting for. */
function lenderField(code: string, inputs: Inputs): LenderKey | null {
  if (code === "mortgage_interest") return "mortgage_interest";
  if (code === "escrow") return inputs.escrow_property_tax == null ? "escrow_property_tax" : "escrow_insurance";
  return null;
}

function goToField(key: keyof Inputs) {
  const el = document.getElementById(`tax-${key}`);
  el?.scrollIntoView({ block: "center" });
  el?.focus({ preventScroll: true });
}

/** Changes when the sheet would, so its picture is fetched again. */
const fingerprint = (r: TaxReport) =>
  Array.from(JSON.stringify([r.general, r.income.total, r.worksheet, r.unallocated, r.inputs])).reduce(
    (h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0,
    0,
  );

/** The preparer's sheet, filled in: a look at it, the PDF, and the whole package. */
function SheetCard({ r }: { r: TaxReport }) {
  const query = { year: r.year, property_id: r.property.id };
  const file = (name: string, extra: Record<string, number> = {}) =>
    apiUrl(`/api/reports/${name}${qs({ ...query, ...extra })}`);
  const view = file("tax-worksheet.pdf");
  const picture = file("tax-worksheet.svg", { v: fingerprint(r) });
  const missing: string[] = [];
  if (r.mortgage.payments_recorded > 0 && r.mortgage.interest_1098 == null)
    missing.push("The mortgage interest line is blank until you enter your 1098.");
  if (r.unallocated.by_category.length > 0)
    missing.push(`${money(r.unallocated.total)} of expenses not marked direct or indirect isn't on the sheet.`);
  return (
    <section className="card sheet-card no-print">
      <a key={picture} className="sheet-thumb" href={view} target="_blank" rel="noopener">
        <img
          src={picture}
          width={612}
          height={792}
          alt={`First page of the ${r.year} sheet`}
          // no connection: leave the card to its buttons
          onError={(e) => (e.currentTarget.parentElement!.hidden = true)}
        />
      </a>
      <div>
        <h2>Rental &amp; Royalty Income (Schedule E) {r.year}</h2>
        {missing.length > 0 ? (
          missing.map((m) => (
            <p key={m} className="sheet-missing small">
              {m}
            </p>
          ))
        ) : (
          <p className="muted small">Your preparer's sheet, filled in from your records.</p>
        )}
        <div className="actions">
          <a className="btn primary" href={file("tax-worksheet.pdf", { download: 1 })}>
            Download PDF
          </a>
          <a className="btn" href={view} target="_blank" rel="noopener">
            View
          </a>
        </div>
        <p className="muted small">
          Sending everything?{" "}
          <a className="link" href={file("tax-package.zip")}>
            Download for preparer
          </a>{" "}
          (this sheet, a summary, CSVs and receipts).
        </p>
      </div>
    </section>
  );
}

/** What the 1098 and escrow amounts leave of the year's mortgage payments. */
function MortgageCheck({ mortgage: m }: { mortgage: TaxReport["mortgage"] }) {
  const lender = [m.interest_1098, m.escrow_property_tax, m.escrow_insurance];
  if (!m.payments_recorded && lender.every((n) => n == null)) return null;
  const unknown = m.payments_recorded > 0 && m.interest_1098 == null;
  const parts = [
    { key: 1, label: "1098 interest", amount: m.interest_1098 },
    { key: 2, label: "Escrow property tax", amount: m.escrow_property_tax },
    { key: 3, label: "Escrow insurance", amount: m.escrow_insurance },
    { key: 4, label: "Principal and other", amount: m.remainder },
  ];
  // with the split unknown, only what has been typed is worth a column
  const shown = parts.filter((p) => p.amount != null || (!unknown && p.key !== 4));
  const drawn = (n: number | null) => n != null && n > 0;
  return (
    <section className="card">
      <div className="section-head">
        <h2>Mortgage check</h2>
        <span>{m.payments_recorded ? `${money(m.payments_recorded)} paid` : "No payments recorded"}</span>
      </div>
      {unknown ? (
        <div className="split-unknown">Enter the 1098 interest to see how the payments split.</div>
      ) : (
        m.payments_recorded > 0 && (
          <div className="split-bar" aria-hidden="true">
            {parts.map((p) =>
              drawn(p.amount) ? (
                <span key={p.key} className={`split-${p.key}`} style={{ flexGrow: p.amount! }} />
              ) : null,
            )}
          </div>
        )
      )}
      {shown.length > 0 && (
        <dl className="split-key">
          {shown.map((p) => (
            <div key={p.key}>
              <dt>
                <span className={`swatch ${drawn(p.amount) ? `split-${p.key}` : "split-none"}`} aria-hidden="true" />
                {p.label}
              </dt>
              <dd className={p.amount ? undefined : "muted"}>
                {p.amount == null ? "Not entered" : p.amount === 0 ? "None" : money(p.amount)}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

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

/** A small "i" after a day count's name: where the number comes from, and the way there. */
function FromOccupancy({ label, to, canWrite }: { label: string; to: string; canWrite: boolean }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  return (
    <span className="no-print" ref={box}>
      <button
        type="button"
        className="info-btn"
        aria-label={`Where "${label}" comes from`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
          <circle cx="8" cy="8" r="6.75" fill="none" stroke="currentColor" strokeWidth="1.4" />
          <path d="M8 7.25v4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          <circle cx="8" cy="4.9" r="1" fill="currentColor" />
        </svg>
      </button>
      {open && (
        <span className="row-pop info-pop" role="dialog" aria-label={label}>
          <span>Counted from Occupancy{canWrite && ". Change it there"}.</span>
          <Link className="link" to={to}>
            Open Occupancy →
          </Link>
        </span>
      )}
    </span>
  );
}

/** The property and its days of use as the sheet has them, and under it what the person fills in for the year. */
function GeneralInfo({
  report: r,
  settingsPath,
  canWrite,
  onSaved,
}: {
  report: TaxReport;
  settingsPath: string;
  canWrite: boolean;
  onSaved: () => void;
}) {
  const { inputs, use, property, year } = r;
  const enabled = useProperty().property?.track_mortgage;
  const path = enabled ? "mortgage/interest" + qs({ property_id: property.id, year }) : null;
  const result = useApi<ReturnType<typeof annual>>(path);
  const suggestion = path && result.dataPath === path ? result.data : null;
  const text = (n: number | null) => n?.toString() ?? "";
  const [form, setForm] = useState({
    mortgage_interest: text(inputs.mortgage_interest),
    escrow_property_tax: text(inputs.escrow_property_tax),
    escrow_insurance: text(inputs.escrow_insurance),
  });
  const [notes, setNotes] = useState(inputs.notes);
  const toast = useToast();
  const scoped = useScopedPath();
  const num = (s: string) => (s.trim() === "" ? null : Number(s.replace(/[$,]/g, "")));
  const set = (key: keyof typeof form, value: string) => setForm((f) => ({ ...f, [key]: value }));
  const hasMortgage =
    !!suggestion?.months ||
    r.mortgage.payments_recorded > 0 ||
    [inputs.mortgage_interest, inputs.escrow_property_tax, inputs.escrow_insurance].some((n) => n != null);
  const save = async () => {
    try {
      await api(`tax-years/${year}`, {
        method: "PUT",
        json: {
          property_id: property.id,
          ...Object.fromEntries(Object.entries(form).map(([k, v]) => [k, num(v)])),
          notes,
        },
      });
      toast({ text: "Saved", kind: "ok" });
      onSaved();
    } catch (e) {
      toast({ text: (e as Error).message, kind: "error" });
    }
  };

  const cityLine = [property.city, [property.state, property.zip].filter(Boolean).join(" ")];
  const about = [
    ["Description of property", property.name],
    ["Address", [property.address, ...cityLine].filter(Boolean).join(", ")],
    ["Type of property", r.general.find((g) => g.label === "Type of property")?.value ?? ""],
  ].filter(([, value]) => value);

  const amount = (key: LenderKey, label: string, placeholder: string) => (
    <label>
      {label}
      <input
        id={`tax-${key}`}
        inputMode="decimal"
        className={r.mortgage.payments_recorded > 0 && form[key].trim() === "" ? "needed" : undefined}
        value={form[key]}
        onChange={(e) => set(key, e.target.value)}
        placeholder={placeholder}
      />
    </label>
  );
  const lender = (
    <>
      <div className="row-3">
        {amount("mortgage_interest", "Mortgage interest (Form 1098)", "Not entered")}
        {amount("escrow_property_tax", "Property tax paid from escrow", "0 if none")}
        {amount("escrow_insurance", "Insurance paid from escrow", "0 if none")}
      </div>
      <p className="muted small">
        {suggestion?.months ? (
          <>
            Statements add up to {money(suggestion.interest_cents / 100)} in interest for {year} ({suggestion.months} of
            12 months).{" "}
            {canWrite && (
              <button
                type="button"
                className="link"
                onClick={() => set("mortgage_interest", (suggestion.interest_cents / 100).toFixed(2))}
              >
                Use this
              </button>
            )}
            <br />
          </>
        ) : null}
        From your lender's year-end statements. Don't also add transactions for bills escrow paid, or they'd count
        twice.
      </p>
    </>
  );

  return (
    <section className="card">
      <div className="section-head">
        <h2>General information</h2>
        <Link className="link small no-print" to={settingsPath}>
          Property details
        </Link>
      </div>
      <dl className="kv">
        {about.map(([label, value]) => (
          <Fragment key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </Fragment>
        ))}
        {[
          ["Days rented", use.rental_days],
          ["Personal use days", use.personal_days],
        ].map(([label, days]) => (
          <Fragment key={label}>
            <dt className="with-info">
              {label}
              <FromOccupancy label={String(label)} to={scoped(`/occupancy?year=${year}`)} canWrite={canWrite} />
            </dt>
            <dd>{days}</dd>
          </Fragment>
        ))}
      </dl>
      {canWrite ? (
        <form
          className="tax-inputs no-print"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          {hasMortgage ? (
            <>
              <h3>From your lender</h3>
              {lender}
            </>
          ) : (
            <details>
              <summary>Add mortgage or escrow amounts</summary>
              {lender}
            </details>
          )}
          <h3 id="tax-notes-label">Notes for your preparer</h3>
          <textarea
            rows={3}
            aria-labelledby="tax-notes-label"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder={`Anything your preparer should know about ${year}`}
          />
          <div className="modal-actions">
            <button className="btn primary">Save</button>
          </div>
        </form>
      ) : (
        inputs.notes && (
          <div className="no-print">
            <h3>Notes for your preparer</h3>
            <p className="pre-wrap">{inputs.notes}</p>
          </div>
        )
      )}
    </section>
  );
}
