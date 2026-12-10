import { Injectable, Logger } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import { ENRICHMENT_QUEUE } from '@conveyor/contracts';
import type { Env } from '@conveyor/contracts';

/**
 * How long a refused client is told to wait.
 *
 * A hint, not a promise, and deliberately a constant rather than another
 * environment variable: it does not vary by deployment, and a number that has
 * to be tuned per environment would imply this gate is more precise than it
 * is. Thirty seconds is long enough that a client backing off does not
 * immediately re-add to the pressure, and short enough that a queue which
 * drains quickly is not left idle.
 */
const RETRY_AFTER_SECONDS = 30;

/**
 * Refuse work the service cannot hold.
 *
 * The alternative is to accept everything and let Redis grow, which turns a
 * clear rejection at the boundary into an out-of-memory event in the middle of
 * the night. A `429` costs the client a retry; running Redis out of memory
 * costs every in-flight job in the system.
 *
 * It is crude on purpose, and the design says so: one global reading of one
 * queue's waiting depth, taken per request. It does not account for the size of
 * the upload being offered, so a 50,000-record file is admitted on the same
 * reading as a 1-record file. The depth is also read fresh every time rather
 * than cached - the design notes caching as the obvious optimisation and says
 * to measure first, and an uncached `LLEN` against Redis is not where this
 * service's time goes today.
 */
@Injectable()
export class AdmissionGate {
  private readonly log = new Logger(AdmissionGate.name);

  constructor(
    @InjectQueue(ENRICHMENT_QUEUE) private readonly queue: Queue,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /**
   * How many seconds to tell the client to wait, or `undefined` to admit it.
   *
   * Returns the hint rather than throwing, and takes no response object: the
   * decision belongs here and the HTTP of it belongs in the controller.
   */
  async retryAfterIfFull(): Promise<number | undefined> {
    const limit = this.config.get('QUEUE_DEPTH_LIMIT', { infer: true });
    const waiting = await this.queue.getWaitingCount();

    if (waiting <= limit) {
      return undefined;
    }

    this.log.warn(
      `Refusing upload: ${String(waiting)} jobs waiting, limit ${String(limit)}`,
    );

    return RETRY_AFTER_SECONDS;
  }
}
