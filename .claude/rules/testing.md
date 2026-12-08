# Testing

- Test the decision, not the plumbing: every branch that picks an outcome (limits, fallbacks, permissions) gets a test that hits that branch.
- Assert observable results (rendered state, response, stored row), not the arguments or props passed along. A test must fail when the bug it targets is present.
- Test repository/data code against a real throwaway database, not a mocked client. Test HTTP behaviour through the running server, with guards, filters and cookies in the path.
- UI tests query by role and accessible name, not by text or test ids, unless no role applies.
- A "skipped because X is unavailable" path must exit non-zero in CI (`CI` set). Skipped never counts as passed.
- If you cannot run a test suite (it needs a tool, licence or approval you don't have), say so in the reply, leave its task unchecked, and list it under "Not verified" in the commit message and in the OpenSpec `tasks.md` if there is one. Never tick a task whose tests or checks did not run.
- New behaviour ships with its tests in the same change.
