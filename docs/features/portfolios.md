# Portfolios, properties, logins and URLs

- Portfolios (`docs/plans/portfolios.md`): one person's or household's properties together. Properties, transactions,
  categories, receipt rules, import profiles, recurring dismissals, pending uploads, API keys and audit entries belong
  to one portfolio (`portfolio_id`; everything else hangs off a property). Logins, sessions and preferences are per
  login (`memberships` say which portfolios a login can open, with a role in each); backups are whole-server (instance
  admin only). The request's portfolio is the API key's, or `?portfolio=<slug>` (else the login's only one), set by
  `resolveActor` in `server/http/middleware.ts` and held in AsyncLocalStorage (`server/portfolio.ts`); services read it
  with `currentPortfolioId(db)`, which outside a request (CLI `--portfolio`, tests, seeding) is the only portfolio, or
  what `inPortfolio(id, fn)` says. Which portfolio a row belongs to is one rule per table (`server/ownership.ts`:
  its own `portfolio_id`, its property's, or its parent row's); queries filter with `owned` and look up by id with
  `ownedId`. `actor.user.role` is the membership's role, so `requireAdmin` means portfolio admin;
  `requireInstanceAdmin` (`users.is_instance_admin`; `users.role` is unused) is for creating portfolios, changing logins
  (password, disabled, name: they reach every portfolio) and backups. The instance admin can open any portfolio
  read-only; `recordInstanceAdminView` notes it in that portfolio's audit log once a day. People join only by invite
  link (`server/services/invites.ts`: hashed one-time token, 7 days, revocable; signed in = joins with that login, never
  matched by email; SSO sign-up carries the token in the OIDC cookie). A portfolio always keeps an admin.
  `server/services/portfolios.ts` has members, server-wide screens and portfolio creation (seeded inside `inPortfolio`;
  startup only seeds a lone portfolio, `seedFirstRun`).
- Client portfolio: the app runs under `/<portfolio slug>/` (React Router `basename`, `src/portfolio.ts`), so links and
  routes don't mention it; switching portfolios is a full page load. Slugs are readable, made from the name
  (`server/slugs.ts`, shared with the app): unique, kept on rename, changeable ("Web address": a property's by anyone
  who can write, the portfolio's by the instance admin only, since a "taken" answer would reveal other portfolios), and
  never one of `RESERVED_PORTFOLIO_SLUGS` (server routes, built files, app pages; `server/slugs.test.ts` checks the list
  against `createApp()`'s routes, `public/` and `App.tsx`, so add a new top-level route or page there). Migration 0017
  leaves existing properties' slugs empty and `fillSlugs` (`server/db.ts`, after every migrate) fills them. A page whose
  first segment is reserved (old links like `/transactions` or `/p/<id>/…`, the installed app's start) goes to the last
  portfolio used (`portfolio-last`), or the only one; a portfolio the login can't open goes to the start of one it can;
  `/invite/<token>` renders outside any portfolio. Server → Logins (`ServerLogins`) sets a login's role in any of its
  portfolios (`setLoginRole`, audited there) and deletes logins (`deleteLogin`): the row stays with `users.deleted_at`
  (history and `created_by` keep naming it), memberships/sessions/password/SSO go, keys are revoked, pending uploads
  released; the email unique index skips deleted rows, and every login lookup filters `deleted_at IS NULL`. Role wording
  lives once in `RoleGuide` (Portfolios.tsx). Outbox entries carry their portfolio's `portfolio_id` (not the slug, which
  can change) and replay into it, older ones into portfolio 1 (`setOutboxPortfolios`); the service worker caches
  `auth/me`/`overview`/`suggestions` per `?portfolio=`. The portfolio's name and its General page always show, even with
  one. Settings is grouped by whom a page affects (`Settings()` in `src/pages/Settings.tsx`): Your account (Account,
  Preferences), Portfolio (General — rename, web address, leave —, Properties, Categories, Who has access, API keys &
  agents, Change history = this portfolio's audit log, Download everything = `GET /api/export/portfolio.zip` from
  `server/services/portfolio-export.ts`, the people's own copy since a backup holds everyone) and Server (instance admin
  only, `/settings/server/*`: All portfolios, Logins, Backup & restore, Server activity = `GET /api/admin/audit`). Put a
  new page in the group whose scope it changes; the portfolio pages are in `src/pages/Portfolios.tsx`. Change history
  labels access entries in plain words (`describeAccess` in Settings.tsx). The shell's `PropertySwitcher` is one "you
  are here" box that always shows the portfolio's name over the property's (or All properties); when there's anything to
  switch it's a button opening a menu: "Properties in <portfolio>" (+ All properties with several) and "Switch
  portfolio" (the login's other portfolios with their property counts, from `property_count` in `auth/me`'s portfolios;
  a full page load into the same settings/help page, else that page's `/all/…` view, never a property remembered from
  this one: `pathInOtherPortfolio`). A refusal because the caller has no access to this portfolio carries
  `details.code = "no_access"`; `api()` then fires `PORTFOLIO_LOST_EVENT` and the app forgets the portfolio and starts
  over at `/`.
- In the app every page lives under `/<property slug>/…` inside the portfolio (`/all/…` for Overview, Month, Categories,
  Recurring, To do, Transactions, Files and the Utilities property prompt; `ALL_PAGES` in `src/scope.ts`), e.g. `/alexs-portfolio/harbor-view/occupancy`.
  Property slugs are unique per portfolio, made like portfolio slugs, never `all`/`settings`/`help`/`p`/`dev` or a bare
  number (a number is an old id: `/p/<id>/…` and `/<id>/…` redirect to the slug). `useProperty().key` stays the id (or
  "all") for `qs`, the picker and storage; `.segment` is what goes in the URL. Old URLs redirect to the last property
  used. `/settings` is the login's and the portfolio's (Account, Preferences, People, Server…);
  `/<property slug>/settings` is the property's own, laid out like `/settings` (the same `settings-nav` menu): General,
  `taxes`, `mortgage`, `calendars` and `more`, each a card form that saves only its fields. Settings → Properties
  adds a property with just its name, address and type; everything else is edited on its page.
