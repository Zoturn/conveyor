# Conveyor

A batch import and result-delivery service. A client uploads a CSV or JSON file; it is split into
one job per record, each record is enriched through an external provider and stored in Postgres,
and the result is delivered to subscriber webhooks with retries. A dashboard shows queue state,
batch progress and failed jobs, and can retry an individual job.

The service is built around the failure modes rather than the happy path: fan-out, partial failure,
at-least-once execution, idempotent replay, poison messages, backpressure and graceful shutdown.

## Status

In development. The first change — batch intake, fan-out, enrichment and status reporting — is
specified under `openspec/changes/bootstrap-batch-pipeline/` and is being implemented. This README
grows into the full flow diagram, decision log and "deliberately not done" section as that change
lands.

## Layout

| Path                 | Role                                                             |
| -------------------- | ---------------------------------------------------------------- |
| `apps/api`           | NestJS HTTP surface: uploads, batch and job state, health probes |
| `apps/worker`        | BullMQ workers: record enrichment, then webhook delivery         |
| `apps/dashboard`     | Next.js dashboard                                                |
| `packages/contracts` | zod schemas shared by the API, the worker and the dashboard      |
| `packages/db`        | Prisma schema, migrations and the generated client               |
| `infra/`             | docker compose, container build, Kubernetes manifests            |
| `openspec/`          | specifications: `specs/` is built, `changes/` is in flight       |

## Requirements

Node 24 (see `.nvmrc`), pnpm 11, Docker.

## Getting started

```bash
pnpm install
pnpm build
pnpm test
```

Running the full pipeline locally requires the compose stack from `infra/`, which arrives with the
first change.
