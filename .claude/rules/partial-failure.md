# Partial failure and atomicity

- An operation with several writes or steps either completes fully or leaves the state as it was. Put the database writes in one transaction. Call outside systems (webhooks, other services) only after the commit, or write down the compensation.
- Put the step most likely to fail, or the one that cannot be undone, first or last. Never in the middle. Do not destroy old state before the new state is known to be valid.
- A check followed by a write ("is it free?" then "take it") must be atomic: inside the same transaction or lock, or backed by a unique constraint. Catch the constraint violation and return a clear conflict answer (409), not a 500.
- If an error can leave the state half-changed, the reply must say which steps ran. Do not claim "nothing changed".
- An absent or null answer from another system is a failure, not "empty". Only an explicit empty value means "nothing there".
- Add a test where step N of the operation fails and check the state afterwards.
