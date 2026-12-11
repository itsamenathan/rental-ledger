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

- Server: `server/` is TypeScript executed directly by Node 26 (type stripping). Use `.ts` import extensions and
  erasable syntax only (no enums or parameter properties). In dev it runs inside `vp dev` through the
  `rental-dev-api` plugin in `vite.config.ts`.
- All business logic lives in `server/services/*`. Each operation is declared once in `server/operations/<area>.ts`
  (`defineOp`): its input schema (the service's own), how it takes a property (`one` / `scope`), read-only or
  destructive, its REST routes, its MCP tool, and MCP's smaller answer if any. REST (`server/http/api-routes.ts`), MCP
  (`server/http/mcp.ts`) and the API guide's tool and endpoint lists (`server/guide.ts`) are adapters that read these,
  so a new operation is one declaration plus its service function. Deliberate differences are declared on the
  operation, never written in an adapter: `mcp: false` (REST only), no `rest` (MCP only), `mcp.omit` (web-app-only
  fields), `mcp.defaults`, `mcp.fields` (stricter for agents), `mcpView` (a named projection).
  `server/operations.test.ts` checks every surface against the declarations.
- Every write goes through a service function that calls `audit()`. Amounts are stored as signed integer cents.
- Undo: `audit()` only takes an `entity:action` declared once, in the `…Audits` object of the module that owns it: a
  handler that reverses the row, or `null` (`server/services/reversal.ts`; a new object also goes in
  `audit-registry.ts`). Handlers keep reading older payloads. `server/undo.test.ts` sweeps every pair: add a new one
  there.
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
- PATCH bodies go through `parsePatch` (`server/services/patch.ts`): zod 4 fills `.default()` values even inside
  `.partial()`, so an update that takes its fields from a create schema reads its patch with it, never with a plain
  `.partial()` (a hand-written patch schema without defaults may parse directly). An operation that takes a PATCH body
  declares its input with `patchOf(schema)` (`server/operations/define.ts`) for the same reason.
- Logging: use `log` from `server/telemetry.ts` (pino); lint rejects `console.*` outside the command-line tools.
  Tracing is automatic for API/MCP requests, each operation (`op <name>`, from the adapters) and SQL (counted on the
  enclosing span; only slow statements get a span). A service that runs several independent parts (To do's checks, a
  month per manager document) wraps each in `withSpan(name, attrs, fn)`, as does slow work outside a request.
  Conventions and attributes: `docs/observability.md`.
- Dates and money in provider files (bank CSVs, owner statements, reservation exports, calendar feeds, Stripe,
  Airbnb) are read only through `server/services/provider-values.ts`: `readDate` (only dates on the calendar),
  `readMoney`/`readCents` (null = empty, NaN = unreadable). A row with an unreadable value is left out and reported,
  never stored as a guess or counted as 0.
- Fetch user-supplied URLs (calendar feeds) only through `safeDownload` in `server/services/safe-download.ts`: it
  refuses private/loopback addresses at connect time and on every redirect (`CALENDAR_ALLOW_PRIVATE_NETWORK` opts out).
- Never write to Grist; `server/grist-import.ts` must stay GET-only.
- Stored files go through `server/services/storage.ts`: identical bytes share one file across `attachments`,
  `manager_documents` and `pending_uploads`; delete rows first, then `releaseFile`. Backups include every key from all
  three tables. `storeBytes(db, data, ext, save)` takes a synchronous `save(key)`
  that writes the row(s) in the same tick as the lookup of an existing file (no `await` between them), so a
  concurrent `releaseFile` can't delete a file that's about to be referenced.
- Restore swaps the database handle and uploads folder inside `exclusive()` from `server/maintenance.ts`: API/MCP
  requests, streamed downloads and the scheduler hold the gate (`enter()`), so new work gets a 503 and running work
  finishes first. Background work outside a request must hold the gate too.
- UI: read `docs/ui.md` before adding or changing a page or component (page skeleton, which button class for which
  action, links, shared components, empty/loading/error states, tokens).
- Help (`src/pages/Help.tsx`, `/help` in the portfolio, in the sidebar under Settings): one folding section per
  feature, opened by `#<id>`; pages put `HelpLink topic=…` (a "?") after their title. Outside services are linked by
  their generic pages (e.g. dashboard.stripe.com/payments, airbnb.com/earnings), never a URL with someone's account id:
  the repo is public.
- Portfolios: properties, transactions, categories, rules, keys and audit entries belong to one portfolio
  (`portfolio_id`; everything else hangs off a property or another row). Each table's rule is written once, in
  `server/ownership.ts` (a new table gets one there, or a reason in `NOT_OWNED`). Every query on portfolio data filters
  with `owned(db, table)` (`txInPortfolio` and `categoriesInPortfolio` are the same for entries and categories), or
  `propertyScope(db, col, propertyId)` instead of `propertyId ? eq(col, propertyId) : undefined`; a lookup by id is
  `ownedId(db, table, id)` / `ownedIds(…)`, so another portfolio's id is a 404. `server/ownership.test.ts` fails on
  `eq(<table>.id, …)` on portfolio data unless the line says `// unscoped: <why>`. Stored-file reference counting and
  backup/restore are the deliberate exceptions. `server/portfolios.test.ts` checks each table's rule against two
  portfolios' rows (seed a row of a new table in `seedPortfolio`), and calls every REST route and MCP tool as one
  portfolio looking for the other's canary values: add ids for a new `:id` route there. `requireAdmin` means portfolio admin, `requireInstanceAdmin` the
  server's.
- Properties are separate books within a portfolio. Transactions, occupancy, calendars, tax years and manager
  paperwork belong to one property. A caller's property (name, id or "all") is resolved once, by the operation runner
  (`resolveInput` in `server/operations/run.ts`), from the operation's `property: "one" | "scope"`; services take
  only ids: `property_id: number` for one property (checked first with `ownPropertyId`, so another portfolio's id is
  a 404 whoever passed it), `number | undefined` for reads that may add up (undefined = every property of the
  portfolio, filtered with `propertyScope`). An operation's property never reaches a service as a name. A property
  that is data rather than the operation's (an entry's own `property`, like its `category`: add/update transaction and
  bulk rows) and the imports (CSV, Stripe, Airbnb, Grist) still resolve a name or id where they read it. A missing property only falls back to the sole
  active one; with several it's a 400, never a guess.
- The web app never retypes a server response or rule. Shapes come in with `import type` from the service that
  builds them (`ReturnType<typeof previewImport>`, `Transaction` in `src/api.ts`), so a renamed field is a type error
  in the app. A rule both sides apply lives in a server module that imports nothing and the app imports
  (`provider-words.ts`, `manager-check.ts`, `duplicate-window.ts`). An error the page handles itself carries a
  `details.code` (`useApi().errorCode`), never matched by its message.
- Client URLs: every API URL goes through `apiUrl()` (which `api()` uses) to add `?portfolio=<slug>`: wrap any `/api/…`
  href and server-sent `url`/`preview_url` in it. Build links with `useScopedPath()` (another property's page, e.g. a To
  do row's: `usePropertyPath()(propertyId, to)`, never the id in the URL) and send `useProperty().qs` on API calls; the
  shell's `PropertySwitcher` is the only property picker. Per-portfolio localStorage keys use `portfolioKey()`.
- The repo is public: no account ids in URLs, and never the preparer's blank PDF.
- Anything that matches entries by amount leaves payout fee rows out with `notFeeImport`.
- Read occupancy through `occupancyRows`, never `occupancy.owner_nights` directly: owner stays override it.
- Whether an entry needs a receipt is decided only by `needsReceipt()` (`server/services/receipts.ts`).
- `CODING_STANDARDS.md` holds the rules checked at review (UI wording, docs that match the change). A new rule of that
  kind goes there.

## Feature notes

Read a feature's doc before changing it.

- `docs/features/portfolios.md`: portfolios, properties, logins, invites, roles, slugs and URLs, the property switcher,
  Settings pages (`server/services/portfolios.ts`, `server/services/properties.ts`, `server/portfolio.ts`,
  `src/portfolio.ts`).
- `docs/features/preferences.md`: a new per-login UI choice (`server/services/user-settings.ts`).
- `docs/features/entries.md`: the Month and Transactions pages, bulk edit, subcategories, possible duplicates
  (`ledger.ts` for Entries, `categories.ts` for categories and subcategories).
- `docs/features/files-and-receipts.md`: uploads, the Files page, "Needs a receipt", zip downloads.
- `docs/features/scanner.md`: Scan and Photo (`src/scanner/`, `ReceiptPicker`).
- `docs/features/recurring.md`: recurring bills and suggestions (`server/services/recurring.ts`).
- `docs/features/payout-fees.md`: Stripe and Airbnb imports, `linked_to` entries (`server/services/payout-fees.ts`, `fee-pair.ts`).
- `docs/features/manager.md`: manager statements and invoices (`server/services/manager-*.ts`, `invoice-repeats.ts`).
- `docs/features/stays.md`: booking calendar, owner stays, occupancy (`server/services/calendar.ts`, `owner-stays.ts`,
  `occupancy-calendar.ts`).
- `docs/features/tax.md`: tax report, worksheet PDF, Tax page, starter categories, depreciation flag, state sales tax.
- `docs/features/offline.md`: service worker, outbox, saving without a connection (`pwa/`, `src/outbox.ts`).

# Test harness (worktrees)

Each worktree gets its own throwaway `./data` with fictional data and known logins. Portfolio "Alex's portfolio" has Harbor
View Cottage (about 3 years
of transactions, receipts, occupancy, and To do items: a missing bill, a duplicate, a flagged and an unallocated
entry, a pair of equal entries a day apart ("Possible duplicates"), plus last month's manager invoice with lines to add and three "billed again" warnings, and its owner statement with one deposit to add) and a smaller Pine Ridge Cabin (2 years, its own calendar and one flagged entry), so the property switcher and
`/alexs-portfolio/all` have something to show. T3 Code runs
`scripts/harness setup` when it creates a worktree.

- `scripts/harness dev` starts `vp dev` on 0.0.0.0 at this worktree's own port (stable per path, printed and stored in
  `data/harness.json`). `scripts/harness reset` reseeds; stop the dev server first (reset refuses while it runs).
- To start a server and carry on, use `scripts/harness dev --background` (or `preview --background`): it returns once
  the server answers, with its output in `data/dev.log` / `data/preview.log`. No wait loop needed.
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
- `scripts/harness curl <path>` calls the running server signed in as `admin@`; `--as write` or `--as read` sends that
  API key instead, and extra arguments go to curl.
- `scripts/harness info` prints the URL, a write and a read API key (`Authorization: Bearer …`), an admin session
  cookie for curl, `data/sample-bank-export.csv` for trying CSV import, `data/sample-brokerage-export.csv` (a
  Fidelity-style cash account: Airbnb deposits among money market reinvestment/dividend pairs) for trying skip rules,
  `data/sample-stripe-payments.csv` (Stripe payments export for Harbor View's VRBO deposits, plus one payout with no
  deposit and one not paid out yet; the older half is already imported, so those deposits show their linked Stripe
  fee and add-back; the newest charge had a refund taken out of its deposit, and the one with no deposit a refund that
  gets warned about; one payout refunded in full) for the Stripe fee import, `data/sample-airbnb-transactions.csv` (Airbnb earnings export for
  Harbor View's Airbnb deposits, one with a resolution adjustment, one with no deposit and one on its way; older half
  imported) for the Airbnb fee import, `data/sample-airbnb.ics` (one new
  reservation) for trying "Import .ics file" on the Calendar page, and `data/sample-airbnb-reservations.csv` for
  "Import reservations CSV" (Settings → property). Harbor View also has saved owner statements for the last two ended
  quarters (plus the month after), a direct booking across their boundary, the earlier quarter paid and the later one
  unpaid (a To do "State tax" item once overdue); "No invoice saved" is marked explained. Like the real export, Harbor View's Airbnb feed only has the last
  60 days of past stays, so older Airbnb stays show only as VRBO blocks until that CSV is imported.
- Reset only deletes a data folder the harness created (it has `harness.json`), never a real ledger.
- Run Node commands through `vp env exec --node 26 …` if `node -p process.features.typescript` prints `false`.
- A feature isn't done until you can see it in the harness data: add what it needs to `generate()` in
  `server/harness.ts`.

## Agent skills

### Issue tracker

Issues live in GitHub Issues for itsamenathan/rental-ledger, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default label names (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
