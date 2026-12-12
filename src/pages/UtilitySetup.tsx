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
  function form(m?: Meters[number]) {
    return (
      <form
        key={m ? JSON.stringify(m) : "new"}
        className="utility-meter"
        onSubmit={async (e) => {
          e.preventDefault();
          const el = e.currentTarget;
          if ((await save({ id: m?.id, ...Object.fromEntries(new FormData(el)) })) && !m) el.reset();
        }}
      >
        <label>
          Name
          <input required name="name" defaultValue={m?.name} maxLength={100} />
        </label>
        <label>
          Unit
          <input name="unit" defaultValue={m?.unit} maxLength={40} placeholder="Bill only" />
        </label>
        <div className="actions">
          <button className={m ? "btn small" : "btn primary"} disabled={busy}>
            {busy ? "Saving…" : m ? "Save" : "Add meter"}
          </button>
          {m && (
            <ActionsMenu label={"Manage " + m.name}>
              <button
                type="button"
                className="menu-item"
                disabled={busy}
                onClick={() => void save({ id: m.id, archived: !m.archived })}
              >
                {m.archived ? "Restore" : "Archive"}
              </button>
              <button
                type="button"
                className="menu-item danger"
                disabled={busy}
                onClick={() => void save({ id: m.id, remove: true })}
              >
                Remove
              </button>
            </ActionsMenu>
          )}
        </div>
      </form>
    );
  }
  return (
    <Modal title="Meters" onClose={close}>
      <p>Leave the unit blank for bills without usage. Archive a meter to hide it and keep its history.</p>
      {list.error && <div className="alert error">{list.error}</div>}
      {list.loading && !list.data && <p className="muted">Loading meters…</p>}
      {list.data?.map((m) => (
        <Fragment key={m.id}>
          {m.archived && <span className="badge muted">Archived</span>}
          {form(m)}
        </Fragment>
      ))}
      <h3>New meter</h3>
      {form()}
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
