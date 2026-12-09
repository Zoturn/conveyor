import { Transform } from 'node:stream';
import type { Readable, TransformCallback } from 'node:stream';
import type { IncomingHttpHeaders } from 'node:http';
import busboy from 'busboy';
import { createBatchPayloadHasher } from '@conveyor/contracts/hash';
import type { BatchPayloadHasher } from '@conveyor/contracts/hash';
import {
  describeCause,
  invalidUpload,
  tooManyBytes,
  unsupportedMediaType,
} from './intake-errors';

/** Which parser the bytes go to. The only two formats this endpoint accepts. */
export type UploadFormat = 'csv' | 'json';

export interface UploadFile {
  format: UploadFormat;
  /** The bytes, with the hash and the size limit already applied as they pass. */
  content: Readable;
  /** Valid only once `content` has ended. */
  digest: () => string;
  /**
   * The failure that has already happened, if one has.
   *
   * `settled` is a promise, and a promise can only be awaited - which is one
   * tick too late. An oversized upload fails while the caller's `await` on
   * `readUpload` is still resuming, so by the time a consumer builds its
   * parsing pipeline the stream has already errored and will never emit
   * anything again. Asking this first is how the consumer avoids waiting for a
   * stream that is already dead.
   */
  failure: () => Error | undefined;

  /**
   * Give up on the rest of the body and let the connection finish.
   *
   * A consumer that stops reading early - the record limit tripped, the CSV
   * would not tokenize - leaves the remainder of the upload unread. That is
   * not merely untidy: the unread bytes keep the socket open, and busboy stops
   * on backpressure and so never reports the body as closed. Call this instead
   * of waiting for an end that is no longer coming.
   */
  abandon: () => void;

  /**
   * Resolves when the whole multipart body has been read, and rejects if it
   * turned out not to be one file.
   *
   * This exists because of a problem that only a stream has. The promise below
   * resolves as soon as the *first* file part is found - it has to, so parsing
   * can start - but "the request carried two files" is only knowable later,
   * when the second part's header arrives. By then the first file has been
   * accepted, so rejecting is no longer possible: a second `reject` on a
   * settled promise does nothing.
   *
   * Destroying the content stream instead would be a race, because the second
   * header arrives at roughly the moment the first file's data ends - the
   * upload might already be on its way into Postgres. So the caller awaits
   * this before it writes anything. It costs nothing: the records are
   * buffered by then anyway, since an upload is rejected whole and that cannot
   * be decided until the last row has been read.
   */
  settled: Promise<void>;
}

const CSV_TYPES = new Set(['text/csv', 'application/csv', 'text/plain']);
const JSON_TYPES = new Set(['application/json', 'text/json']);

/**
 * Decide the format from what the client said, extension first.
 *
 * The extension leads because browsers and curl disagree about CSV's media
 * type - `text/csv`, `application/csv` and `text/plain` are all in the wild for
 * the same file - while `.csv` is unambiguous. The media type is the fallback
 * for a client that sends no filename at all.
 */
export function detectFormat(
  filename: string | undefined,
  mimeType: string,
): UploadFormat | undefined {
  const lowered = (filename ?? '').toLowerCase();
  if (lowered.endsWith('.csv')) {
    return 'csv';
  }
  if (lowered.endsWith('.json')) {
    return 'json';
  }

  const type = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (CSV_TYPES.has(type)) {
    return 'csv';
  }
  if (JSON_TYPES.has(type)) {
    return 'json';
  }

  return undefined;
}

/**
 * Hash the bytes on their way past, and refuse once there are too many.
 *
 * Both jobs belong in the same place because both are about the raw bytes
 * rather than the records. The hash has to see exactly what the client sent -
 * note 03's reasoning: two files differing only in line endings are not the
 * same upload - and the size limit has to bite before the parser has built
 * anything, which is the whole reason this is a transform and not a check on a
 * buffer that already exists.
 */
class HashingSizeLimit extends Transform {
  private seen = 0;

  constructor(
    private readonly limit: number,
    private readonly hasher: BatchPayloadHasher,
  ) {
    super();
  }

  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    this.seen += chunk.length;
    if (this.seen > this.limit) {
      callback(tooManyBytes(this.limit));
      return;
    }

    this.hasher.update(chunk);
    callback(null, chunk);
  }
}

export interface ReadUploadOptions {
  headers: IncomingHttpHeaders;
  request: Readable;
  maxBytes: number;
}

/**
 * Pull the one file out of a multipart request, as a stream.
 *
 * Busboy rather than multer, which is what `FileInterceptor` uses: multer
 * buffers the whole file into memory or onto disk before a handler sees it,
 * which would undo the streaming parse this endpoint exists to do. Busboy is
 * multer's own engine, used directly.
 *
 * Resolves as soon as the file part is found, so the caller can start parsing
 * while the rest of the request is still arriving.
 */
export function readUpload(options: ReadUploadOptions): Promise<UploadFile> {
  let onSettled: () => void = () => undefined;
  let onUnsettled: (error: Error) => void = () => undefined;
  const settled = new Promise<void>((resolveSettled, rejectSettled) => {
    onSettled = resolveSettled;
    onUnsettled = rejectSettled;
  });
  // Nobody awaits this on the paths that refuse the upload before parsing
  // starts, and an unawaited rejection would take the process down. The caller
  // still sees the rejection, because awaiting an already-rejected promise
  // throws.
  settled.catch(() => undefined);

  return new Promise<UploadFile>((resolve, reject) => {
    const hasher = createBatchPayloadHasher();
    let found = false;
    let failure: Error | undefined;

    const parts = busboy({
      headers: options.headers,
      // A second file is a client bug, and guessing which one was meant is
      // worse than saying so.
      limits: { files: 1, fileSize: options.maxBytes, fields: 20 },
    });

    /**
     * Stop parsing and swallow whatever is still arriving.
     *
     * A refused upload leaves the rest of the client's body in the socket, and
     * an unread socket keeps the connection open - which shows up later as
     * `app.close()` hanging on shutdown rather than as anything to do with
     * this request. Draining is what lets the connection finish.
     */
    const abandon = (): void => {
      options.request.unpipe(parts);
      options.request.resume();
    };

    /**
     * Refuse the upload on both promises.
     *
     * Which one the caller is listening to depends on how far it has got: the
     * outer promise if the file has not been handed over yet, `settled` if it
     * has. Settling the other one is a no-op, so this does not need to know.
     */
    const refuse = (problem: Error): void => {
      abandon();
      reject(problem);
      onUnsettled(problem);
    };

    parts.on('file', (_name, stream, info) => {
      found = true;

      const format = detectFormat(info.filename, info.mimeType);
      if (format === undefined) {
        stream.resume();
        refuse(
          unsupportedMediaType(
            `${info.filename ?? 'unnamed'} (${info.mimeType})`,
          ),
        );
        return;
      }

      const content = stream.pipe(
        new HashingSizeLimit(options.maxBytes, hasher),
      );

      // Subscribed here, at creation, and not left to the consumer.
      //
      // The bytes start flowing as soon as the pipe above exists, and an
      // oversized upload fails on its first chunk - which is before the
      // caller's `await` on this promise has even resumed, let alone attached
      // its own handler. An unhandled 'error' at that moment is not a 413: it
      // is a request that never gets answered at all, and that is exactly what
      // it was. So the verdict goes to `settled`, which the consumer awaits
      // rather than races.
      content.on('error', (error: Error) => {
        failure ??= error;
        onUnsettled(error);
        // Busboy will not move on until this part has been consumed, and it is
        // not being consumed any more. Without draining, the connection stays
        // open and the symptom appears much later as a hanging `app.close()`.
        stream.resume();
        abandon();
      });

      // Busboy's own ceiling. It truncates the stream silently, so without
      // this the parser would see half a file and report a syntax error
      // instead of the real reason.
      stream.on('limit', () => {
        content.destroy(tooManyBytes(options.maxBytes));
      });

      resolve({
        format,
        content,
        digest: () => hasher.digest(),
        failure: () => failure,
        abandon: () => {
          content.destroy();
          stream.resume();
          abandon();
        },
        settled,
      });
    });

    parts.on('filesLimit', () => {
      refuse(invalidUpload('the request carried more than one file'));
    });

    parts.on('close', () => {
      if (found) {
        onSettled();
        return;
      }

      refuse(invalidUpload('the request carried no file part'));
    });

    parts.on('error', (error: unknown) => {
      refuse(
        invalidUpload(
          `the multipart body could not be read (${describeCause(error)})`,
        ),
      );
    });

    options.request.pipe(parts);
  });
}
