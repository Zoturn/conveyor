# Testing

- Test the decision, not the plumbing: every branch that picks an outcome (limits, fallbacks, permissions) gets a test that hits that branch. Testing a helper next to the decision does not count.
- Put decisions where tests can reach them. If the code that decides an outcome sits in a framework or engine lifecycle callback, in fire-and-forget async code, or behind a dependency built inside a constructor, move the decision into a pure function or inject the dependency, then test that.
- Assert observable results (rendered state, response, stored row), not the arguments or props passed along. For each new test ask: if the production line were deleted or inverted, would this test fail? If not, it tests plumbing; for example, don't assert that a library serializes a value the test set by hand.
- Build new payloads and results instead of mutating the caller's arguments, so the result is what a test checks and the caller sees no hidden side effect.
- Test repository/data code against a real throwaway database, not a mocked client. Test HTTP behaviour through the running server, with guards, filters and cookies in the path.
- UI tests query by role and accessible name, not by text or test ids, unless no role applies.
- Never weaken a check to get a change through: no new entries in test, coverage or lint ignore and skip lists, no lowered thresholds, no disabled hooks or checks. If something really cannot be tested, tell the developer, get their approval, and give the reason in the commit message.
- A "skipped because X is unavailable" path must exit non-zero in CI (`CI` set). Skipped never counts as passed.
- A test result counts only if anyone can rerun it from the repo: the test project or script and the command that runs it are committed and documented. A suite that ran only from an uncommitted local setup is "Not verified".
- If you cannot run a test suite (it needs a tool, licence or approval you don't have), say so in the reply, leave its task unchecked, and list it under "Not verified" in the commit message and in the OpenSpec `tasks.md` if there is one. Never tick a task whose tests or checks did not run.
- New behaviour ships with its tests in the same change.
