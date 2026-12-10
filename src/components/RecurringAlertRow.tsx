import { Link, useLocation } from "react-router";
import {
  addLinkFor,
  api,
  qs,
  type RecurringAlert,
  type RecurringSeries,
  type Transaction,
  type TxList,
} from "../api.ts";
import { dateInMonth, fmtDate, money, monthTitle } from "../format.ts";
import { useApi, usePropertyPath, useScopedPath, useSession, type Act } from "../hooks.ts";
import { Amount } from "../lib.tsx";
import { txParts } from "../month-view.ts";
import { useDismissAlert } from "../recurring-dismiss.ts";
import TodoRow from "./TodoRow.tsx";

/** What an alert row reads of its bill: it never needs the month-by-month history. */
type SeriesInfo = Omit<RecurringSeries, "history">;

/** What's wrong with a recurring bill, without repeating its name (the row's title). */
function alertNote(a: RecurringAlert) {
  // the server's second sentence: "It's usually about $79.99 around the 5th."
  const usual = a.message.split(". ").slice(1).join(". ");
  if (a.type === "missing") return `Nothing recorded for ${monthTitle(a.month)}. ${usual}`;
  if (a.type === "duplicate") return `Recorded twice in ${monthTitle(a.month)}. Delete one if it's a duplicate.`;
  const rest = a.message.startsWith(a.label) ? a.message.slice(a.label.length).trim() : a.message;
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

/**
 * A recurring-bill alert, on To do and the Month page; the title opens the month. Missing: add it in one tap when the bill is always the same
 * amount (else the entry form, filled in), or "Nothing was due". Duplicate: the entries, each with Delete. Anything
 * else: "Looks right". Stopping tracking a bill is on the Recurring page.
 */
export default function RecurringAlertRow({
  alert: a,
  series: s,
  property,
  act,
  onChanged,
  linkMonth = true,
}: {
  alert: RecurringAlert;
  series?: SeriesInfo;
  property?: string;
  act: Act;
  onChanged: () => void;
  /** false on the month's own page, where the title would link to itself */
  linkMonth?: boolean;
}) {
  const { canWrite } = useSession();
  const here = useLocation().pathname;
  const dismiss = useDismissAlert(onChanged);
  const at = usePropertyPath();
  const scoped = useScopedPath();
  const link = (to: string) => (s ? at(s.property_id, to) : scoped(to));
  const date = s ? dateInMonth(a.month, s.expected_day) : "";

  const quickAdd = (s: SeriesInfo) => {
    let id = 0;
    void act(
      async () => {
        const tx = await api<Transaction>("transactions", {
          method: "POST",
          json: {
            property_id: s.property_id,
            date,
            amount: Math.abs(s.typical_amount) * (s.kind === "expense" ? -1 : 1),
            category_id: s.category_id,
            vendor: s.vendor,
            subcategory: s.subcategory,
            allocation: s.allocation ?? undefined,
            recurring_id: s.id,
          },
        });
        id = tx.id;
      },
      `Added ${a.label}, ${money(Math.abs(s.typical_amount))} on ${fmtDate(date)}`,
      () => api(`transactions/${id}`, { method: "DELETE" }),
    );
  };

  return (
    <TodoRow
      title={a.label}
      property={property}
      note={alertNote(a)}
      to={linkMonth ? link(`/months/${a.month}`) : undefined}
      below={a.type === "duplicate" && s && a.ids?.length ? <DuplicateEntries alert={a} series={s} act={act} /> : null}
    >
      {canWrite && (
        <>
          {a.type === "missing" &&
            s &&
            (s.fixed_amount ? (
              <button className="btn small primary" onClick={() => quickAdd(s)}>
                Add {money(Math.abs(s.typical_amount))}
              </button>
            ) : (
              <Link className="btn small primary" to={link(addLinkFor(s, date, here))}>
                Add it
              </Link>
            ))}
          <button
            // "Looks right" is the only way to settle a changed amount, so it's the row's main action
            className={a.type === "missing" || a.type === "duplicate" ? "btn small" : "btn small primary"}
            onClick={() => void dismiss(a, false)}
          >
            {a.type === "missing" ? "Nothing was due" : a.type === "duplicate" ? "Not a duplicate" : "Looks right"}
          </button>
        </>
      )}
    </TodoRow>
  );
}

/** The entries behind a possible duplicate, each with Delete (to the trash, with Undo). */
function DuplicateEntries({ alert: a, series: s, act }: { alert: RecurringAlert; series: SeriesInfo; act: Act }) {
  const { canWrite } = useSession();
  const list = useApi<TxList>(
    `transactions${qs({
      month: a.month,
      category: s.category_id,
      vendor: s.vendor || undefined,
      property_id: s.property_id,
      sort: "date_asc",
      limit: 50,
    })}`,
  );
  const items = (list.data?.items ?? []).filter((t) => a.ids?.includes(t.id));
  if (!items.length) return null;
  return (
    <ul className="todo-sub">
      {items.map((t) => (
        <li key={t.id}>
          <span>
            {fmtDate(t.date)}
            <span className="muted"> · {[txParts(t).main, ...txParts(t).rest].join(" · ")}</span>
          </span>
          <Amount value={t.amount} />
          {canWrite ? (
            <button
              className="btn small danger-outline"
              onClick={() =>
                void act(
                  () => api(`transactions/${t.id}`, { method: "DELETE" }),
                  `Deleted the ${fmtDate(t.date)} entry`,
                  () => api(`transactions/${t.id}/restore`, { method: "POST" }),
                )
              }
            >
              Delete
            </button>
          ) : (
            <span />
          )}
        </li>
      ))}
    </ul>
  );
}
