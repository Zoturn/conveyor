# Conveyor — scope and stack decisions

Date: 2026-11-30

The record of the decisions taken before any code existed. Implementation design for the first
change lives in `openspec/changes/bootstrap-batch-pipeline/design.md`; this document covers what
the service is and which tools it is built from.

## The service

A batch import and result-delivery service. The API accepts a CSV or JSON upload, splits it into
one job per record, enriches each record through an external provider, stores the result in
Postgres, and delivers it to subscriber webhooks with retries. A dashboard shows queue state,
batch progress and failed jobs, and can retry an individual job.

The domain was chosen because it forces the problems worth solving: fan-out, partial failure,
retries, idempotency, poison messages, backpressure and graceful shutdown. A simpler queue-backed
feature — sending an email in the background, say — never raises any of them.

## Stage order

1. **This change.** API, Postgres via Prisma, BullMQ on Redis, one worker, fan-out of a batch into
   jobs, idempotency, graceful shutdown, docker compose.
2. **Delivery.** Webhook delivery with exponential backoff, bounded attempts and a dead-letter
   queue; Redis cache for enrichment plus a rate limiter on the external provider; the dashboard.
3. **Operability.** pino with correlation ids, prom-client on `/metrics`, OpenTelemetry into Jaeger,
   a Kafka-API topic for batch lifecycle events with its own consumer, Kubernetes manifests on kind.

Each stage is a separate OpenSpec change, archived before the next begins.

## Decisions

| Area             | Choice                                 | Reason                                                                                               |
| ---------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Repo layout      | One repo, pnpm workspace + Turborepo   | API and worker share zod schemas and the Prisma client while deploying as two independent images.    |
| API              | NestJS 12, REST + OpenAPI              | Matches existing experience; REST because the queue mechanics are the subject, not the transport.    |
| Validation       | zod via `StandardSchemaValidationPipe` | One schema per shape, shared across HTTP, job payloads and webhook bodies, with inferred types.      |
| Data             | Postgres 17, Prisma 7                  | The service's guarantees are declared constraints; generated migrations keep them reviewable.        |
| Queue            | BullMQ on Redis 7 via `@nestjs/bullmq` | Per-job ids, attempts, backoff and a failed set usable as a dead-letter queue.                       |
| Event log        | Redpanda (Kafka API) in stage 3        | Kafka-compatible, single container, no ZooKeeper; application code stays plain `kafkajs`.            |
| Dashboard        | Next.js 16, TanStack Query, Tailwind 4 | Server components by default; the dashboard reads the same contracts the API publishes.              |
| Local Kubernetes | kind, in stage 3                       | Throwaway cluster in Docker; manifests that are applied, not just linted.                            |
| Module system    | CommonJS + Jest                        | Against the CLI's new ESM/Vitest default: Testcontainers, ts-jest and Prisma are best-trodden there. |
| CI               | None for now                           | Recorded in the README's "deliberately not done"; the local gate is the pre-commit review chain.     |

### Both a task queue and an event log, deliberately

BullMQ and Kafka are not redundant here. A task queue gives per-item retry, per-item
acknowledgement and a dead-letter path — what processing a record needs. A partitioned log gives
ordered replay and independent consumers — what publishing batch lifecycle events needs. Having
both in one codebase makes the comparison concrete instead of theoretical, and shows where each
one breaks.

### Rejected

- **First-party `@nestjs/idempotency`, `@nestjs/webhooks`, `@nestjs/outbox`, `@nestjs/resilience`.**
  All exist and were checked; all are `0.0.x`, and each would hide a mechanism that is the point of
  this service. Idempotency is implemented explicitly in three layers instead.
- **Two separate repositories** (the pattern used by the sibling project). Rejected because the
  contracts are shared here; duplicating them is the failure this layout prevents.
- **Kafka for the fan-out itself.** Wrong tool: no per-item retry or dead-letter semantics.
- **Partial batch acceptance.** An upload with one invalid row is rejected whole, because a
  partially accepted batch makes the client's reconciliation ambiguous. Revisitable additively.

## Out of scope

Multi-tenancy, authentication, per-client quotas, a real external provider integration (the port
has a deterministic fake), and autoscaling policy.
