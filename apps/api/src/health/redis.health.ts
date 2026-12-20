import { Injectable } from '@nestjs/common';
import { HealthIndicatorService } from '@nestjs/terminus';
import type { HealthIndicatorResult } from '@nestjs/terminus';
import { InjectQueue } from '@nestjs/bullmq';
import { ENRICHMENT_QUEUE } from '@conveyor/contracts';
import type { Queue } from 'bullmq';

/**
 * How long the queue may take to answer before Redis counts as unreachable.
 *
 * Short, because an orchestrator polls readiness every few seconds. A Redis
 * that needs longer than this to count a sorted set is not one this service
 * can usefully enqueue against anyway.
 */
const PROBE_TIMEOUT_MS = 1_000;

/**
 * Is the queue's Redis reachable?
 *
 * Terminus has no Redis indicator of its own, and its `MicroserviceHealthIndicator`
 * would open a *second* connection through a transport - proving that some
 * Redis is reachable rather than that the one holding this queue is.
 *
 * So this asks the queue itself, through the same `getWaitingCount()` the
 * admission gate calls on every upload. That choice is deliberate: a readiness
 * probe is worth having only insofar as it exercises what a real request
 * needs, and a `PING` on a raw client can succeed while the queue is unusable
 * for other reasons. It also keeps this off BullMQ's Redis-specific escape
 * hatch, which moved in version 6 precisely because a queue need not be
 * Redis-backed at all.
 */
@Injectable()
export class RedisHealthIndicator {
  constructor(
    private readonly health: HealthIndicatorService,
    @InjectQueue(ENRICHMENT_QUEUE) private readonly queue: Queue,
  ) {}

  async pingCheck(key: string): Promise<HealthIndicatorResult> {
    const check = this.health.check(key);

    try {
      const waiting = await this.within(
        this.queue.getWaitingCount(),
        PROBE_TIMEOUT_MS,
      );

      // The depth is reported as well as the status. It costs nothing - the
      // call had to be made anyway - and it is the number that explains a 429
      // from the admission gate to whoever is looking at why.
      return check.up({ waiting });
    } catch (error) {
      return check.down({
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * The probe, with a deadline of its own.
   *
   * The deadline is not belt-and-braces, it is the whole reason this reports
   * anything. BullMQ forces `maxRetriesPerRequest: null` onto its connection
   * (`redis-connection.js`, in the `blocking` branch), and under that setting
   * ioredis does not fail a command issued while the connection is down - it
   * parks it in the offline queue to await a reconnect that may never come. An
   * unbounded probe would therefore hang instead of answering "down", and a
   * readiness probe that never answers is worse than one that says no: the
   * orchestrator sees only a timeout, with no reason recorded anywhere.
   */
  private async within<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: NodeJS.Timeout | undefined;

    try {
      return await Promise.race([
        work,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              new Error(`Redis did not answer within ${String(timeoutMs)}ms`),
            );
          }, timeoutMs);
        }),
      ]);
    } finally {
      // Cleared whichever side won: a surviving timer holds the event loop
      // open and delays the shutdown this service works hard to make clean.
      clearTimeout(timer);
    }
  }
}
