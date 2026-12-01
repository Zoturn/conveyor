# Proposal

## Why

Conveyor's job is to take a file of records from a client, process every record through an
external enrichment provider, and hand the results onward. The hard part is not the
processing — it is that a batch is thousands of independent units of work, each of which can
fail on its own, be retried, or be delivered twice, while the client expects one honest answer
about where their batch stands.

Doing this inside a request/response cycle does not work: a 50k-row upload cannot wait on 50k
third-party calls, and a crash halfway through leaves no record of what was already done. This
change builds the spine — accept the upload, split it, process the pieces durably, and report
progress — so that webhook delivery (next change) has something real to deliver and a reliable
place to record that it did.

## What Changes

- **New HTTP endpoints** on `@conveyor/api`:
  - `POST /v1/batches` — accepts a CSV or JSON upload (multipart), validates the shape of every
    row, persists the batch and its records, and returns `202 Accepted` with a batch id.
  - `GET /v1/batches/:id` — the batch's state and per-status record counts.
  - `GET /v1/batches/:id/jobs` — the batch's jobs, filterable by status, so a failed record can
    be identified individually.
  - `GET /health` (liveness) and `GET /health/ready` (readiness: Postgres and Redis reachable).
- **New queue topology** on Redis: one `enrichment` queue, fanned out one job per record, with a
  bounded retry policy and a dead-letter queue for jobs that exhaust it.
- **New worker process** `@conveyor/worker`, deployed as its own image: consumes `enrichment`,
  calls the external provider, writes the result, and updates the record's status.
- **New Postgres schema** in `@conveyor/db`: `batches`, `batch_records`, `enrichment_results`,
  with the unique constraints that make a replayed job a no-op instead of a duplicate row.
- **New shared contracts** in `@conveyor/contracts`: the upload row schema, the job payload
  schema and the public API response shapes, declared once and imported by API and worker.
- **Idempotency throughout**: a batch is keyed by the hash of its uploaded bytes plus the
  client's `Idempotency-Key`, and a job id is derived from the batch id and the record's
  position, so re-uploading the same file or re-running the same job changes nothing.
- **Graceful shutdown** in both processes: `SIGTERM` stops accepting new work, lets in-flight
  jobs finish within a grace period, and closes the queue and database connections.
- Local infrastructure via `docker compose` (Postgres, Redis, both app images) so the whole
  pipeline runs with one command.
- **Continuous integration** via GitHub Actions: lint, typecheck, unit tests and build on every
  pull request, the Testcontainers suites gated behind them, and both images built on `main` so a
  broken container surfaces on merge rather than at deploy time.

Deliberately **not** in this change: webhook delivery to subscribers, the enrichment cache and
external rate limiter, the dashboard, metrics/tracing exporters, the Kafka event log, and the
Kubernetes manifests. Each is its own change, and each depends on this one existing first.

## Capabilities

### New Capabilities

- `batch-intake`: accepting an upload, validating and parsing it, persisting the batch and its
  records, and guaranteeing that the same upload submitted twice yields one batch.
- `job-fanout`: turning a persisted batch into one queued job per record — job identity and
  deduplication, retry and backoff policy, the dead-letter queue, backpressure when producers
  outrun workers, and what happens to in-flight jobs on shutdown.
- `record-enrichment`: the per-record call to the external provider and the durable recording of
  its outcome, including at-least-once execution and what makes a repeat execution safe.
- `batch-status`: the externally observable state of a batch and its jobs — the status model,
  progress counts, and identifying an individual failed record.

### Modified Capabilities

None — this is the first change in the project.

## Impact

- **Code**: new modules in `apps/api` and `apps/worker`; first real content in
  `packages/contracts` and `packages/db` (both currently empty placeholders).
- **Dependencies added**: `@nestjs/bullmq` + `bullmq` (queues), `@nestjs/config`,
  `@nestjs/terminus` (health), `@nestjs/swagger` (OpenAPI), `prisma`/`@prisma/client` (already
  installed), `zod` (already installed) wired through Nest's `StandardSchemaValidationPipe`, a
  streaming CSV parser, and `testcontainers` for integration tests.
- **Infrastructure**: `infra/docker-compose.yml` gains Postgres 17 and Redis 7; both app images
  build from one multi-stage Dockerfile with different start commands.
- **CI**: a new `.github/workflows/ci.yml` becomes the gate every later change has to pass.
- **Operational surface**: two long-lived processes instead of one, which is what makes the
  readiness probe and the shutdown behaviour part of the contract rather than an afterthought.
- **Not affected**: `apps/dashboard` stays as generated until the change that gives it an API to
  read.
