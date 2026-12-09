<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Built-in Commands vs Scripts

`vp <name>` runs a built-in command. `vp run <name>` runs a `package.json` script or a `vite.config.ts` task. Scripts cannot overwrite built-ins, so `vp dev` and `vp run dev` may do different things. Check `package.json` and `vite.config.ts` first, and run `vp run <name>` when the project defines a script or task with that name.

## Tool Versions

Run `vp toolchain` to show versions and relationships in the active Vite+
release. Add a tool name to select part of the graph. For example, run
`vp toolchain vite`. Use `--global` to ignore the local `vite-plus` package. Use
`vp why <package>` to show the package-manager dependency graph.

## Review Checklist

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Run `vp check` and `vp test` to format, lint, type check and test changes.
- [ ] Check if there are `vite.config.ts` tasks or `package.json` scripts necessary for validation, run via `vp run <script>`.
- [ ] If setup, runtime, or package-manager behavior looks wrong, run `vp env doctor` and include its output when asking for help.

<!--VITE PLUS END-->

# Project notes

- Server: `server/` is TypeScript executed directly by Node 24 (type stripping). Use `.ts` import extensions and
  erasable syntax only (no enums or parameter properties). In dev it runs inside `vp dev` through the
  `rental-dev-api` plugin in `vite.config.ts`.
- All business logic lives in `server/services/*`. REST (`server/http/api-routes.ts`) and MCP (`server/http/mcp.ts`)
  are thin wrappers, so add features there first and expose them in both.
- Every write goes through a service function that calls `audit()`. Amounts are stored as signed integer cents.
- Database: Drizzle ORM over better-sqlite3 (synchronous). Tables are defined in `server/db/schema.ts`; queries use the
  Drizzle query builder, and API responses keep snake_case field names via select aliases.
- Schema changes: edit `server/db/schema.ts`, then `vp run db:generate --name <change>`, review the SQL in
  `server/db/migrations/`, and commit both. Never hand-write or edit an applied migration. Migrations apply automatically
  on startup (`runMigrations` in `server/db.ts`), all in one transaction with foreign keys off (the
  `PRAGMA foreign_keys=OFF` drizzle-kit writes does nothing inside a transaction); `foreign_key_check` runs after a
  migration and logs broken references.
  drizzle-kit's `ADD COLUMN … NOT NULL` without a default fails on tables with rows: fill it in the unapplied
  migration (see `0017_portfolios.sql`).
- Use `tx(db, fn)` from `server/db.ts` for multi-statement writes; nested calls join the outer transaction.
- Portfolios (`docs/plans/portfolios.md`): one person's or household's properties together. Properties, transactions,
  categories, receipt rules, import profiles, recurring dismissals, pending uploads, API keys and audit entries
  belong to one portfolio (`portfolio_id`; everything else hangs off a property). Logins, sessions and preferences
  are per login (`memberships` say which portfolios a login can open, with a role in each); backups are whole-server
  (instance admin only). The request's portfolio is the API key's, or `?portfolio=<slug>` (else the login's only
  one), set by `resolveActor` in `server/http/middleware.ts` and held in AsyncLocalStorage (`server/portfolio.ts`);
  services read it with `currentPortfolioId(db)`, which outside a request (CLI `--portfolio`, tests, seeding) is the
  only portfolio, or what `inPortfolio(id, fn)` says. `actor.user.role` is the membership's role, so `requireAdmin`
  means portfolio admin; `requireInstanceAdmin` (`users.is_instance_admin`; `users.role` is unused) is for creating
  portfolios, changing logins (password, disabled, name: they reach every portfolio) and backups. The instance admin
  can open any portfolio read-only; `recordInstanceAdminView` notes it in that portfolio's audit log once a day.
  People join only by invite link (`server/services/invites.ts`: hashed one-time token, 7 days, revocable; signed in
  = joins with that login, never matched by email; SSO sign-up carries the token in the OIDC cookie). A portfolio
  always keeps an admin. `server/services/portfolios.ts` has members, server-wide screens and portfolio creation
  (seeded inside `inPortfolio`; startup only seeds a lone portfolio, `seedFirstRun`). Every query on portfolio data filters by it: `txInPortfolio`, `categoriesInPortfolio`, or
  `propertyScope(db, col, propertyId)` instead of `propertyId ? eq(col, propertyId) : undefined`; lookups by id
  include it, so another portfolio's id is a 404. Stored-file reference counting and backup/restore are the
  deliberate exceptions. `server/portfolios.test.ts` calls every REST route and MCP tool as one portfolio looking for
  the other's canary values: add ids for a new `:id` route there.
- Properties are separate books within a portfolio. Transactions, occupancy, calendars, tax years and manager
  paperwork belong to one property. Services take an optional `propertyId` (undefined = every property of the
  portfolio); REST/MCP resolve it with `resolvePropertyId` (writes and per-property reads) or `resolvePropertyScope`
  (reads that may add up, `property=all`). A missing property only falls back to the sole active one; with several
  it's a 400, never a guess.
- Client portfolio: the app runs under `/<portfolio slug>/` (React Router `basename`, `src/portfolio.ts`), so links and
  routes don't mention it; switching portfolios is a full page load. Every API URL goes through `apiUrl()` (which `api()`
  uses) to add `?portfolio=<slug>`: wrap any `/api/…` href and server-sent `url`/`preview_url` in it. Slugs are readable, made from
  the name (`server/slugs.ts`, shared with the app): unique, kept on rename, changeable ("Web address": a property's by anyone who can write, the portfolio's by the instance admin only, since a "taken" answer would reveal other portfolios), and
  never one of `RESERVED_PORTFOLIO_SLUGS` (server routes, built files, app pages; `server/slugs.test.ts` checks the list
  against `createApp()`'s routes, `public/` and `App.tsx`, so add a new top-level route or page there). Migration
  0017 leaves existing properties' slugs empty and `fillSlugs` (`server/db.ts`, after every migrate) fills them. A page whose first
  segment is reserved (old links like `/transactions` or `/p/<id>/…`, the installed app's start) goes to the last
  portfolio used (`portfolio-last`), or the only one; a portfolio the login can't open goes to the start of one it can;
  `/invite/<token>` renders outside any portfolio. Server → Logins (`ServerLogins`) sets a login's role in any of its
  portfolios (`setLoginRole`, audited there) and deletes logins (`deleteLogin`): the row stays with `users.deleted_at`
  (history and `created_by` keep naming it), memberships/sessions/password/SSO go, keys are revoked, pending uploads
  released; the email unique index skips deleted rows, and every login lookup filters `deleted_at IS NULL`. Role
  wording lives once in `RoleGuide` (Portfolios.tsx). Per-portfolio localStorage keys use `portfolioKey()`. Outbox
  entries carry their portfolio's `portfolio_id` (not the slug, which can change) and replay into it, older ones into
  portfolio 1 (`setOutboxPortfolios`); the service worker caches `auth/me`/`overview`/`suggestions`
  per `?portfolio=`. Words: the UI says **portfolio** for several properties together ("Other portfolios", "All
  portfolios", "You don't have access to this portfolio"), never "books" (which only means a property's own
  accounting), and error messages that reach the UI say the same. The portfolio's name and its General page always
  show, even with one. Settings is grouped by whom a page affects (`Settings()` in `src/pages/Settings.tsx`): Your
  account (Account, Preferences), Portfolio (General — rename, web address, leave —, Properties, Categories, Who has
  access, API keys & agents, Change history = this portfolio's audit log, Download everything =
  `GET /api/export/portfolio.zip` from
  `server/services/portfolio-export.ts`, the people's own copy since a backup holds everyone) and Server (instance admin only, `/settings/server/*`: All portfolios, Logins, Backup &
  restore, Server activity = `GET /api/admin/audit`). Put a new page in the group whose scope it changes; the
  portfolio pages are in `src/pages/Portfolios.tsx`. Change history labels access entries in plain words
  (`describeAccess` in Settings.tsx). The shell's `PropertySwitcher` is one "you are here" box that always shows
  the portfolio's name over the property's (or All properties); when there's anything to switch it's a button opening a
  menu: "Properties in <portfolio>" (+ All properties with several) and "Switch portfolio" (the login's other
  portfolios with their property counts, from `property_count` in `auth/me`'s portfolios; a full page load into the
  same settings/help page, else that page's `/all/…` view, never a property remembered from this one:
  `pathInOtherPortfolio`). A refusal because the caller has no access to this
  portfolio carries `details.code = "no_access"`; `api()` then fires `PORTFOLIO_LOST_EVENT` and the app forgets the
  portfolio and starts over at `/`.
- In the app every page lives under `/<property slug>/…` inside the portfolio (`/all/…` for Overview, Month, Categories,
  Recurring, To do, Transactions, Files; `ALL_PAGES` in `src/scope.ts`), e.g. `/alexs-portfolio/harbor-view/occupancy`.
  Property slugs are unique per portfolio, made like portfolio slugs, never `all`/`settings`/`help`/`p`/`dev` or a bare number (a number
  is an old id: `/p/<id>/…` and `/<id>/…` redirect to the slug). `useProperty().key` stays the id (or "all") for
  `qs`, the picker and storage; `.segment` is what goes in the URL. Build links with `useScopedPath()` (another property's page, e.g. a To do row's:
  `usePropertyPath()(propertyId, to)`, never the id in the URL) and send `useProperty().qs`
  on API calls; the shell's `PropertySwitcher` is the only property picker. Old
  URLs redirect to the last property used. `/settings` is the login's and the portfolio's (Account, Preferences,
  People, Server…); `/<property slug>/settings` is the property's own.
- Possibly depreciable flag (`possible_depreciation` + `depreciation_note` on an expense, `docs/depreciation.md`): a reminder
  for the preparer only. It changes no totals and calculates nothing; the tax report and preparer package list flagged entries.
- Tax report = the tax preparer's rental worksheet (`server/worksheet.ts`, `taxReport` in `reports.ts`), nothing
  more: no Schedule E math, rental-% split, depreciation or net; the preparer does the tax work. Direct and Indirect
  columns at full amounts. A category goes on the worksheet line it's named after (`WORKSHEET_LINES`, no mapping
  column, so renaming moves it); the rest are listed under "Other". Mortgage payment categories (`isMortgagePayments`)
  are never copied: the "Mortgage interest" line is the 1098 figure from `tax_years`, and escrow-paid property tax and
  insurance are added to their lines. The sheet's general information is `properties.worksheet_details` (flat fields
  in the API); the yearly 1098 and escrow amounts are `tax_years` columns. Categories have no tax-line field:
  mortgage payments are recognised by name (`isMortgagePayments`), which also sets a new category's default receipt
  rule. Only collect what the owner asked for: the sheet's other general-information boxes print blank. The
  preparer zip also holds the sheet filled in (`server/services/worksheet-pdf.ts`): our own drawing of organizer sheet
  18 (never commit the preparer's blank PDF; the repo is public), with a notes page for what the boxes can't say.
  Boxes the app has no data for stay blank. Look at a rendered page (`pdftoppm`) after changing the layout.
- Tax page (`src/pages/Reports.tsx`): the sheet's card (page 1 as `GET /api/reports/tax-worksheet.svg`, the PDF at
  `tax-worksheet.pdf`, `?download=1` to save, and the preparer zip), "Before you file", then General information, which
  holds everything the person fills in for the year (1098 and escrow, notes; one Save). Days rented and personal use
  are only shown: they come from occupancy and can't be typed over (the old `tax_years` override columns are unused). "Mortgage check"
  at the bottom only reads. The SVG is drawn by the PDF's own layout code (`worksheetSvg`, a stand-in page), so use
  only `drawText`/`drawLine`/`drawRectangle` there, or teach the stand-in the new call.
- Starter categories (`DEFAULT_CATEGORIES` in `server/seed.ts`) are the worksheet's lines (a test keeps them equal),
  each with a direct/indirect `default_allocation` that a new entry takes unless it names one
  (any entry can override it). Tests of ledger logic seed the fixed `TEST_CATEGORIES` (`server/test-categories.ts`)
  instead, so changing the starters doesn't touch them.
- PATCH bodies go through `parsePatch` in `ledger.ts`: zod 4 fills `.default()` values even inside `.partial()`.
- User preferences (`server/services/user-settings.ts`): a person's own UI choices live as JSON in `users.settings`,
  not on the property or app-wide. To add one, put its validator in `fields` and its default in `DEFAULTS`; no
  migration. Only changed keys are stored; reads fall back to the default per key and never throw (`auth/me` returns
  them, so a bad value mustn't look like being signed out). `PATCH /api/auth/settings` merges only the sent keys, is
  browser-session only (viewers allowed, API keys 403) and REST only like uploads, and audits before/after. Client:
  `useSession().settings` / `updateSettings`, edited in Settings → Preferences. `week_start` (Sun/Mon/Sat, default
  Sunday) drives the Calendar grid via `monthWeeks`/`weekdayNames` in `src/calendar.ts`. `striped_rows` (default on)
  puts `striped` on `<html>` (`SessionProvider`); the rules are one block in `index.css`, painted inside `:where()` so
  row and cell state colours win. A new kind of list that should stripe goes in that block.
- Month page (`src/pages/Month.tsx`, `src/components/MonthTransactions.tsx`): the Transactions card's filter chips,
  search, category, date order and List/By category layout live in the URL (`show`, `q`, `cat`, `sort`, `view`;
  `src/month-view.ts`, defaults left out) and are applied in the browser to the month's entries. The search and
  filters mean the same as the API's `q`/`kind`/`needs_review`/`needs_receipt`/`category`, so "Export CSV" sends them
  and downloads what's on screen. Month links and Add's `back` keep the view. `listTransactions` adds `needs_receipt`
  to each item (from `missingReceiptIds`, never a second rule). Row flag/receipt buttons use the normal PATCH and
  attachments routes (online only; no outbox). The recurring card folds done bills away and becomes one line when
  nothing needs attention.
- Transactions page (`src/pages/Transactions.tsx`) uses the same rows as the Month page (`TxRow` in
  `src/components/TxRows.tsx`: flag/receipt popovers, offline-pending note, optional select checkbox) and the same
  chips/search/order controls, but filters and pages on the server with the API's own params (`kind`, `needs_review`,
  `needs_receipt`, `sort=date_desc`…, not `month-view.ts`), so links from To do, Reports, Files etc. keep working.
  Less-used filters sit behind "Filters"; in date order rows are grouped under month headings that link to the Month
  page. Its chip numbers come from `counts=true` on the list (`transactionCounts`: the other filters, without
  kind/needs_review/needs_receipt). Every list of entries uses `TxRow` (Overview's Recently changed, Add's "Added just
  now" via the list's `ids` filter, Files' "Needs a receipt" with `onDropFiles` and its link picker with
  `actions: false`), and entries are named by `txParts` everywhere (Files, To do, the edit dialog, toasts); recurring
  series use the same rule on the server (`labelOf`: vendor · subcategory, else the category). Files has the Month
  page's `MonthPicker` and the same `tx-tools` search row. Ticking entries (`useTxSelection` in hooks.ts) is on both Month and Transactions with no
  mode to turn on: every row has a checkbox (faint until hover with a mouse; on touch screens hidden until a long press
  or the touch-only "Select", after which a tap ticks), shift-click ticks a range (rows in screen order within the
  card), `TxHeader` has select-all, Esc clears, and a page/filter/month change starts over. `BulkBar` (after the list,
  sticky at the bottom) shows while anything is ticked and acts only on the ticked entries still on screen: Edit…
  (`BulkEdit.tsx`: every field "No change" until set, fields that can't apply to the mix hidden or explained), Mark
  reviewed, Delete. `bulkUpdate` (ledger.ts) is all or nothing, names each entry that can't take the change in
  `details.failures`, and returns `before` (each entry's editable fields + `expected_updated_at`); Undo sends them back
  as `{changes: [{id, patch}]}` (`src/bulk-update.ts`).
- UI: read `docs/ui.md` before adding or changing a page or component (page skeleton, which button class for which
  action, links, shared components, empty/loading/error states, tokens) and keep it current when a pattern changes.
- Shared UI rules: months are changed only with `MonthNav` (‹ `MonthPicker` ›, then a calendar icon back to this month; links, so the month is in the URL and
  Back steps through them; the title has a fixed width so the arrows never move) on Month, Files, Calendar (`?month=`, else the last one viewed) and the Manager month page;
  years only with `YearSelect`. Overview, Categories, Occupancy, Transactions (no `?year`) and the Manager list share
  one remembered year (`useWorkingYear`, key `dash-year`); the tax report keeps its own on purpose. Anything that can
  be undone acts at once and offers Undo in the toast (entry delete, bulk edit and delete, owner stays, unlink, removing a member, revoking an invite: `restoreMember`/`restoreInvite`); anything else
  asks with `useConfirm()` (the app's dialog, `ConfirmProvider` in lib.tsx; focus on Cancel when `danger`), never
  `window.confirm`. Folding sections use `<details>`/`<summary>` (shared triangle marker, drawn in index.css; never a typed ▸/▾, which is tiny) or a
  `.section-toggle` button with a `.fold-mark`.
- Payout fees (`server/services/payout-fees.ts`, shared by `stripe-import.ts` for Stripe's payments export and
  `airbnb-import.ts` for Airbnb's earnings export; the Import page switches to `PayoutFeeImport` when
  `feeExportKind` in `src/fee-exports.ts` recognises the header): deposits are booked net (they match the bank) and
  are never changed, because manager reconciliation, the bank-CSV duplicate check and state tax match deposits by
  exact amount. Each payout (Stripe `Transfer` po_…, dated by its last charge; Airbnb `Reference code` M-…, dated by
  the payout row, with the reservation/adjustment rows under it) that matches an unclaimed income row (no live fee rows linked to it yet) with
  exactly its net amount (±35 days) gets two rows on the deposit's date: the fees as an expense (default Commissions, subcategory
  "Stripe"/"Airbnb") and the same amount back as income ("Stripe fees"/"Airbnb fees"), `source` = "stripe"/"airbnb"
  (`FEE_SOURCES` in `fee-sources.ts`, mirrored in month-view.ts), external ids `<source>:<payout>:fee`/`:gross`, and
  `linked_to` = the deposit. `transactions.linked_to` is a general "belongs with" link: lists and the single-entry
  read add `links` (parent / child / sibling, with `source`; live entries only, `linksFor` in ledger.ts). In date
  order the Month and Transactions lists move a fee and its add-back under their deposit (`nestLinked`), each with a
  plain-words line (`linkSummary`: "Guest paid … by card; Stripe kept …", "Earned …; Airbnb kept …"); the edit dialog
  shows the payout's breakdown (`LinkedPanel`, from `feePayout` in month-view.ts) above Delete/Save, each line opening
  that entry. Anything that matches entries by amount filters them out with `notFeeImport` (manager `ledgerRows`, bank
  CSV `findMatches`, recurring, and the fee imports' own deposit matching). Stripe refunds and disputes are warnings
  only (the export doesn't say which payout they hit); Stripe's `Fee` already includes `Application Fee` (the booking
  platform's share). Airbnb: fees = Service fee + Fast pay fee, gross = Paid out + fees (resolution adjustments are
  already in the deposit, noted only), remitted tax is left out, and a payout whose "arriving by" date hasn't passed
  is pending and can only match a deposit dated on or after the payout. A fee and its add-back are deleted and
  restored together (`feePartner` in ledger.ts), an edit to one's amount, date or property changes the other to match,
  and a deposit moved to another date or property takes its fee rows along (`syncFeeRows`), as does deleting it (one
  shared `deleted_at`, which restoring the deposit uses to bring them back); re-adding a deleted payout frees the old rows' external ids, and those
  rows can't be restored beside the new pair. Header tests live in `fee-export-headers.ts`, shared with the app. The
  first import into a fee subcategory with no receipt rule of its own sets it to "never" (the
  export is the record; `receipt_rule_set` in the result).
- Help (`src/pages/Help.tsx`, `/help` in the portfolio, in the sidebar under Settings): one folding section per
  feature, opened by `#<id>`; pages put `HelpLink topic=…` (a "?") after their title. When a feature changes how it
  works or which file it reads, update its section in the same change. Outside services are linked by their generic
  pages (e.g. dashboard.stripe.com/payments, airbnb.com/earnings), never a URL with someone's account id: the repo
  is public.
- Recurring bills (`server/services/recurring.ts`) are stored: `recurring_series` (property, name override, cadence,
  `tracked`) and `transactions.recurring_id`, so a vendor or subcategory edit, a category merge or a rename can't make a
  bill look unpaid (it used to be a text key of property:category:vendor:subcategory, recomputed per request). A
  series' category/vendor/subcategory/allocation are its latest entry's, never stored. History, schedule, missing
  months and alerts are computed from the series' live entries (`describe`, with the stored cadence). A new entry joins
  a series in `insertRow` (`autoLinkEntry`: same property + category + subcategory, then vendor equal, or a blank vendor
  on either side; ambiguous = no link); a patch to `property`/`category` takes it out, a patch to `vendor`/`subcategory`
  keeps it (or links it if it had none), `recurring_id` in a create/patch sets or clears it by hand (`assertSeriesFits`:
  same property). Payout-fee rows never join. Unlinked entries on a steady schedule are `suggestions` (`detectCadence`),
  confirmed with `trackSeries` (`tracked: false` = "not a bill": the entries link to an untracked series so later ones
  join it and nothing is suggested again). "Not tracked" is the series' flag, "nothing was due" is `recurring_dismissals`
  (`series_id` + month). Record bills, "Add it" (`addLinkFor` → `/add?recurring_id=`) and To do's quick add pass
  `recurring_id`; the entry form's More → Recurring sets it, or starts a bill from the entry (`trackSeries` after the
  save). `monthChecklist` items carry `candidates`: unlinked entries of the month with the bill's property, category and
  subcategory, offered as "Is it …? Link" while the bill is unpaid. Suggestions also show on To do ("Look like recurring bills",
  and `recurring_suggestions` in `todoSummary`), never counted in the badge. `backfillRecurringSeries` (db.ts, after migrating, once per
  portfolio via `portfolios.recurring_backfilled`; the migration set existing portfolios to false) converted the old
  detection's bills and legacy dismissals (`series_key`, read only there) and linked later entries by the same rule;
  the `series_key` column and the `recurring_dismissals` month = '' meaning are legacy. Tests in `server/recurring.test.ts`
  pin the rules with a fixed `today`.
- Manager paperwork: statements/invoices are saved per month in `manager_documents` (file + text, re-parsed on every
  review) by `server/services/manager-documents.ts`; reconciliation is in `server/services/manager-statement.ts`.
  Payout matching runs across every saved statement at once (`managerContext`), so a deposit goes to the stay it
  belongs to whichever month is viewed. Airbnb = one deposit; VRBO = ~30% deposit + balance, or batched in Stripe
  transfers (never offered for creation). Invoice lines are matched one-to-one by amount + category (not `bulkCreate`,
  which would drop equal-amount lines). Never touch `external_id`/`reference` on existing rows; manager names are never
  hard-coded (CSV columns match by suffix, the subcategory comes from history).
- A payout that "differs" (a deposit near the stay, close to but not the statement's amount) is flagged for review
  when the month is saved (apply), once per transaction: the ids go in `flagged` on the `manager_statement` audit row,
  so a flag cleared by hand stays cleared. Its warning spells out the difference and the management fee's likely share.
- Manager warnings can be "marked as explained" (`manager_acknowledgements`, keyed by a hash of the warning text, so
  changed amounts ask again; when rewording a warning, keep hashing the old wording, as `legacyDifferenceText` does). Months with entries to add or unexplained warnings count on the To do page.
- Invoice repeats (`server/services/invoice-repeats.ts`): each month's invoice lines are compared with the property's
  earlier saved invoices (parsed once in `managerContext().invoices`) at the detail level: `description` split on
  "; " into sub-items, normalized by `normalizePhrase` (months, years, dates, punctuation, a leading "(2)"/"2 x"
  stripped; a plain leading number kept). Amounts count only where a sub-item carries its own price; a line with no
  comparable detail is compared as item + amount. Recurring = the phrase is on 3+ months' invoices counting only
  months up to the one reviewed, never later ones (a later invoice must never change an earlier month's warnings).
  Same-month invoices are compared in (issued, saved) order; an invoice passed in directly is never compared with its
  saved copy (same number). Waiver/commission lines are skipped (reconciled against the statement). "Was scheduled
  in August" only warns if August's invoice billed the same item. Warnings are checks with `phrase`; "This recurs" is
  `invoice_repeat_dismissals` (per property, by normalized phrase), "Explained" is the usual acknowledgement.
- Stored files go through `server/services/storage.ts`: identical bytes share one file across `attachments`,
  `manager_documents` and `pending_uploads`; delete rows first, then `releaseFile`. Backups include every key from all
  three tables. `storeBytes(db, data, ext, save)` takes a synchronous `save(key)`
  that writes the row(s) in the same tick as the lookup of an existing file (no `await` between them), so a
  concurrent `releaseFile` can't delete a file that's about to be referenced.
- Zip downloads stream through `gatedZipStream`/`zipStream` in `server/services/zip.ts` (files read and compressed
  one at a time, off the event loop); never build a whole archive in memory. Restores inflate one entry at a time.
- Restore swaps the database handle and uploads folder inside `exclusive()` from `server/maintenance.ts`: API/MCP
  requests, streamed downloads and the scheduler hold the gate (`enter()`), so new work gets a 503 and running work
  finishes first. Background work outside a request must hold the gate too.
- Receipts picked in the entry form upload right away to `pending_uploads` (`server/services/uploads.ts`,
  `POST /api/uploads`) and are attached by `upload_ids` on create/update inside the save's transaction; the form
  discards them when closed unsaved (`src/receipt-uploads.ts`), and stale ones are pruned after 24 hours. REST only.
- Document scanner (`src/scanner/`, entry form's "Scan" button): runs entirely on the device. Where the browser
  allows a live camera (https or localhost, `live-camera.ts`), Scan opens the scanner's own viewfinder (`Camera.tsx`,
  getUserMedia; the photo is the frame on screen, from a 2560×1920-ideal stream, because `ImageCapture.takePhoto`
  took 2–4 s per shot on Android; `camera-pick.ts` moves off a back lens that can't focus, often the ultra-wide, and
  remembers the camera in localStorage; tap to focus; the Scan/Photo tap starts the camera, `warmCamera`, while the
  screen appears, and `ReceiptPicker` fetches both screens while the form is open, not React.lazy, which holds a screen
  back ~300 ms; Back closes them via a history entry, `useBackCloses`) so several pages never leave the page. The "Photo" button uses the same viewfinder for plain photos
  (`PhotoCamera.tsx`, `burst`: several in a row, Done attaches them; "Camera app" hands over to the phone's camera from
  the tap, keeping what was taken); elsewhere, or when the camera
  is refused, it uses the phone's camera app through a capture input. The camera runs only on the camera step (all
  tracks stopped on leaving it or when the page is hidden). A multi-page scan is one PDF; the scanner sends a JPEG of
  its first page as `preview` with the upload, stored in `file_previews` by the file's sha256 (in the database, so
  backups carry it; orphans dropped by `releaseFile`) and served at `/api/attachments/:id/preview` (`has_preview`,
  `preview_url` on the Files page). Receipts queued offline go without a preview. Page finding,
  flattening and filters are plain TypeScript (`detect.ts`, `image.ts`; no DOM, tested in Node). OpenCV.js was
  tried and dropped: loading it alone took ~700 MB and phones killed the page. `detect.ts` scores candidate outlines
  (Hough lines + bright regions) on edge support, paper-likeness, size and angles, then refits each side; check
  changes with `scripts/scanner-eval/` (labelled photo sets) and `detect.test.ts`, not one picture. Memory: one working copy of the photo (≤2400 px; pages ≤3 MP), each
  finished page kept only as JPEG; free temporary canvases (`free()` in `canvas.ts`). pdf-lib joins pages (one page
  = JPEG) and tesseract.js reads the text; `receipt-total.ts` picks the total and date, which only fill a new
  entry's empty amount / untouched date. The tesseract worker/core and `eng.traineddata` are self-hosted hashed build
  files (never a CDN) kept out of the service worker's install list: `isScannerAsset` in `vite.config.ts` →
  `SCANNER_ASSETS`, cached on first use in `scanner-v1`. The build writes `.gz` copies of scripts/styles that
  `server/main.ts` serves (`precompressed`). tesseract.js 7 can't take the model as data (its init uses `data` as
  the language name), so `ocr.ts` passes the hashed model URL as `langPath` with a `#` on the end. These packages
  are devDependencies: they only feed the build, not the server. The exception is pdf-lib, a dependency because the
  server also draws the preparer's worksheet with it.
- The Files page (`server/services/files.ts`) lists one item per stored file (sha256) with every entry it's attached
  to: receipts by their entry's date, manager paperwork by the month it covers. Trashed entries are left out.
- "Needs a receipt" is decided only by `needsReceipt()` in `server/services/receipts.ts`: the subcategory's rule
  (`subcategories.receipt_policy`/`receipt_min`, null = same as the category) else the category's
  (always/threshold/never + optional `receipt_min`), minus vendors on the `receipt_exclusions` never-ask list. To do,
  Files, the tax report check and the `needs_receipt` transaction filter all use it; don't add another amount filter
  for receipts. Setting a rule on a used-only subcategory saves its `subcategories` row first.
- Subcategories are free text on transactions (Grist layout, e.g. Management Fee → Acme PM). The `subcategories`
  table only remembers names for suggestions; rename/remove/merge go through `server/services/categories.ts`.
- Booking calendar (`server/services/calendar.ts`): feed events are upserted by uid on each sync; a missing event is
  deleted only if it hasn't ended (cancelled). Older stays come from `calendar_events` rows with `source = 'history'`
  (an imported Airbnb reservations CSV, `feed_id` null, uid = confirmation code, past stays only; syncs never touch
  them) and from saved manager statements (derived on every read, negative ids, nothing stored). `listEvents` drops a
  reservation that overlaps one from a higher source (feed > history > statement). The production server refreshes
  linked feeds every `CALENDAR_REFRESH_MINUTES` (`server/scheduler.ts`, started in `main.ts`, never in `vp dev`).
- Calendar grid (`src/pages/Calendar.tsx`): each reservation is a bar from the middle of its check-in day to the
  morning of its checkout day (Hostaway style; `CHECK_IN_AT`/`CHECK_OUT_AT` are assumed, not a setting), built from `nights` and cut per
  week row; click the bar, not the day. The page loads the month before and after so bars reach the greyed days.
- Owner stays (`server/services/owner-stays.ts`, `owner_stays`): personal-use stays by date, end_date = checkout day
  (not a night), each night counted in its own month/year. Occupancy stays the record of rental/personal days, but
  owner_nights is derived on read: for a (property, month) with any stay night it is the stays' nights, else the
  stored number. Every read goes through `occupancyRows` (listOccupancy, `occupancyTotals`, summary, month detail,
  tax report); never sum `occupancy.owner_nights` directly. `upsertOccupancy` keeps the stored owner_nights for months
  with stays (the UI locks the cell), so deleting the last stay brings the typed number back. Months with stays but no
  saved row add personal nights only (no available nights; `missing_occupancy` still fires). Overlapping stays in one
  property are refused; overlapping guest nights only warn.
- Calendar → occupancy (`server/services/occupancy-calendar.ts`) never writes on its own. `compareOccupancyCalendar`
  reads `calendarMonths` (shared with `getCalendar`) and offers only ended months with a calendar reservation;
  `incomplete` lists feeds whose earliest event starts after the month began (Airbnb's ~60-day export) unless
  reservation history covers it, and the tax report's "before you file" item skips those months.
  `applyCalendarToOccupancy` writes only nights_booked/check_ins through `upsertOccupancy` (passing the stored
  owner_nights/notes/available through, since zod fills defaults) and skips lower calendar numbers without
  `confirm_lower`. "Keep mine" (`keepOccupancyNumbers`, `occupancy_calendar_keeps`) snapshots both sides' nights and
  check-ins; `MonthCompare.kept` is set only while they still match, so a change on either side asks again. Kept months
  leave To do and the tax report check. Differing months carry `stays` (the reservations counted) for the To do row. `ownerStayCandidates` groups block-held nights (no reservation from any source) while they share a
  block event; only feeds whose data reaches the range vote (strong = blocked on every covering feed, unclear = one
  covering feed, weak = open on another feed, a 1-night block next to a guest, or > 31 nights). "Not a stay" is
  `owner_stay_dismissals` (exact start/end). The confident items (strong blocks, and fully covered months that
  differ, this year and last) are To do items via `occupancyAttention` and count in the badge; the Occupancy page
  only links to them and keeps the less certain blocks behind "Pick from blocked calendar dates".
- Quarterly state sales tax (`server/services/state-tax.ts`, State tax page `/p/<id>/state-tax`): the app never
  computes tax; the return takes only the gross = owner `payout` of every reservation whose channel doesn't match
  /airbnb/i (`isAirbnb`) and isn't cancelled, by CHECK-OUT date (Mar 31 → Apr 2 is Q2, Dec 30 → Jan 3 is Q1 of the new
  year; the whole payout, never split by night), read from ALL saved
  statements through `savedReservations` (deduped by reservation id, latest statement wins; also used by
  `managerContext` and the calendar). Sums in cents. Ended months of the quarter without a readable statement are
  warnings (a statement covers its month's check-outs, so the month after isn't needed); counted rows with no channel
  warn. Due date =
  the 20th after the quarter (Q4 → Jan 20 next year), always derived, never stored. Status: a `state_tax_filings`
  row = paid, else open / overdue (derived) / in_progress. Mark paid creates the expense in the same `tx()` (category
  "Taxes", else the starter "Taxes - other", or a given `category`; subcategory "", allocation direct, negative) or links an existing one (`transaction_id`, unique per filing);
  the confirmation file goes through `upload_ids` onto that expense. An identical replay returns the filing, a
  different payment for a paid quarter is a 409. Clearing keeps the expense unless `trash_expense` (soft delete);
  a trashed or changed linked expense shows as `expense_warning`. To do reminders (due within 14 days or overdue)
  only for properties with a Location ID (`properties.state_tax_location_id`) or a filing, back to the first saved
  statement/filing and at most 4 quarters. Summary.txt gets a line per quarter.
- Possible duplicates (`GLOSSARY.md`, `possibleDuplicates` in `ledger.ts`): a warning, never a refusal. One rule: live
  entries of the same property with exactly the same signed amount within `POSSIBLE_DUPLICATE_DAYS` (3,
  `server/services/duplicate-window.ts`, shared with the CSV import's default `window_days` and the app), payout fee rows
  (`notFeeImport`) and trashed entries left out. The entry form (new entries only, `onOpenEntry` from `AddEntry`) asks
  `GET /api/transactions/similar` (MCP `find_possible_duplicates`, read-only) as the amount, date and property are typed
  (`usePossibleDuplicates`, `DuplicateNotice`: `alert warn` + `TxRow`s) and Save is unchanged. An entry saved offline was
  never warned, so the outbox's replay sends `flag_if_duplicate: true` (added in `send()`, read from the raw body of
  `createTransaction` only; REST, not MCP/bulk) and the server saves it with `needs_review` and a note naming the
  matches; an online "save anyway" is never flagged. The Manager review's preview adds `possible_duplicates` to the
  missing payouts and invoice lines it would add, leaving out every entry the review has claimed (matched deposits and
  lines in any saved statement, deposits tagged as another stay's); applying doesn't check again. Bulk add
  (`findDuplicates`), CSV import (`findMatches`), payout fees and state tax keep their own matching and don't use it.
  The quick "Add $…" on a missing recurring bill (`RecurringAlertRow`) posts directly and doesn't warn.
  Entries already saved are scanned by the same rule (`server/services/duplicate-scan.ts`): connected groups (day 1, 4,
  7 are one) over the whole history, one To do row each ("Possible duplicates", `PossibleDuplicateRow`; the newest 5,
  then "Show all"), counted in the badge (`todoSummary`: `possible_duplicates` + `possible_duplicate_groups`; REST
  `GET /api/possible-duplicates`, MCP `list_possible_duplicates`). A group a recurring bill's duplicate alert already
  names is left out (`recurring().duplicate_alert_ids`, which counts dismissed alerts too). It writes nothing and never
  sets `needs_review`. "Not a duplicate" (`POST /api/possible-duplicates/dismiss {ids}`, MCP
  `dismiss_possible_duplicates`, undo = `/restore`) stores each matching pair of the group in
  `possible_duplicate_dismissals` (lower id first), so edits keep it dismissed but a new entry joining the entries
  makes a new group. Deleting the entries uses the normal transaction delete.
- Fetch user-supplied URLs (calendar feeds) only through `safeDownload` in `server/services/safe-download.ts`: it
  refuses private/loopback addresses at connect time and on every redirect (`CALENDAR_ALLOW_PRIVATE_NETWORK` opts out).
- Logging: use `log` from `server/telemetry.ts` (pino), not `console.*` (the CLI's human output is the exception).
  Tracing is automatic for API/MCP requests and SQL; wrap other slow work in `withSpan(name, attrs, fn)`.
- Never write to Grist; `server/grist-import.ts` must stay GET-only.
- Installed app / offline: `pwa/service-worker.js` is emitted as `dist/sw.js` by the `rental-service-worker` plugin in
  `vite.config.ts` (production builds only, so test it with `scripts/harness preview`, not `dev`). It caches the app
  shell, `auth/me`, `overview`, `suggestions` and the last 150 transaction list/entry responses; it never handles
  writes. Work saved without a connection waits in IndexedDB (`src/outbox.ts`): new entries replay with a `client_id`
  (`createTransaction` returns the existing row), edits send only changed fields plus `expected_updated_at`, and the
  server answers 409 with the current row in `details.current` when the entry changed since ("Keep mine" / "Keep
  theirs" in the outbox list).

# Test harness (worktrees)

Each worktree gets its own throwaway `./data` with fictional data and known logins. Portfolio "Alex's portfolio" has Harbor
View Cottage (about 3 years
of transactions, receipts, occupancy, and To do items: a missing bill, a duplicate, a flagged and an unallocated
entry, a pair of equal entries a day apart ("Possible duplicates"), plus last month's manager invoice with lines to add and three "billed again" warnings) and a smaller Pine Ridge Cabin (2 years, its own calendar and one flagged entry), so the property switcher and
`/alexs-portfolio/all` have something to show. T3 Code runs
`scripts/harness setup` when it creates a worktree.

- `scripts/harness dev` starts `vp dev` on 0.0.0.0 at this worktree's own port (stable per path, printed and stored in
  `data/harness.json`). `scripts/harness reset` reseeds; stop the dev server first (reset refuses while it runs).
- Stop servers with `scripts/harness stop`, which only touches this worktree's. `pkill -f` also matches the shell
  running it (so the rest of the command never runs) and the servers of other worktrees.
- `scripts/harness shot <path>…` screenshots pages at desktop and phone width, light and dark, into `data/shots/`;
  `--click <selector>` opens a dialog first, `--full` takes the whole page.
- `scripts/harness preview` builds and runs the production server on the same port and data. Use it for anything
  that needs the service worker (installing, offline mode, the outbox); `vp dev` doesn't register one.
- `scripts/harness dev` and `preview` also put the server behind `tailscale serve` while they run, with a real
  certificate, at `https://<this machine>.<tailnet>.ts.net:<port + 10000>` (tailnet only; printed at start, removed on
  exit; `HARNESS_HTTPS=0` skips it, and a failure only prints a note). Browsers only allow the live camera and the
  service worker on https or localhost, so use it to try the scanner/camera or the installed app from a phone. It needs
  `sudo tailscale set --operator=$USER` once, and `server.allowedHosts` in `vite.config.ts` allows `.ts.net` hosts.
  `scripts/harness https [off]` does the same for a server started some other way. The dev port itself can't be reused
  for https: the server listens on every interface.
- Logins: `admin@example.com`, `member@example.com`, `viewer@example.com`, password `password`. A second portfolio,
  "Jordan's rentals" (Lakeside Duplex, six months of entries), belongs to `jordan@example.com`; `member@` is in both
  (the portfolio switcher shows), and `admin@` runs the server (Settings → Server, and a read-only look into Jordan's).
- `scripts/harness info` prints the URL, a write and a read API key (`Authorization: Bearer …`), an admin session
  cookie for curl, `data/sample-bank-export.csv` for trying CSV import, `data/sample-brokerage-export.csv` (a
  Fidelity-style cash account: Airbnb deposits among money market reinvestment/dividend pairs) for trying skip rules,
  `data/sample-stripe-payments.csv` (Stripe payments export for Harbor View's VRBO deposits, plus one payout with no
  deposit and one not paid out yet; the older half is already imported, so those deposits show their linked Stripe
  fee and add-back) for the Stripe fee import, `data/sample-airbnb-transactions.csv` (Airbnb earnings export for
  Harbor View's Airbnb deposits, one with a resolution adjustment, one with no deposit and one on its way; older half
  imported) for the Airbnb fee import, `data/sample-airbnb.ics` (one new
  reservation) for trying "Import .ics file" on the Calendar page, and `data/sample-airbnb-reservations.csv` for
  "Import reservations CSV" (Settings → property). Harbor View also has saved owner statements for the last two ended
  quarters (plus the month after), a direct booking across their boundary, the earlier quarter paid and the later one
  unpaid (a To do "State tax" item once overdue); "No invoice saved" is marked explained. Like the real export, Harbor View's Airbnb feed only has the last
  60 days of past stays, so older Airbnb stays show only as VRBO blocks until that CSV is imported.
- Reset only deletes a data folder the harness created (it has `harness.json`), never a real ledger.
- Run Node commands through `vp env exec --node 24 …` if `node -p process.features.typescript` prints `false`.
- A feature isn't done until you can see it in the harness data: add what it needs to `generate()` in
  `server/harness.ts`.
