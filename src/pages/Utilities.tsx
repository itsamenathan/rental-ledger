import { useAuditedWrite } from "../audited-write.ts";
import { useState } from "react";
import type { yearGrid, candidates, saveMonths } from "../../server/services/utilities.ts";
import { sum, mismatch, linkedAmount } from "../../server/services/utility-values.ts";
import { api } from "../api.ts";
import { useApi, useProperty, useSession, useToast, useWorkingYear } from "../hooks.ts";
import { money, monthLabel, monthTitle } from "../format.ts";
import { YearSelect, Modal } from "../lib.tsx";
import HelpLink from "../components/HelpLink.tsx";
import { CumulativeChart, StackedMonthly, type CumulativeSeries } from "../components/Charts.tsx";
import { SetupEditor, UtilityImport } from "./UtilitySetup.tsx";
import "./utilities.css";

type Grid = ReturnType<typeof yearGrid>;
type Month = Grid["months"][number];
type UsageCell = Month["usage"][number];
type AmountCell = Month["amounts"][number];
type Payment = ReturnType<typeof candidates>[number];
type Draft = { usage?: string; amount?: string; payment?: Payment | null };
const usageKey = (c: UsageCell) => "u:" + c.month + "/" + c.utility_id;
const amountKey = (c: AmountCell) => "b:" + c.month + "/" + c.bill_id;
const numberLabel = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 5 });
const dollars = (n: number | null) => (n === null ? "—" : money(n / 100));
/** The line under a bill's name: what it covers, unless that is just its own name. */
const coverage = (m: { name: string; covered: string[] }) =>
  !m.covered.length
    ? "Bill only"
    : m.covered.length === 1 && m.covered[0]!.toLowerCase() === m.name.toLowerCase()
      ? "Bill"
      : m.covered.join(", ");
const numberOrDash = (n: number | null) => (n === null ? "—" : numberLabel(n));
/**
 * Columns in reading order: each bill sits right after the last utility it covers, so a bill reads next to the usage
 * it pays for (Electric, Water, City utilities, Gas, Gas bill). Bills that cover nothing go last.
 */
function columnOrder(utilities: Grid["utilities"], bills: Grid["bills"]) {
  const order: { kind: "u" | "b"; i: number }[] = [];
  const anchor = bills.map((b) => utilities.reduce((at, x, i) => (b.covers.includes(x.id) ? i : at), -1));
  for (const [i] of utilities.entries()) {
    order.push({ kind: "u", i });
    for (const [j] of bills.entries()) if (anchor[j] === i) order.push({ kind: "b", i: j });
  }
  for (const [j] of bills.entries()) if (anchor[j] === -1) order.push({ kind: "b", i: j });
  return order;
}
const dollarsText = (n: number | null) => (n === null ? "" : (n / 100).toFixed(2));

const USAGE = /^\d*\.?\d+$/;
const DOLLARS = /^(?:\d+|\d*\.\d{1,2})$/;
const MESSAGE = "Enter usage as a number and bills in dollars and cents.";
/** What a typed usage means: null when blank, throws when it is not a number. */
function readUsage(text: string) {
  const t = text.trim();
  if (!t) return null;
  if (!USAGE.test(t)) throw Error(MESSAGE);
  return Number(t);
}
function readCents(text: string) {
  const t = text.trim();
  if (!t) return null;
  if (!DOLLARS.test(t)) throw Error(MESSAGE);
  return Math.round(Number(t) * 100);
}
const soft = <T,>(read: (s: string) => T, text: string, fallback: T) => {
  try {
    return read(text);
  } catch {
    return fallback;
  }
};

function withDrafts(months: Month[], drafts: Record<string, Draft>): Month[] {
  return months.map((x) => {
    const usage = x.usage.map((c) => {
      const d = drafts[usageKey(c)];
      return d?.usage === undefined ? c : { ...c, usage: soft(readUsage, d.usage, null) };
    });
    const amounts = x.amounts.map((c) => {
      const d = drafts[amountKey(c)];
      if (!d) return c;
      const amount_cents = d.amount === undefined ? c.amount_cents : soft(readCents, d.amount, null);
      const linked = d.payment === undefined ? c.linked : (d.payment?.amount_cents ?? null);
      return {
        ...c,
        amount_cents,
        linked,
        transaction_id: d.payment === undefined ? c.transaction_id : (d.payment?.id ?? null),
        mismatch: mismatch(amount_cents, linked),
      };
    });
    return { ...x, usage, amounts, total: sum(amounts.map((c) => c.amount_cents)) };
  });
}

/** The rows the server saves: only what was touched. Throws if something typed is not a number. */
function changes(months: Month[], drafts: Record<string, Draft>) {
  const readings: { utility_id: number; month: string; usage: number | null }[] = [];
  const amounts: { bill_id: number; month: string; amount_cents?: number | null; transaction_id?: number | null }[] =
    [];
  for (const x of months) {
    for (const c of x.usage) {
      const d = drafts[usageKey(c)];
      if (d?.usage !== undefined)
        readings.push({ utility_id: c.utility_id, month: c.month, usage: readUsage(d.usage) });
    }
    for (const c of x.amounts) {
      const d = drafts[amountKey(c)];
      if (!d) continue;
      amounts.push({
        bill_id: c.bill_id,
        month: c.month,
        ...(d.amount === undefined ? {} : { amount_cents: readCents(d.amount) }),
        ...(d.payment === undefined ? {} : { transaction_id: d.payment?.id ?? null }),
      });
    }
  }
  return { readings, amounts };
}

export default function Utilities() {
  const scope = useProperty();
  const [year, setYear] = useWorkingYear();
  if (!scope.property?.track_utilities)
    return (
      <div className="page">
        <h1>
          Utilities <HelpLink topic="utilities" />
        </h1>
        <p className="muted">
          {scope.id
            ? "Turn on Track utility usage in Property settings, under More."
            : "Choose a property to see its utilities."}
        </p>
      </div>
    );
  return <YearPage key={year} year={year} setYear={setYear} />;
}

function YearPage({ year, setYear }: { year: number; setYear: (year: number) => void }) {
  const { qs } = useProperty(),
    { canWrite } = useSession(),
    toast = useToast();
  const { data, error, reload } = useApi<Grid>(`utilities?${qs}&year=${year}`);
  const saved = useAuditedWrite(reload);
  const [editing, setEditing] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState(false);
  const [asked, setAsked] = useState(false);
  const [dialog, open] = useState<"setup" | "import" | AmountCell | null>(null);
  const edit = (key: string, d: Draft) => setDrafts((old) => ({ ...old, [key]: { ...old[key], ...d } }));
  const dirty = Object.keys(drafts).length > 0;
  // A first visit to a property with nothing set up opens the setup straight away, and keeps it open while you add
  // things: whether it was empty is decided once, when the page first loads.
  const [firstEmpty, setFirstEmpty] = useState<boolean | null>(null);
  if (data && firstEmpty === null) setFirstEmpty(data.empty);
  const shown = dialog ?? (firstEmpty && canWrite && !asked ? "setup" : null);
  const months = data ? withDrafts(data.months, drafts) : [];
  const save = async () => {
    setBusy(true);
    try {
      const rows = changes(data!.months, drafts);
      const result = await api<ReturnType<typeof saveMonths>>("utilities?" + qs, { method: "PUT", json: rows });
      setDrafts({});
      setEditing(false);
      saved(result.audit_id, "Utilities saved");
    } catch (e) {
      toast({ kind: "error", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const close = () => {
    setAsked(true);
    open(null);
  };
  const inUse = !!data && (data.utilities.some((x) => !x.archived) || data.bills.some((x) => !x.archived));
  const columns = !!data && (data.utilities.length > 0 || data.bills.length > 0);
  return (
    <div className="page">
      <header className="page-head">
        <h1>
          Utilities <HelpLink topic="utilities" />
        </h1>
        <div className="head-actions">
          <YearSelect
            value={year}
            onChange={(y) => {
              if (!dirty) setYear(y);
            }}
            extraYears={data?.years}
          />
          {canWrite && !editing && (
            <>
              <button className="btn" onClick={() => open("setup")}>
                Utilities &amp; bills
              </button>
              <button className="btn" disabled={!inUse} onClick={() => open("import")}>
                Import CSV
              </button>
              <button className="btn primary" disabled={!inUse} onClick={() => setEditing(true)}>
                Edit readings
              </button>
            </>
          )}
        </div>
      </header>
      <p className="page-intro">
        {editing
          ? "Enter what you used each month and the full amount of each bill, including taxes and fees. Save all months together."
          : "What you used each month and what each bill came to. A bill can cover more than one utility."}
      </p>
      {error && <div className="alert error">{error}</div>}
      {data?.empty && (
        <p className="muted">
          Nothing is set up yet. Add the utilities you measure and the bills you get in Utilities &amp; bills.
        </p>
      )}
      {data && !data.empty && !columns && (
        <p className="muted">
          No utility or bill is in use in {year}. Restore one in Utilities &amp; bills to enter {year} months.
        </p>
      )}
      {data && columns && (
        <>
          <Table
            editing={editing}
            year={year}
            data={data}
            months={months}
            drafts={drafts}
            edit={edit}
            open={open}
            busy={busy}
          />
          <Charts grid={{ ...data, months }} year={year} />
        </>
      )}
      {editing && (
        <div className="sticky-actions">
          <span>{dirty ? "Unsaved changes" : "Editing " + year}</span>
          <button
            className="btn"
            disabled={busy}
            onClick={() => {
              setDrafts({});
              setEditing(false);
            }}
          >
            {dirty ? "Discard" : "Cancel"}
          </button>
          <button className="btn primary" disabled={busy || !dirty} onClick={() => void save()}>
            {busy ? "Saving…" : "Save"}
          </button>
        </div>
      )}
      {shown === "setup" && <SetupEditor close={close} reload={reload} />}
      {shown === "import" && data && <UtilityImport grid={data} close={close} reload={reload} />}
      {shown && typeof shown === "object" && (
        <PaymentPicker
          cell={shown}
          name={data!.bills.find((x) => x.id === shown.bill_id)!.name}
          close={close}
          choose={(payment) => {
            const amount = linkedAmount(shown.amount_cents, shown.transaction_id, payment);
            edit(amountKey(shown), {
              payment,
              ...(amount !== shown.amount_cents ? { amount: dollarsText(amount) } : {}),
            });
            close();
          }}
        />
      )}
    </div>
  );
}

function Table({
  year,
  data,
  months,
  drafts,
  edit,
  open,
  busy,
  editing,
}: {
  year: number;
  data: Grid;
  months: Month[];
  drafts: Record<string, Draft>;
  edit: (key: string, d: Draft) => void;
  open: (c: AmountCell) => void;
  busy: boolean;
  editing: boolean;
}) {
  const { utilities, bills } = data;
  const order = columnOrder(utilities, bills);
  return (
    <section className={"card table-card utility-grid" + (editing ? " editing" : "")}>
      <table className="data-table">
        <thead>
          <tr>
            <th>Month</th>
            {order.map(({ kind, i }) => {
              if (kind === "u") {
                const m = utilities[i]!;
                return (
                  <th key={"u" + m.id} className="num">
                    {m.name}
                    <small>{m.unit}</small>
                    {m.archived && <small>Archived</small>}
                  </th>
                );
              }
              const m = bills[i]!;
              return (
                <th key={"b" + m.id} className="num">
                  {m.name}
                  <small>{coverage(m)}</small>
                  {m.archived && <small>Archived</small>}
                </th>
              );
            })}
            <th className="num">Total</th>
          </tr>
        </thead>
        <tbody>
          {months.map(({ month, usage, amounts, total }) => (
            <tr key={month}>
              <th>
                {monthLabel(month)}{" "}
                {(usage.some((c) => drafts[usageKey(c)]) || amounts.some((c) => drafts[amountKey(c)])) && (
                  <span className="badge info">Edited</span>
                )}
              </th>
              {order.map(({ kind, i }) => {
                if (kind === "u") {
                  const m = utilities[i]!,
                    c = usage[i]!;
                  return (
                    <td key={"u" + m.id} className="num" data-label={m.name + " · " + m.unit}>
                      {editing && !m.archived ? (
                        <input
                          aria-label={m.name + " " + monthTitle(month) + " usage"}
                          className="cell-input"
                          inputMode="decimal"
                          placeholder="—"
                          disabled={busy}
                          value={drafts[usageKey(c)]?.usage ?? String(c.usage ?? "")}
                          onChange={(e) => edit(usageKey(c), { usage: e.target.value })}
                        />
                      ) : c.usage === null ? (
                        "—"
                      ) : (
                        numberLabel(c.usage)
                      )}
                    </td>
                  );
                }
                const m = bills[i]!,
                  c = amounts[i]!,
                  label = m.name + " " + monthTitle(month);
                return (
                  <td key={"b" + m.id} className="num" data-label={m.name + " bill"}>
                    {editing && !m.archived ? (
                      <>
                        <input
                          aria-label={label + " bill"}
                          className="cell-input"
                          placeholder="—"
                          inputMode="decimal"
                          disabled={busy}
                          value={drafts[amountKey(c)]?.amount ?? dollarsText(c.amount_cents)}
                          onChange={(e) => edit(amountKey(c), { amount: e.target.value })}
                        />
                        <button
                          className="link small"
                          disabled={busy}
                          aria-label={"Link " + label + " bill"}
                          onClick={() => open(c)}
                        >
                          {c.transaction_id ? "Linked #" + c.transaction_id : "Link"}
                        </button>
                      </>
                    ) : (
                      <>
                        {dollars(c.amount_cents)}
                        {c.transaction_id && (
                          <span
                            title={"Linked to transaction #" + c.transaction_id}
                            aria-label={"Linked to transaction #" + c.transaction_id}
                            className="utility-linked"
                          >
                            {" "}
                            ↗
                          </span>
                        )}
                      </>
                    )}
                    {c.mismatch && <small className="badge warn">Paid {dollars(c.linked)}</small>}
                  </td>
                );
              })}
              <td className="num" data-label="Total">
                <b>{dollars(total)}</b>
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th>{year}</th>
            {order.map(({ kind, i }) =>
              kind === "u" ? (
                <td
                  key={"u" + utilities[i]!.id}
                  className="num"
                  data-label={utilities[i]!.name + " · " + utilities[i]!.unit}
                >
                  {numberOrDash(sum(months.map((x) => x.usage[i]!.usage)))}
                </td>
              ) : (
                <td key={"b" + bills[i]!.id} className="num" data-label={bills[i]!.name + " bill"}>
                  {dollars(sum(months.map((x) => x.amounts[i]!.amount_cents)))}
                </td>
              ),
            )}
            <td className="num" data-label="Total">
              {dollars(sum(months.map((x) => x.total)))}
            </td>
          </tr>
        </tfoot>
      </table>
    </section>
  );
}

function PaymentPicker({
  cell,
  name,
  close,
  choose,
}: {
  cell: AmountCell;
  name: string;
  close: () => void;
  choose: (payment: Payment | null) => void;
}) {
  const { qs } = useProperty();
  const amount = cell.amount_cents === null ? "" : "&amount_cents=" + cell.amount_cents;
  const { data, error } = useApi<ReturnType<typeof candidates>>(
    `utilities/payments?${qs}&month=${cell.month}&bill_id=${cell.bill_id}${amount}`,
  );
  const [id, setId] = useState(cell.transaction_id);
  return (
    <Modal title={name + " · " + monthTitle(cell.month)} onClose={close}>
      <p>
        Choose a Utilities payment from this month or either adjacent month. The amount you typed for the bill stays the
        same.
      </p>
      {error && <div className="alert error">{error}</div>}
      {!data && !error && <p className="muted">Loading payments…</p>}
      {data && !data.length && <p className="muted">No matching payments in these three months.</p>}
      {data?.map((x) => (
        <label className="check" key={x.id}>
          <input type="radio" name="payment" checked={id === x.id} onChange={() => setId(x.id)} />
          {x.date} · {x.vendor || x.subcategory || "#" + x.id} · {dollars(x.amount_cents)}
        </label>
      ))}
      <div className="form-actions">
        {cell.transaction_id && (
          <button className="btn" onClick={() => choose(null)}>
            Unlink
          </button>
        )}
        <span className="spacer" />
        <button className="btn" onClick={close}>
          Cancel
        </button>
        <button
          className="btn primary"
          disabled={!data?.some((x) => x.id === id)}
          onClick={() => choose(data!.find((x) => x.id === id)!)}
        >
          Link payment
        </button>
      </div>
    </Modal>
  );
}

function Charts({ grid, year }: { grid: Grid; year: number }) {
  const [selected, setSelected] = useState(0);
  const months = grid.months.map((x) => x.month);
  const billed = grid.bills
    .map((m, i) => ({
      label: m.name,
      values: grid.months.map((x) => {
        const amount = x.amounts[i]!.amount_cents;
        return amount === null ? null : amount / 100;
      }),
    }))
    .filter((s) => s.values.some((v) => v !== null));
  const measured = grid.utilities
    .map((m, i) => ({ m, i }))
    .filter(({ i }) => grid.months.some((x) => x.usage[i]!.usage !== null || x.usage[i]!.previous !== null));
  const pick = measured.find(({ m }) => m.id === selected) ?? measured[0];
  const series: CumulativeSeries[] = pick
    ? [{ label: String(year), role: "current", values: grid.months.map((x) => x.usage[pick.i]!.usage) }]
    : [];
  if (pick && grid.months.some((x) => x.usage[pick.i]!.previous !== null))
    series.push({
      label: String(year - 1),
      role: "compare",
      values: grid.months.map((x) => x.usage[pick.i]!.previous),
    });
  return (
    <>
      {billed.length > 0 && (
        <section className="card utility-chart">
          <h2>Bills by month</h2>
          <StackedMonthly months={months} series={billed} />
        </section>
      )}
      {pick && (
        <section className="card utility-chart">
          <div className="section-head">
            <h2>Usage ({pick.m.unit})</h2>
            <select
              aria-label="Utility for usage"
              value={pick.m.id}
              onChange={(e) => setSelected(Number(e.target.value))}
            >
              {measured.map(({ m }) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </div>
          <CumulativeChart monthlyLabel="Monthly usage" format={numberLabel} series={series} months={months} />
        </section>
      )}
    </>
  );
}
