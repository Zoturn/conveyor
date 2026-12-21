# Upstream

Copied from https://github.com/obra/superpowers (skills/brainstorming), commit 22f0b463e7a5e579904dd6211a520321035526f7 (2026-11-03).
MIT license, see LICENSE-superpowers.

## Local changes to SKILL.md (marked "my-kit change" in the text)

The upstream text sent the design doc to `docs/superpowers/specs/` (committed) and on to `superpowers:writing-plans`, which contradicted
`.claude/rules/brainstorming.md`. Three places were changed (step 4 of the gate, "Where it goes", the end of the HARD-GATE) so the doc goes to
`docs/brainstorm/` (not committed in personal mode) and the next step is `spec-gate`.
To update from upstream: re-copy the folder, then re-apply those three changes (`grep -n "my-kit change"` shows them in the old file).
