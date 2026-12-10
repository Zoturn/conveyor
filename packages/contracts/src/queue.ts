/**
 * The queue's names, shared so a producer and a consumer cannot disagree.
 *
 * A queue name is a string that two separate processes have to agree on: the
 * API adds to it and the worker reads from it. A typo would not fail to
 * compile, it would produce a worker patiently watching an empty queue while
 * jobs pile up in another - so the string is declared once, here, like every
 * other contract between the two.
 */

/** The only queue in this change. Enrichment jobs, one per record. */
export const ENRICHMENT_QUEUE = 'enrichment';

/**
 * The job's name within that queue.
 *
 * One queue carries one kind of work here, so this is close to cosmetic - but
 * it is still a string the producer writes and the consumer reads, so it is
 * declared with the others rather than typed twice.
 */
export const ENRICHMENT_JOB_NAME = 'enrich';

/**
 * The key prefix, and why it is not the default.
 *
 * Redis is both the queue and (in a later change) the enrichment cache, which
 * the design calls out as one failure domain. Prefixing the queue's keys from
 * the start means splitting the two onto separate instances later is a
 * configuration change rather than a migration - and in the meantime, a
 * `KEYS conveyor:queue:*` tells an operator which keys belong to the queue.
 */
export const QUEUE_PREFIX = 'conveyor:queue';
