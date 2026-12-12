# Test harness (worktrees)

Each worktree gets its own throwaway `./data` with fictional data and known logins. Portfolio "Alex's portfolio" has
Harbor View Cottage (about 3 years of transactions, receipts, occupancy, and To do items: a missing bill, a duplicate, a
flagged and an unallocated entry, a pair of equal entries a day apart ("Possible duplicates"), plus last month's manager
invoice with lines to add and three "billed again" warnings, and its owner statement with one deposit to add) and a
smaller Pine Ridge Cabin (2 years, its own calendar and one flagged entry), so the property switcher and
`/alexs-portfolio/all` have something to show. T3 Code runs `scripts/harness setup` when it creates a worktree.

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
