# User preferences

- User preferences (`server/services/user-settings.ts`): a person's own UI choices live as JSON in `users.settings`,
  not on the property or app-wide. To add one, put its validator in `fields` and its default in `DEFAULTS`; no
  migration. Only changed keys are stored; reads fall back to the default per key and never throw (`auth/me` returns
  them, so a bad value mustn't look like being signed out). `PATCH /api/auth/settings` merges only the sent keys, is
  browser-session only (viewers allowed, API keys 403) and REST only like uploads, and audits before/after. Client:
  `useSession().settings` / `updateSettings`, edited in Settings → Preferences. `week_start` (Sun/Mon/Sat, default
  Sunday) drives the Calendar grid via `monthWeeks`/`weekdayNames` in `src/calendar.ts`. `striped_rows` (default on)
  puts `striped` on `<html>` (`SessionProvider`); the rules are one block in `index.css`, painted inside `:where()` so
  row and cell state colours win. A new kind of list that should stripe goes in that block.
