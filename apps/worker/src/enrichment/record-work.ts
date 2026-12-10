import type { EnrichmentJob } from '@conveyor/contracts';

/**
 * Why a failure is or is not worth another attempt.
 *
 * The distinction is the whole of retry policy: a provider timeout is worth
 * five attempts, and a record the provider says is malformed is worth none.
 * Retrying the second one burns five paid calls to be told the same thing, and
 * delays the batch reaching a terminal state by the whole backoff schedule.
 *
 * Classification itself - which HTTP status means which - belongs with the
 * provider that produces the statuses, in a later change. This is only the
 * vocabulary both sides share.
 */
export class EnrichmentFailure extends Error {
  constructor(
    message: string,
    readonly retriable: boolean,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'EnrichmentFailure';
  }
}

/**
 * Is this failure one that carries a classification?
 *
 * Checks the shape as well as the identity, and the second half is not
 * belt-and-braces - it is the part that works. `instanceof` compares class
 * objects, and the same source file loaded twice produces two of them: once
 * through a reset module registry in a test, once through two copies of a
 * package resolved under different peers. A classification that silently
 * degrades to "retriable" in those cases is worse than no classification,
 * because the fallback is plausible enough to make a test pass.
 *
 * This is how BullMQ identifies its own `UnrecoverableError`, for the same
 * reason:
 *
 * ```js
 * err instanceof UnrecoverableError || err.name == 'UnrecoverableError'
 * ```
 */
export function isEnrichmentFailure(
  error: unknown,
): error is EnrichmentFailure {
  if (error instanceof EnrichmentFailure) {
    return true;
  }

  return (
    error instanceof Error &&
    error.name === 'EnrichmentFailure' &&
    'retriable' in error &&
    typeof (error as { retriable: unknown }).retriable === 'boolean'
  );
}

/**
 * The per-record work, as a port.
 *
 * The processor around it owns everything about *the queue* - attempt
 * accounting, what a failure means, when a record is finally failed - and this
 * owns everything about *the record*: call the provider, store what it says.
 * Splitting them here is what lets the retry and dead-letter behaviour be
 * tested against a handler the test controls, with no provider and no network
 * anywhere near it.
 *
 * An abstract class rather than an interface because Nest's injection token is
 * a runtime value, and an interface has none.
 */
export abstract class RecordWork {
  abstract run(job: EnrichmentJob): Promise<void>;
}

/**
 * The placeholder implementation, until the provider exists.
 *
 * It does nothing and says so, rather than inventing a result: a fake that
 * wrote plausible-looking enrichment data would make the pipeline look finished
 * while storing fiction. Replaced by the real provider-backed implementation in
 * the enrichment change; what this does let us do is run the queue end to end.
 */
export class UnimplementedRecordWork extends RecordWork {
  async run(): Promise<void> {
    await Promise.resolve();
  }
}
