import { useEffect, useEffectEvent, useRef, useState } from "react";
import { apiUrl } from "../portfolio.ts";
import { Link, useSearchParams } from "react-router";
import { qs, type Transaction, type TxCounts, type TxList } from "../api.ts";
import TxEditModal from "../components/TxEditModal.tsx";
import { BulkBar, SelectToggle, TxHeader, TxRow, type HeaderSort, type RowCtx } from "../components/TxRows.tsx";
import { money, monthTitle, THIS_YEAR } from "../format.ts";
import { nestLinked } from "../month-view.ts";
import { useApi, usePendingByEntry, useSession, useProperty, useTxSelection, useWorkingYear } from "../hooks.ts";
import HelpLink from "../components/HelpLink.tsx";

const PAGE = 100;
/** Every filter the page sends to the API, so links from other pages (To do, Reports, Files…) keep working. */
const FILTER_KEYS = [
  "year",
  "import_audit_id",
  "month",
  "category",
  "kind",
  "allocation",
  "q",
  "amount",
  "min_amount",
  "max_amount",
  "needs_review",
  "has_attachment",
  "needs_receipt",
  "vendor",
] as const;
/** the filters behind the "Filters" button */
const MORE_KEYS = ["month", "category", "allocation", "amount", "min_amount", "max_amount", "has_attachment", "vendor"];

type Chip = "all" | "income" | "expense" | "review" | "receipt";
/** `count` = its number in the API's `counts`; optional chips hide when nothing would show, as on the Month page */
const CHIPS: { key: Chip; label: string; count: keyof TxCounts; optional?: boolean }[] = [
  { key: "all", label: "All", count: "all" },
  { key: "income", label: "Income", count: "income" },
  { key: "expense", label: "Expenses", count: "expense" },
  { key: "review", label: "Flagged", count: "needs_review", optional: true },
  { key: "receipt", label: "Needs receipt", count: "needs_receipt", optional: true },
];
const SORTS = [
  ["date_desc", "Newest first"],
  ["date_asc", "Oldest first"],
  ["amount_desc", "Largest first"],
  ["amount_asc", "Smallest first"],
  ["updated_desc", "Recently changed"],
] as const;

/**
 * Every entry, filtered and paged by the server. Rows look and behave like the Month page's list (same chips, search,
 * flag and receipt icons); this page adds the year, the filters the month list has no need for, select mode for
 * changing several entries at once, and month headings while the list is in date order.
 */
export default function Transactions() {
  const { path: scoped, key: propertyKey } = useProperty();
  const { overview, canWrite } = useSession();
  const [params, setParams] = useSearchParams();
  const searchInput = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState(params.get("q") ?? "");
  const [amount, setAmount] = useState(params.get("amount") ?? "");
  const [editing, setEditing] = useState<number | null>(null);
  const pending = usePendingByEntry();

  // Default to the current year. ?year=all shows every year; a month filter implies its own year.
  const yearParam = params.get("year");
  const allYears = yearParam === "all";
  const filters: Record<string, string> = {
    ...Object.fromEntries(FILTER_KEYS.map((k) => [k, params.get(k) ?? ""])),
    property_id: propertyKey,
  };
  // with no year in the address, the shared working year (picked here or on Overview, Categories, Occupancy…)
  const [workingYear, setWorkingYear] = useWorkingYear();
  filters.year = allYears ? "" : yearParam || (filters.month ? "" : String(workingYear));
  const offset = Number(params.get("offset") ?? 0);
  const sort = params.get("sort") ?? "date_desc";
  const query = qs({ ...filters, limit: PAGE, offset, sort, counts: "true" });
  const { data, dataPath, error, loading, reload } = useApi<TxList>(`transactions${query}`);
  const sel = useTxSelection(canWrite, data?.items.map((t) => t.id) ?? []);
  // ticks belong to the rows on screen: another page, filter or order starts over
  const { clear: clearSelection } = sel;
  useEffect(() => clearSelection(), [query, clearSelection]);
  // the order the rows on screen came in: while another order loads they're still the old one's
  const shownSort = new URLSearchParams(dataPath?.split("?")[1] ?? "").get("sort") ?? sort;

  const moreActive = MORE_KEYS.filter((k) => params.get(k)).length;
  const [moreOpen, setMoreOpen] = useState(moreActive > 0);

  function update(patch: Record<string, string>) {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    next.delete("offset");
    setParams(next, { replace: true });
  }
  const set = (key: string, value: string) => update({ [key]: value });

  // Apply delayed input to the latest URL so a chip picked while typing survives.
  const commitText = useEffectEvent((key: "q" | "amount", value: string) => {
    if ((params.get(key) ?? "") !== value) set(key, value);
  });
  useEffect(() => {
    const t = setTimeout(() => commitText("q", search), 300);
    return () => clearTimeout(t);
  }, [search]);
  useEffect(() => {
    const t = setTimeout(() => commitText("amount", amount.trim()), 400);
    return () => clearTimeout(t);
  }, [amount]);

  // Each chip lights up from its own filter, so a link that combines them (expenses that need a receipt) shows both;
  // picking a chip makes it the only one, like on the Month page.
  const chipOn: Record<Chip, boolean> = {
    income: filters.kind === "income",
    expense: filters.kind === "expense",
    review: filters.needs_review === "true",
    receipt: filters.needs_receipt === "true",
    all: false,
  };
  chipOn.all = !chipOn.income && !chipOn.expense && !chipOn.review && !chipOn.receipt;
  const pickChip = (c: Chip) =>
    update({
      kind: c === "income" || c === "expense" ? c : "",
      needs_review: c === "review" ? "true" : "",
      needs_receipt: c === "receipt" ? "true" : "",
    });

  const yearSel = allYears ? "all" : filters.year || (filters.month ?? "").slice(0, 4);
  const narrowed = FILTER_KEYS.some((k) => k !== "year" && params.get(k));
  const filterSummary = [
    filters.month ? monthTitle(filters.month) : allYears ? "All years" : yearSel,
    ...CHIPS.filter((c) => c.key !== "all" && chipOn[c.key]).map((c) => c.label),
    filters.needs_review === "false" && "Not flagged",
    filters.q && `“${filters.q}”`,
    filters.category && (overview.categories.find((c) => String(c.id) === filters.category)?.name ?? filters.category),
    filters.allocation && (filters.allocation === "none" ? "Tax treatment not set" : filters.allocation),
    filters.has_attachment && (filters.has_attachment === "true" ? "Has a receipt" : "No receipt"),
    filters.amount && `Amount ${filters.amount}`,
    filters.min_amount && `At least ${money(Number(filters.min_amount))}`,
    filters.max_amount && `At most ${money(Number(filters.max_amount))}`,
    filters.vendor,
    filters.import_audit_id && "Imported transactions",
  ]
    .filter(Boolean)
    .join(" · ");
  const years = [...new Set([THIS_YEAR, ...overview.years])].sort((a, b) => b - a);
  const clear = () => {
    setSearch("");
    setAmount("");
    const next = new URLSearchParams();
    if (params.get("year")) next.set("year", params.get("year")!);
    if (params.get("sort")) next.set("sort", params.get("sort")!);
    setParams(next, { replace: true });
  };

  const ctx: RowCtx = {
    canWrite,
    showProperty: propertyKey === "all",
    onOpen: setEditing,
    onChanged: () => void reload(),
    pending,
    select: sel.ctx,
  };
  // in date order the page reads as months, each heading a link to that month's page
  // Date and Amount in the column names set the same orders as the Order menu
  const [sortBy, sortDir] = sort.split("_") as [string, "asc" | "desc"];
  const headerSort: HeaderSort = {
    by: sortBy === "date" || sortBy === "amount" ? sortBy : null,
    dir: sortDir,
    onSort: (by) => {
      const next = by === sortBy ? `${by}_${sortDir === "desc" ? "asc" : "desc"}` : `${by}_desc`;
      set("sort", next === "date_desc" ? "" : next);
    },
  };
  const groups = shownSort.startsWith("date_") ? byMonth(data?.items ?? []) : [{ ym: "", items: data?.items ?? [] }];

  return (
    <div className="page">
      <header className="page-head">
        <h1>
          Transactions <HelpLink topic="entries" />
        </h1>
        <div className="head-actions">
          <a className="btn" href={apiUrl(`/api/export/transactions.csv${qs({ ...filters, sort })}`)}>
            Export CSV
          </a>
          {canWrite && (
            <Link className="btn" to={scoped("/import")}>
              Import CSV
            </Link>
          )}
          {canWrite && (
            <Link className="btn primary" to={scoped("/add")}>
              + Add transaction
            </Link>
          )}
        </div>
      </header>

      <section className="card tx-card">
        <div className="section-head">
          <h2>{yearSel === "all" ? "All years" : filters.month ? monthTitle(filters.month) : yearSel}</h2>
          {data && (
            <span className="tx-summary muted small">
              <span>
                {data.total.toLocaleString()} {data.total === 1 ? "transaction" : "transactions"}
              </span>
              <span>
                In <strong className="pos">{money(data.totals.income)}</strong>
              </span>
              <span>
                Out <strong className="neg">{money(data.totals.expense)}</strong>
              </span>
              <span>
                Net <strong>{money(data.totals.net)}</strong>
              </span>
            </span>
          )}
        </div>

        <div className="tx-toolbar">
          <div className="chips" role="group" aria-label="Show">
            {CHIPS.filter((c) => !c.optional || chipOn[c.key] || !data?.counts || data.counts[c.count] > 0).map((c) => (
              <button
                key={c.key}
                className={`chip ${chipOn[c.key] ? "on" : ""}`}
                aria-pressed={chipOn[c.key]}
                onClick={() => pickChip(c.key)}
              >
                {c.label} {data?.counts && <small>{data.counts[c.count].toLocaleString()}</small>}
              </button>
            ))}
          </div>
          <SelectToggle sel={sel} />
        </div>

        {filters.import_audit_id && (
          <div className="chips">
            <button className="chip on" onClick={() => set("import_audit_id", "")} aria-label="Remove import filter">
              Imported transactions ✕
            </button>
          </div>
        )}
        <div className="tx-tools">
          <input
            type="search"
            className="tx-search"
            ref={searchInput}
            placeholder="Search name, category, subcategory, note, ref or amount"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Search"
          />
          <select
            value={yearSel}
            onChange={(e) => {
              update({ year: e.target.value, month: "" });
              if (e.target.value !== "all") setWorkingYear(Number(e.target.value));
            }}
            aria-label="Year"
          >
            <option value="all">All years</option>
            {years.map((y) => (
              <option key={y}>{y}</option>
            ))}
          </select>
          <select
            value={sort}
            onChange={(e) => set("sort", e.target.value === "date_desc" ? "" : e.target.value)}
            aria-label="Order"
          >
            {SORTS.map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
          <button
            className={`btn small ${moreActive ? "has-count" : ""}`}
            aria-expanded={moreOpen}
            aria-controls="tx-more"
            onClick={() => setMoreOpen((o) => !o)}
          >
            Filters{moreActive > 0 && <span className="count">{moreActive}</span>}
          </button>
          {narrowed && (
            <button className="link" onClick={clear}>
              Clear filters
            </button>
          )}
        </div>

        {moreOpen && (
          <div className="tx-more" id="tx-more">
            <label>
              Month
              <select
                value={filters.month ? filters.month.slice(5) : ""}
                onChange={(e) => set("month", e.target.value && !allYears ? `${yearSel}-${e.target.value}` : "")}
                disabled={allYears}
                title={allYears ? "Pick a year first" : undefined}
              >
                <option value="">All months</option>
                {Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, "0")).map((m) => (
                  <option key={m} value={m}>
                    {new Date(2000, Number(m) - 1).toLocaleString("en-US", { month: "long" })}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Category
              <select value={filters.category} onChange={(e) => set("category", e.target.value)}>
                <option value="">All categories</option>
                {overview.categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                    {c.archived ? " (archived)" : ""}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Tax treatment
              <select value={filters.allocation} onChange={(e) => set("allocation", e.target.value)}>
                <option value="">Direct &amp; indirect</option>
                <option value="direct">Direct</option>
                <option value="indirect">Indirect</option>
                <option value="none">Not set</option>
              </select>
            </label>
            <label>
              Receipt
              <select value={filters.has_attachment} onChange={(e) => set("has_attachment", e.target.value)}>
                <option value="">Any</option>
                <option value="true">Has a receipt</option>
                <option value="false">No receipt</option>
              </select>
            </label>
            <label>
              Amount
              <input
                inputMode="decimal"
                placeholder="69.95, 50-100, >500, ~70"
                title="Amount (sign ignored): 69.95 exact · 70 = $70.00–70.99 · 50-100 range · >500 · <20 · ~70 within 10%"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </label>
            {/* filters that only arrive by link have no control of their own; show them so they can be removed */}
            {(filters.vendor || filters.min_amount || filters.max_amount) && (
              <div className="chips tx-link-filters">
                {filters.vendor && (
                  <button className="chip small on" onClick={() => set("vendor", "")} aria-label="Remove payee filter">
                    Name: {filters.vendor} ✕
                  </button>
                )}
                {filters.min_amount && (
                  <button className="chip small on" onClick={() => set("min_amount", "")} aria-label="Remove minimum">
                    At least {money(Number(filters.min_amount))} ✕
                  </button>
                )}
                {filters.max_amount && (
                  <button className="chip small on" onClick={() => set("max_amount", "")} aria-label="Remove maximum">
                    At most {money(Number(filters.max_amount))} ✕
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {error && <div className="alert error">{error}</div>}
        <div className={loading ? "loading" : ""}>
          {data && data.items.length === 0 ? (
            <p className="muted">No transactions match.</p>
          ) : (
            <>
              {groups.length > 0 && (
                <div className="transaction-head">
                  {narrowed && (
                    <div className="filter-summary">
                      <span title={filterSummary}>{filterSummary}</span>
                      <button
                        className="link"
                        onClick={() => {
                          setMoreOpen(true);
                          const search = searchInput.current;
                          search?.focus({ preventScroll: true });
                          search?.closest(".tx-card")?.scrollIntoView();
                        }}
                      >
                        Edit filters
                      </button>
                    </div>
                  )}
                  <TxHeader ctx={ctx} sort={headerSort} sel={sel} ids={data?.items.map((t) => t.id) ?? []} />
                </div>
              )}
              {groups.map((g, i) => (
                <div key={`${g.ym}-${i}`} className="tx-group">
                  {g.ym && (
                    <h3 className="group-title">
                      <Link to={scoped(`/months/${g.ym}`)}>{monthTitle(g.ym)} ›</Link>
                    </h3>
                  )}
                  <ul className="tx-mini tx-flat">
                    {(() => {
                      // in date order a Stripe fee and its add-back sit under their deposit
                      const listed = g.ym ? nestLinked(g.items) : { rows: g.items, nested: new Map() };
                      return listed.rows.map((t) => (
                        <TxRow key={t.id} t={t} ctx={ctx} withCategory nested={listed.nested.get(t.id)} />
                      ));
                    })()}
                  </ul>
                </div>
              ))}
            </>
          )}
        </div>

        <BulkBar sel={sel} rows={data?.items ?? []} onChanged={() => void reload()} />

        {data && data.total > PAGE && (
          <div className="pager">
            <button
              className="btn"
              disabled={offset === 0}
              onClick={() => setParams((p) => (p.set("offset", String(Math.max(0, offset - PAGE))), p))}
            >
              ← Prev
            </button>
            <span>
              {offset + 1}–{Math.min(offset + PAGE, data.total)} of {data.total.toLocaleString()}
            </span>
            <button
              className="btn"
              disabled={offset + PAGE >= data.total}
              onClick={() => setParams((p) => (p.set("offset", String(offset + PAGE)), p))}
            >
              Next →
            </button>
          </div>
        )}
      </section>

      {editing && (
        <TxEditModal
          id={editing}
          initial={data?.items.find((t) => t.id === editing)}
          onClose={() => setEditing(null)}
          onChanged={() => void reload()}
        />
      )}
    </div>
  );
}

/** Consecutive entries of the same month, in the order they came. */
function byMonth(items: Transaction[]) {
  const out: { ym: string; items: Transaction[] }[] = [];
  for (const t of items) {
    const ym = t.date.slice(0, 7);
    const last = out.at(-1);
    if (last?.ym === ym) last.items.push(t);
    else out.push({ ym, items: [t] });
  }
  return out;
}
