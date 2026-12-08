---
paths:
  - ".github/workflows/**"
  - ".github/actions/**"
  - "**/Jenkinsfile"
  - "**/*.Jenkinsfile"
  - ".gitlab-ci.yml"
---
# CI

- CI runs the same gate as local "done": format check, lint, type-check, unit tests, build, and spec validation (`openspec validate --strict`) if the repo uses OpenSpec. Read the project's scripts (package.json, Makefile) and its "done" definition and match them; list any gap you leave on purpose.
- Anything that blocks a merge runs on pull requests, not only on main. That includes image/Docker builds (build without pushing; use a paths filter if minutes matter).
- Every variable the env schema requires is set in the CI job (placeholder values are fine for tests).
- Background servers write logs to a file, the wait loop stops as soon as the process dies, and the logs are printed or uploaded on failure.
- Read tool versions from the repo (`packageManager`, `.nvmrc`, `.tool-versions`); never duplicate them in the workflow.
- Before pushing a CI change, reproduce the CI layout locally (clean checkout, same env) and run the gate. Comments in CI files must describe steps that exist.
