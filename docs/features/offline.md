# Installed app and offline

- Installed app / offline: `pwa/service-worker.js` is emitted as `dist/sw.js` by the `rental-service-worker` plugin in
  `vite.config.ts` (production builds only, so test it with `scripts/harness preview`, not `dev`). It caches the app
  shell, `auth/me`, `overview`, `suggestions` and the last 150 transaction list/entry responses; it never handles
  writes. Work saved without a connection waits in IndexedDB (`src/outbox.ts`): new entries replay with a `client_id`
  (`createTransaction` returns the existing row), edits send only changed fields plus `expected_updated_at`, and the
  server answers 409 with the current row in `details.current` when the entry changed since ("Keep mine" / "Keep
  theirs" in the outbox list).
- The sign-out warning counts all queued changes for this login on the device, including older changes without a
  portfolio ID. Listing and syncing still use the open portfolio. If the count fails, warn before signing out.
- Navigation, Account, portfolio selection and invite links use the same sign-out confirmation. Cancelling keeps
  the session and local data. A failed server request leaves the screen open for another attempt.
- After server sign-out, a failed API cache deletion replaces the app with a warning. Try again repeats only
  local cleanup. An absent cache is already clean. The outbox and scanner assets are kept.
