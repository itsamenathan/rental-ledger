import { useUtilityWrite } from "../utility-write.ts";
import { useState } from "react";
import type { yearGrid, candidates, saveReadings } from "../../server/services/utilities.ts";
import { sum, metrics, rankBills, linkedBill } from "../../server/services/utility-values.ts";
import { api } from "../api.ts";
import { useApi, useProperty, useSession, useToast, useWorkingYear } from "../hooks.ts";
import { money, monthLabel, monthTitle } from "../format.ts";
import { YearSelect, Modal } from "../lib.tsx";
import HelpLink from "../components/HelpLink.tsx";
import { CumulativeChart, StackedMonthly, type CumulativeSeries } from "../components/Charts.tsx";
import { MeterEditor, UtilityImport } from "./UtilitySetup.tsx";
import "./utilities.css";

type Grid = ReturnType<typeof yearGrid>;
type Cell = Grid["months"][number]["cells"][number];
type Draft = { usage?: string; bill?: string; payment?: ReturnType<typeof candidates>[number] | null };
const key = (c: Cell) => c.month + "/" + c.meter_id;
const numberLabel = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 5 });
const rateLabel = (n: number) => "$" + n.toFixed(4);
const dollars = (n: number | null) => (n === null ? "—" : money(n / 100));
const amount = (n: number | null) => (n === null ? "" : (n / 100).toFixed(2));
function edited(c: Cell, d: Draft = {}) {
  const usage =
    d.usage === undefined ? c.usage : d.usage === "" || !Number.isFinite(Number(d.usage)) ? null : Number(d.usage);
  const bill_cents =
    d.bill === undefined
      ? c.bill_cents
      : d.bill === "" || !Number.isSafeInteger(Math.round(Number(d.bill) * 100))
        ? null
        : Math.round(Number(d.bill) * 100);
  const linked = d.payment === undefined ? c.linked : (d.payment?.bill_cents ?? null);
  return {
    ...c,
    usage,
    bill_cents,
    linked,
    transaction_id: d.payment === undefined ? c.transaction_id : (d.payment?.id ?? null),
    ...metrics(usage, bill_cents, c.previous, linked),
  };
}
function changedReadings(months: Grid["months"], drafts: Record<string, Draft>) {
  return months.flatMap((x) =>
    x.cells.flatMap((c) => {
      const d = drafts[key(c)];
      if (!d) return [];
      if (
        (d.usage && c.usage === null) ||
        (d.bill && c.bill_cents === null) ||
        (d.usage && !/^\d*\.?\d+$/.test(d.usage)) ||
        (d.bill && !/^(?:\d+|\d*\.\d{1,2})$/.test(d.bill))
      )
        throw Error("Enter usage as a number and bills in dollars and cents.");
      return [
        {
          meter_id: c.meter_id,
          month: c.month,
          usage: d.usage === undefined ? undefined : c.usage,
          bill_cents: d.bill === undefined ? undefined : c.bill_cents,
          transaction_id: d.payment === undefined ? undefined : c.transaction_id,
        },
      ];
    }),
  );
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
          {scope.id ? "Turn on Track utility usage in property settings." : "Choose a property to see its utilities."}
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
  const saved = useUtilityWrite(reload);
  const [editing, setEditing] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState(false);
  const [dialog, open] = useState<"meters" | "import" | Cell | null>(null);
  const edit = (c: Cell, d: Draft) => setDrafts((old) => ({ ...old, [key(c)]: { ...old[key(c)], ...d } }));
  const dirty = Object.keys(drafts).length > 0;
  const months =
    data?.months.map((x) => {
      const cells = x.cells.map((c) => edited(c, drafts[key(c)]));
      return { ...x, cells, total: sum(cells.map((c) => c.bill_cents)) };
    }) ?? [];
  const save = async () => {
    setBusy(true);
    try {
      const rows = changedReadings(months, drafts);
      const result = await api<ReturnType<typeof saveReadings>>("utilities?" + qs, { method: "PUT", json: { rows } });
      setDrafts({});
      setEditing(false);
      saved(result.audit_id, "Utility readings saved");
    } catch (e) {
      toast({ kind: "error", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const meters = data?.meters ?? [];
  const close = () => open(null);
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
              <button className="btn" onClick={() => open("meters")}>
                Meters &amp; bills
              </button>
              <button className="btn" onClick={() => open("import")}>
                Import CSV
              </button>
              <button className="btn primary" disabled={!meters.length} onClick={() => setEditing(true)}>
                Edit readings
              </button>
            </>
          )}
        </div>
      </header>
      <p className="page-intro">
        {editing
          ? "Enter usage and the full amount of each bill, including taxes and fees. Save all months together."
          : "Usage changes compare each month with the same month last year."}
      </p>
      {meters
        .filter((m) => m.covers.length)
        .map((b) => (
          <p key={b.id} className="utility-coverage">
            <strong>{b.name}</strong> includes{" "}
            {meters
              .filter((m) => b.covers.includes(m.id))
              .map((m) => m.name)
              .join(" + ")}
            . Enter the full bill once, including taxes and fees.
          </p>
        ))}
      {error && <div className="alert error">{error}</div>}
      {data &&
        (meters.length ? (
          <>
            <ReadingGrid
              editing={editing}
              year={year}
              meters={meters}
              months={months}
              drafts={drafts}
              edit={edit}
              open={open}
              busy={busy}
            />
            <Charts grid={{ ...data, months }} year={year} />
          </>
        ) : (
          <p className="muted">Add or restore a meter to see monthly readings.</p>
        ))}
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
      {dialog === "meters" && <MeterEditor close={close} reload={reload} />}
      {dialog === "import" && <UtilityImport meters={meters} close={close} reload={reload} />}
      {dialog && typeof dialog === "object" && (
        <Payment
          cell={dialog}
          name={meters.find((m) => m.id === dialog.meter_id)!.name}
          close={close}
          choose={(payment) => {
            const bill = linkedBill(dialog.bill_cents, dialog.transaction_id, payment);
            edit(dialog, {
              payment,
              ...(bill !== dialog.bill_cents ? { bill: amount(bill) } : {}),
            });
            close();
          }}
        />
      )}
    </div>
  );
}
function ReadingGrid({
  year,
  meters,
  months,
  drafts,
  edit,
  open,
  busy,
  editing,
}: {
  year: number;
  meters: Grid["meters"];
  months: Grid["months"];
  drafts: Record<string, Draft>;
  edit: (c: Cell, d: Draft) => void;
  open: (c: Cell) => void;
  busy: boolean;
  editing: boolean;
}) {
  const usage = meters.flatMap((meter, i) => (meter.unit ? [{ meter, i }] : []));
  const bills = meters.flatMap((meter, i) => (months.some((x) => x.cells[i]!.show_bill) ? [{ meter, i }] : []));
  return (
    <section className={"card table-card utility-grid" + (editing ? " editing" : "")}>
      <table className="data-table">
        <thead>
          <tr>
            <th>Month</th>
            {usage.map(({ meter: m }) => (
              <th key={m.id} className="num">
                {m.name}
                <small>{m.unit}</small>
              </th>
            ))}
            {bills.map(({ meter: m }) => (
              <th key={m.id} className="num">
                {m.name}
                <small>Bill</small>
              </th>
            ))}
            <th className="num">Total</th>
          </tr>
        </thead>
        <tbody>
          {months.map(({ month, cells, total }) => (
            <tr key={month}>
              <th>
                {monthLabel(month)} {cells.some((c) => drafts[key(c)]) && <span className="badge info">Edited</span>}
              </th>
              {usage.map(({ meter: m, i }) => {
                const c = cells[i]!;
                return (
                  <td key={m.id} className="num" data-label={m.name + " · " + m.unit}>
                    {editing ? (
                      <input
                        aria-label={m.name + " " + monthTitle(month) + " usage"}
                        className="cell-input"
                        inputMode="decimal"
                        placeholder="—"
                        disabled={busy}
                        value={drafts[key(c)]?.usage ?? String(c.usage ?? "")}
                        onChange={(e) => edit(c, { usage: e.target.value })}
                      />
                    ) : c.usage === null ? (
                      "—"
                    ) : (
                      numberLabel(c.usage)
                    )}
                    {c.change !== null && (
                      <small>
                        {c.change > 0 ? "+" : ""}
                        {numberLabel(c.change)} {m.unit}
                      </small>
                    )}
                  </td>
                );
              })}
              {bills.map(({ meter: m, i }) => {
                const c = cells[i]!,
                  label = m.name + " " + monthTitle(month);
                return (
                  <td key={m.id} className="num" data-label={m.name + " bill"}>
                    {!c.show_bill ? (
                      "—"
                    ) : (
                      <>
                        {editing ? (
                          <>
                            <input
                              aria-label={label + " bill"}
                              className="cell-input"
                              placeholder="—"
                              inputMode="decimal"
                              disabled={busy}
                              value={drafts[key(c)]?.bill ?? amount(c.bill_cents)}
                              onChange={(e) => edit(c, { bill: e.target.value })}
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
                            {dollars(c.bill_cents)}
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
                        {c.rate !== null && (
                          <small>
                            {rateLabel(c.rate)}/{m.unit}
                          </small>
                        )}
                        {c.mismatch && <small className="badge warn">Paid {dollars(c.linked)}</small>}
                      </>
                    )}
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
            {usage.map(({ meter: m, i }) => {
              const total = sum(months.map((x) => x.cells[i]!.usage));
              return (
                <td key={m.id} className="num" data-label={m.name + " · " + m.unit}>
                  {total === null ? "—" : numberLabel(total)}
                </td>
              );
            })}
            {bills.map(({ meter: m, i }) => (
              <td key={m.id} className="num" data-label={m.name + " bill"}>
                {dollars(sum(months.map((x) => x.cells[i]!.bill_cents)))}
              </td>
            ))}
            <td className="num" data-label="Total">
              {dollars(sum(months.map((x) => x.total)))}
            </td>
          </tr>
        </tfoot>
      </table>
    </section>
  );
}

function Payment({
  cell,
  name,
  close,
  choose,
}: {
  cell: Cell;
  name: string;
  close: () => void;
  choose: (payment: NonNullable<Draft["payment"]> | null) => void;
}) {
  const { qs } = useProperty();
  const { data, error } = useApi<ReturnType<typeof candidates>>(
    `utilities/payments?${qs}&month=${cell.month}&meter_id=${cell.meter_id}`,
  );
  const [id, setId] = useState(cell.transaction_id);
  return (
    <Modal title={name + " · " + monthTitle(cell.month)} onClose={close}>
      <p>Choose a Utilities payment from this month or either adjacent month. Your typed bill stays the same.</p>
      {error && <div className="alert error">{error}</div>}
      {!data && !error && <p className="muted">Loading payments…</p>}
      {data && !data.length && <p className="muted">No matching payments in these three months.</p>}
      {data &&
        rankBills([...data], cell.month, name, cell.bill_cents).map((x) => (
          <label className="check" key={x.id}>
            <input type="radio" name="payment" checked={id === x.id} onChange={() => setId(x.id)} />
            {x.date} · {x.vendor || x.subcategory || "#" + x.id} · {dollars(x.bill_cents)}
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
  const options = grid.meters.filter((m) => m.unit);
  const meter = options.find((m) => m.id === selected) ?? options[0];
  const months = grid.months.map((x) => x.month);
  const cells = meter ? grid.months.map((x) => x.cells.find((c) => c.meter_id === meter.id)!) : [];
  const series: CumulativeSeries[] = [{ label: String(year), role: "current", values: cells.map((c) => c.usage) }];
  if (cells.some((c) => c.previous !== null))
    series.push({ label: String(year - 1), role: "compare", values: cells.map((c) => c.previous) });
  return (
    <>
      <section className="card utility-chart">
        <h2>Bills by month</h2>
        <StackedMonthly
          months={months}
          series={grid.meters
            .map((m, i) => ({
              label: m.name,
              values: grid.months.map((x) => {
                const bill = x.cells[i]!.bill_cents;
                return bill === null ? null : bill / 100;
              }),
            }))
            .filter((_, i) => grid.months.some((x) => x.cells[i]!.show_bill))}
        />
      </section>
      {meter && (
        <section className="card utility-chart">
          <div className="section-head">
            <h2>Usage ({meter.unit})</h2>
            <select
              aria-label="Meter for usage and rate"
              value={meter.id}
              onChange={(e) => setSelected(Number(e.target.value))}
            >
              {options.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </div>
          <CumulativeChart monthlyLabel="Monthly usage" format={numberLabel} series={series} months={months} />
          {cells.some((c) => c.show_bill) && (
            <>
              <h2>Cost per {meter.unit}</h2>
              <CumulativeChart
                monthlyLabel="Cost per unit"
                format={rateLabel}
                series={[{ label: String(year), role: "current", values: cells.map((c) => c.rate) }]}
                months={months}
              />
            </>
          )}
        </section>
      )}
    </>
  );
}
