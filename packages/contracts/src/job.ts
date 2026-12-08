import { z } from 'zod';
import { uploadedRecordSchema } from './record';

/**
 * What one unit of work carries, and how it is named.
 *
 * The naming is the interesting half. BullMQ will not add a job whose id
 * already exists, so a job id derived from the work itself - rather than
 * generated per enqueue - turns "enqueue this batch's jobs" into an operation
 * that can be run twice with no second effect. That is what makes fan-out
 * recoverable: a process that died halfway through enqueueing can simply be
 * asked to do the whole batch again, and only the missing jobs appear.
 */

/**
 * The separator, and why the id is unambiguous.
 *
 * `<batchId>:<position>` is injective only because a UUID cannot contain a
 * colon. Concatenating without one would not be: batch `…a1` at position `10`
 * and batch `…a11` at position `0` would both read `…a110`, and two different
 * records would share a job. The test suite pins this.
 */
const JOB_ID_SEPARATOR = ':';

/** A record's zero-based line in the file it was uploaded in. */
export const recordPositionSchema = z
  .number()
  .int('must be a whole number')
  .nonnegative('must not be negative');

export const enrichmentJobSchema = z.object({
  batchId: z.uuid(),

  /**
   * The record's own id, so the worker can write its result without first
   * looking up which row position 417 of this batch refers to.
   */
  batchRecordId: z.uuid(),

  position: recordPositionSchema,

  /**
   * The validated record, carried rather than re-read.
   *
   * The job is then self-contained: the worker calls the provider without a
   * database round trip first. The database stays the source of truth for
   * *status*, which is the part that changes - this payload never does, because
   * a record's content is fixed once its batch is accepted.
   */
  record: uploadedRecordSchema,
});

export type EnrichmentJob = z.infer<typeof enrichmentJobSchema>;

/**
 * The job's id, derived from the work rather than generated.
 *
 * Two properties matter and both are tested: the same record always produces
 * the same id, so a replayed fan-out is a no-op; and two different records
 * never produce the same id, so no record can be silently dropped by colliding
 * with another.
 */
export function enrichmentJobId(batchId: string, position: number): string {
  return `${batchId}${JOB_ID_SEPARATOR}${String(position)}`;
}
