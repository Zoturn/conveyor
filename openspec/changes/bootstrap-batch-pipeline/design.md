# Design

## Context

Greenfield repository. A pnpm workspace already exists with four empty-but-wired parts:
`apps/api` and `apps/worker` (NestJS 12, CommonJS, Jest), `apps/dashboard` (Next.js 16, untouched
by this change) and the shared `packages/contracts` and `packages/db`. Nothing is implemented
yet, so this design is free of legacy constraints — the constraints are operational ones:
the enrichment provider is an external service that can be slow, rate-limited or wrong, and the
pipeline must survive its own processes being killed mid-batch. See `proposal.md` → Why.

The environment adds three facts worth naming. NestJS 12's packages are ESM-only and are loaded
from CommonJS via `require(esm)`, which needs Node ≥ 22.12 — the repo pins `engines.node >= 24.9.0`.
Nest 12 ships first-party packages for several concerns this change touches. And `prisma`'s npm
`latest` tag currently points at `8.0.0-rc.36` while `@prisma/client` is `7.10.1`.

## Goals / Non-Goals

**Goals:**

- One upload becomes N durable units of work, each independently retriable and individually
  reportable.
- Every externally visible guarantee in the specs is enforced by the storage layer or the queue,
  not by lucky timing.
- The two processes can be scaled and restarted independently, and a restart costs no work.
- Integration tests prove the idempotency and shutdown claims against real Postgres and Redis.

**Non-Goals:**

- Multi-tenancy, authentication and per-client quotas. One trusted caller is assumed; the
  backpressure gate is global, not per-tenant.
- Any delivery of results outward — that is the next change.
- Horizontal autoscaling policy. The worker is built to be scaled; what drives the scaling is a
  later change.

## Decisions

### API and worker are separate processes from one image

Two Nest applications, one multi-stage Dockerfile, different start commands. The API is latency-
sensitive and must shed load; the worker is throughput-sensitive and must drain work. They scale
on different signals and shut down with different semantics, so they get different Deployments
later. _Alternative:_ one process hosting both, with the worker as a Nest module — simpler to run
locally, but it ties worker concurrency to HTTP capacity and makes "restart the worker" mean
"drop in-flight uploads". Rejected.

### BullMQ through `@nestjs/bullmq`, with Kafka deliberately absent

`@nestjs/bullmq` (12.0.2) is the mature first-party wrapper around BullMQ, which gives per-job
ids, attempts, backoff, and a failed set to use as a dead-letter queue. _Alternative:_ hand-rolled
Redis lists — more code for a worse version of the same thing. _Alternative:_ Kafka for fan-out —
the wrong tool here: a task queue needs per-item retry, per-item acknowledgement and a dead-letter
path, where a partitioned log gives ordered replay and offset tracking. The event log arrives in
the observability change for batch _lifecycle events_, precisely so the two can be compared on a
real workload rather than asserted.

### Idempotency in three layers

1. **HTTP**: `Idempotency-Key` + SHA-256 of the uploaded bytes, stored unique on the batch. Catches
   the client retrying an upload.
2. **Job identity**: `jobId = <batchId>:<recordPosition>`, deterministic, so BullMQ itself rejects a
   second enqueue of the same unit. Catches fan-out running twice.
3. **Storage**: `UNIQUE (batch_record_id)` on `enrichment_results`, written with an upsert. Catches
   the same job genuinely executing twice — at-least-once delivery means this _will_ happen.

Each layer exists because the one above it can be bypassed; the third is the only one that holds
when two workers run the same job concurrently. _Alternative:_ `@nestjs/idempotency` (0.0.4) — too
young to depend on, and it would hide the single most interesting mechanism in the service behind
a decorator.

### Zod schemas in `@conveyor/contracts`, applied with `StandardSchemaValidationPipe`

Nest 12 validates any Standard Schema library natively, so one zod schema per shape serves the
HTTP boundary, the job payload and (next change) the webhook body, with types inferred rather than
declared. _Alternative:_ `class-validator` DTOs — the house default elsewhere, but it needs a second
declaration of every shape and cannot be shared with a non-Nest consumer like the dashboard.

### Prisma 7 for schema, migrations and the client

Migrations as reviewable SQL files and a typed client over the three tables. Pinned to `^7.10.1`
to match `@prisma/client`, explicitly _not_ following `prisma@latest` while that resolves to an
8.0.0 release candidate. _Alternative:_ `@nestjs/typeorm` or `@nestjs/drizzle`, both first-party —
rejected because this design leans on declared unique constraints and generated migrations, which
is Prisma's strongest ground.

### Streamed parse, chunked insert, one transaction

The file is parsed as a stream and inserted in chunked `createMany` calls inside a single
transaction, so a 50k-row upload never materialises as 50k objects in memory and never half-commits.
Validation runs during the stream; the first invalid row still has to fail the whole upload, so
errors are collected up to a bounded limit and the transaction is abandoned.
_Alternative:_ parse fully into memory then insert — fine at 1k rows, a memory incident at 500k.

### The provider is an injectable port with a deterministic fake

`EnrichmentProvider` is an interface; the real implementation calls the external service over
`undici` with a timeout, and a fake implementation returns deterministic responses and can be told
to fail, time out or rate-limit. Integration tests drive the fake, so retry, classification and
dead-lettering are tested without the network. _Alternative:_ HTTP-level mocking — tests the mock
library as much as the code.

### Backpressure as an admission gate

Before persisting a batch the API reads the enrichment queue's depth and refuses above a configured
threshold with `429` + `Retry-After`. _Alternative:_ accept everything and let Redis grow — moves
the failure from a clear rejection at the boundary to an out-of-memory event in the middle of the
night. The gate is crude (global, single reading) and is documented as such.

### CommonJS + Jest, against the CLI's new default

The Nest CLI now defaults to ESM + Vitest. This change pins CommonJS + Jest instead: Testcontainers,
`ts-jest` and Prisma are all best-trodden there, and `require(esm)` makes Nest's ESM-only packages a
non-issue on Node 24. Revisit when the ESM path for this exact stack is boring.

## Risks / Trade-offs

- **At-least-once means the provider may be called twice for one record, and provider calls may cost
  money.** → The unique result row keeps the _data_ correct, but it cannot un-spend a paid call. The
  enrichment cache in the next change reduces it; a provider-side idempotency key would fix it and is
  noted as out of scope.
- **Redis is both queue and (soon) cache — one failure domain.** → Separate logical databases and key
  prefixes from the start, so splitting into two instances is a configuration change, not a rewrite.
- **Rejecting a whole upload for one bad row will annoy a client with a 100k-row file.** → Bounded,
  specific per-row error reporting so the fix is mechanical. If this proves wrong in use, a
  `partial=true` mode is an additive change to `batch-intake`.
- **The admission gate reads queue depth per request.** → Cache the reading for a short interval;
  measure before optimising further.
- **`prisma@latest` is an 8.0.0 RC.** → Version pinned and the lockfile committed; a major bump must
  be a deliberate change.
- **Integration tests need a running Docker daemon.** → Unit tests stay Docker-free; the
  Testcontainers suites are a separate script so a developer without Docker up still gets a green
  unit run and a clear message rather than a confusing failure.

## Migration Plan

Greenfield: no data to migrate and no consumers to break. Deployment order is `prisma migrate deploy`
(a one-shot job, not an app start step, so two replicas cannot race), then the API and worker images.
Rollback is redeploying the previous images; the schema in this change is additive-only, so a rolled-
back API runs against the new schema without error.

## Open Questions

- Default values for maximum upload size, maximum record count, attempt limit and queue-depth
  threshold. These are configuration with sensible starting points, not design; they get tuned once
  there is a measurement to tune against.
- Whether CSV dialect detection (delimiter, quoting, encoding) needs to go beyond RFC 4180 plus
  UTF-8. Deferred until a real file fails.
- Whether dead-lettered jobs get a requeue endpoint in this change or the next one. The dashboard's
  retry button needs it, and the dashboard is a later change, so it can wait without affecting
  anything specified here.
