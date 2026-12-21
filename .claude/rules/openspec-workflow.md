---
paths: ["openspec/**"]
---
# OpenSpec workflow

- A behaviour change starts as a change proposal (proposal, spec deltas, design, tasks), not as code. Run the `spec-gate` skill first.
- One branch per change, named after it.
- Scenarios are `#### Scenario:` (four hashes) with WHEN/THEN bullets; three hashes are read as prose and the scenario is lost without an error. Every requirement has at least one scenario, failure cases included.
- `MODIFIED` copies the whole requirement block (text and every scenario); a partial copy loses the rest at archive. `REMOVED` gives a `**Reason**` and a `**Migration**`.
- Split the change into small tasks in `tasks.md`: one task does one thing (one write path, one endpoint, one migration, one screen) and has its own check. If a task needs several writes or steps that must all succeed together, split it; if they cannot be split, the task names how it stays all-or-nothing (transaction, order of steps, compensation; see `partial-failure.md`).
- Tick a task only after its check ran. Record results and decisions made while building in `tasks.md` and `design.md`.
- When the change is done, run `openspec validate --strict`, then archive it; archiving syncs the delta specs into the main specs. Never edit `openspec/specs/` by hand.
- Specs describe behaviour. Names of code files go in `design.md`, not in the specs.
