# Building UI

Read this before adding or changing a page or component. The rule behind all of it: **if something already exists
for the job, use it as it is.** When the same thing appears on two pages, make it one shared component (as `TxRow`,
`TodoRow` and `RecurringSuggestionRow` are), never two copies that drift apart. Styles live in `src/index.css`; use
its classes and tokens rather than adding new ones for something a class already does.

## Shared behaviour

- Months are changed only with `MonthNav` (‹ `MonthPicker` ›, then a calendar icon back to this month; links, so the
  month is in the URL and Back steps through them; the title has a fixed width so the arrows never move) on Month,
  Files, Calendar (`?month=`, else the last one viewed) and the Manager month page; years only with `YearSelect`.
  Overview, Categories, Occupancy, Utilities, Transactions (no `?year`) and the Manager list share one remembered year
  (`useWorkingYear`, key `dash-year`); the tax report keeps its own on purpose. Anything that can be undone acts at once
  and offers Undo in the toast (transaction delete, bulk edit and delete, owner stays, unlink, removing a member, revoking an
  invite: `restoreMember`/`restoreInvite`); anything else asks with `useConfirm()` (the app's dialog, `ConfirmProvider`
  in lib.tsx; focus on Cancel when `danger`), never `window.confirm`. Folding sections use `<details>`/`<summary>`
  (shared triangle marker, drawn in index.css; never a typed ▸/▾, which is tiny) or a `.section-toggle` button with a
  `.fold-mark`.
- Save with `api()` (or `useApi` to read). A successful write fires `SAVED_EVENT` and the nav's To do badge reloads,
  so a page never tells it to by hand.

- On phones, Add transaction replaces bottom navigation with the save actions. Keep Cancel in the header and a
  shortcut to any duplicate warning beside Save. An edit dialog opened from this page keeps its own footer.
- On desktop, keep the Occupancy column labels and Transactions headings visible while scrolling. Active filters
  travel with the Transactions headings so a long list keeps its context.

## Page skeleton

```tsx
<div className="page">                {/* `page narrow` for a single form (Add transaction), `page wide` for big tables */}
  <header className="page-head">
    <h1>
      Title <HelpLink topic="…" />    {/* or <MonthNav ym={…} to={…} help="…" /> on a month page */}
    </h1>
    <div className="head-actions">     {/* always a div.head-actions, even for one button */}
      <YearSelect … />                 {/* pickers first */}
      <a className="btn" …>Export CSV</a>   {/* then secondary buttons */}
      <Link className="btn primary" …>+ Add transaction</Link>  {/* the one primary action goes last */}
    </div>
  </header>
  <p className="page-intro">One or two sentences on what the page is for.</p>   {/* optional */}
  {error && <div className="alert error">{error}</div>}
  <section className="card">…</section>
</div>
```

- **Help "?"**: every page that has a section in `src/pages/Help.tsx` puts `HelpLink` after its title (or passes
  `help` to `MonthNav`). Until someone opens that topic (or has seen the page five times) it reads "? How this
  works"; that's `src/help-seen.ts`, so don't add a label of your own. Never make a page's own info toggle or popover; put the explanation in Help instead.
  Settings pages have no page title of their own, so the "?" goes on the card title where Help covers it (Who has
  access and API keys → `sharing`, Download everything → `data`).
- **Head actions** are buttons (`btn`, at most one `btn primary`), never text links. Navigation that sits in the head
  ("All of 2026", "All properties") is a `btn` too.
- **Adding a transaction** is labelled `+ Add transaction` everywhere.
- **The intro** is `page-intro`, with no `muted small` variants. Keep it short; anything longer belongs in Help.

## Cards and sections

- A block of content is `<section className="card">`, and a table that fills its card is `card table-card`.
- A card's title is `<h2>`. When the title has actions or a count next to it, wrap them in
  `<div className="section-head"><h2>…</h2><div className="actions">…</div></div>`.
- A note under a card title is `<p className="muted small">`.
- A list's own notes (checks that need no action) go inside its card under the rows (`ms-checks`, as on the Manager
  month page), and a card's own settings go in its foot beside its main button (`ms-add` + `ms-settings`), never in a
  box at the bottom of the page. Keep both outside a `<details>` fold, so they still show when the list is folded.
- Folding sections use `<details>`/`<summary>` (the shared triangle comes from index.css).

## Actions: one class per role

| Role                                             | Class                                                                 | Examples                                                            |
| ------------------------------------------------ | --------------------------------------------------------------------- | ------------------------------------------------------------------- |
| A page's main action                             | `btn primary` (in `head-actions`)                                     | + Add transaction, New recurring transaction                        |
| Other page actions                               | `btn`                                                                 | Export CSV, Print / PDF, Start over                                 |
| A row's or card's main action                    | `btn small primary`                                                   | Track it, Looks right, Add $79.99, Mark paid                        |
| Any other action on a row or card                | `btn small`                                                           | Edit, Not recurring, Nothing was due, Stop tracking, Rename, Cancel |
| Removing something, on a row                     | `btn small danger-outline`                                            | Delete, Remove, Revoke                                              |
| Removing something, in a dialog footer           | `btn danger-outline` (left, before a spacer)                          | Delete in an edit dialog                                            |
| The confirm button of a destructive `useConfirm` | `btn danger` (done by `ConfirmProvider`)                              |                                                                     |
| Dialog / form footer                             | `form-actions`: [danger] `spacer` Cancel (`btn`) Save (`btn primary`) |                                                                     |

- A row's **main action** is the one that usually settles it, and it's primary even when it's the row's only button:
  "Looks right" on a flagged transaction and on a changed recurring transaction alike. A choice between equals (Rental only / Whole property)
  has no primary, and neither does a row whose fix is elsewhere (a possible duplicate's Delete buttons sit under it).
- The same label means the same action and gets the same class and wording everywhere ("Add it", not "Add" on one
  page). Before adding a button, `rg` its label and match what's there.
- The same action gets the same class on every page. "Not recurring" on To do and on Recurring is the same button.
- Group a row's buttons in `<div className="actions">` (or `<span>`). **In a table cell, put the `.actions` div
  inside the `<td>`**; never make a `td` flex.
- There is no `ghost` button; a plain `btn` on a card already reads as secondary.
- A row with more than two actions keeps its main one or two as buttons and puts the rest in `ActionsMenu` ("⋯",
  items `button.menu-item`, `menu-item danger` for removing), as Files does.
- Actions that can be undone act at once and toast with Undo. Everything else that removes data asks first with
  `useConfirm({ danger: true })`.
- Busy states change the label ("Saving…") and set `disabled`.

## Links

- **`.link` (or `.link small`)** is for text-only actions and navigation that aren't a row's buttons: show/hide
  toggles ("Show all 12", "Show table", "Clear filters"), "Open Nov 2026", "All recurring →", "Open transaction", and a
  word inside a sentence ("retry", "Pick another"). It has no underline until hover.
- **A bare `<Link>`/`<a>`** is for links inside running text; it's underlined. A bare link that is the name in a
  table cell (`td > a`) isn't underlined until hover.
- A link that goes on to another page ends with `→` when it's a "see all" link.
- Every `/api/…` href goes through `apiUrl()`. In-app links go through `useScopedPath()`/`usePropertyPath()`.

## Shared components (use these, don't rebuild them)

| Need                                                      | Use                                                                                                                                                                                       |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dialog                                                    | `Modal` (`src/lib.tsx`)                                                                                                                                                                   |
| "Are you sure?"                                           | `useConfirm()` (`src/hooks.ts`), never `window.confirm`                                                                                                                                   |
| Feedback after an action                                  | `useToast()`: `kind: "ok"` with an Undo `action` when it can be undone, `kind: "error"` for failures                                                                                      |
| A month's title and arrows                                | `MonthNav` (`src/components/MonthPicker.tsx`): ‹ title ›, the title opens a year → months picker (the year lists the years with data), then a calendar icon back to this month            |
| A year                                                    | `YearSelect` (`src/lib.tsx`), with `useWorkingYear` where the year is shared                                                                                                              |
| An amount                                                 | `Amount` (signed, coloured), `money()` in plain text                                                                                                                                      |
| Direct / indirect                                         | `AllocationBadge`                                                                                                                                                                         |
| A list of transactions                                    | `TxRow`, `TxHeader` (pass `sel`+`ids` for select-all), `BulkBar` (after the list), `SelectToggle` (`src/components/TxRows.tsx`), named with `txParts`                                     |
| A To do item (title, note, amount, actions)               | `TodoRow` (`src/components/TodoRow.tsx`) in a `ul.todo-list`; leave out `title` for a one-sentence row (manager warnings)                                                                 |
| A warning that a transaction looks like one already there | `DuplicateNotice` (`src/components/PossibleDuplicates.tsx`; matches are `TxRow` with `actions: false`) with `usePossibleDuplicates` for the transaction form; it only warns, never blocks |
| A group of saved transactions that may be one twice       | `PossibleDuplicateRow` (`src/components/PossibleDuplicateRow.tsx`) on To do: the transactions under a `TodoRow`, each with Delete + Undo, and one "Not a duplicate" for the group         |
| A recurring transaction that needs a look                 | `RecurringAlertRow` with `useAct()` (`src/hooks.ts`), on To do and the Month page                                                                                                         |
| A suggested recurring transaction                         | `RecurringSuggestionRow`                                                                                                                                                                  |
| "Go to To do" on another page                             | `TodoBanner` with `todoCount()` items (`src/format.ts`)                                                                                                                                   |
| A row's less-used actions                                 | `ActionsMenu` ("⋯")                                                                                                                                                                       |
| Help "?"                                                  | `HelpLink`                                                                                                                                                                                |
| Receipts                                                  | `ReceiptPicker`, `ReceiptViewer`                                                                                                                                                          |

Small building blocks are CSS classes:

- **`segmented`**: two to four exclusive choices. Use `role="radiogroup"` with `role="radio"` + `aria-checked`, and
  put `className="on"` on the chosen one. When the buttons go to another view instead of setting a value (Files'
  Month / Year), use `role="group"` and plain buttons.
- **`chips`/`chip`**: filters with counts.
- **`alert`** in `error`/`warn`/`ok`: a message about the whole page or card. `link-alert` makes one a link; the
  To do one is always `TodoBanner`.
- **`badge`** in `ok`/`warn`/`err`/`info`/`muted`/`direct`/`indirect`: a status word in a row. A count next to a
  heading is `nav-count inline`.
- **`kv`**: a `<dl>` of label/value pairs.
- **`tiles`/`tile`**: headline figures.

## Empty, loading and error states

- **Loading**: render nothing for the part that's loading (`{data && …}`); the whole app shows `boot` only while
  starting. Don't add spinners or "Loading…" text inside pages. Lists that reload keep their old rows while new ones
  load; see `table-card.loading`. The exception is a dialog or popover that opens on demand: until its data arrives
  it shows `<p className="muted">Loading…</p>` (`small` too inside a popover, whose text is all small), because an
  empty dialog looks broken.
- **Empty**: one plain sentence in `<p className="muted">` that says what would appear and how to get it ("No files
  for December 2026 yet. Attach receipts to transactions…"). Inside a table, use `<td colSpan={n} className="empty">`.
- **Errors**: a failed page load is `<div className="alert error">` under the head. A failed action is an error toast.
  Messages say what happened in plain words, using the app's terms (see "Words" in CODING_STANDARDS.md).

## Colour, type and spacing

- Use the tokens on `:root` (`--text`, `--text-2`, `--muted`, `--accent`, `--pos`, `--neg`, `--warn-bg`,
  `--warn-text`, `--err-bg`, `--ok-bg`, `--border`, `--surface`, `--surface-2`, `--series-*`) and never a hex value in
  a rule. **A new token goes in three places**: `:root`, the `@media (prefers-color-scheme: dark)` block, and
  `:root[data-theme="dark"]`. The always-dark camera/scanner and `@media print` are the exceptions.
- Text sizes: three steps. The body is 1rem (15px); `var(--text-sm)` (0.85rem, also `.small`) for secondary text,
  notes and hints; `var(--text-xs)` (0.75rem) for labels, table headings, badges and pills. Headings and big figures
  set their own. Never write another rem value for text; the strip calendar's 0.58rem letter is the one exception.
- Radius: `var(--radius)` for cards and dialogs, 8px for buttons and inputs, 999px for pills, and 50% for round
  icons.
- Gaps: 0.4rem between buttons, 1rem between cards (`.page` does this).
- Tables with more than three columns need a phone layout: at ≤640px give the cells classes and lay the row out as a
  grid (`.recurring-table` is the example), rather than letting it scroll sideways.

## The gallery

`/<portfolio>/dev/ui` (dev server only, `src/pages/UiGallery.tsx`) shows every shared piece in light and dark.
Copy from it when building a screen, look at it after changing a shared style, and add a new shared component to it.

## Before you call it done

1. With a server running (`scripts/harness dev --background`), `scripts/harness shot <path>` and look at all four pictures (**1280px and 390px
   wide**, **light and dark**; `--click <selector>` for a dialog). Compare with a neighbouring page: is the head the
   same shape, and do the same actions look the same?
2. Grep for a similar control elsewhere (`rg 'Not recurring'`, `rg 'className="btn small'`) and match it.
3. If the feature changed how something works, update its section in `src/pages/Help.tsx`.
4. Run `vp check` and `vp test`.
