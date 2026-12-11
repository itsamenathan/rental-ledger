import { useMemo, useState, type FormEvent } from "react";
import { ApiError, type Allocation, type Recurring } from "../api.ts";
import { bulkUpdate, type BulkBefore } from "../bulk-update.ts";
import { fmtDate } from "../format.ts";
import { useApi, useSession } from "../hooks.ts";
import { Modal } from "../lib.tsx";
import { txParts, type Tx } from "../month-view.ts";
import { TaxChoice } from "./TxForm.tsx";

/** as many category chips as the entry form shows; the rest are under "More…" */
const CATEGORY_CHIPS = 6;

interface Failure {
  id: number;
  error: string;
}

interface Suggestions {
  vendors: { vendor: string }[];
  subcategories: { category: string; subcategory: string }[];
  category_use: { category_id: number; uses: number }[];
}

/** The one value every ticked entry has, or undefined when they differ. */
function shared<T>(rows: Tx[], get: (t: Tx) => T): T | undefined {
  if (!rows.length) return undefined;
  const first = get(rows[0]!);
  return rows.every((t) => get(t) === first) ? first : undefined;
}

/**
 * "Edit…" on the bulk bar, laid out like the entry form (`TxForm`): the same rows, chips and "More" fold. Each field
 * shows what the ticked entries share; where they differ nothing is picked and each keeps its own. Only what you change
 * is sent, and one Save changes them all, with Undo in the toast. Fields that can't apply to the ticked mix are left
 * out or explained (a category only for one kind, depreciation only for expenses, a recurring bill only within one
 * property). If some entries can't take the change, nothing is saved and the dialog names them, offering to leave
 * them out.
 */
export default function BulkEdit({
  rows,
  onClose,
  onSaved,
}: {
  rows: Tx[];
  onClose: () => void;
  /** `left` = entries left out because they couldn't take the change */
  onSaved: (before: BulkBefore[], text: string, left: number[]) => void;
}) {
  const { overview } = useSession();
  const sugg = useApi<Suggestions>("suggestions");
  // undefined (or "" for the name) = no change
  const [vendor, setVendor] = useState("");
  const [categoryId, setCategoryId] = useState<number>();
  const [sub, setSub] = useState<string>();
  const [alloc, setAlloc] = useState<"direct" | "indirect">();
  const [propertyId, setPropertyId] = useState<number>();
  const [recurring, setRecurring] = useState<number | null>();
  const [review, setReview] = useState<boolean>();
  const [reviewNote, setReviewNote] = useState("");
  const [dep, setDep] = useState<boolean>();
  const [depNote, setDepNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // entries that couldn't take the change last asked for (`asked`); a different change starts clean
  const [failed, setFailed] = useState<{ asked: string; list: Failure[] } | null>(null);

  const n = rows.length;
  const entries = (k: number) => `${k} ${k === 1 ? "transaction" : "transactions"}`;
  const kind = shared(rows, (t) => t.kind);
  const expenses = rows.filter((t) => t.kind === "expense");
  const total = rows.reduce((sum, t) => sum + Math.round(t.amount * 100), 0) / 100;
  const income = n - expenses.length;
  const kinds = [
    expenses.length && `${expenses.length} ${expenses.length === 1 ? "expense" : "expenses"}`,
    income && `${income} income`,
  ]
    .filter(Boolean)
    .join(" · ");
  const dates = rows.map((t) => t.date).sort();
  const span = dates[0] === dates.at(-1) ? fmtDate(dates[0]!) : `${fmtDate(dates[0]!)} – ${fmtDate(dates.at(-1)!)}`;

  // what each field shows: the change picked, else what they all have now (undefined = they differ)
  const nowCategory = shared(rows, (t) => t.category_id);
  const shownCategory = categoryId ?? nowCategory;
  const category = overview.categories.find((c) => c.id === shownCategory);
  const nowSub = shared(rows, (t) => t.subcategory.trim());
  // a new category leaves the old one's subcategories behind, as in the entry form
  const shownSub = sub ?? (categoryId != null ? "" : nowSub);
  const nowVendor = shared(rows, (t) => t.vendor.trim());
  const nowAlloc = shared(expenses, (t) => t.allocation);
  const nowProperty = shared(rows, (t) => t.property_id);
  const nowRecurring = shared(rows, (t) => t.recurring_id);
  const allReview = shared(rows, (t) => t.needs_review);
  const allDep = shared(rows, (t) => t.possible_depreciation);
  const severalProperties = overview.properties.filter((p) => !p.archived).length > 1;
  const bills = useApi<Recurring>(nowProperty != null ? `recurring?property=${nowProperty}` : null);
  const series = propertyId == null ? (bills.data?.series ?? []) : [];

  const ranked = useMemo(() => {
    const use = new Map(sugg.data?.category_use.map((u) => [u.category_id, u.uses]));
    return overview.categories
      .filter((c) => c.kind === kind && !c.archived)
      .sort((a, b) => (use.get(b.id) ?? 0) - (use.get(a.id) ?? 0) || a.sort_order - b.sort_order);
  }, [overview.categories, kind, sugg.data]);
  const chips = ranked.filter((c, i) => i < CATEGORY_CHIPS || c.id === shownCategory);
  const otherCategories = ranked.filter((c) => !chips.includes(c));
  const subOptions = [
    ...new Set(sugg.data?.subcategories.filter((s) => s.category === category?.name).map((s) => s.subcategory) ?? []),
  ];

  // the change, field by field, and the same in words for the footer
  const patch: Record<string, unknown> = {};
  const said: string[] = [];
  if (vendor.trim()) {
    patch.vendor = vendor.trim();
    said.push(`name ${vendor.trim()}`);
  }
  if (categoryId != null && category) {
    patch.category_id = categoryId;
    said.push(category.name);
  }
  if (shownSub !== undefined && (shownSub !== nowSub || categoryId != null)) {
    if (shownSub || rows.some((t) => t.subcategory.trim())) {
      patch.subcategory = shownSub;
      said.push(shownSub ? `subcategory ${shownSub}` : "no subcategory");
    }
  }
  if (alloc) {
    patch.allocation = alloc;
    said.push(alloc);
  }
  const property = overview.properties.find((p) => p.id === propertyId);
  if (property) {
    patch.property_id = property.id;
    said.push(`moved to ${property.name}`);
  }
  if (recurring !== undefined) {
    patch.recurring_id = recurring;
    const bill = series.find((b) => b.id === recurring);
    said.push(bill ? `recurring ${bill.label}` : "not recurring");
  }
  if (review !== undefined) {
    patch.needs_review = review;
    if (review && reviewNote.trim()) patch.review_note = reviewNote.trim();
    said.push(review ? "needs review" : "reviewed");
  }
  if (dep !== undefined) {
    patch.possible_depreciation = dep;
    if (dep && depNote.trim()) patch.depreciation_note = depNote.trim();
    said.push(dep ? "possibly depreciable" : "not depreciable");
  }

  const asked = JSON.stringify(patch);
  const failures = failed?.asked === asked ? failed.list : [];
  const skipped = new Set(failures.map((f) => f.id));
  const rest = n - skipped.size;
  const byId = new Map(rows.map((t) => [t.id, t]));

  const save = async (leaveOut: Set<number>) => {
    const ids = rows.map((t) => t.id).filter((id) => !leaveOut.has(id));
    setBusy(true);
    setError("");
    try {
      const before = await bulkUpdate(ids, patch);
      onSaved(before, `${entries(ids.length)} changed`, [...leaveOut]);
    } catch (e) {
      const f = e instanceof ApiError ? (e.details as { failures?: Failure[] } | undefined)?.failures : undefined;
      if (f?.length) setFailed({ asked, list: f });
      else setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void save(skipped);
  };
  /** a yes/no flag: a tap sets it for all of them; back to how they all were = no change */
  const flip = (now: boolean | undefined, picked: boolean | undefined, set: (v: boolean | undefined) => void) => {
    const next = !(picked ?? now ?? false);
    set(next === now ? undefined : next);
  };
  const reviewOn = review ?? allReview ?? false;
  const depOn = dep ?? allDep ?? false;
  const differ = (what: string) => `They differ; each keeps its own ${what} unless you pick one.`;
  const some = <span className="optional">some</span>;

  return (
    <Modal title={`Edit ${entries(n)}`} onClose={onClose}>
      <form className="tx-form" onSubmit={submit}>
        {/* the entry form's top, read-only: what kind, how much, when */}
        <div className="ef-hero">
          <span className="bulk-kinds">{kinds}</span>
          <div className="hero-amount">
            <span>{total < 0 && kind !== "expense" ? "−$" : "$"}</span>
            <strong className="bulk-hero-total">{(kind === "expense" ? -total : Math.abs(total)).toFixed(2)}</strong>
          </div>
          <span className="bulk-span">{span}</span>
        </div>

        <div className="ef-rows">
          <label className="ef-row">
            <span className="ef-k">{kind === "income" ? "Paid by" : "Paid to"}</span>
            <input
              list="bulk-vendor-list"
              value={vendor}
              maxLength={200}
              onChange={(e) => setVendor(e.target.value)}
              placeholder={nowVendor === undefined ? "Each keeps its own" : nowVendor || "Add"}
            />
            <datalist id="bulk-vendor-list">
              {sugg.data?.vendors.map((v) => (
                <option key={v.vendor} value={v.vendor} />
              ))}
            </datalist>
          </label>

          <div className="ef-row stack" role="group" aria-label="Category">
            <span className="ef-k">Category</span>
            <div className="ef-v">
              {kind && (
                <div className="chips">
                  {chips.map((c) => (
                    <button
                      type="button"
                      key={c.id}
                      className={`chip ${c.id === shownCategory ? "on" : ""}`}
                      aria-pressed={c.id === shownCategory}
                      // tapping the picked one again goes back to no change
                      onClick={() => setCategoryId(c.id === shownCategory || c.id === nowCategory ? undefined : c.id)}
                    >
                      {c.name}
                    </button>
                  ))}
                  {otherCategories.length > 0 && (
                    <select
                      value=""
                      onChange={(e) => setCategoryId(Number(e.target.value))}
                      aria-label="More categories"
                    >
                      <option value="">More…</option>
                      {otherCategories.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              )}
              {!kind ? (
                <small className="ef-help">
                  Income and expenses are both ticked: tick only one kind to change their category.
                </small>
              ) : shownCategory == null ? (
                <small className="ef-help">{differ("category")}</small>
              ) : null}
            </div>
          </div>

          {category && (
            <div className="ef-row stack" role="group" aria-label="Subcategory">
              <span className="ef-k">Subcategory</span>
              <div className="ef-v">
                <div className="chips">
                  {subOptions.map((s) => (
                    <button
                      type="button"
                      key={s}
                      className={`chip ${s === shownSub ? "on" : ""}`}
                      aria-pressed={s === shownSub}
                      onClick={() => setSub(s === shownSub ? "" : s)}
                    >
                      {s}
                    </button>
                  ))}
                  <input
                    className="chip-input"
                    value={shownSub && !subOptions.includes(shownSub) ? shownSub : ""}
                    onChange={(e) => setSub(e.target.value)}
                    placeholder={subOptions.length ? "Other…" : "e.g. Electric, Hot tub"}
                    aria-label="Subcategory name"
                  />
                </div>
                {shownSub === undefined && <small className="ef-help">{differ("subcategory")}</small>}
              </div>
            </div>
          )}

          {expenses.length > 0 && (
            <TaxChoice
              value={(alloc ?? nowAlloc ?? null) as Allocation}
              usual={kind === "expense" && category ? category.default_allocation : null}
              onChange={(a) => setAlloc(a === nowAlloc ? undefined : a)}
              note={
                expenses.length < n
                  ? `Only for the ${expenses.length} expenses; income has none.`
                  : !alloc && nowAlloc === undefined
                    ? differ("setting")
                    : undefined
              }
            />
          )}

          <details className="ef-more">
            <summary className="ef-row">
              <span className="ef-k">More</span>
              <span className="ef-more-list">
                {severalProperties ? "property, " : ""}
                {series.length ? "recurring, " : ""}flags
              </span>
            </summary>
            <div className="more-body">
              {severalProperties && (
                <label className="ef-row">
                  <span className="ef-k">Property</span>
                  <select
                    value={propertyId ?? nowProperty ?? ""}
                    onChange={(e) => {
                      const id = e.target.value ? Number(e.target.value) : undefined;
                      setPropertyId(id === nowProperty ? undefined : id);
                      setRecurring(undefined);
                    }}
                  >
                    {nowProperty == null && <option value="">Each keeps its own</option>}
                    {overview.properties
                      .filter((p) => !p.archived)
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                  </select>
                </label>
              )}
              {series.length > 0 && (
                <label className="ef-row">
                  <span className="ef-k">Recurring</span>
                  <select
                    value={
                      recurring !== undefined
                        ? String(recurring ?? "")
                        : nowRecurring === undefined
                          ? "keep"
                          : String(nowRecurring ?? "")
                    }
                    onChange={(e) => {
                      const v = e.target.value;
                      const id = v === "keep" ? undefined : v ? Number(v) : null;
                      setRecurring(id === nowRecurring ? undefined : id);
                    }}
                  >
                    {nowRecurring === undefined && <option value="keep">Each keeps its own</option>}
                    <option value="">Not recurring</option>
                    {series.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.label}
                        {b.tracked ? "" : " (not tracked)"} · {b.cadence_label.toLowerCase()}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <div className="ef-row stack" role="group" aria-label="Flags">
                <span className="ef-k">Flags</span>
                <div className="ef-v">
                  <div className="chips">
                    <button
                      type="button"
                      className={`chip ${reviewOn ? "on" : ""}`}
                      aria-pressed={reviewOn}
                      onClick={() => flip(allReview, review, setReview)}
                    >
                      Needs review{allReview === undefined && review === undefined && <> {some}</>}
                    </button>
                    {kind === "expense" && (
                      <button
                        type="button"
                        className={`chip ${depOn ? "on" : ""}`}
                        aria-pressed={depOn}
                        onClick={() => flip(allDep, dep, setDep)}
                      >
                        Possibly depreciable{allDep === undefined && dep === undefined && <> {some}</>}
                      </button>
                    )}
                  </div>
                  {review === false && <small className="ef-help">Clears their flags and notes.</small>}
                </div>
              </div>
              {review === true && (
                <label className="ef-row">
                  <span className="ef-k">To check</span>
                  <input
                    placeholder="What needs checking? (blank keeps their own notes)"
                    value={reviewNote}
                    onChange={(e) => setReviewNote(e.target.value)}
                  />
                </label>
              )}
              {dep === true && (
                <label className="ef-row">
                  <span className="ef-k">Why</span>
                  <input
                    placeholder="e.g. couch for the rental, carpet replacement"
                    value={depNote}
                    onChange={(e) => setDepNote(e.target.value)}
                  />
                </label>
              )}
            </div>
          </details>
        </div>

        <div className="form-actions ef-foot">
          {failures.length > 0 && (
            <div className="alert error bulk-failures">
              <strong>Nothing was changed: {entries(failures.length)} can't take this change.</strong>
              <ul>
                {failures.map((f) => {
                  const t = byId.get(f.id);
                  return (
                    <li key={f.id}>
                      {t ? `${txParts(t).main}, ${fmtDate(t.date)}` : `#${f.id}`}: {f.error}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {error && <div className="alert error">{error}</div>}
          <span className="meta ef-meta">{said.length ? `Sets ${said.join(", ")}` : "Nothing changed yet"}</span>
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !said.length || (failures.length > 0 && rest === 0)}>
            {busy ? "Saving…" : failures.length ? `Leave them out, change ${rest}` : `Change ${entries(n)}`}
          </button>
        </div>
      </form>
    </Modal>
  );
}
