import { HttpException, HttpStatus } from '@nestjs/common';
import { recordStatusSchema } from '@conveyor/contracts';
import type {
  ErrorCode,
  ErrorResponse,
  InvalidRowsResponse,
  RowError,
} from '@conveyor/contracts';

/**
 * A refusal whose body is the shape `@conveyor/contracts` declares.
 *
 * Nest's own `BadRequestException` would answer `{statusCode, message, error}`,
 * which is not the `{code, message}` the contract describes and the dashboard
 * parses. Passing an object to `HttpException` sends it verbatim, so the
 * contract decides the body and this class only carries it.
 *
 * The machine-readable `code` is the point: a client has to be able to branch on
 * "the key was reused" without matching on English prose that a later change
 * will reword.
 */
export class IntakeException extends HttpException {
  constructor(status: HttpStatus, body: ErrorResponse | InvalidRowsResponse) {
    super(body, status);
  }
}

const refuse = (
  status: HttpStatus,
  code: ErrorCode,
  message: string,
): IntakeException => new IntakeException(status, { code, message });

export const idempotencyKeyRequired = (header: string): IntakeException =>
  refuse(
    HttpStatus.BAD_REQUEST,
    'idempotency_key_required',
    `The ${header} header is required. It is how a retry of this upload is ` +
      'recognised as the same submission rather than a second one.',
  );

export const idempotencyKeyConflict = (header: string): IntakeException =>
  refuse(
    HttpStatus.CONFLICT,
    'idempotency_key_conflict',
    `This ${header} was already used for an upload with different content. ` +
      'Use a new key for a new file, or resend the original bytes to get the ' +
      'original batch back.',
  );

export const invalidUpload = (problem: string): IntakeException =>
  refuse(
    HttpStatus.BAD_REQUEST,
    'invalid_upload',
    `Expected one file in a multipart request: ${problem}.`,
  );

export const unsupportedMediaType = (described: string): IntakeException =>
  refuse(
    HttpStatus.UNSUPPORTED_MEDIA_TYPE,
    'unsupported_media_type',
    `Only CSV and JSON uploads are accepted, and this one is ${described}.`,
  );

const payloadTooLarge = (message: string): IntakeException =>
  refuse(HttpStatus.PAYLOAD_TOO_LARGE, 'payload_too_large', message);

export const tooManyBytes = (limit: number): IntakeException =>
  payloadTooLarge(`The upload exceeds the ${String(limit)} byte limit.`);

export const tooManyRecords = (limit: number): IntakeException =>
  payloadTooLarge(
    `The upload holds more than the ${String(limit)} record limit.`,
  );

/**
 * The parenthetical half of a refusal that wraps something thrown lower down.
 *
 * A caught `unknown` is narrowed the same way in every one of these, and the
 * fallback has to exist because a thrown non-Error is legal JavaScript.
 */
export const describeCause = (error: unknown): string =>
  error instanceof Error ? error.message : 'unknown error';

export const queueAtCapacity = (retryAfterSeconds: number): IntakeException =>
  refuse(
    HttpStatus.TOO_MANY_REQUESTS,
    'queue_at_capacity',
    'The enrichment queue is above its depth limit, so this upload was not ' +
      `accepted. Retry after ${String(retryAfterSeconds)} seconds; nothing was ` +
      'stored, so resending the same file with the same key is safe.',
  );

export const emptyUpload = (): IntakeException =>
  refuse(
    HttpStatus.UNPROCESSABLE_ENTITY,
    'empty_upload',
    'The file parsed to zero records, so there is nothing to process.',
  );

/**
 * The one refusal that carries more than a message.
 *
 * `invalidRowCount` is separate from `invalidRows.length` deliberately: the list
 * is capped so a 100,000-row file with 100,000 bad rows cannot produce a
 * response nobody can read, and the count is how a client learns the list was
 * cut short rather than being told it had 100 bad rows when it had 100,000.
 */
export const invalidRows = (
  invalidRowCount: number,
  rows: readonly RowError[],
  positionNote: string,
): IntakeException =>
  new IntakeException(HttpStatus.UNPROCESSABLE_ENTITY, {
    code: 'invalid_rows',
    message:
      `${String(invalidRowCount)} of the uploaded rows did not match the ` +
      `record schema, so the whole upload was rejected. ${positionNote}`,
    invalidRowCount,
    invalidRows: [...rows],
  });

/**
 * Refuse an upload because this instance is shutting down.
 *
 * 503 and not 429: the queue is fine, this process is not. `Retry-After: 0`
 * says the condition is not about load and the client should simply try again
 * - by then the orchestrator will have routed it to an instance that is not
 * draining.
 */
export const serviceDraining = (): IntakeException =>
  refuse(
    HttpStatus.SERVICE_UNAVAILABLE,
    'shutting_down',
    'This instance is shutting down. Retry the request.',
  );

/** No batch with that id, whether it never existed or the id is not even an id. */
export const batchNotFound = (id: string): IntakeException =>
  refuse(
    HttpStatus.NOT_FOUND,
    'batch_not_found',
    `No batch with id ${id}.`,
  );

/**
 * A query this endpoint cannot answer.
 *
 * Pure, and separate from the pipe that calls it, because deciding what a bad
 * query means is the part worth testing: the permitted values have to reach the
 * client, and a message that merely said "invalid" would leave them guessing at
 * a closed set the server already knows.
 *
 * The permitted values are read off the schema rather than written out, so the
 * list in a 400 cannot drift from the list the validator enforces. Writing them
 * twice is how an endpoint ends up rejecting a value its own error message
 * recommended.
 */
export const invalidJobQuery = (
  issues: readonly { readonly message: string; readonly path?: unknown }[],
): IntakeException => {
  const described = issues
    .map((issue) => {
      const field = fieldOf(issue.path);

      return field === undefined ? issue.message : `${field}: ${issue.message}`;
    })
    .join('; ');

  const mentionsStatus = issues.some(
    (issue) => fieldOf(issue.path) === 'status',
  );
  const permitted = mentionsStatus
    ? ` Permitted status values: ${recordStatusSchema.options.join(', ')}.`
    : '';

  return refuse(
    HttpStatus.BAD_REQUEST,
    'invalid_query',
    `This query cannot be answered. ${described}.${permitted}`,
  );
};

/** The first path segment of a validation issue, when it has one. */
const fieldOf = (path: unknown): string | undefined => {
  if (!Array.isArray(path) || path.length === 0) {
    return undefined;
  }

  const [first] = path as unknown[];
  if (typeof first === 'string') {
    return first;
  }

  // Standard Schema allows a path segment to be `{ key }` rather than a bare
  // key, and zod sends the bare form - but reading only the shape zod happens
  // to send would break the day it changed, or the day another validator was
  // put behind the same pipe.
  if (typeof first === 'object' && first !== null && 'key' in first) {
    const { key } = first as { key: unknown };

    return typeof key === 'string' ? key : undefined;
  }

  return undefined;
};
