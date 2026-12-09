import { Children, useState, type ReactNode } from "react";
import { Link } from "react-router";
import {
  api,
  deleteRecurring,
  trackRecurring,
  type Recurring,
  type RecurringAlert,
  type RecurringSuggestion,
  type Transaction,
  type TxList,
} from "../api.ts";
import TodoRow from "../components/TodoRow.tsx";
import RecurringSuggestionRow from "../components/RecurringSuggestionRow.tsx";
import RecurringAlertRow from "../components/RecurringAlertRow.tsx";
import PossibleDuplicateRow, { type PossibleDuplicateGroup } from "../components/PossibleDuplicateRow.tsx";
import TxEditModal from "../components/TxEditModal.tsx";
import { CandidateList, GuestNightList } from "../components/OwnerStays.tsx";
import type { MonthCompare, StayCandidate } from "../owner-stays.ts";
import { fmtDate, money, monthTitle } from "../format.ts";
import { useAct, useApi, usePropertyPath, useProperty, useSession } from "../hooks.ts";
import { txParts } from "../month-view.ts";
import { dueText } from "../state-tax.ts";
import HelpLink from "../components/HelpLink.tsx";

export interface TodoSummary {
  total: number;
  flagged: number;
  unallocated: number;
  recurring: number;
  recurring_notes: number;
  missing_receipts: number;
  receipts_year: number;
  tax_season: boolean;
  manager: number;
  manager_months: { property_id: number; month: string; to_add: number; to_check: number }[];
  occupancy: number;
  occupancy_items: {
    property_id: number;
    property: string;
    owner_stays: StayCandidate[];
    guest_nights: MonthCompare[];
  }[];
  /** groups of saved entries that may be one entered twice; the entries come from `possible-duplicates` */
  possible_duplicates: number;
  state_tax: number;
  state_tax_items: {
    property_id: number;
    property: string;
    year: number;
    quarter: number;
    label: string;
    due_date: string;
    days_left: number;
    status: "open" | "overdue";
    gross: number;
    complete: boolean;
    location_id: string;
  }[];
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
  const flagged = useApi<TxList>(`transactions?needs_review=true&sort=date_asc&limit=500&${pq}`);
  const unallocated = useApi<TxList>(`transactions?kind=expense&allocation=none&sort=date_asc&limit=500&${pq}`);
  const rec = useApi<Recurring>(`recurring?${pq}`);
  const summary = useApi<TodoSummary>(`todo?${pq}`);
  const dups = useApi<{ total: number; groups: PossibleDuplicateGroup[] }>(`possible-duplicates?limit=200&${pq}`);
  const [editing, setEditing] = useState<number | null>(null);

  // Name each item's property only when the page covers several.
  const all = key === "all";
  const propName = (id: number) => (all ? overview.properties.find((p) => p.id === id)?.name : undefined);

  // One row per entry, even when it's both flagged and missing its allocation.
  const entries = new Map<number, { tx: Transaction; flagged: boolean; unallocated: boolean }>();
  for (const tx of flagged.data?.items ?? []) entries.set(tx.id, { tx, flagged: true, unallocated: false });
  for (const tx of unallocated.data?.items ?? [])
    entries.set(tx.id, { tx, flagged: entries.has(tx.id), unallocated: true });
  const entryRows = [...entries.values()].sort((a, b) => a.tx.date.localeCompare(b.tx.date));
  const flaggedItems = flagged.data?.items ?? [];

  const occ = summary.data?.occupancy_items ?? [];
  const ownerStays = occ.flatMap((o) =>
    o.owner_stays.map((c) => ({ ...c, property_id: o.property_id, property: propName(o.property_id) })),
  );
  const guestNights = occ.flatMap((o) =>
    o.guest_nights.map((m) => ({ ...m, property_id: o.property_id, property: propName(o.property_id) })),
  );
  const dupGroups = dups.data?.groups ?? [];
  const managerMonths = summary.data?.manager_months ?? [];
  const stateTax = summary.data?.state_tax_items ?? [];
  const alerts = rec.data?.alerts ?? [];
  const bills = [...alerts.filter((a) => a.level === "warning"), ...alerts.filter((a) => a.level === "info")];
  const suggestions = rec.data?.suggestions ?? [];
  /** Confirm a suggestion as a bill, or as not one; Undo deletes what was made. */
  const track = (sug: RecurringSuggestion, asBill: boolean) => {
    let id = 0;
    void act(
      async () => {
        id = (await trackRecurring(sug.transaction_ids[0]!, { cadence: sug.cadence, tracked: asBill })).id;
      },
      asBill ? `Tracking ${sug.label}` : `OK, ${sug.label} isn't a recurring bill`,
      () => deleteRecurring(id),
    );
  };
  const seriesOf = (a: RecurringAlert) => rec.data?.series.find((x) => x.id === a.series_id);

  const reloadAll = () => {
    void flagged.reload();
    void unallocated.reload();
    void rec.reload();
    void summary.reload();
    void dups.reload();
    window.dispatchEvent(new Event("todo:changed"));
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
      `Marked ${plural(txs.length, "entry", "entries")} OK`,
      () => reflag(txs),
    );
  };

  const total = summary.data?.total;
  const receipts = summary.data?.tax_season && summary.data.missing_receipts > 0 ? summary.data : null;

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
          count={entryRows.length}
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
        <Group
          title="Possible duplicates"
          count={summary.data?.possible_duplicates ?? dupGroups.length}
          shown={SHOWN_DUPLICATES}
        >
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
        <Group title="Recurring bills" count={bills.filter((a) => a.level === "warning").length}>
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
        <Group title="Look like recurring bills">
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
                  m.to_add ? `${plural(m.to_add, "entry", "entries")} missing from the ledger` : "",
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
