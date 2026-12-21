# Conveyor

[![CI](https://github.com/Zoturn/conveyor/actions/workflows/ci.yml/badge.svg)](https://github.com/Zoturn/conveyor/actions/workflows/ci.yml)

A batch import and result-delivery service. A client uploads a CSV or JSON file; it is split into one
job per record, each record is enriched through an external provider and stored in Postgres, and the
results are delivered to subscriber webhooks with retries. A dashboard shows queue state, batch
progress and failed jobs.

The service is built around its failure modes rather than its happy path. Fan-out, partial failure,
at-least-once execution, idempotent replay, poison messages, backpressure and graceful shutdown are
the parts that decide whether a 50,000-row upload is trustworthy; everything else is plumbing around
them.

**Status:** batch intake, fan-out, enrichment and the status surface are implemented. Webhook
delivery and the dashboard are specified but not built — see
[deliberately not done](#deliberately-not-done).

## The flow

```mermaid
flowchart TB
    client([client]) -->|"POST /v1/batches<br/>Idempotency-Key: k"| api[API]

    api --> gate{"queue depth<br/>under the limit?"}
    gate -->|no| shed["429 + Retry-After"]
    gate -->|yes| parse["stream the file<br/>validate row by row"]
    parse -->|any invalid row| reject["422 with the row numbers"]
    parse -->|all valid| tx[("one transaction:<br/>batch + N records")]

    tx --> fanout["enqueue one job per record<br/>id = hash(batchId, position)"]
    fanout --> queue[["enrichment queue"]]

    queue --> worker[worker]
    worker --> enriched{"record already<br/>enriched?"}
    enriched -->|yes| settle
    enriched -->|no| provider["call the provider"]
    provider -->|success| store[("upsert the result<br/>mark the record enriched")]
    provider -->|retriable failure| retry["record the attempt,<br/>back off, try again"]
    provider -->|"not retriable,<br/>or attempts spent"| dead["mark the record failed,<br/>keep the job in the failed set"]

    retry --> queue
    store --> settle{"any record<br/>still outstanding?"}
    dead --> settle
    settle -->|no| terminal["batch -> completed<br/>or completed_with_failures"]

    client -->|"GET /v1/batches/:id"| api
    api --> counts["state, total,<br/>one count per status"]
```

Read bottom-up, the invariants are:

- **A batch's state is derived, never incremented.** Every answer is a count over `batch_records`. A
  counter would be a second copy of the truth, and the copies diverge the first time a worker dies
  between finishing a record and incrementing the batch.
- **A record is in exactly one of four states** — `pending`, `in_flight`, `enriched`, `failed` — so
  the four counts always sum to the total recorded at intake.
- **The batch is only terminal when nothing is outstanding.** One permanently failed record does not
  stop a batch finishing; it changes which terminal state it finishes in. A 5,000-row upload held
  hostage by its worst row would be useless.

## Running it

Requires [Node 24](.nvmrc), pnpm 11 (via `corepack enable`) and Docker.

```bash
git clone git@github.com:Zoturn/conveyor.git
cd conveyor
pnpm install
cp .env.example .env
```

### The whole stack in containers

```bash
docker compose -f infra/docker-compose.yml up -d --build
```

This builds three images from one `Dockerfile` — API, worker, and a one-shot migration job — brings
up Postgres and Redis, waits for both to be healthy, applies the migrations, and only then starts the
two application processes. The API listens on `http://localhost:3000`.

Migrations run as their own container and exit, rather than on application start: two API replicas
starting together would race for the advisory lock, and a web process has no business being the
authority on the schema. It is the same shape as the Kubernetes Job that runs them in a deployment.

Submit a batch:

```bash
printf 'email,name,companyDomain\nada@example.test,Ada,example.test\ngrace@example.test,Grace,example.test\n' > records.csv

curl -s -X POST http://localhost:3000/v1/batches \
  -H 'Idempotency-Key: my-first-batch' \
  -F file=@records.csv
```

```json
{
  "id": "0b8f…",
  "state": "pending",
  "totalRecords": 2,
  "createdAt": "2026-12-21T10:04:11.482Z"
}
```

Watch it finish:

```bash
curl -s http://localhost:3000/v1/batches/0b8f…
```

```json
{
  "id": "0b8f…",
  "state": "completed",
  "totalRecords": 2,
  "counts": { "pending": 0, "inFlight": 0, "enriched": 2, "failed": 0 },
  "createdAt": "2026-12-21T10:04:11.482Z",
  "updatedAt": "2026-12-21T10:04:12.730Z"
}
```

Send the same file with the same key again and the original id comes back with a `200` instead of a
`202`, having queued nothing new. Send different bytes under that key and it is a `409`.

Tear it down with `docker compose -f infra/docker-compose.yml down -v`.

> The compose stack pins `NODE_ENV=development`, which makes the worker use the built-in
> deterministic provider instead of calling anything real. In production a missing
> `ENRICHMENT_API_URL` is a boot failure, not a fallback — see
> [the provider is a port](#the-provider-is-a-port-with-an-asymmetric-rule).

### Developing against it

Only the data services need to be in containers:

```bash
docker compose -f infra/docker-compose.yml up -d postgres redis
pnpm -F @conveyor/db db:deploy
pnpm dev
```

`pnpm dev` runs the API, the worker and the dashboard in watch mode.

### The HTTP surface

| Endpoint                   | Does                                                                        |
| -------------------------- | --------------------------------------------------------------------------- |
| `POST /v1/batches`         | Accept one CSV or JSON file. `Idempotency-Key` is required.                 |
| `GET /v1/batches/:id`      | State, the total recorded at intake, and one count per record status.       |
| `GET /v1/batches/:id/jobs` | The records, paginated and filterable by status, each with its last error.  |
| `GET /health`              | Liveness. Checks nothing, deliberately.                                     |
| `GET /health/ready`        | Readiness. Fails while Postgres or Redis is unreachable, or while draining. |

`openapi.json` is generated at build time; the browsable version is at `/docs` while the API is up.

Every refusal carries a stable `code` alongside its message:

| Status | Code                                         | When                                           |
| ------ | -------------------------------------------- | ---------------------------------------------- |
| 400    | `idempotency_key_required`, `invalid_upload` | No key, or a body that is not one file         |
| 400    | `invalid_query`                              | A bad filter — the message names what is valid |
| 404    | `batch_not_found`                            | Unknown id, and malformed ids too              |
| 409    | `idempotency_key_conflict`                   | That key was used for different bytes          |
| 413    | `payload_too_large`                          | Over `UPLOAD_MAX_BYTES`                        |
| 415    | `unsupported_media_type`                     | Not a CSV or JSON file                         |
| 422    | `empty_upload`, `invalid_rows`               | No rows, or rows that failed validation        |
| 429    | `queue_at_capacity`                          | Queue depth over the limit; `Retry-After` set  |
| 503    | `shutting_down`                              | The process is draining                        |

## Decisions, and why

### API and worker are two processes from one image

They scale on different signals — the API on request rate, the worker on queue depth — and they shut
down with different semantics. One image with two start commands keeps them from drifting apart while
letting them be deployed and restarted independently.

### Idempotency in three layers

A client that times out and retries must not create a second batch, and a queue that redelivers must
not enrich a record twice. Three separate mechanisms, because they guard three different boundaries:

1. **`UNIQUE (idempotency_key)` on batches**, compared against a hash of the raw uploaded bytes. The
   same key with the same bytes returns the original batch; the same key with different bytes is a
   conflict.
2. **A deterministic job id**, derived from the batch id and the record's position, so re-running
   fan-out for a partially-enqueued batch adds only what is missing.
3. **`UNIQUE (batch_record_id)` on results**, with an upsert. Two workers running the same job at the
   same instant both write, one inserts and one updates, and there is one row either way.

The third is the one that matters most, and it is a constraint rather than a check: no amount of
reading before writing makes check-then-act atomic.

### Guarantees live in the schema

Three unique constraints are the design, not hygiene. Anything that relied on application-level
ordering instead would be a race that passes in testing and fails under load. The same principle
decides where behaviour goes: if a guarantee can be enforced by Postgres or by the queue, it is not
enforced in TypeScript.

### The provider is a port, with an asymmetric rule

Enrichment is an injectable `EnrichmentProvider`, with an HTTP implementation and a deterministic
fake that fails, times out and rate-limits on demand based on the record it is given. Outside
production, a missing `ENRICHMENT_API_URL` selects the fake, which is what lets the integration
suites and a laptop with no credentials run the real pipeline. **In production it is a boot
failure.** A worker that quietly enriched a client's records with synthetic data is a far worse
outcome than a container that refuses to start: the refusal is visible in seconds, the fiction might
not be noticed for weeks.

### Failures are classified, and the classification is stored

Timeouts, connection errors, `429` and `5xx` are retriable; other `4xx` responses are not, and
neither is a `200` carrying something that is not a JSON object — the provider answered successfully
with the wrong thing, and asking again gets the same wrong thing five times, for money. An
unclassified error is treated as retriable: the cost of being wrong that way is a few wasted
attempts, and the cost of the other way is a record permanently failed by a dropped socket. The
decision is stored next to the error, because a record failed permanently on something that should
have been retried is the bug worth being able to find.

### Backpressure is a decision about what to refuse

Above a configured queue depth, uploads are refused with `429` and a `Retry-After` — before the body
is read. A service shedding load should spend as little as possible on the requests it sheds. The
alternative, accepting work it cannot process, converts a load problem into a data problem.

### Shutdown drains, within a deadline

On `SIGTERM` each process stops accepting new work, finishes what it is holding up to
`SHUTDOWN_GRACE_MS`, and releases the rest. The API fails readiness as soon as it starts draining, so
it stops receiving traffic before it stops being able to serve it. A job abandoned by the worker is
not lost: its lock expires and the next worker's stalled-job check returns it to the queue, which is
why the record is written before the work is done and why enrichment has to be idempotent.

The grace period must stay below the orchestrator's own, or the pod is killed mid-write.

### Liveness and readiness are different questions

`/health` checks nothing. A liveness probe answers "should this process be restarted", and restarting
a process does not repair a database — a liveness probe that checked Postgres would restart every
replica on a blip and turn a transient failure into an outage. `/health/ready` checks Postgres and
Redis, each reported separately, so whoever is paged learns which dependency is down.

### Validation is one zod schema per thing, in one package

`@conveyor/contracts` holds every schema the API, the worker and the dashboard share, applied through
Nest's `StandardSchemaValidationPipe`. The worker re-validates job payloads on receipt even though
the API wrote them against the same schema: a process boundary is a trust boundary, and a job may
have been enqueued by an older producer or by hand.

### Streamed parse, chunked insert, one transaction

A 10 MB upload is parsed as a stream and inserted with chunked `createMany` inside a single
transaction, so a failure anywhere leaves no batch, no records and no jobs. Jobs are enqueued only
after that transaction commits — a job for a record that was rolled back would be a job for a record
that does not exist.

### Postgres and Redis, not Kafka

The work is a bounded set of retriable units with per-item status, which is a queue's job. An event
log would buy replayability the unique constraints already provide, at the cost of a third stateful
system. Kafka arrives when there is an actual consumer for an event stream.

## Deliberately not done

- **Authentication, multi-tenancy and per-client quotas.** One trusted caller is assumed. The
  admission gate is global, not per-tenant, which would be wrong the moment there are two clients.
- **Webhook delivery and the dashboard.** Both are specified; neither is built. The repository layout
  and the record-level status surface exist for them, which is why `apps/dashboard` is present and
  mostly empty.
- **Partial acceptance of an upload.** One invalid row rejects the whole file, with the row numbers
  in the response so the fix is mechanical. This is the wrong trade for a client with a 100,000-row
  export, and a `partial=true` mode is an additive change when that turns out to matter in use.
- **A reconciler for batches whose records are all terminal.** Settlement happens when a record
  finishes. If the write that settles a batch fails on a job's last attempt, that batch stays
  `processing` with nothing left to correct it. Every other path recovers on redelivery; this one
  needs a sweeper, and a sweeper is its own change rather than a line in this one.
- **Caching provider answers.** At-least-once means a record's provider call can happen twice. The
  unique result row keeps the data correct but cannot un-spend a paid call. A cache reduces it; a
  provider-side idempotency key would fix it.
- **Splitting Redis.** Queue and cache will share one Redis, and therefore one failure domain. Key
  prefixes and logical databases are separated from the start so splitting them is configuration
  rather than a rewrite.
- **Autoscaling policy, metrics, tracing and structured logs.** The worker is built to be scaled;
  what drives the scaling is later, and so is the instrumentation that would inform it.
- **Tuned limits.** Upload size, record count, attempt limit and queue depth are configuration with
  defensible starting points, not measurements. They get tuned against real traffic.

## Repository

One git repository, one pnpm workspace. `pnpm -F <name> <script>` runs a script in one part.

| Path                 | Role                                                             |
| -------------------- | ---------------------------------------------------------------- |
| `apps/api`           | NestJS HTTP surface: uploads, batch and job state, health probes |
| `apps/worker`        | BullMQ workers: record enrichment, then webhook delivery         |
| `apps/dashboard`     | Next.js dashboard                                                |
| `packages/contracts` | zod schemas shared by the API, the worker and the dashboard      |
| `packages/db`        | Prisma schema, migrations and the generated client               |
| `packages/testing`   | Testcontainers helpers shared by the integration suites          |
| `infra/`             | container build, docker compose, Kubernetes manifests            |
| `openspec/`          | specifications: `specs/` is built, `changes/` is in flight       |

Behaviour changes start as a change proposal under `openspec/changes/` and are archived into
`openspec/specs/` once built.

## Tests

| Command                          | Covers                                                                                      | Needs Docker |
| -------------------------------- | ------------------------------------------------------------------------------------------- | ------------ |
| `pnpm test`                      | Units: schemas, classification, error shaping                                               | no           |
| `pnpm test:integration`          | Constraints, retries, shutdown, enrichment, against real Postgres and Redis                 | yes          |
| `pnpm -F @conveyor/api test:e2e` | The API over HTTP, with its pipes and filters in the path                                   | yes          |
| `pnpm verify:pipeline`           | The composed stack: 1,000 rows end to end, a replayed upload, and a worker killed mid-batch | yes          |

`pnpm lint`, `pnpm typecheck` and `pnpm format:check` are the rest of the gate.

The integration suites report clearly when no Docker daemon is running rather than failing
confusingly, and fail outright when `CI` is set — a skipped suite never counts as a passing one.
