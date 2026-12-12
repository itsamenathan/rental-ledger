# Coding standards

Rules judged by reading a finished change. The project notes in `AGENTS.md` apply too, and each rule lives in one of the
two files. A rule that a linter or test can check goes there instead (`vite.config.ts`, `server/*.test.ts`).

## Words

- The UI says **portfolio** for several properties together ("Other portfolios", "All portfolios", "You don't have access
  to this portfolio"). "Books" only means a property's own accounting. Error messages that reach the UI follow the same
  rule.
- On-screen text (labels, buttons, toasts, Help, and server messages that reach the user) uses the terms in
  `GLOSSARY.md` and none of the words each one lists under _Avoid_: a **transaction**, not an entry; a **payee**, not a
  vendor. Field names, routes, MCP tool names and stored data keep their names.
  `server/glossary.test.ts` checks the unambiguous words; add one there when review finds a word that got through.
- A warning, hint or page intro says what happened and what to do next, in the user's words, in one or two short
  sentences. Several items are a list, not one paragraph. Explaining how a feature works belongs in Help.

## Docs match the change

- Comments, docs and rules, including the file and symbol names they cite, still describe the code after the change.
- A change to how a feature works, or which file it reads, updates its section in `src/pages/Help.tsx`.
- A changed UI pattern updates `docs/ui.md`.
- New notes about a feature go in its `docs/features/*.md`. `AGENTS.md` holds only what applies across features.
