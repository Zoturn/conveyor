import { z } from 'zod';

/**
 * Every environment variable this service reads, declared once.
 *
 * Two rules shape what follows:
 *
 * 1. Anything that decides *where data goes* has no default. A default
 *    `DATABASE_URL` turns a misconfigured deployment into one that quietly
 *    writes somewhere else, which is worse than refusing to start.
 * 2. Anything that only *tunes* behaviour has a default, so a developer needs
 *    two variables in `.env` rather than fifteen. The defaults are the starting
 *    points recorded in the change's design notes, not tuned values.
 */

/**
 * An environment variable arrives as a string, so every numeric one is coerced.
 * `positive` rather than `nonnegative`: a zero timeout, a zero attempt limit or
 * a zero queue depth each disable the thing they are meant to bound, and doing
 * that by accident should not be possible.
 */
type PositiveIntWithDefault = z.ZodDefault<z.ZodCoercedNumber<unknown>>;

const positiveInt = (fallback: number): PositiveIntWithDefault =>
  z.coerce.number().int().positive().default(fallback);

/**
 * Two names for one rule. Both read better than `positiveInt` at the call site,
 * and the distinction is what the value means, not how it is validated.
 */
const durationMs = positiveInt;
const count = positiveInt;

export const envSchema = z.object({
  NODE_ENV: z
    .enum(['development', 'test', 'production'])
    .default('development'),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace'])
    .default('info'),

  // --- Stores: required, no defaults ------------------------------------------
  // Validated by scheme rather than as a generic URL: a `mysql://` string is a
  // perfectly valid URL and a completely useless DATABASE_URL.
  DATABASE_URL: z
    .string()
    .regex(
      /^postgres(ql)?:\/\/.+/,
      'must be a postgres:// or postgresql:// URL',
    ),
  REDIS_URL: z
    .string()
    .regex(/^rediss?:\/\/.+/, 'must be a redis:// or rediss:// URL'),

  // --- HTTP -------------------------------------------------------------------
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),

  // How long a process may take to drain in-flight work after SIGTERM. Must stay
  // below the orchestrator's own grace period or the pod is killed mid-drain.
  SHUTDOWN_GRACE_MS: durationMs(30_000),

  // --- Enrichment provider ----------------------------------------------------
  // Optional while the deterministic fake stands in for the real provider; the
  // change that introduces the HTTP implementation makes it required.
  ENRICHMENT_API_URL: z
    .string()
    .regex(/^https?:\/\/.+/, 'must be an http:// or https:// URL')
    .optional(),
  ENRICHMENT_TIMEOUT_MS: durationMs(5_000),

  // --- Queue ------------------------------------------------------------------
  QUEUE_MAX_ATTEMPTS: count(5),
  QUEUE_BACKOFF_BASE_MS: durationMs(1_000),
  // The admission gate: uploads are refused while the enrichment queue holds more
  // than this many waiting jobs.
  QUEUE_DEPTH_LIMIT: count(10_000),
  WORKER_CONCURRENCY: count(5),

  // --- Upload limits ----------------------------------------------------------
  UPLOAD_MAX_BYTES: count(10 * 1024 * 1024),
  UPLOAD_MAX_RECORDS: count(50_000),
  // An upload is rejected whole, so the error list is capped to keep a response
  // to a 100k-row file readable.
  UPLOAD_MAX_ROW_ERRORS: count(100),
});

export type Env = z.infer<typeof envSchema>;

/**
 * Validate a raw environment, or throw with every problem listed at once.
 *
 * Reporting all of them matters: a developer with three unset variables should
 * learn that in one run, not three.
 */
export function parseEnv(raw: Record<string, unknown>): Env {
  const result = envSchema.safeParse(raw);
  if (result.success) {
    return result.data;
  }

  const problems = result.error.issues
    .map((issue) => {
      const key = issue.path.join('.') || '(root)';
      return `  ${key}: ${issue.message}`;
    })
    .sort()
    .join('\n');

  throw new Error(
    `Invalid environment configuration:\n${problems}\n\n` +
      'See .env.example for every variable this service reads.',
  );
}
