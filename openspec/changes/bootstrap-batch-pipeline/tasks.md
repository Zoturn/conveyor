# Tasks

## 1. Local infrastructure and configuration

- [x] 1.1 Write `infra/docker-compose.yml` with Postgres 17 and Redis 7, each with a healthcheck and a named volume. Verify: `docker compose up -d` leaves both containers `healthy` and `docker compose down -v` cleans up.
- [x] 1.2 Add a zod-validated environment schema to `@conveyor/contracts` and load it through `@nestjs/config` in both apps, failing fast with a readable message on a missing or malformed variable. Verify: unit tests covering a valid env, a missing required key and a malformed port; both apps refuse to boot without `DATABASE_URL`.
- [x] 1.3 Write `.env.example` covering every key the schema requires, and confirm it is the only env file committed. Verify: `git check-ignore .env` passes and a fresh clone boots from `.env.example` alone.
- [x] 1.4 Write one multi-stage `Dockerfile` producing an api image and a worker image (same build, different start commands), on a pinned `node:24` base. Verify: both images build and start against the compose services.

State after this group: the worker container boots fully — it validates its environment and
initialises its modules against the compose services — and then exits 0, because a process with no
HTTP server and no queue consumer has nothing holding its event loop open. Task 5.1 is what gives it
one. Until then `docker compose ps` shows `conveyor-worker-1` as `exited`, and that is correct
rather than broken.

## 2. Database schema and the constraints that carry the guarantees

- [x] 2.1 Define the Prisma schema for `batches`, `batch_records` and `enrichment_results`, including `UNIQUE (idempotency_key)` on batches, `UNIQUE (batch_id, position)` on records and `UNIQUE (batch_record_id)` on results, and generate the first migration. Verify: `prisma migrate dev` applies cleanly and `prisma migrate diff` reports no drift.
- [x] 2.2 Export a Prisma client module from `@conveyor/db` and wire it into both Nest apps with shutdown-aware connection handling. Verify: `pnpm typecheck` passes and both apps connect on boot and disconnect on `SIGTERM`.
- [x] 2.3 Add a Testcontainers Postgres harness that runs migrations against a throwaway database, exposed as a separate test script. Verify: the integration script passes with Docker running and exits with a clear "Docker not available" message without it.
- [x] 2.4 Add an integration test asserting each unique constraint rejects its duplicate at the database level. Verify: three failing-insert tests pass against the real schema.

Two deviations from this group as it was first written, both deliberate:

**The batch constraint is `UNIQUE (idempotency_key)`, not `UNIQUE (idempotency_key, payload_hash)`.**
The composite cannot enforce what `batch-intake` requires. Its "Same key with different content
is a conflict" scenario asks for `409`, and under a composite constraint a reused key carrying
different bytes produces a _different_ tuple - so the insert succeeds and the client silently gets a
second batch. With the constraint on the key alone, the collision is caught, the stored hash is
compared, and the two cases separate: an equal hash is a genuine retry answered with `200` and the
original batch, a different one is the conflict. The hash is still stored and still unique per key;
it is the comparison value rather than part of the key. `accepts identical content under a different
key` in the integration suite pins the other half of that requirement.

**Where the Nest wiring lives changed.** `@conveyor/db` exports `Database`, a framework-free class
that owns the driver-adapter decision, and each app has its own `src/prisma` module. Exporting a
Nest module from the shared package does not survive a pnpm workspace: as a dependency it resolves
its own copy of the framework, so the `ConfigService` class it injects is a different injection
token than the application's and Nest cannot resolve it; as a peer dependency it is absent from the
package's own `node_modules` after `pnpm install --prod`, so the container dies with
MODULE_NOT_FOUND. Both failures were observed here, in that order.

Not verified in this group: the worker disconnecting on `SIGTERM`. It connects on boot and the API
does both (`Disconnected from Postgres`, exit 0, on `docker compose stop`), but the worker process
still ends as soon as its bootstrap finishes - `$connect()` through a driver adapter leaves no open
socket to hold the event loop - so no signal ever reaches it. Task 5.1 gives it a consumer that
holds the process open, and 5.6 is where draining on `SIGTERM` gets its tests.

## 3. Shared contracts

- [x] 3.1 Declare the uploaded record schema and the public API response schemas in `@conveyor/contracts`. Verify: unit tests covering accepted rows and each rejection reason, with types inferred (no hand-written interfaces).
- [x] 3.2 Declare the enrichment job payload schema and the helpers that derive the batch payload hash and the deterministic `jobId` from batch id plus record position. Verify: unit tests proving the same input yields the same hash and job id across calls, and that different positions never collide.

Verified: 66 unit tests across five suites in `packages/contracts` (`pnpm -F @conveyor/contracts
test`), and 9 integration tests in `packages/db` including the new status-model comparison
(`pnpm test:integration`, Docker running). `pnpm build`, `pnpm typecheck`, `pnpm test` and
`pnpm lint` all pass.

Decisions this group had to make, because no spec fixes them:

- **The record's fields.** No capability spec says what a row contains, so the schema takes the
  three the enrichment provider can act on: a required `email`, and an optional `name` and
  `companyDomain`. Unknown keys are stripped rather than rejected - an extra spreadsheet column is
  a normal thing to receive. The email is not lower-cased (the local part is case-sensitive by
  RFC 5321); the domain is (DNS is not).
- **A status module beyond the task's wording.** The response schemas need the batch state and
  record status as values a dashboard can filter on, so they are declared in
  `packages/contracts/src/status.ts` rather than imported from the generated Prisma client, which
  no browser consumer can import. `schema.prisma` necessarily repeats them, so
  `packages/db/test/status-model.integration.spec.ts` compares the contract's lists against the
  Postgres enums in both directions and fails if either side gains or loses a value.
- **The hash is behind a subpath, not in the barrel.** `hash.ts` imports `node:crypto` and this
  package compiles to CommonJS, so re-exporting it from `index.ts` put an unconditional
  `require("./hash")` in `dist/index.js` - which no bundler can shake out, so a dashboard client
  component importing any schema at all would have pulled a Node built-in into the browser graph.
  It is reachable as `@conveyor/contracts/hash`; `src/index.spec.ts` fails if it returns to the
  main entry point.
- **`packages/contracts` now names `@types/node`.** TypeScript 6 no longer pulls every package
  under `node_modules/@types` into a program by itself, so `types: ["node"]` in the package's
  tsconfig is what makes `hash.ts`'s `node:crypto` import resolve at all.

## 4. Batch intake — implements `batch-intake`

- [x] 4.1 Implement `POST /v1/batches` accepting one multipart CSV or JSON file, parsed as a stream and validated row by row with a bounded error report. Verify: e2e tests for `202` on a valid CSV, `202` on valid JSON, `415` on another file type, `413` over the size limit, `422` on an invalid row and `422` on an empty file.
- [x] 4.2 Persist the batch and all records in one transaction using chunked `createMany`. Verify: an integration test that forces a mid-write failure and asserts no batch, record or job survives.
- [x] 4.3 Enforce idempotency on `Idempotency-Key` plus payload hash. Verify: e2e tests for `200` with the original id on identical resubmission, `409` on the same key with different bytes, `400` when the header is absent and a second batch for the same bytes under a new key.
- [x] 4.4 Preserve each record's upload position through parse and persistence. Verify: a test asserting a failed record reports the row number it occupied in the source file.
- [x] 4.5 Describe the endpoints with `@nestjs/swagger`, generating `openapi.json` at build. Verify: the docs route renders every intake endpoint and its error responses.

Verified: 23 e2e tests in `apps/api` through the running server against a throwaway Postgres
(`pnpm test:e2e`), 21 Docker-free unit tests in the same app, the 9 `packages/db` integration tests,
and `pnpm build`, `pnpm typecheck`, `pnpm test` and `pnpm lint`. `openapi.json` is generated at
build and contains the endpoint with all seven of its status codes.

Two of those e2e tests send a ~500 KB file, because the rest are small enough for the stream buffers
to hold whole - which means the body has finished arriving before the first row is validated, and a
refusal "mid-stream" is not actually mid-stream. A refusal that abandons the rest of an upload only
has to be right under the larger input, so that is the input those two use.

Note that 4.2's "no queued jobs survive" is satisfied trivially for now: nothing is enqueued until
task 5.1. The ordering is deliberate - a crash between the transaction and the enqueue leaves a
batch whose records are all `pending`, which is recoverable, where jobs pointing at records that do
not exist would not be.

Deviations from the design, each deliberate:

- **The transaction does not span the client's upload.** The design note implies inserting as rows
  arrive, which holds a Postgres connection for the duration of a client socket - a slow client
  would then hold connections open and a handful would exhaust the pool. Validated records are
  accumulated instead, bounded by `UPLOAD_MAX_RECORDS`, and written in one short transaction with
  chunked `createMany`. The memory the design was protecting is bounded by the record cap.
- **JSON is buffered, not streamed.** A JSON array cannot be validated incrementally without a
  streaming parser, and the bytes have already passed the `UPLOAD_MAX_BYTES` transform before they
  are parsed, so the buffer is bounded. Adding a dependency would buy nothing under that ceiling.
- **`busboy` directly, not `FileInterceptor`.** Nest's file interceptor is multer, which buffers the
  whole upload before a handler sees it - which would undo the streaming parse and the early size
  limit this endpoint is built around. Busboy is multer's own engine.
- **One error code added to `@conveyor/contracts`:** `invalid_upload`, for a request that is not one
  multipart file (no file part, or more than one). The spec lists nine codes and none covers it;
  reusing `unsupported_media_type` would tell a client to change its file format when the problem is
  the shape of the request.
- **The Testcontainers harness moved to a new private `packages/testing`.** `apps/api` needs it too,
  and it could not come from `packages/db` without a dependency cycle. It hands back a connection
  string and knows nothing about Prisma, so `@conveyor/db` can depend on it without it depending
  back. Nothing builds it and nothing ships it.

Also fixed here, because this group's tests live in the same suite: `pnpm test:e2e` had never run.
The scaffolded `app.e2e-spec.ts` imported `AppModule` at the top of the file, and jest sets
`NODE_ENV=test`, which makes `ConfigModule` ignore the .env file - so `DATABASE_URL` was unset and
the application could not boot. It was committed green in group 1 because the script was never
executed.

## 5. Fan-out, retry and shutdown — implements `job-fanout`

- [x] 5.1 Configure `@nestjs/bullmq` with the `enrichment` queue and enqueue one job per record after the batch transaction commits, using the deterministic job id. Verify: integration tests asserting job count equals record count, and that a second fan-out of the same batch enqueues nothing new.
- [x] 5.2 Add fan-out recovery for a batch that committed but was not fully enqueued. Verify: a test that kills enqueueing midway and asserts a re-run queues only the missing jobs.
- [x] 5.3 Configure bounded attempts with exponential backoff and persist the attempt count. Verify: tests for a retriable failure succeeding on the second attempt, each delay exceeding the previous, and a non-retriable failure never retried.
- [x] 5.4 Route exhausted jobs to the dead-letter queue carrying payload, attempt count and last error, and mark their records failed. Verify: tests asserting a dead-lettered job is present with its error, and that one poisoned record still lets its batch reach a terminal state.
- [x] 5.5 Add the admission gate that rejects uploads with `429` and `Retry-After` above the configured queue depth. Verify: tests for rejection above the threshold and automatic resumption once depth falls below it.
- [x] 5.6 Implement graceful shutdown in both apps: stop claiming or accepting, drain within a grace period, release what cannot finish. Verify: tests asserting an in-flight job completes after `SIGTERM`, an undrainable job becomes claimable again, and the API fails readiness while draining.

Verified: 38 e2e tests in `apps/api` covering fan-out, recovery, the admission gate and readiness,
and 8 integration tests in `apps/worker` covering retry, classification, dead-lettering and
draining - all against a real Postgres and a real Redis.

Four things this group had to change or discover, none of them visible from the task list:

- **The deterministic job id could not keep its separator.** `enrichmentJobId` joined
  `<batchId>:<position>`, and BullMQ rejects a custom job id containing a colon - it delimits its own
  Redis keys with it. There is a loophole for ids that split into exactly three parts, but BullMQ's
  source marks it for removal at the next breaking change. The separator is now `_`, which keeps the
  injectivity argument (a UUID is only hex digits and hyphens) and is pinned by a test asserting the
  properties BullMQ needs rather than only the ones the maths needs. This changed
  `packages/contracts`, which group 3 had already committed.
- **BullMQ 6 no longer brings a Redis client.** `ioredis`, `redis` and `pg` are all optional peers,
  and `redis-connection.js` does `require('ioredis')` - so with none installed nothing connects.
  `ioredis` is now a direct dependency of both apps.
- **The worker has to register the queue it only consumes.** @nestjs/bullmq resolves a processor's
  worker options through the queue's provider token, so a `@Processor` for an unregistered queue is
  discovered and then silently skipped. The symptom is "Worker has not yet been initialized" raised
  from the host's own getter, which points at the lifecycle hook rather than at the missing
  registration. Concurrency is also set in `onApplicationBootstrap` rather than `onModuleInit`,
  because the underlying worker does not exist until the library's own `onModuleInit` has run.
- **Failure classification cannot use `instanceof`.** The same source file loaded twice - through a
  reset module registry in a test, or through two copies of a package resolved under different peers
  - produces two class objects, and `instanceof` is false across them. The classification degraded
    to the "retriable" fallback, which is plausible enough that two tests passed for the wrong reason.
    It is now a structural guard that checks the name and shape as well as the identity, which is how
    BullMQ identifies its own `UnrecoverableError`, for the same reason.

Deviations from the design, each deliberate:

- **The dead-letter queue is BullMQ's failed set, not a second queue.** The design chose this
  explicitly - "a failed set to use as a dead-letter queue" - because a failed job already retains
  its payload, its attempt count and its last error, which is the whole of what a dead-letter record
  has to carry. `removeOnFail` is therefore false while completed jobs are trimmed to a window.
- **A `RecordWork` port stands between the processor and the provider.** Tasks 5.3 and 5.4 need a job
  that can be made to fail, and the provider plus its fake are task 6.1. The processor owns the
  queue's half - which attempt this is, whether a failure earns another, when a record is finally
  failed - and the port owns the record's half. It is bound to a placeholder that does nothing and
  says so, rather than to a fake that would write plausible-looking enrichment data. The real
  implementation is one line in `EnrichmentModule` when 6.1 lands. Note the overlap this creates:
  "advance the record's status" appears in 6.2's description and is already done here, because
  5.3's scenario ("the record ends in the enriched state and reports two attempts") requires it.
- **Fan-out reads its records back from the database** rather than taking them from the caller, so
  one code path serves both the first run and the recovery a crash makes necessary. It also runs for
  a duplicate submission, which makes a client's own retry the trigger that finishes an interrupted
  fan-out.
- **Replay safety needs both layers, not just the deterministic id.** A completed job is trimmed, so
  its id becomes free again and the id alone would let a replayed fan-out re-enqueue finished work -
  and every re-enqueued job is another paid provider call. Only records still `pending` are
  enqueued; a test covers exactly this.
- **The admission gate reads the queue uncached**, as the design's risk note says to until there is a
  measurement to justify otherwise. It is global and takes no account of the size of the upload being
  offered.

Shutdown (5.6) added four more findings of the same kind:

- **`close(force)` cannot be escalated.** BullMQ's `close` opens with
  `if (this.closing) return this.closing`, so a second call returns the first call's promise and
  ignores its own argument. "Call `close()`, and `close(true)` if it takes too long" therefore waits
  for ever on the first promise. The force flag has to be decided before `close` is called at all,
  which is why the drain is `pause(true)` -> wait on an owned counter -> `close(force)`.
- **In-flight jobs are counted here, not asked of BullMQ.** `whenCurrentJobsFinished` is private, and
  the queue-level active count includes jobs held by other workers. A counter incremented in
  `process` is the number this process can actually trust about itself.
- **A forced close does not release the job's lock.** `lockManager.close()` only stops renewal and
  clears tracking; the lock key stays until its TTL expires. So an abandoned job is recovered by lock
  expiry (`lockDuration`, 30s by default) plus the next worker's stalled-job check - on the order of
  half a minute, not instantly. The handover test waits that out rather than configuring the lock
  down to make a test quicker.
- **A stalled recovery does not consume an attempt.** `moveStalledJobsToWait` increments a separate
  stalled counter (`stc`) and leaves `attemptsMade` alone, so a record whose worker was rescheduled
  is no closer to being dead-lettered. That is the behaviour you want and the opposite of what is
  easy to assume - a test asserted two attempts, got one, and the assumption was the thing that was
  wrong.

Two more deviations, both forced by sequencing:

- **The API got a minimal `GET /health/ready`.** 5.6's scenario requires the API to fail readiness
  while draining, and there was no readiness endpoint to fail - that belongs to task 7.3, which adds
  dependency probes with terminus. Rather than reorder the work, this change adds the draining flag
  and an endpoint that reports only that one thing; 7.3 extends it with the Postgres and Redis checks
  instead of inventing it. A draining instance also refuses uploads with `503 shutting_down`, because
  failing readiness only stops _new_ routing and anything already in flight still arrives.
- **The readiness scenario is proven in two halves rather than one.** Timing a request into the
  window between "close started" and "HTTP server closed" is a race, and a test that passes by
  winning a race will eventually lose it. So one test asserts the endpoint reflects the flag, and a
  separate one asserts Nest's shutdown sets it. Together they cover the scenario; neither does alone,
  and the tests say so.

Found but not fixed, because it is outside this group: `UploadedRecord`'s inferred type declares
`name` and `companyDomain` as required keys holding `string | undefined`, rather than as optional
keys. It is an artefact of the explicit `z.ZodType<...>` annotation on `optionalText` in
`packages/contracts/src/record.ts`; zod treats them as optional at runtime, so only the compiler
disagrees, and the cost is that constructing a record in TypeScript needs `name: undefined` spelled
out. Worth a follow-up, not worth widening this change.

## 6. Enrichment — implements `record-enrichment`

- [x] 6.1 Define the `EnrichmentProvider` port with an `undici`-based implementation under a request timeout, plus a deterministic fake that can fail, time out and rate-limit on demand. Verify: unit tests mapping timeouts, connection errors, `429` and `5xx` to retriable and other `4xx` to non-retriable.
- [x] 6.2 Implement the worker processor: call the provider, upsert the result, advance the record's status, and persist attempt count, last error and its classification on failure. Verify: integration tests asserting a success path, and that a failed record carries its diagnosis.
- [x] 6.3 Make repeat execution safe through the upsert against `UNIQUE (batch_record_id)`. Verify: an integration test running the same job twice concurrently and asserting exactly one result row and no unhandled error.
- [x] 6.4 Compute batch terminality from its records. Verify: a test with 2 permanent failures among 5000 records asserting the batch is terminal with the right counts.

Verified: 19 Docker-free unit tests covering the provider's classification against a real local HTTP
server, and 7 integration tests covering the success path, a permanently rejected record, the
concurrent-execution guarantee and batch terminality, against a real Postgres and Redis. The group's
other suites still pass unchanged: 15 worker integration tests in total, 38 API e2e tests, 114 unit
tests.

What this group had to decide or discover:

- **`undici` needs its response body consumed, even when the status made it useless.** A connection
  cannot be handed back to the pool while an unread body is attached to it, so a provider returning
  large error pages will stall a worker's pool rather than merely slow it. `body.dump()` on every
  non-2xx path is the fix. Proving it took three attempts, and the first two are the lesson: a test
  that made several failing calls and checked they all returned passed with the dump removed, and so
  did a test that counted TCP connections - a short error body is already in the socket buffer when
  undici hands it over, so the connection is free whether or not anyone reads it. Only a body large
  enough not to be buffered (5MB, against a pool of one connection) makes the difference observable,
  and then the symptom is a deadlock rather than extra sockets. The test now asserts that and says
  what the earlier versions failed to prove.
- **A 2xx carrying something that is not a JSON object is not retriable.** The provider answered,
  promptly and successfully, with the wrong thing; asking again gets the same wrong thing, five
  times, for money. A body that _stops arriving_ is the opposite - that is a transport failure
  wearing a parse error's clothes, and classifying it as content would permanently fail a record over
  a dropped socket. Both cases are tested.
- **Two timeouts, not one.** `headersTimeout` covers a provider that accepts the connection and then
  says nothing; `bodyTimeout` covers one that starts answering and stalls mid-body. undici offers no
  single overall deadline, so with only the first set, a response that trickles for ever is never a
  timeout at all.
- **Prisma's `upsert` really is atomic here.** The specs require the one-result guarantee to come from
  the storage layer rather than from application timing, which rules out check-then-insert. Eight
  concurrent executions of the same record produce one row and zero rejections, where a
  check-then-insert would almost certainly have surfaced a unique-constraint violation - so the
  guarantee rests on `UNIQUE (batch_record_id)` as intended. The test uses eight rather than two
  deliberately: two executions may simply miss each other's window.
- **`EnrichmentData`'s values are `z.json()`, not `z.unknown()`.** The difference is not documentation:
  `unknown` is not assignable to the client's JSON input type, so storing it needs a cast - asserting
  at the one point where the claim is actually checkable that the value is really JSON. Declaring it
  in the schema means the parse proves it.

Deviations, each deliberate:

- **The provider is chosen at boot, and the rule is asymmetric.** With `ENRICHMENT_API_URL` set, the
  HTTP implementation. Without it, the deterministic fake - except in production, where a missing URL
  is a boot failure. A worker that quietly enriched a client's records with synthetic data is a far
  worse outcome than a container that refuses to start, and the refusal is visible in seconds where
  the fiction might go unnoticed for weeks. The shared env schema keeps the URL optional even though
  this process requires it, because the same schema validates the API, and the API has no business
  requiring a provider it never calls.
- **The fake takes its instructions from the record, not from a switch.** An address prefixed
  `reject-`, `ratelimit-`, `timeout-` or `unavailable-` gets that outcome. A fake with a
  `failNextCall()` switch is not deterministic under concurrency - two jobs race for the switch - and
  it cannot give one batch several fates at once, which is what the partial-failure behaviour needs.
- **An already-enriched record short-circuits before anything is written.** The spec says a repeated
  job changes nothing; without the guard the record would return to `in_flight`, the provider would be
  called again for money, and the result row's timestamp would move, all to arrive where it started.
  It is a saving and not a guarantee - two jobs can both read `false` - and the unique constraint is
  what makes the simultaneous case safe. Checking first never makes check-then-act atomic.
- **Batch state is derived, never incremented.** Every answer is a count over `batch_records`, because
  a counter is a second copy of the truth and the copies diverge the first time a worker dies between
  "finish the record" and "increment the batch". The cost is one count per record completion, plus a
  second count for whichever record is last. Both writes are `updateMany` filtered on the current
  state, so the transition is monotonic however many workers race on it.
- **The 5 000-record terminality test seeds final statuses rather than running 5 000 jobs.** The rule
  under test is how a batch's state is derived from its records' statuses - a counting question.
  Running the queue to reach the same two counts would take minutes and test the queue instead. The
  end-to-end version exists at an affordable size: a three-record batch reaching `completed` here, and
  the poisoned-record test in the retry suite.
- **Task 6.2 was partly already done.** Advancing the record's status and persisting the attempt
  count, last error and classification landed in group 5, because 5.3's own scenarios required them.
  What 6.2 added is the provider call and the result upsert.

Corrected after the group's commit review, before group 8:

- **A record's status and its batch's state are two writes, and the gap between them was
  unrecoverable.** The already-enriched branch returned without settling, so a worker that died
  between `markEnriched` and `settleIfComplete` left a batch with nothing outstanding and a state of
  `processing` - and nothing could ever fix it, because a batch is settled only when a record
  finishes, that record had finished, and there is no sweeper. The branch now settles before it
  returns, which makes a redelivery the repair rather than a no-op.
- **Settlement shared a `try` with the record's work, so a blip while settling was charged to the
  record.** The record had its result stored and was marked `enriched`; a transient error from the
  two counting queries then reached the catch, which wrote `pending` over that status, or `failed` on
  the last attempt. A record reported a failure it never had, with a stored result sitting next to
  it. Settlement is now hoisted out of both the success and the failure path and runs once, after the
  record is accounted for. The two defects compound: hoisting alone would have made the first
  strictly more reachable, which is why they were fixed together.
- **A settlement error is handed to BullMQ rather than swallowed.** That is what makes the pair
  self-healing: the job fails, comes back, finds the record already enriched and settles from there.
  The price is that the settlement error replaces the enrichment's own on the way out, so a
  non-retriable failure can be served one more attempt than it deserved. A wasted attempt is cheaper
  than a batch stuck in `processing` with nothing left to notice.

Verified: 3 new integration tests, each confirmed to fail against the unfixed processor for its own
reason - the stranded batch timed out waiting for `completed`, the enriched record came back
`failed`, and the retry called the provider a second time. 18 worker integration tests, 9 db
integration tests, 123 unit tests, 51 API e2e tests all pass.

Still open: if settlement fails on the very last attempt a job has, the batch stays `processing` with
no path back. Closing that needs a reconciler over batches whose records are all terminal, which is
its own change rather than a line in this one.

## 7. Status surface — implements `batch-status`

- [x] 7.1 Implement `GET /v1/batches/:id` returning state, total and per-status counts. Verify: e2e tests asserting counts sum to the total mid-run, the documented state progression, and `404` for an unknown id.
- [x] 7.2 Implement `GET /v1/batches/:id/jobs`, paginated and filterable by status, each entry carrying position, status, attempts and last error. Verify: e2e tests for a failed-only filter, a paginated listing, and `400` naming the permitted values on a bad filter.
- [x] 7.3 Implement `GET /health` and `GET /health/ready` with `@nestjs/terminus`, readiness covering Postgres and Redis. Verify: a test asserting readiness fails while Redis is unreachable and recovers when it returns.

Verified: 9 Docker-free unit tests for the query refusal, and 13 new API e2e tests - 10 covering the
status and listing endpoints, 3 covering liveness and readiness against a real Postgres and Redis.
The whole suite still passes: 51 API e2e tests in 6 suites, 123 unit tests, 9 database and 15 worker
integration tests.

What this group had to decide or discover:

- **The readiness test needed a socket of its own.** "Redis is unreachable, then it comes back" has no
  honest staging through Testcontainers: stopping a container is one-way, restarting it changes the
  mapped port and leaves no window to observe while it is down, and mocking the client would test the
  mock rather than the reconnect. A TCP forwarder the test can shut and reopen on the same port makes
  both transitions exact, and the refusal comes from the operating system.
- **A readiness probe needs a deadline of its own, or it reports nothing.** BullMQ forces
  `maxRetriesPerRequest: null` onto its connection, and under that setting ioredis does not fail a
  command issued while the connection is down - it parks it in the offline queue awaiting a reconnect
  that may never come. An unbounded probe therefore hangs instead of answering "down", which is worse
  than failing: the orchestrator sees a timeout with no reason, and nothing is logged. Confirmed by
  removing the deadline and watching the test fail rather than by reasoning about it.
- **The probe calls what a request calls.** `getWaitingCount()`, the same call the admission gate
  makes on every upload, rather than a `PING` on the raw client. A probe is worth having only insofar
  as it exercises what a real request needs, and this also keeps the code off BullMQ 6's
  Redis-specific escape hatch - which moved behind `getBackend()` precisely because a queue need not
  be Redis-backed.
- **Liveness checks nothing, deliberately.** Anything it checked, it could fail on, and the answer to
  a failed liveness probe is a restart. A liveness probe that reaches for Postgres turns a database
  blip into a restart loop across every replica.
- **A non-UUID path segment is a type error, not a miss.** The ids are `uuid` columns, so
  `findUnique` with `not-a-uuid` reaches Postgres and comes back as 22P02 rather than "no rows" - a
  500 where the client is owed a 404. The format is checked before the query, against a schema
  declared once in the contracts package.

Deviations, each deliberate:

- **An unknown id and a malformed id get the same 404.** The only question the endpoint is being
  asked is whether there is a batch here, and the answer is no either way. Splitting them into 404 and
  400 would tell an unauthenticated caller what this service's ids look like.
- **The listing checks the batch exists before filtering.** An unknown batch is a 404 rather than an
  empty page, because "no such batch" and "that batch has no failed records" are different answers,
  and a client acting on the second when the first is true waits for ever for work that is not
  coming. It costs one indexed lookup.
- **Pagination is a position cursor, not an offset.** Position is immutable for the life of a batch,
  so a page boundary cannot move while a client reads. Under an offset, a record whose status changes
  between two requests can push an unseen row from page 2 onto page 3. One row more than the page is
  fetched and dropped, which distinguishes "full" from "there is more" without a second count that
  could disagree with the page it describes.
- **The bad-filter refusal names the permitted values, read off the schema.** Writing the list twice
  is how an endpoint ends up rejecting a value its own error message recommended. The refusal is a
  pure function, so the branch that matters is tested without a container; it is wired in through the
  standard validation pipe's `exceptionFactory` so the body stays in this API's error envelope rather
  than Nest's default shape.
- **5.6's minimal readiness endpoint was extended, not replaced.** The draining flag is now one
  indicator among three, so a draining instance still reports _why_ in the same body: an orchestrator
  reads only the status code, but whoever is reading logs during a bad deploy needs to tell "shutting
  down" from "Postgres is gone". The shutdown suite's assertions were updated to the aggregated shape,
  and its draining coverage was left where it was rather than duplicated here.
- **Terminus's own `PrismaHealthIndicator` is used for Postgres**, with `withTimeout` rather than its
  deprecated `timeout` option. There is no Redis indicator to reuse: `MicroserviceHealthIndicator`
  would open a second connection through a transport and prove that _some_ Redis is reachable.

## 8. End-to-end verification

- [x] 8.1 Run a 1000-row CSV through the composed stack and assert the batch reaches `completed` with counts matching the file. Verify: documented command sequence reproduces it from a clean `docker compose up`.
- [x] 8.2 Re-upload that same file with the same key and assert the original batch id comes back with no new jobs. Verify: queue job count unchanged.
- [x] 8.3 Kill the worker with `SIGTERM` mid-batch, restart it, and assert the batch still completes with no lost and no duplicated results. Verify: result row count equals record count exactly.
- [x] 8.4 Write the repository `README.md`: the flow from upload to stored result, the decisions and their reasons, how to run it, and a "deliberately not done" section. Verify: a reader can start the stack and submit a batch using only the README.
- [x] 8.5 Run the full gate — `openspec validate --strict`, `pnpm lint`, `pnpm typecheck`, `pnpm test` and the integration suites. Verify: all green, with failures reported rather than skipped.

Verified: `pnpm verify:pipeline` against the composed stack - 16 assertions across the three phases,
all passing, and the script is committed so the run reproduces. 1 000 rows reach `completed` with
counts `{pending: 0, inFlight: 0, enriched: 1000, failed: 0}` and 1 000 result rows; the same bytes
under the same key return the original id with a `200` and leave the queue's job count at 1 000; a
worker signalled with `SIGTERM` at `{pending: 974, inFlight: 5, enriched: 21}` drained to
`{inFlight: 0, enriched: 76}`, exited, and after a restart finished the batch with exactly 1 000
result rows over 1 000 distinct records. The README's own commands were then run verbatim: `202` on
the first upload, `completed` with the documented body, `200` on replay, `409` on different bytes
under that key. Full gate: `openspec validate --strict`, `pnpm build` (5/5), `pnpm typecheck` (8/8),
`pnpm lint` (3/3), 123 unit tests, 9 db integration, 18 worker integration, 51 API e2e.

What this group had to decide or discover - three of these were defects the earlier groups' own
verification could not have caught, because none of them ran the images:

- **The composed stack had no migration step at all.** Nothing ran `migrate deploy`: not the images,
  not compose, not a documented command. A clean `docker compose up` brought up two processes that
  crashed against an empty database. Fixed with a third image from the `build` stage - the Prisma CLI
  and the migrations directory have no business in a long-running server image - and a one-shot
  compose service the applications wait on with `service_completed_successfully`. The design document
  already said deployment order was "a one-shot job, not an app start step, so two replicas cannot
  race"; the compose file simply never implemented it.
- **The API image had never built, since task 4.5 added `node dist/openapi.js` to its build script.**
  The generator sets placeholder values for `DATABASE_URL` and `REDIS_URL` so documentation can be
  produced without infrastructure - but it set them inside `generate()`, which runs after the
  `AppModule` import has been hoisted to the top, and `ConfigModule.forRoot` validates while the
  module is being defined. The placeholders were always too late. It passed on a developer's machine
  only because `envFilePath` includes `../../.env` and that file exists there, so the values never
  came from the placeholders at all. They now live in `openapi-env.ts`, imported for its side effect
  before `AppModule`, which is the one ordering that works.
- **The failure had no output whatsoever.** `NestFactory.create` with `logger: false` hands an
  initialisation error to its `ExceptionsZone`, which logs through the disabled logger and calls
  `process.exit(1)`; `void generate()` on top of that meant even an unhandled rejection printed
  nothing. The build failed with a bare exit code. Diagnosing it needed a hook that intercepted
  `process.exit` to get a stack. The rejection is now handled and printed, which is the difference
  between a build that says why and one that does not.
- **A fresh clone could not start the worker.** The image sets `NODE_ENV=production`, in production a
  missing `ENRICHMENT_API_URL` is a deliberate boot failure, and `../.env` is declared optional
  precisely so the stack starts before anyone has copied it. Compose now pins `NODE_ENV=development`
  for both applications with the reason written down: this is the local stack, running the
  deterministic fake is the intention, and saying so keeps it from depending on whichever `.env`
  happens to be on the machine.
- **The verification script blocked its own event loop.** `spawnSync` for each `docker compose exec`
  held the loop for seconds while the API's keep-alive socket passed its five-second idle timeout;
  nothing was running to notice the close, and the next upload went out on a dead socket and failed
  with nothing but "fetch failed". It cost phase 3 twice before the cause was clear. The external
  commands are asynchronous now, and the five queue reads run together.

Deviations, each deliberate:

- **The verification is a committed script, not a documented command sequence.** 8.1 asks for a
  sequence a reader can reproduce; a script is that sequence, plus the assertions, plus the
  guarantee that it still runs. It talks to the service over HTTP the way a client would, and reaches
  for `docker compose exec` only for the two facts the service does not report about itself: row
  counts and queue depth.
- **Phase 3 proves it interrupted real work before it signals.** It waits until the batch is partly
  enriched and partly outstanding, and asserts that state, because a phase that killed an idle worker
  after the batch had finished would pass while proving nothing.
- **`kill -s SIGTERM`, not `compose stop`.** Both send the same signal, but `stop` allows ten seconds
  before `SIGKILL` and this stack's `SHUTDOWN_GRACE_MS` is 30 000 - so `stop` would cut the drain
  short and test the kill instead of the drain.
- **Zero records needed a second attempt, and that is the honest result.** The drain finished all
  five in-flight jobs, so nothing was left to recover - which is what a graceful shutdown is supposed
  to do. The stalled-recovery path, where a worker does _not_ get to finish, is covered by the worker
  integration suite rather than here, because reaching it needs a worker that is killed rather than
  asked to stop.
- **The README documents the stack as it now behaves, including the fake provider.** Nothing in it
  claims a provider integration that is not configured, and the "deliberately not done" section names
  the reconciler gap found in group 6 as an open limitation rather than leaving a reader to discover
  it.

## 9. Continuous integration

- [x] 9.1 Add `.github/workflows/ci.yml` running on pull requests and pushes to `main`: one job on `ubuntu-latest`, Node from `.nvmrc`, pnpm with its store cached and `pnpm install --frozen-lockfile`, then `lint`, `typecheck`, `test`, `build` in that order. Verify: a PR that breaks a lint rule fails the check, and a clean branch goes green.
- [x] 9.2 Add a second job for the Testcontainers integration suites, gated on the unit job passing. GitHub runners already provide a Docker daemon, so no service containers are needed - the suites bring up their own Postgres. Give the job an explicit timeout so a hung container fails the run instead of burning minutes. Verify: the integration script passes in CI against a throwaway database, and a failure names the missing container rather than timing out silently.
- [x] 9.3 Build the images from the multi-stage Dockerfile without pushing them, so a broken build surfaces before merge rather than at deploy time. Verify: a deliberate break in the Dockerfile fails the run.
  - Amended before the work started. As written this said `main` only, and its check required PR
    runs to stay green while the Dockerfile was broken. `.claude/rules/ci.md` says the opposite -
    anything that blocks a merge runs on pull requests - and group 8 is the argument for the rule:
    the API image had not built since group 4, because nothing built it on the way in. A check
    that only runs after merge would have reported that at the same moment this one did. All
    three targets now build on pull requests and on `main`. A paths filter was considered and
    dropped: implementing one needs a scripted diff against the PR base, and getting it wrong
    means the build silently never runs, which is the defect being fixed.
- [x] 9.4 Add the workflow status badge to `README.md`, directly under the title. Verify: the badge resolves on the public repository page.

Verified: two runs of the workflow on `main`, both green in all three jobs, with every step's output
read rather than trusted. The gate's steps each reported real work - `format:check` clean,
`pnpm lint` 5 tasks and `Found 0 warnings and 0 errors` in both apps, `typecheck` 8/8, `test` 123
across 5 tasks (69 contracts, 30 api, 24 worker), `build` 5/5, `openspec validate --changes --strict`
1 passed. The integration job: 9 db, 18 worker across 3 suites, then 51 api e2e across 6 suites. The
images job built the `api`, `worker` and `migrate` targets and pushed nothing. The badge answers
`HTTP 200 image/svg+xml` and currently reads `passing`.

9.2's second check was run directly rather than inferred: with `CI=1` and `DOCKER_HOST` pointed at a
dead port, `pnpm -F @conveyor/db test:integration` exits 1 after 12 seconds with
`Docker is not available, so the constraint integration suite cannot run. Failing because CI is set:
skipped does not count as passed.` It names what is missing instead of waiting for a container that
is never coming.

The negative cases - the half of 9.1 and 9.3 that only passes by failing - were run on a throwaway
pull request, closed without merging and its branch deleted. Two commits, pushed one at a time
because `concurrency: cancel-in-progress` means a second push cancels the run you are waiting on,
and because `images` is gated on `gate`: a lint failure would skip the image build rather than test
it.

A `COPY` of a file that does not exist gave `Gate: success`, `Integration suites: success`,
`Container images: failure`, the last with
`failed to compute cache key: ... "/tsconfig.deliberately-missing.json": not found`. An unawaited
Prisma call then gave `Gate: failure` at the `pnpm lint` step - `Found 0 warnings and 1 error`,
`Tasks: 4 successful, 5 total`, and
`src/batches/batch-query.service.ts:60:5: Promises must be awaited` - with `Integration suites` and
`Container images` both reported as `skipped`, so the gating is real and not decorative. `main`
never held either break, and the pull request records `mergedAt=null`.

The second of those does double duty: `typescript/no-floating-promises` is type-aware, so its firing
in CI is also the proof that the `turbo.json` fix works there and not only locally. Before that fix
the rule had nothing to work with and would have passed this file.

Pushing the branch on its own triggered no run at all; only opening the pull request did, which is
the trigger scoping behaving as written.

What this group had to decide or discover:

- `lint` was the only task in `turbo.json` without `dependsOn: ["^build"]`, and the Nest apps lint
  with `--type-aware`. In a clean checkout the types imported from `@conveyor/contracts` resolve to
  `any`, so every type-aware rule silently stops checking. It reported `0 warnings, 0 errors` either
  way, which is why nine task groups went by without noticing. Found only by doing what
  `.claude/rules/ci.md` asks - cloning the repo and running the gate in a tree with nothing built.
  Before the fix, `pnpm -F @conveyor/api lint` with no `dist` reported three
  `no-redundant-type-constituents` warnings against well-defined response types; after it, lint
  builds its dependencies first and both apps report zero.
- `pnpm format:check` had never been run, and 65 files had drifted - about 20 of them source files
  written in earlier groups of this change. Reformatted in its own commit so the CI change stays
  readable, then enforced. `.claude/` is excluded: those files are vendored from my-kit and
  `kit.json` hashes each one, so reformatting them would invalidate the hashes and the next
  `kit-setup` would fail a format check for a change nobody made.
- The gate deliberately sets no `DATABASE_URL` or `REDIS_URL`, against the letter of
  `.claude/rules/ci.md`. Group 8's last defect was an OpenAPI fallback for exactly those two
  variables that was both dead and broken, because a developer's `.env` always answered first.
  Supplying placeholders in CI would restore that blindness on the one machine that catches it. The
  clean-checkout run printing `Wrote .../apps/api/openapi.json` with an empty environment is the
  fallback being proven for the first time.
- The API e2e suite runs as its own step in the integration job. It is not a `test:integration`
  script, so `pnpm test:integration` does not reach it, and 8.5's gate had been running it by hand.
- Every action was several majors behind - checkout and setup-node by three - which the first run
  annotated as Node 20 deprecation on all three jobs. Bumped to the current majors.
- `@fission-ai/openspec` is now a dev dependency, so the lockfile pins the validator rather than the
  workflow hardcoding a tag. The npm package named `openspec` is an unrelated placeholder at 0.0.0.

## Workflow follow-up

- Archive this change once every task above is complete and verified: `openspec archive bootstrap-batch-pipeline`, which promotes the four delta specs into `openspec/specs/`.
- The next change (`webhook-delivery`) depends on this one being archived, so its specs can reference these capabilities rather than redefining them.
