import { Children, useState, type ReactNode } from "react";
import { Link } from "react-router";
import {
  api,
  deleteRecurring,
  trackRecurring,
  type Recurring,
  type RecurringAlert,
  type SeriesInfo,
  type RecurringSuggestion,
  type Transaction,
} from "../api.ts";
import type { TodoSummary } from "../../server/services/todo.ts";
import TodoRow from "../components/TodoRow.tsx";
import RecurringSuggestionRow from "../components/RecurringSuggestionRow.tsx";
import RecurringAlertRow from "../components/RecurringAlertRow.tsx";
import PossibleDuplicateRow, { type PossibleDuplicateGroup } from "../components/PossibleDuplicateRow.tsx";
import TxEditModal from "../components/TxEditModal.tsx";
import { CandidateList, GuestNightList } from "../components/OwnerStays.tsx";
import { fmtDate, money, monthLabel, monthTitle } from "../format.ts";
import { useAct, useApi, usePropertyPath, useProperty, useSession } from "../hooks.ts";
import { propertySettingsPath } from "../scope.ts";
import { txParts } from "../month-view.ts";
import { dueText } from "../state-tax.ts";
import HelpLink from "../components/HelpLink.tsx";

/** GET /todo/list: the summary with the rows behind it (server/services/todo.ts `todoList`). */
interface TodoList {
  summary: TodoSummary;
  /** flagged entries and expenses with no allocation, each once, oldest first; `total` counts past the list */
  entries: { total: number; items: Transaction[] };
  recurring: Pick<Recurring, "alerts" | "suggestions"> & { series: SeriesInfo[] };
  possible_duplicates: { total: number; groups: PossibleDuplicateGroup[] };
}

/** Rows shown per group before "Show all". */
const SHOWN = 10;
/** Possible-duplicate groups are two or more entries each, so fewer show at first. */
const SHOWN_DUPLICATES = 5;
/** "Mark all flagged OK" appears from this many flagged entries. */
const MARK_ALL_FROM = 3;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Everything that needs a look, grouped by the part of the app it belongs to. Every item uses the same row (TodoRow):
 * what it's about (the title opens it), what's wrong, and at most two buttons that fix it, with Undo in the toast.
 * Group counts add up to the nav badge (recurring notes and receipts aren't counted).
 */
export default function Todo() {
  const { key, qs: pq, path: scoped } = useProperty();
  const at = usePropertyPath();
  const { overview, canWrite } = useSession();
  const list = useApi<TodoList>(`todo/list?${pq}`);
  const summary = list.data?.summary;
  const [editing, setEditing] = useState<number | null>(null);

  // Name each item's property only when the page covers several.
  const all = key === "all";
  /** a property's mortgage settings (a "/settings…" path would be the portfolio's Settings, not the property's) */
  const mortgageSettings = (id: number) =>
    `${propertySettingsPath(overview.properties.find((p) => p.id === id)?.slug ?? String(id))}/mortgage`;
  const propName = (id: number) => (all ? overview.properties.find((p) => p.id === id)?.name : undefined);

  // One row per entry, even when it's both flagged and missing its allocation (the server lists it once).
  const entryRows = (list.data?.entries.items ?? []).map((tx) => ({
    tx,
    flagged: tx.needs_review,
    unallocated: tx.kind === "expense" && !tx.allocation,
  }));
  const flaggedItems = entryRows.filter((r) => r.flagged).map((r) => r.tx);

  const occ = summary?.occupancy_items ?? [];
  const ownerStays = occ.flatMap((o) =>
    o.owner_stays.map((c) => ({ ...c, property_id: o.property_id, property: propName(o.property_id) })),
  );
  const guestNights = occ.flatMap((o) =>
    o.guest_nights.map((m) => ({ ...m, property_id: o.property_id, property: propName(o.property_id) })),
  );
  const dupGroups = list.data?.possible_duplicates.groups ?? [];
  const managerMonths = summary?.manager_months ?? [];
  const stateTax = summary?.state_tax_items ?? [];
  const mortgages = summary?.mortgage_items ?? [];
  const rec = list.data?.recurring;
  const alerts = rec?.alerts ?? [];
  const bills = [...alerts.filter((a) => a.level === "warning"), ...alerts.filter((a) => a.level === "info")];
  const suggestions = rec?.suggestions ?? [];
  /** Confirm a suggestion as a bill, or as not one; Undo deletes what was made. */
  const track = (sug: RecurringSuggestion, asBill: boolean) => {
    let id = 0;
    void act(
      async () => {
        id = (await trackRecurring(sug.transaction_ids[0]!, { cadence: sug.cadence, tracked: asBill })).id;
      },
      asBill ? `Tracking ${sug.label}` : `OK, ${sug.label} isn't recurring`,
      () => deleteRecurring(id),
    );
  };
  const seriesOf = (a: RecurringAlert) => rec?.series.find((x) => x.id === a.series_id);

  const reloadAll = () => {
    void list.reload();
  };
  /** Run a change, then say so, with Undo in the toast when it can be undone. */
  const act = useAct(reloadAll);
  const patch = (id: number, json: Record<string, unknown>) => api(`transactions/${id}`, { method: "PATCH", json });
  /** Put flags back with their notes (clearing a flag clears its note): one bulk update per distinct note. */
  const reflag = async (txs: Transaction[]) => {
    for (const note of new Set(txs.map((t) => t.review_note)))
      await api("transactions/bulk-update", {
        method: "POST",
        json: {
          ids: txs.filter((t) => t.review_note === note).map((t) => t.id),
          patch: { needs_review: true, review_note: note },
        },
      });
  };
  const setAllocation = (tx: Transaction, allocation: "direct" | "indirect") =>
    void act(
      () => patch(tx.id, { allocation }),
      allocation === "direct" ? "Set to rental only" : "Set to whole property",
      () => patch(tx.id, { allocation: null }),
    );
  const markAllOk = () => {
    const txs = flaggedItems;
    void act(
      () =>
        api("transactions/bulk-update", {
          method: "POST",
          json: { ids: txs.map((t) => t.id), patch: { needs_review: false } },
        }),
      `Marked ${plural(txs.length, "transaction", "transactions")} OK`,
      () => reflag(txs),
    );
  };

  const total = summary?.total;
  const receipts = summary?.tax_season && summary.missing_receipts > 0 ? summary : null;

  return (
    <div className="page">
      <header className="page-head">
        <h1>
          To do <HelpLink topic="todo" />
        </h1>
      </header>
      {total === 0 && (
        <div className="card all-clear">
          <strong>✓ All caught up.</strong>
        </div>
      )}

      {entryRows.length > 0 && (
        <Group
          title="Transactions"
          count={list.data?.entries.total}
          action={
            canWrite &&
            flaggedItems.length >= MARK_ALL_FROM && (
              <button className="btn small" onClick={markAllOk}>
                Mark all {flaggedItems.length} flagged OK
              </button>
            )
          }
        >
          {entryRows.map(({ tx, flagged: isFlagged, unallocated: isUnallocated }) => {
            const { main, rest, hasName } = txParts(tx);
            const problems = [
              isFlagged ? (tx.review_note ? `Flagged: ${tx.review_note}` : "Flagged for review.") : "",
              isUnallocated ? "Rental only or whole property?" : "",
            ].filter(Boolean);
            return (
              <TodoRow
                key={tx.id}
                title={[main, ...rest].join(" · ")}
                when={hasName ? `${fmtDate(tx.date)} · ${tx.category}` : fmtDate(tx.date)}
                property={propName(tx.property_id)}
                note={<>{problems.join(" ")}</>}
                amount={tx.amount}
                onOpen={() => setEditing(tx.id)}
              >
                {canWrite &&
                  // Allocation first; a flag that's left over gets "Looks right" once it's picked.
                  (isUnallocated ? (
                    <>
                      <button className="btn small" onClick={() => setAllocation(tx, "direct")}>
                        Rental only
                      </button>
                      <button className="btn small" onClick={() => setAllocation(tx, "indirect")}>
                        Whole property
                      </button>
                    </>
                  ) : (
                    <button
                      className="btn primary small"
                      onClick={() =>
                        void act(
                          () => patch(tx.id, { needs_review: false }),
                          "Marked OK",
                          () => reflag([tx]),
                        )
                      }
                    >
                      Looks right
                    </button>
                  ))}
              </TodoRow>
            );
          })}
        </Group>
      )}

      {dupGroups.length > 0 && (
        <Group title="Possible duplicates" count={list.data?.possible_duplicates.total} shown={SHOWN_DUPLICATES}>
          {dupGroups.map((g) => (
            <PossibleDuplicateRow
              key={g.ids.join("-")}
              group={g}
              property={propName(g.property_id)}
              act={act}
              onOpen={setEditing}
            />
          ))}
        </Group>
      )}

      {bills.length > 0 && (
        <Group title="Recurring transactions" count={bills.filter((a) => a.level === "warning").length}>
          {bills.map((a) => (
            <RecurringAlertRow
              key={`${a.series_id}|${a.type}|${a.month}`}
              alert={a}
              series={seriesOf(a)}
              property={propName(seriesOf(a)?.property_id ?? 0)}
              act={act}
              onChanged={reloadAll}
            />
          ))}
        </Group>
      )}

      {canWrite && suggestions.length > 0 && (
        <Group title="Might be recurring">
          {suggestions.map((sug) => (
            <RecurringSuggestionRow
              key={sug.transaction_ids[0]}
              sug={sug}
              property={propName(sug.property_id)}
              to={scoped("/recurring")}
              onTrack={(asBill) => track(sug, asBill)}
            />
          ))}
        </Group>
      )}

      {managerMonths.length > 0 && (
        <Group title="Manager statements" count={managerMonths.length}>
          {managerMonths.map((m) => (
            <TodoRow
              key={`${m.property_id}-${m.month}`}
              title={`${monthTitle(m.month)} statement`}
              property={propName(m.property_id)}
              to={at(m.property_id, `/statement/${m.month}`)}
              note={
                [
                  m.to_add ? `${plural(m.to_add, "transaction", "transactions")} to add` : "",
                  m.to_check ? `${plural(m.to_check, "difference")} to explain` : "",
                ]
                  .filter(Boolean)
                  .join(", ") + "."
              }
            >
              <Link className="btn small primary" to={at(m.property_id, `/statement/${m.month}`)}>
                Open statement
              </Link>
            </TodoRow>
          ))}
        </Group>
      )}

      {stateTax.length > 0 && (
        <Group title="State tax" count={stateTax.length}>
          {stateTax.map((s) => (
            <TodoRow
              key={`${s.property_id}-${s.year}-${s.quarter}`}
              title={`${s.label} sales tax return`}
              property={propName(s.property_id)}
              to={at(s.property_id, `/state-tax?year=${s.year}`)}
              note={
                <>
                  {dueText(s)}. Gross to file {money(s.gross)}.
                  {!s.complete && <span className="muted"> Some months have no manager statement saved.</span>}
                </>
              }
            >
              <Link className="btn small primary" to={at(s.property_id, `/state-tax?year=${s.year}`)}>
                File and pay
              </Link>
            </TodoRow>
          ))}
        </Group>
      )}

      {mortgages.length > 0 && (
        <Group title="Mortgage" count={mortgages.length}>
          {mortgages.map((m) => (
            <TodoRow
              key={m.property_id}
              title={m.reason === "payment_changed" ? "Mortgage payment changed" : "Mortgage numbers due for an update"}
              property={propName(m.property_id)}
              to={mortgageSettings(m.property_id)}
              note={
                m.reason === "payment_changed" ? (
                  <>
                    {monthTitle(m.month!)} paid {money(m.paid!)}, but the statement from {fmtDate(m.statement_date)}{" "}
                    adds up to {money(m.expected)}. Enter the numbers from a newer statement.
                  </>
                ) : (
                  <>
                    The lender usually changes the payment in {monthLabel(m.due_month!, "long")}. Enter the numbers from
                    a statement since then (the current ones are from {fmtDate(m.statement_date)}).
                  </>
                )
              }
            >
              <Link className="btn small primary" to={mortgageSettings(m.property_id)}>
                Update
              </Link>
            </TodoRow>
          ))}
        </Group>
      )}

      {(ownerStays.length > 0 || guestNights.length > 0) && (
        <Group title="Occupancy" count={ownerStays.length + guestNights.length}>
          <CandidateList items={ownerStays} onChange={reloadAll} />
          <GuestNightList items={guestNights} onChange={reloadAll} />
        </Group>
      )}

      {receipts && (
        <Group title="Receipts">
          <TodoRow
            title={`${receipts.receipts_year} receipts`}
            note={`${plural(receipts.missing_receipts, "expense")} without a receipt.`}
            to={scoped(`/files?year=${receipts.receipts_year}&missing=1`)}
          >
            <Link className="btn small" to={scoped(`/files?year=${receipts.receipts_year}&missing=1`)}>
              See them
            </Link>
          </TodoRow>
        </Group>
      )}

      {editing && <TxEditModal id={editing} onClose={() => setEditing(null)} onChanged={reloadAll} />}
    </div>
  );
}

/** A card of To do rows; long lists show the first few with "Show all". */
function Group({
  title,
  count,
  action,
  shown: shownFirst = SHOWN,
  children,
}: {
  title: string;
  count?: number;
  /** rows shown before "Show all" */
  shown?: number;
  /** a button for the whole group, next to the title */
  action?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  // Counts direct children: CandidateList / GuestNightList are one child each (short lists, never cut).
  const rows = Children.toArray(children);
  const shown = open ? rows : rows.slice(0, shownFirst);
  return (
    <section className="card">
      <div className="section-head">
        <h2>
          {title} {!!count && <span className="nav-count inline">{count}</span>}
        </h2>
        {action}
      </div>
      <ul className="todo-list">{shown}</ul>
      {rows.length > shownFirst && (
        <button className="link small todo-more" onClick={() => setOpen((v) => !v)}>
          {open ? "Show fewer" : `Show all ${rows.length}`}
        </button>
      )}
    </section>
  );
}
