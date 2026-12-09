import type { Lookalikes } from "../possible-duplicates.ts";
import { TxRow, type RowCtx } from "./TxRows.tsx";

/** How many matches the notice lists before "and N more". */
const SHOWN = 3;

/**
 * The warning for a possible duplicate: what matched, each entry a row that opens it. It only warns; whatever it sits
 * in still saves as before. `action` finishes "Open one to check before you …".
 */
export function DuplicateNotice({
  found,
  onOpen,
  action = "save",
}: {
  found: Lookalikes;
  onOpen: (id: number) => void;
  action?: string;
}) {
  // A picker: tapping a row is the whole action, with no flag/receipt buttons.
  const ctx: RowCtx = { canWrite: false, showProperty: false, actions: false, onOpen, onChanged: () => {} };
  const shown = found.items.slice(0, SHOWN);
  const more = found.total - shown.length;
  return (
    <div className="alert warn dup-notice" role="status">
      <p>
        <strong>Possible duplicate.</strong> {found.total === 1 ? "An entry has" : `${found.total} entries have`} this
        exact amount within {found.days} days of this date. Open {found.total === 1 ? "it" : "one"} to check before you{" "}
        {action}.
      </p>
      <ul className="tx-mini tx-flat">
        {shown.map((t) => (
          <TxRow key={t.id} t={t} ctx={ctx} withCategory />
        ))}
      </ul>
      {more > 0 && <p className="muted small">and {more} more</p>}
    </div>
  );
}
