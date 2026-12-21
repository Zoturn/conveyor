# Workflow rules

- Reuse before building. Before adding a component, helper, endpoint, config key, default or pattern: (1) read the project docs that describe it (architecture map, flow docs, `CLAUDE.md`); (2) search the code and similar screens or flows; (3) extend or generalise what exists. If you still add something new, say in one line what you checked and why it didn't fit.
- Keep changes scoped to what was asked. Do not refactor unrelated code.
- Run lint, type-check and tests after changes; report failures instead of hiding them.
- Never invent APIs, packages or config keys. If unsure, check the docs or the code.
- All work must be reviewed by the developer before it reaches the dev branch.
- Do not commit secrets, client names or NDA-covered code into shared repos or the kit pool.
- Commits made by Claude go through the docs check hook: review specs, docs, CLAUDE.md, AGENTS.md and comments as it asks, then record the note with `docs-ack.mjs`.
- Before committing code changes, run the `simplify` skill on your changes (once per task).
- Commit order: run `simplify` first, then stage the files that belong to this task (check `git status`; never blindly `git add -A` over unrelated changes or untracked secrets), then commit.
