import { useUtilityWrite } from "../utility-write.ts";
import { Fragment, useState } from "react";
import type { meters, saveMeter } from "../../server/services/utilities.ts";
import type { inspect, preview, commit } from "../../server/services/utility-import.ts";
import { api } from "../api.ts";
import { useApi, useProperty, useToast } from "../hooks.ts";
import { Modal } from "../lib.tsx";
import ActionsMenu from "../components/ActionsMenu.tsx";
type Props = { close: () => void; reload: () => Promise<unknown> };
type Meters = ReturnType<typeof meters>;
export function MeterEditor({ close, reload }: Props) {
  const { qs } = useProperty();
  const path = "utilities/meters?" + qs;
  const list = useApi<Meters>(path);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const saved = useUtilityWrite(() => Promise.all([reload(), list.reload()]));
  const [form, setForm] = useState<{ meter?: Meters[number]; combined: boolean } | null>(null);
  const active = list.data?.filter((m) => !m.archived && m.unit) ?? [];
  const groupFor = (id: number) => list.data?.find((b) => !b.archived && b.covers.includes(id));
  async function save(json: object) {
    setBusy(true);

    try {
      const result = await api<ReturnType<typeof saveMeter>>(path, { method: "POST", json });
      saved(result.audit_id, result.meter ? "Meter saved" : "Meter removed");
      return true;
    } catch (e) {
      toast({ kind: "error", text: (e as Error).message });
      return false;
    } finally {
      setBusy(false);
    }
  }
  const current = form?.meter;
  if (form)
    return (
      <Modal
        title={(current ? "Edit " : "Add ") + (form.combined ? "combined bill" : "meter")}
        onClose={() => setForm(null)}
      >
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            const covers = data.getAll("covers").map(Number);
            if (form.combined && covers.length < 2) {
              toast({ kind: "error", text: "Choose at least two meters." });
              return;
            }
            if (await save({ id: current?.id, name: data.get("name"), unit: data.get("unit") ?? "", covers }))
              setForm(null);
          }}
        >
          <label>
            {form.combined ? "Bill name" : "Meter name"}
            <input
              required
              name="name"
              defaultValue={current?.name}
              maxLength={100}
              placeholder={form.combined ? "Electric + water" : "Propane"}
            />
          </label>
          {form.combined ? (
            <>
              <p>
                Choose the meters on this bill. You’ll enter usage separately and one total including taxes and fees.
                Months with separate bills keep them.
              </p>
              {active.map((m) => {
                const other = groupFor(m.id);
                const unavailable = other && other.id !== current?.id;
                return (
                  <label key={m.id} className="check">
                    <input
                      name="covers"
                      value={m.id}
                      type="checkbox"
                      defaultChecked={current?.covers.includes(m.id)}
                      disabled={!!unavailable}
                    />
                    {m.name} ({m.unit}) {unavailable && "· " + other.name}
                  </label>
                );
              })}
            </>
          ) : (
            <label>
              Unit
              <input
                name="unit"
                defaultValue={current?.unit}
                maxLength={40}
                placeholder="Leave blank for a bill only"
              />
            </label>
          )}
          <div className="form-actions">
            <span className="spacer" />
            <button type="button" className="btn" onClick={() => setForm(null)}>
              Cancel
            </button>
            <button className="btn primary" disabled={busy}>
              {busy ? "Saving…" : "Save"}
            </button>
          </div>
        </form>
      </Modal>
    );
  return (
    <Modal title="Meters & bills" onClose={close}>
      <p>
        Each meter has its own bill unless you combine it with others. “Use separate bills” keeps the old amounts in a
        bill-only column.
      </p>
      {list.error && <div className="alert error">{list.error}</div>}
      {list.loading && !list.data && <p className="muted">Loading meters…</p>}
      {list.data?.map((m) => (
        <div className="utility-meter" key={m.id}>
          <div>
            <strong>{m.name}</strong> {m.archived && <span className="badge muted">Archived</span>}
            <div className="muted small">
              {m.covers.length
                ? list.data
                    ?.filter((x) => m.covers.includes(x.id))
                    .map((x) => x.name)
                    .join(" + ")
                : m.unit
                  ? m.unit + " · " + (groupFor(m.id)?.name ?? "Separate bill")
                  : "Bill only"}
            </div>
          </div>
          <div className="actions">
            <button className="btn small" onClick={() => setForm({ meter: m, combined: !!m.covers.length })}>
              Edit
            </button>
            <ActionsMenu label={"Manage " + m.name}>
              {!!m.covers.length && (
                <button className="menu-item" disabled={busy} onClick={() => void save({ id: m.id, covers: [] })}>
                  Use separate bills
                </button>
              )}
              <button
                className="menu-item"
                disabled={busy}
                onClick={() => void save({ id: m.id, archived: !m.archived })}
              >
                {m.archived ? "Restore" : "Archive"}
              </button>
              <button
                className="menu-item danger"
                disabled={busy}
                onClick={() => void save({ id: m.id, remove: true })}
              >
                Remove
              </button>
            </ActionsMenu>
          </div>
        </div>
      ))}
      <div className="form-actions">
        <button className="btn" onClick={() => setForm({ combined: false })}>
          Add meter
        </button>
        <button className="btn primary" disabled={active.length < 2} onClick={() => setForm({ combined: true })}>
          Combine bills
        </button>
      </div>
    </Modal>
  );
}
export function UtilityImport({ close, reload, meters }: Props & { meters: Meters }) {
  const { qs } = useProperty();
  const [text, setText] = useState("");
  const [file, setFile] = useState<ReturnType<typeof inspect>>();
  const [mapping, setMapping] = useState<string[]>([]);
  const [check, setCheck] = useState<ReturnType<typeof preview>>();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const saved = useUtilityWrite(reload);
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
    <Modal title="Import utility readings" onClose={close} wide>
      <p>Choose a CSV with one row per month. Existing readings stay as they are.</p>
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
            {meters.map((m) => (
              <Fragment key={m.id}>
                {m.unit && <option value={"usage:" + m.id}>{m.name} usage</option>}
                <option value={"bill:" + m.id}>{m.name} bill</option>
              </Fragment>
            ))}
            {c.canCreate && (
              <option value={"new:" + i}>
                Create meter · {c.name} {c.unit} {c.bill ? "bill" : "usage"}
              </option>
            )}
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
                  saved(result.audit_id, "Imported " + result.count + " readings", "Undo import");
                  close();
                })
              }
            >
              {busy ? "Importing…" : "Import " + count + " readings"}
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
