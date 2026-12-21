# Conveyor

Batch import and result-delivery service. A client uploads a CSV or JSON file; the API splits it
into one job per record, each job is enriched through an external provider and stored in Postgres,
and the results are delivered to subscriber webhooks with retries. A Next.js dashboard shows queue
state, batch progress and failed jobs, and can retry an individual job.

The interesting problems here are fan-out, partial failure, at-least-once execution, idempotency,
poison messages, backpressure and graceful shutdown. Those are the parts to get right; everything
else is plumbing around them.

## Layout

One git repo, one pnpm workspace. `pnpm -F <name> <script>` runs a script in one part.

| Path                 | Name                  | Role                                                     |
| -------------------- | --------------------- | -------------------------------------------------------- |
| `apps/api`           | `@conveyor/api`       | NestJS 12 HTTP surface: uploads, batch/job state, health |
| `apps/worker`        | `@conveyor/worker`    | BullMQ workers: enrichment, then webhook delivery        |
| `apps/dashboard`     | `@conveyor/dashboard` | Next.js 16 dashboard                                     |
| `packages/contracts` | `@conveyor/contracts` | zod schemas shared by API, worker and dashboard          |
| `packages/db`        | `@conveyor/db`        | Prisma schema, migrations, generated client              |
| `infra/`             | —                     | docker compose, Dockerfile, k8s manifests                |

The API and worker are separate processes from one image with different start commands: they scale
on different signals and shut down with different semantics.

## Stack

TypeScript, Node 24 (`.nvmrc`, `engines`), NestJS 12 (CommonJS + Jest, not the CLI's ESM/Vitest
default), Prisma 7 on Postgres 17, BullMQ on Redis 7 via `@nestjs/bullmq`, Next.js 16 + React 19 +
Tailwind 4. Later changes add pino, prom-client, OpenTelemetry/Jaeger, a Redpanda event topic and
k8s manifests run on kind.

## Commands

| Command                 | Does                                             |
| ----------------------- | ------------------------------------------------ |
| `pnpm dev`              | every part in watch mode (turbo)                 |
| `pnpm build`            | build all parts                                  |
| `pnpm test`             | unit tests everywhere, no Docker needed          |
| `pnpm test:integration` | Testcontainers suites; needs a Docker daemon     |
| `pnpm test:e2e`         | the API over HTTP; needs a Docker daemon         |
| `pnpm typecheck`        | `tsc --noEmit` per part                          |
| `pnpm lint`             | oxlint on the Nest apps, eslint on the dashboard |
| `pnpm format`           | prettier over the repo                           |

## Conventions

- **Spec-driven.** Every behaviour change starts as an OpenSpec change under `openspec/changes/`;
  `openspec/specs/` is what is already built. One change per stage, archived before the next starts.
- **Validation is zod**, declared once in `@conveyor/contracts` and applied with Nest 12's
  `StandardSchemaValidationPipe`. This overrides the class-validator instruction in
  `.claude/rules/nestjs.md`.
- **No Storybook in this project**, so disregard the Storybook instruction in `.claude/rules/react.md`.
- **`@conveyor/contracts`' main entry point is browser-safe.** The dashboard is a consumer, so
  anything reaching for a Node built-in lives behind a subpath (`@conveyor/contracts/hash`) rather
  than in `index.ts`. The package emits CommonJS, so a re-export is a `require` no bundler can drop.
- **Guarantees live in the schema.** Unique constraints and deterministic job ids are what make
  replays safe; never rely on application-level timing for correctness.
- **Nothing is done without tests.** Unit tests are Docker-free; integration tests use Testcontainers
  and run as a separate script.
- Both framework versions are newer than most training data: `apps/*/AGENTS.md` say where their real
  docs are, and Next 16's docs ship in `node_modules/next/dist/docs/`. Read them before writing code
  against either.

<!-- my-kit:start -->

@.claude/rules/brainstorming.md
@.claude/rules/model-advice.md
@.claude/rules/nestjs.md
@.claude/rules/nextjs.md
@.claude/rules/no-attribution.md
@.claude/rules/partial-failure.md
@.claude/rules/postgres.md
@.claude/rules/react.md
@.claude/rules/spec-gate.md
@.claude/rules/testing.md
@.claude/rules/trust-boundaries.md
@.claude/rules/typescript.md
@.claude/rules/workflow.md
<!-- my-kit:end -->
