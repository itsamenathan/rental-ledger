import { api, type Transaction } from "../api.ts";
import { fmtDate, money } from "../format.ts";
import { useSession, type Act } from "../hooks.ts";
import { Amount } from "../lib.tsx";
import { txParts } from "../month-view.ts";
import TodoRow from "./TodoRow.tsx";

/** One group from `GET /api/possible-duplicates`: entries of one property with the same amount a few days apart. */
export interface PossibleDuplicateGroup {
  ids: number[];
  property_id: number;
  /** signed: expenses negative */
  amount: number;
  first_date: string;
  last_date: string;
  entries: Transaction[];
}

const plural = (n: number) => `${n} transactions`;

/**
 * A group of saved entries that look like one entered twice (To do → Possible duplicates). The entries are listed
 * with their own Delete (Undo in the toast); "Not a duplicate" keeps them all and stops the group coming back.
 * Nothing here changes an entry on its own.
 */
export default function PossibleDuplicateRow({
  group: g,
  property,
  act,
  onOpen,
}: {
  group: PossibleDuplicateGroup;
  property?: string;
  act: Act;
  onOpen: (id: number) => void;
}) {
  const { canWrite } = useSession();
  // "Nov 8 – Nov 9, 2026": the year once when both dates share it
  const sameYear = g.first_date.slice(0, 4) === g.last_date.slice(0, 4);
  const when =
    g.first_date === g.last_date
      ? fmtDate(g.first_date)
      : `${sameYear ? fmtDate(g.first_date).replace(/, \d{4}$/, "") : fmtDate(g.first_date)} – ${fmtDate(g.last_date)}`;
  const dates = g.entries.map((t) => t.date);
  const distinctDates = new Set(dates).size === dates.length;
  const body = { method: "POST", json: { ids: g.ids } } as const;
  return (
    <TodoRow
      title={`${money(Math.abs(g.amount))} ${g.amount < 0 ? "expense" : "income"} · ${plural(g.entries.length)}`}
      when={when}
      property={property}
      note="Same amount within 3 days. Delete the repeat, or say they're separate."
      below={
        <ul className="todo-sub duplicate-rows">
          {g.entries.map((t) => (
            <li key={t.id}>
              <button className="link" onClick={() => onOpen(t.id)}>
                {fmtDate(t.date)}
                <span className="muted"> · {[txParts(t).main, ...txParts(t).rest].join(" · ")}</span>
              </button>
              <Amount value={t.amount} />
              {canWrite ? (
                <button
                  className="btn small danger-outline"
                  aria-label={`Delete ${fmtDate(t.date)}, ${txParts(t).main}`}
                  onClick={() =>
                    void act(
                      () => api(`transactions/${t.id}`, { method: "DELETE" }),
                      `Deleted the ${fmtDate(t.date)} transaction`,
                      () => api(`transactions/${t.id}/restore`, { method: "POST" }),
                    )
                  }
                >
                  Delete
                  {distinctDates ? " " + fmtDate(t.date).replace(/, \d{4}$/, "") : ""}
                </button>
              ) : (
                <span />
              )}
            </li>
          ))}
        </ul>
      }
    >
      {canWrite && (
        <button
          className="btn small"
          onClick={() =>
            void act(
              () => api("possible-duplicates/dismiss", body),
              "Marked as not a duplicate",
              () => api("possible-duplicates/restore", body),
            )
          }
        >
          Not a duplicate
        </button>
      )}
    </TodoRow>
  );
}
