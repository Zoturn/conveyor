import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { request } from 'undici';
import type { Dispatcher } from 'undici';
import { enrichmentDataSchema } from '@conveyor/contracts';
import type { EnrichmentData, Env, UploadedRecord } from '@conveyor/contracts';
import { EnrichmentProvider } from './enrichment-provider';
import { EnrichmentFailure } from './record-work';

/**
 * Error codes that mean "the call never reached the provider".
 *
 * All retriable: nothing about the record caused them, so the same record sent
 * again may well succeed. `UND_ERR_*` are undici's own; the rest are the
 * socket-level ones Node raises.
 */
const CONNECTION_FAILURES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_ABORTED',
]);

/** Undici's error names for a call that ran out of time. */
const TIMEOUT_NAMES = new Set([
  'HeadersTimeoutError',
  'BodyTimeoutError',
  'ConnectTimeoutError',
  'AbortError',
  'TimeoutError',
]);

/**
 * The real provider, over HTTP.
 *
 * `undici` rather than global `fetch`, even though `fetch` is built on undici:
 * this needs `headersTimeout` and `bodyTimeout` as separate dials, and a
 * connection pool that is reused across a worker's concurrent jobs rather than
 * a new connection per call.
 */
@Injectable()
export class HttpEnrichmentProvider extends EnrichmentProvider {
  private readonly log = new Logger(HttpEnrichmentProvider.name);
  private readonly url: string;
  private readonly timeoutMs: number;

  constructor(config: ConfigService<Env, true>) {
    super();

    const url = config.get('ENRICHMENT_API_URL', { infer: true });
    if (url === undefined) {
      // Never reached through the module, which only binds this class when the
      // URL is set - but a constructor that would otherwise build a client
      // pointed at `undefined` should say so rather than fail on the first
      // call, when the message arrives attached to one unlucky record.
      throw new Error(
        'ENRICHMENT_API_URL is required to call the enrichment provider',
      );
    }

    this.url = url;
    this.timeoutMs = config.get('ENRICHMENT_TIMEOUT_MS', { infer: true });
  }

  async enrich(record: UploadedRecord): Promise<EnrichmentData> {
    let response;

    try {
      response = await request(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(record),

        // Two timeouts, because there are two ways to be slow. `headersTimeout`
        // covers a provider that accepts the connection and then says nothing;
        // `bodyTimeout` covers one that starts answering and stalls mid-body.
        // A single overall deadline would be the friendlier API, and undici
        // does not offer one - with only `headersTimeout` set, a response that
        // trickles for ever is never a timeout at all.
        headersTimeout: this.timeoutMs,
        bodyTimeout: this.timeoutMs,
      });
    } catch (error) {
      throw this.transportFailure(error);
    }

    const { statusCode, body } = response;

    if (statusCode >= 200 && statusCode < 300) {
      return await this.readResult(body, statusCode);
    }

    // The body has to go somewhere even when it is not wanted. undici hands
    // back a stream whether or not the status was useful, and an unread one
    // keeps its connection checked out of the pool - so a provider having a bad
    // day would retire the pool one connection per failure until the worker
    // stopped being able to call it at all. `dump` reads and discards.
    await body.dump();

    throw this.statusFailure(statusCode);
  }

  /**
   * Read and validate a successful response.
   *
   * A 2xx carrying something that is not a JSON object is *not* retriable. The
   * provider answered, promptly and successfully, with the wrong thing; asking
   * again gets the same wrong thing, five times, for money. That is a different
   * situation from a 5xx, which is the provider telling you it is having
   * trouble.
   */
  private async readResult(
    body: Pick<Dispatcher.ResponseData['body'], 'json'>,
    statusCode: number,
  ): Promise<EnrichmentData> {
    let payload: unknown;

    try {
      payload = await body.json();
    } catch (error) {
      // A body that fails to arrive is a transport problem, not a content one -
      // a connection reset mid-body looks like unparseable JSON from here.
      if (this.isTransportError(error)) {
        throw this.transportFailure(error);
      }

      throw new EnrichmentFailure(
        `Provider returned ${String(statusCode)} with a body that is not JSON`,
        false,
        { cause: error },
      );
    }

    const parsed = enrichmentDataSchema.safeParse(payload);
    if (!parsed.success) {
      throw new EnrichmentFailure(
        `Provider returned ${String(statusCode)} with a body that is not a JSON object`,
        false,
      );
    }

    return parsed.data;
  }

  /** Map a status the provider chose onto a verdict about retrying. */
  private statusFailure(statusCode: number): EnrichmentFailure {
    // 429 before the general 4xx test: it is the one client error that is about
    // timing rather than about the request, and the provider is explicitly
    // asking to be called again.
    if (statusCode === 429) {
      return new EnrichmentFailure(
        'Provider rate limited this request (429)',
        true,
      );
    }

    if (statusCode >= 500) {
      return new EnrichmentFailure(
        `Provider failed with ${String(statusCode)}`,
        true,
      );
    }

    if (statusCode >= 400) {
      return new EnrichmentFailure(
        `Provider rejected this record with ${String(statusCode)}`,
        false,
      );
    }

    // 1xx and 3xx, which undici does not follow by default. Not retriable:
    // a provider answering a POST with a redirect is a configuration problem,
    // and the same call will be redirected again.
    return new EnrichmentFailure(
      `Provider answered with an unexpected ${String(statusCode)}`,
      false,
    );
  }

  /** Everything that went wrong before a status code existed. */
  private transportFailure(error: unknown): EnrichmentFailure {
    const name = error instanceof Error ? error.name : 'unknown';
    const code = this.errorCode(error);

    if (TIMEOUT_NAMES.has(name)) {
      return new EnrichmentFailure(
        `Provider did not respond within ${String(this.timeoutMs)}ms`,
        true,
        { cause: error },
      );
    }

    if (code !== undefined && CONNECTION_FAILURES.has(code)) {
      return new EnrichmentFailure(
        `Could not reach the provider (${code})`,
        true,
        { cause: error },
      );
    }

    // Something unrecognised. Retriable, for the same reason the processor
    // treats an unclassified error that way: most of what goes unexpectedly
    // wrong at this layer is infrastructure, and the cost of guessing wrong
    // here is a few wasted attempts rather than a record failed for good by a
    // blip. Logged, because an unrecognised transport error is a gap in the
    // two lists above.
    this.log.warn(
      `Unrecognised transport failure from the provider (${name}${code === undefined ? '' : `/${code}`})`,
    );

    return new EnrichmentFailure(
      `Could not reach the provider: ${error instanceof Error ? error.message : String(error)}`,
      true,
      { cause: error },
    );
  }

  private isTransportError(error: unknown): boolean {
    const code = this.errorCode(error);

    return (
      (error instanceof Error && TIMEOUT_NAMES.has(error.name)) ||
      (code !== undefined && CONNECTION_FAILURES.has(code))
    );
  }

  /** undici puts its code on the error, and nests it on a cause for some. */
  private errorCode(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null) {
      return undefined;
    }

    const own = (error as { code?: unknown }).code;
    if (typeof own === 'string') {
      return own;
    }

    const cause = (error as { cause?: unknown }).cause;

    return this.errorCode(cause);
  }
}
