import { z } from 'zod';
import { recordPositionSchema } from './job';
import { batchStateSchema, recordStatusSchema } from './status';

/**
 * What the HTTP surface returns, declared once so the API and the dashboard
 * cannot disagree about it.
 *
 * Timestamps are ISO strings, not `Date`. A response is JSON, and `Date` is
 * not a JSON type - leaving it as `Date` here would mean the schema described
 * something the wire never carries, and the conversion would happen wherever
 * someone happened to remember it. As a string, the boundary is explicit:
 * whatever builds a response turns its database rows into wire values, and
 * this schema is what says so.
 */

const isoTimestamp = z.iso.datetime();

/**
 * The counts this surface reports, named once rather than written out at each of
 * their seven uses - seven chances to forget `.int()` and answer a client with
 * `3.0000000001 pending`.
 *
 * `positiveCount` is for a quantity that cannot legitimately be zero: a batch
 * always holds at least one record, because an empty upload is refused with
 * `empty_upload` rather than accepted as a batch of nothing, and a response
 * that reports invalid rows reports at least one of them.
 */
const positiveCount = z.number().int().positive();
const count = z.number().int().nonnegative();

/**
 * The answer to an accepted upload.
 *
 * Also the answer to a *duplicate* upload, which is why it carries the state:
 * a client retrying a submission gets `200` with this same shape, and the
 * batch it describes may be well underway rather than `pending`.
 */
export const batchAcceptedResponseSchema = z.object({
  id: z.uuid(),
  state: batchStateSchema,
  totalRecords: positiveCount,
  createdAt: isoTimestamp,
});

/**
 * Per-status record counts.
 *
 * Four counts and a total, rather than a list of records: a client showing
 * progress on a 50,000-row batch needs five numbers, and making it page through
 * 50,000 rows to add them up would be an absurd way to render a progress bar.
 * The counts always sum to `totalRecords` - every record is in exactly one of
 * these states - and the status endpoint's test asserts it.
 */
export const batchRecordCountsSchema = z.object({
  pending: count,
  inFlight: count,
  enriched: count,
  failed: count,
});

/**
 * A batch id, as it arrives in a path.
 *
 * Declared here and reused rather than written as `z.uuid()` at each use,
 * because it is also what the read endpoints check *before* querying. The ids
 * are `uuid` columns, so a path segment that is not a UUID does not reach the
 * database as a miss - it reaches it as a type error, and Postgres answers
 * 22P02 rather than "no rows". Checking the format first is what turns that
 * into the 404 the client is owed.
 */
export const batchIdSchema = z.uuid();

export const batchStatusResponseSchema = z.object({
  id: z.uuid(),
  state: batchStateSchema,
  totalRecords: positiveCount,
  counts: batchRecordCountsSchema,
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
});

/**
 * One job in the list.
 *
 * Keyed by position rather than by the record's id: position is the number the
 * client can find in the file they sent, which is the whole point of keeping it
 * stable. `attempts` and the last error are here because the alternative way to
 * learn why a record failed is reading the worker's logs, and a client cannot
 * do that.
 */
export const jobSummarySchema = z.object({
  position: recordPositionSchema,
  status: recordStatusSchema,
  attempts: count,
  lastError: z.string().nullable(),
  /** Whether the last error was classified as worth retrying. */
  lastErrorRetriable: z.boolean().nullable(),
});

/**
 * A page of jobs.
 *
 * Cursor rather than offset. Offset pagination over a table that is being
 * written to shifts rows between requests - a record that completes while a
 * client reads page 2 can push an unseen row from page 2 onto page 3, and the
 * client never sees it. The cursor here is a position, which is immutable for
 * the life of the batch, so a page boundary cannot move.
 */
export const jobPageResponseSchema = z.object({
  items: z.array(jobSummarySchema),
  /** The cursor to pass as `after` for the next page; `null` on the last one. */
  nextCursor: z.string().nullable(),
});

/** The query a client may send when listing jobs. */
export const jobListQuerySchema = z.object({
  /** Absent means every status. */
  status: recordStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  after: z.coerce.number().int().nonnegative().optional(),
});

/**
 * Machine-readable failure reasons.
 *
 * A code as well as a message, because a client should be able to branch on
 * "the key was reused" without matching on English prose that a later change
 * will reword.
 */
export const errorCodeSchema = z.enum([
  'unsupported_media_type',
  'payload_too_large',
  // The request was not one multipart file: no file part, or more than one.
  // Distinct from `unsupported_media_type`, which is a file of the wrong kind,
  // and from `empty_upload`, which is the right kind of file with no rows in
  // it - a client fixes those three differently.
  'invalid_upload',
  'invalid_rows',
  'empty_upload',
  'idempotency_key_required',
  'idempotency_key_conflict',
  'queue_at_capacity',
  // This instance is shutting down, which is not the same answer as
  // `queue_at_capacity` even though both are "try later": capacity is about the
  // system, this is about one process. A client retrying immediately will reach
  // a different instance and succeed, so there is nothing to back off from.
  'shutting_down',
  'batch_not_found',
  'invalid_query',
]);

export const errorResponseSchema = z.object({
  code: errorCodeSchema,
  message: z.string().min(1),
});

/** One rejected row, identified by where the client can find it. */
export const rowErrorSchema = z.object({
  position: recordPositionSchema,
  /** Every reason this row failed, not just the first. */
  issues: z.array(z.string().min(1)).min(1),
});

/**
 * The answer to an upload with invalid rows.
 *
 * `invalidRowCount` is separate from `invalidRows.length` on purpose: the list
 * is capped by `UPLOAD_MAX_ROW_ERRORS` so a 100,000-row file with 100,000 bad
 * rows cannot produce a response nobody can read, and the count is how the
 * client learns the list was cut short rather than being told it had 100 bad
 * rows when it had 100,000.
 */
export const invalidRowsResponseSchema = errorResponseSchema.extend({
  code: z.literal('invalid_rows'),
  invalidRowCount: positiveCount,
  invalidRows: z.array(rowErrorSchema),
});

export type BatchId = z.infer<typeof batchIdSchema>;
export type BatchAcceptedResponse = z.infer<typeof batchAcceptedResponseSchema>;
export type BatchRecordCounts = z.infer<typeof batchRecordCountsSchema>;
export type BatchStatusResponse = z.infer<typeof batchStatusResponseSchema>;
export type JobSummary = z.infer<typeof jobSummarySchema>;
export type JobPageResponse = z.infer<typeof jobPageResponseSchema>;
export type JobListQuery = z.infer<typeof jobListQuerySchema>;
export type ErrorCode = z.infer<typeof errorCodeSchema>;
export type ErrorResponse = z.infer<typeof errorResponseSchema>;
export type RowError = z.infer<typeof rowErrorSchema>;
export type InvalidRowsResponse = z.infer<typeof invalidRowsResponseSchema>;
