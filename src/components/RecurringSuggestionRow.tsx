import type { RecurringSuggestion } from "../api.ts";
import { fmtDate, money } from "../format.ts";
import TodoRow from "./TodoRow.tsx";

/**
 * Payments on a steady schedule that aren't a bill yet ("Look like recurring bills"). The To do page and the Recurring
 * page show the same row, so it lives here once. Put it in a `<ul className="todo-list">`.
 */
export default function RecurringSuggestionRow({
  sug,
  property,
  to,
  onTrack,
}: {
  sug: RecurringSuggestion;
  /** property name, only when the list covers several */
  property?: string;
  to?: string;
  onTrack: (asBill: boolean) => void;
}) {
  return (
    <TodoRow
      title={sug.label}
      property={property}
      note={`${sug.cadence_label} · ${sug.fixed_amount ? "" : "about "}${money(Math.abs(sug.typical_amount))} · last ${fmtDate(sug.last_date)}. Track it to be told when a payment is missing.`}
      to={to}
    >
      <button className="btn small primary" onClick={() => onTrack(true)}>
        Track it
      </button>
      <button className="btn small" onClick={() => onTrack(false)}>
        Not recurring
      </button>
    </TodoRow>
  );
}
