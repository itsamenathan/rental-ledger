import { useUtilityWrite } from "../utility-write.ts";
import { useState } from "react";
import type { setup, saveUtility, saveBill, yearGrid } from "../../server/services/utilities.ts";
import type { inspect, preview, commit } from "../../server/services/utility-import.ts";
import { api } from "../api.ts";
import { useApi, useProperty, useToast } from "../hooks.ts";
import { Modal } from "../lib.tsx";
import ActionsMenu from "../components/ActionsMenu.tsx";
type Props = { close: () => void; reload: () => Promise<unknown> };
type Setup = ReturnType<typeof setup>;
type Form =
  | { kind: "utility"; current?: Setup["utilities"][number] }
  | { kind: "bill"; current?: Setup["bills"][number] };
const UNITS = ["kWh", "TGAL", "gallons", "therms", "CCF"];

/** Say what you measure (utilities) and what you pay (bills, each covering any number of utilities). */
export function SetupEditor({ close, reload }: Props) {
  const { qs } = useProperty();
  const list = useApi<Setup>("utilities/setup?" + qs);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<Form | null>(null);
  const toast = useToast();
  const saved = useUtilityWrite(() => Promise.all([reload(), list.reload()]));
  const utilities = list.data?.utilities ?? [];
  const bills = list.data?.bills ?? [];
  async function save(kind: "utility" | "bill", json: object, text: string) {
    setBusy(true);
    try {
      const result = await api<ReturnType<typeof saveUtility> | ReturnType<typeof saveBill>>(
        "utilities/" + kind + "?" + qs,
        { method: "POST", json },
      );
      saved(result.audit_id, text);
      return true;
    } catch (e) {
      toast({ kind: "error", text: (e as Error).message });
      return false;
    } finally {
      setBusy(false);
    }
  }
  if (form?.kind === "utility") {
    const current = form.current;
    return (
      <Modal title={current ? "Edit utility" : "Add utility"} onClose={() => setForm(null)}>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            if (
              await save(
                "utility",
                { id: current?.id, name: data.get("name"), unit: data.get("unit") },
                "Utility saved",
              )
            )
              setForm(null);
          }}
        >
          <label>
            Name
            <input required name="name" defaultValue={current?.name} maxLength={100} placeholder="Electric" />
          </label>
          <label>
            Unit
            <input
              required
              name="unit"
              list="utility-units"
              defaultValue={current?.unit}
              maxLength={40}
              placeholder="kWh"
            />
            <datalist id="utility-units">
              {UNITS.map((x) => (
                <option key={x} value={x} />
              ))}
            </datalist>
          </label>
          <p className="muted">
            A utility is what you measure each month. A unit can’t change once it has usage, so add a new utility for a
            different unit.
          </p>
          <FormActions busy={busy} cancel={() => setForm(null)} />
        </form>
      </Modal>
    );
  }
  if (form?.kind === "bill") {
    const current = form.current;
    const choices = utilities.filter((x) => !x.archived || current?.covers.includes(x.id));
    return (
      <Modal title={current ? "Edit bill" : "Add bill"} onClose={() => setForm(null)}>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            const covers = data.getAll("covers").map(Number);
            if (await save("bill", { id: current?.id, name: data.get("name"), covers }, "Bill saved")) setForm(null);
          }}
        >
          <label>
            Bill name
            <input required name="name" defaultValue={current?.name} maxLength={100} placeholder="City utilities" />
          </label>
          <fieldset>
            <legend>Utilities on this bill</legend>
            {choices.map((m) => (
              <label key={m.id} className="check">
                <input name="covers" value={m.id} type="checkbox" defaultChecked={current?.covers.includes(m.id)} />
                {m.name} ({m.unit}) {m.archived && "· archived"}
              </label>
            ))}
            {!choices.length && <p className="muted">No utilities yet. Add the utilities you measure first.</p>}
          </fieldset>
          <p className="muted">
            You enter usage for each utility and one amount for the bill, including taxes and fees. Leave every box
            unticked for something you only pay for, such as internet.
          </p>
          <FormActions busy={busy} cancel={() => setForm(null)} />
        </form>
      </Modal>
    );
  }
  return (
    <Modal title="Utilities & bills" onClose={close}>
      <p>
        <strong>Utilities</strong> are what you measure each month, such as electric in kWh. <strong>Bills</strong> are
        what you pay. One bill can cover several utilities, such as electric and water on one city statement, or none,
        such as internet.
      </p>
      {list.error && <div className="alert error">{list.error}</div>}
      {list.loading && !list.data && <p className="muted">Loading…</p>}
      <h3>Utilities</h3>
      {list.data && !utilities.length && <p className="muted">None yet.</p>}
      {utilities.map((m) => (
        <div className="utility-row" key={m.id}>
          <div>
            <strong>{m.name}</strong> {m.archived && <span className="badge muted">Archived</span>}
            <div className="muted small">{m.unit}</div>
          </div>
          <div className="actions">
            <button className="btn small" onClick={() => setForm({ kind: "utility", current: m })}>
              Edit
            </button>
            <ActionsMenu label={"Manage " + m.name}>
              <button
                className="menu-item"
                disabled={busy}
                onClick={() =>
                  void save(
                    "utility",
                    { id: m.id, archived: !m.archived },
                    m.archived ? "Utility restored" : "Utility archived",
                  )
                }
              >
                {m.archived ? "Restore" : "Archive"}
              </button>
              <button
                className="menu-item danger"
                disabled={busy}
                onClick={() => void save("utility", { id: m.id, remove: true }, "Utility removed")}
              >
                Remove
              </button>
            </ActionsMenu>
          </div>
        </div>
      ))}
      <div className="form-actions">
        <button className="btn" onClick={() => setForm({ kind: "utility" })}>
          Add utility
        </button>
      </div>
      <h3>Bills</h3>
      {list.data && !bills.length && <p className="muted">None yet.</p>}
      {bills.map((m) => (
        <div className="utility-row" key={m.id}>
          <div>
            <strong>{m.name}</strong> {m.archived && <span className="badge muted">Archived</span>}
            <div className="muted small">
              {m.covers.length
                ? utilities
                    .filter((x) => m.covers.includes(x.id))
                    .map((x) => x.name)
                    .join(", ")
                : "Bill only"}
            </div>
          </div>
          <div className="actions">
            <button className="btn small" onClick={() => setForm({ kind: "bill", current: m })}>
              Edit
            </button>
            <ActionsMenu label={"Manage " + m.name}>
              <button
                className="menu-item"
                disabled={busy}
                onClick={() =>
                  void save("bill", { id: m.id, archived: !m.archived }, m.archived ? "Bill restored" : "Bill archived")
                }
              >
                {m.archived ? "Restore" : "Archive"}
              </button>
              <button
                className="menu-item danger"
                disabled={busy}
                onClick={() => void save("bill", { id: m.id, remove: true }, "Bill removed")}
              >
                Remove
              </button>
            </ActionsMenu>
          </div>
        </div>
      ))}
      <div className="form-actions">
        <button className="btn" onClick={() => setForm({ kind: "bill" })}>
          Add bill
        </button>
        <span className="spacer" />
        <button className="btn primary" onClick={close}>
          Done
        </button>
      </div>
    </Modal>
  );
}
function FormActions({ busy, cancel }: { busy: boolean; cancel: () => void }) {
  return (
    <div className="form-actions">
      <span className="spacer" />
      <button type="button" className="btn" onClick={cancel}>
        Cancel
      </button>
      <button className="btn primary" disabled={busy}>
        {busy ? "Saving…" : "Save"}
      </button>
    </div>
  );
}

export function UtilityImport({ close, reload, grid }: Props & { grid: ReturnType<typeof yearGrid> }) {
  const { qs } = useProperty();
  const [text, setText] = useState("");
  const [file, setFile] = useState<ReturnType<typeof inspect>>();
  const [mapping, setMapping] = useState<string[]>([]);
  const [check, setCheck] = useState<ReturnType<typeof preview>>();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const saved = useUtilityWrite(reload);
  const utilities = grid.utilities.filter((x) => !x.archived);
  const bills = grid.bills.filter((x) => !x.archived);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toast({ kind: "error", text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const read = async (f: File) => {
    setCheck(undefined);
    setFile(undefined);
    const text = await f.text();
    const data = await api<ReturnType<typeof inspect>>("utilities/inspect?" + qs, { method: "POST", json: { text } });
    setText(text);
    setFile(data);
    setMapping(data.mapping);
  };
  const request = { method: "POST", json: { text, mapping } };
  const count = check?.rows.reduce((n, x) => n + x.items.length, 0);
  return (
    <Modal title="Import utilities from a CSV" onClose={close} wide>
      <p>
        Choose a CSV with one row per month. Months you have already entered stay as they are. Say which column is the
        date, which hold usage for a utility, and which hold the amount of a bill.
      </p>
      <input
        aria-label="Utility CSV"
        type="file"
        accept=".csv,text/csv"
        disabled={busy}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void run(() => read(f));
        }}
      />
      {file?.columns.map((c, i) => (
        <label className="utility-map" key={i}>
          {c.header || "Column " + (i + 1)}
          <select
            disabled={busy}
            value={mapping[i]}
            onChange={(e) => {
              setMapping(mapping.map((x, j) => (i === j ? e.target.value : x)));
              setCheck(undefined);
            }}
          >
            <option value="">Ignore</option>
            <option value="date">Date</option>
            {utilities.map((m) => (
              <option key={"u" + m.id} value={"usage:" + m.id}>
                {m.name} usage
              </option>
            ))}
            {bills.map((m) => (
              <option key={"b" + m.id} value={"bill:" + m.id}>
                {m.name} bill
              </option>
            ))}
            {c.canCreateUtility && (
              <option value={"newu:" + i}>
                Create utility · {c.name} ({c.unit})
              </option>
            )}
            {c.canCreateBill && <option value={"newb:" + i}>Create bill · {c.name}</option>}
          </select>
        </label>
      ))}
      {busy && !file && <p className="muted">Reading columns…</p>}
      {check && (
        <table className="data-table">
          <thead>
            <tr>
              <th>Row</th>
              <th>Month</th>
              <th>Result</th>
            </tr>
          </thead>
          <tbody>
            {check.rows.map((x) => (
              <tr key={x.row}>
                <td>{x.row}</td>
                <td>{x.month}</td>
                <td>
                  {x.status} {x.note}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {file && (
        <div className="form-actions">
          <span className="spacer" />
          <button className="btn" disabled={busy} onClick={close}>
            Cancel
          </button>
          {check ? (
            <button
              className="btn primary"
              disabled={!count || busy}
              onClick={() =>
                void run(async () => {
                  const result = await api<ReturnType<typeof commit>>("utilities/commit?" + qs, request);
                  const set = result.billsToSet.length
                    ? ". Open Utilities & bills to choose what " + result.billsToSet.join(", ") + " covers."
                    : "";
                  saved(result.audit_id, "Imported " + result.count + " values" + set, "Undo import");
                  close();
                })
              }
            >
              {busy ? "Importing…" : "Import " + count + " values"}
            </button>
          ) : (
            <button
              className="btn primary"
              disabled={busy}
              onClick={() =>
                void run(async () =>
                  setCheck(await api<ReturnType<typeof preview>>("utilities/preview?" + qs, request)),
                )
              }
            >
              {busy ? "Checking…" : "Preview"}
            </button>
          )}
        </div>
      )}
    </Modal>
  );
}
