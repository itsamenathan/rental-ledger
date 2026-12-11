import { useEffect, useState } from "react";
import { useSearchParams } from "react-router";
import ActionsMenu from "../components/ActionsMenu.tsx";
import HelpLink from "../components/HelpLink.tsx";
import { MonthNav } from "../components/MonthPicker.tsx";
import TodoBanner from "../components/TodoBanner.tsx";
import { DuplicateNotice } from "../components/PossibleDuplicates.tsx";
import TodoRow from "../components/TodoRow.tsx";
import PossibleDuplicateRow from "../components/PossibleDuplicateRow.tsx";
import type { Transaction } from "../api.ts";
import { THIS_YEAR, thisMonth, todoCount } from "../format.ts";
import { useConfirm, useToast } from "../hooks.ts";
import { AllocationBadge, Amount, Modal, YearSelect } from "../lib.tsx";

/** A made-up entry for the possible-duplicate warning. */
const SAMPLE_ENTRY: Transaction = {
  id: 1,
  property_id: 1,
  property: "Harbor View Cottage",
  date: "2026-10-22",
  amount: -120,
  category_id: 1,
  category: "Gardening",
  kind: "expense",
  subcategory: "Lawn",
  vendor: "GreenCut Lawn",
  allocation: "direct",
  possible_depreciation: false,
  depreciation_note: "",
  description: "",
  account: "",
  reference: "",
  needs_review: false,
  review_note: "",
  source: "web",
  external_id: null,
  linked_to: null,
  recurring_id: null,
  attachment_count: 0,
  created_at: "2026-10-22T12:00:00.000Z",
  created_by: null,
  updated_at: "2026-10-22T12:00:00.000Z",
  updated_by: null,
};

/**
 * Every shared piece of the UI on one page, in light and dark: build new screens by copying from here, and look here
 * after changing a shared style. Dev server only (`/<portfolio>/dev/ui`); the rules are in docs/ui.md.
 */
export default function UiGallery() {
  const [params, setParams] = useSearchParams();
  const [theme, setTheme] = useState<"auto" | "light" | "dark">("auto");
  const [year, setYear] = useState(THIS_YEAR);
  const [kind, setKind] = useState<"expense" | "income">("expense");
  const [chip, setChip] = useState("all");
  const [modal, setModal] = useState(false);
  const confirm = useConfirm();
  const toast = useToast();
  const month = params.get("month") ?? thisMonth();

  useEffect(() => {
    const root = document.documentElement;
    if (theme === "auto") delete root.dataset.theme;
    else root.dataset.theme = theme;
    return () => {
      delete root.dataset.theme;
    };
  }, [theme]);

  return (
    <div className="page ui-gallery">
      <header className="page-head">
        <h1>
          UI gallery <HelpLink topic="start" />
        </h1>
        <div className="head-actions">
          <div className="segmented" role="radiogroup" aria-label="Theme">
            {(["auto", "light", "dark"] as const).map((t) => (
              <button
                key={t}
                role="radio"
                aria-checked={theme === t}
                className={theme === t ? "on" : ""}
                onClick={() => setTheme(t)}
              >
                {t === "auto" ? "System" : t === "light" ? "Light" : "Dark"}
              </button>
            ))}
          </div>
          <button className="btn">Secondary</button>
          <button className="btn primary">+ Add transaction</button>
        </div>
      </header>
      <p className="page-intro">
        A page's skeleton: title with its Help "?", pickers then buttons in head-actions (one primary, last), this
        intro. Rules: docs/ui.md.
      </p>
      <TodoBanner
        items={[
          todoCount(1, "flagged transaction", "flagged transactions"),
          todoCount(2, "recurring transaction to check", "recurring transactions to check"),
        ]}
      />

      <section className="card">
        <h2>Buttons, by role</h2>
        <table className="data-table">
          <tbody>
            <tr>
              <td>A page's main action</td>
              <td>
                <button className="btn primary">+ Add transaction</button>
              </td>
            </tr>
            <tr>
              <td>Other page actions</td>
              <td>
                <button className="btn">Export CSV</button>
              </td>
            </tr>
            <tr>
              <td>A row's main action (even when it's the only one)</td>
              <td>
                <button className="btn small primary">Looks right</button>
              </td>
            </tr>
            <tr>
              <td>Any other row action</td>
              <td>
                <div className="actions">
                  <button className="btn small">Edit</button>
                  <button className="btn small">Not recurring</button>
                  <button className="btn small" disabled>
                    Saving…
                  </button>
                </div>
              </td>
            </tr>
            <tr>
              <td>Removing something, on a row / in a dialog footer</td>
              <td>
                <div className="actions">
                  <button className="btn small danger-outline">Delete</button>
                  <button className="btn danger-outline">Delete</button>
                </div>
              </td>
            </tr>
            <tr>
              <td>Less-used row actions</td>
              <td>
                <div className="actions">
                  <button className="btn small">Download</button>
                  <ActionsMenu label="More for this row">
                    <button className="menu-item" role="menuitem">
                      Rename
                    </button>
                    <button className="menu-item" role="menuitem">
                      Link to another transaction…
                    </button>
                    <button className="menu-item danger" role="menuitem">
                      Unlink
                    </button>
                  </ActionsMenu>
                </div>
              </td>
            </tr>
            <tr>
              <td>Text actions: toggles, "see all", a word in a sentence</td>
              <td>
                <div className="actions">
                  <button className="link small">Show table</button>
                  <a className="link" href="#top">
                    All recurring →
                  </a>
                  <span>
                    Couldn't upload. <button className="link">retry</button>
                  </span>
                </div>
              </td>
            </tr>
            <tr>
              <td>
                A link in running text, and <a href="#top">a name in a table</a>
              </td>
              <td>
                <a href="#top">Harbor View Cottage</a>
              </td>
            </tr>
          </tbody>
        </table>
      </section>

      <section className="card">
        <h2>Dialogs and feedback</h2>
        <div className="actions">
          <button className="btn" onClick={() => setModal(true)}>
            Open a dialog
          </button>
          <button
            className="btn"
            onClick={() =>
              void confirm({
                title: "Delete this?",
                message: "It can't be brought back.",
                confirm: "Delete",
                danger: true,
              })
            }
          >
            Ask (useConfirm)
          </button>
          <button
            className="btn"
            onClick={() =>
              toast({ text: "Deleted the transaction", kind: "ok", action: { label: "Undo", run: () => {} } })
            }
          >
            Toast with Undo
          </button>
          <button className="btn" onClick={() => toast({ text: "Couldn't reach the server", kind: "error" })}>
            Error toast
          </button>
        </div>
        {modal && (
          <Modal title="Edit something" onClose={() => setModal(false)}>
            <label>
              Name
              <input defaultValue="Example Fiber" />
            </label>
            <div className="form-actions">
              <button className="btn danger-outline">Delete</button>
              <span className="spacer" />
              <button className="btn" onClick={() => setModal(false)}>
                Cancel
              </button>
              <button className="btn primary" onClick={() => setModal(false)}>
                Save
              </button>
            </div>
          </Modal>
        )}
      </section>

      <section className="card">
        <div className="section-head">
          <h2>
            To do rows <span className="nav-count inline">3</span>
          </h2>
          <div className="actions">
            <button className="btn small">+ Add calendar</button>
          </div>
        </div>
        <ul className="todo-list">
          <TodoRow
            title="Online Store · Unknown charge"
            when="Nov 16, 2026 · Supplies"
            note="Flagged: not sure"
            amount={-212.4}
          >
            <button className="btn small primary">Looks right</button>
          </TodoRow>
          <TodoRow title="Highway Tolls" note="Rental only or whole property? (a choice: no primary)" amount={-48}>
            <button className="btn small">Rental only</button>
            <button className="btn small">Whole property</button>
          </TodoRow>
          <PossibleDuplicateRow
            group={{
              ids: [1, 2],
              property_id: 1,
              amount: SAMPLE_ENTRY.amount,
              first_date: "2026-10-22",
              last_date: "2026-10-24",
              entries: [SAMPLE_ENTRY, { ...SAMPLE_ENTRY, id: 2, date: "2026-10-24" }],
            }}
            act={async () => undefined}
            onOpen={() => undefined}
          />
          <TodoRow note="A row with no title: one sentence, like a manager warning.">
            <button className="btn small">Mark as explained</button>
          </TodoRow>
        </ul>
      </section>

      <div className="grid-2">
        <section className="card">
          <h2>Pickers</h2>
          <div className="actions">
            <MonthNav ym={month} to={(m) => `?month=${m}`} />
          </div>
          <p />
          <div className="actions">
            <YearSelect value={year} onChange={setYear} />
            <div className="segmented" role="radiogroup" aria-label="Type">
              {(["expense", "income"] as const).map((k) => (
                <button
                  key={k}
                  role="radio"
                  aria-checked={kind === k}
                  className={kind === k ? "on" : ""}
                  onClick={() => setKind(k)}
                >
                  {k === "expense" ? "Expenses" : "Income"}
                </button>
              ))}
            </div>
          </div>
          <div className="chips">
            {["all", "income", "expenses", "flagged"].map((c) => (
              <button key={c} className={`chip ${chip === c ? "on" : ""}`} onClick={() => setChip(c)}>
                {c[0]!.toUpperCase() + c.slice(1)} <small>12</small>
              </button>
            ))}
          </div>
          <button className="link small" onClick={() => setParams({})}>
            Back to this month
          </button>
        </section>

        <section className="card">
          <h2>Status</h2>
          <div className="actions">
            <span className="badge ok">Up to date</span>
            <span className="badge warn">Missing</span>
            <span className="badge err">Overdue</span>
            <span className="badge info">Info</span>
            <span className="badge muted">Muted</span>
            <AllocationBadge value="direct" />
            <AllocationBadge value="indirect" />
            <Amount value={982.5} />
            <Amount value={-212.4} />
          </div>
          <p />
          <div className="alert error">Something went wrong loading this page.</div>
          <p />
          <div className="alert warn">A note about this card that needs a look.</div>
          <p />
          <div className="alert ok">Saved.</div>
          <p />
          <DuplicateNotice
            found={{ days: 3, total: 4, items: [SAMPLE_ENTRY, { ...SAMPLE_ENTRY, id: 2, date: "2026-10-24" }] }}
            onOpen={() => {}}
          />
        </section>
      </div>

      <div className="grid-2">
        <section className="card">
          <h2>Type scale</h2>
          <p>Body, 1rem (15px): transactions, names, sentences.</p>
          <p className="small">Small, var(--text-sm): secondary text, notes, hints.</p>
          <p style={{ fontSize: "var(--text-xs)" }}>Extra small, var(--text-xs): labels, table headings, badges.</p>
          <p className="muted">Muted: less important text.</p>
          <dl className="kv">
            <dt>Address</dt>
            <dd>12 Example Lane</dd>
            <dt>Type</dt>
            <dd>Vacation / short-term rental</dd>
          </dl>
        </section>
        <section className="card">
          <h2>Empty, and folding</h2>
          <p className="muted">Nothing recorded for November 2026.</p>
          <details>
            <summary>Checks and options</summary>
            <p>Folding sections use details/summary; the triangle comes from index.css.</p>
          </details>
          <div className="tiles">
            <div className="tile">
              <span className="tile-label">Rental nights</span>
              <span className="tile-value">172</span>
            </div>
            <div className="tile">
              <span className="tile-label">Personal nights</span>
              <span className="tile-value">4</span>
            </div>
          </div>
        </section>
      </div>

      <section className="card">
        <h2>Colour tokens</h2>
        <div className="ui-swatches">
          {[
            "--bg",
            "--surface",
            "--surface-2",
            "--border",
            "--text",
            "--text-2",
            "--muted",
            "--accent",
            "--accent-soft",
            "--pos",
            "--neg",
            "--warn-bg",
            "--warn-text",
            "--err-bg",
            "--ok-bg",
            "--series-1",
            "--series-2",
            "--series-3",
            "--series-4",
          ].map((t) => (
            <div key={t}>
              <span style={{ background: `var(${t})` }} />
              <code>{t}</code>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
