import { HttpException, HttpStatus } from '@nestjs/common';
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
