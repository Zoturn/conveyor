import { Controller, Get } from '@nestjs/common';
import {
  HealthCheck,
  HealthCheckService,
  PrismaHealthIndicator,
} from '@nestjs/terminus';
import type { HealthCheckResult } from '@nestjs/terminus';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { PrismaService } from '../prisma/prisma.service';
import { RedisHealthIndicator } from './redis.health';
import { ShutdownState } from './shutdown-state.service';

/**
 * The two questions an orchestrator asks, which are not the same question.
 *
 * **Liveness** is "should this process be restarted". **Readiness** is "should
 * this process be sent traffic". Conflating them is the classic mistake, and
 * it is a damaging one in both directions: a liveness probe that fails because
 * Postgres is down restarts every replica of a healthy service, turning a
 * database blip into an outage, and a readiness probe that ignores the
 * database keeps routing traffic to a process that cannot serve it.
 *
 * So `/health` checks nothing but "this event loop still turns", and
 * `/health/ready` checks the things a request actually needs.
 */
@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly postgres: PrismaHealthIndicator,
    private readonly redis: RedisHealthIndicator,
    private readonly prisma: PrismaService,
    private readonly shutdown: ShutdownState,
  ) {}

  /**
   * Liveness: deliberately checks nothing.
   *
   * Answering at all is the signal. Anything this probe checked, it could fail
   * on - and the response to a failed liveness probe is a restart, which fixes
   * a wedged process and makes every other kind of problem worse.
   */
  @Get()
  @ApiOperation({
    summary: 'Whether this process should be restarted',
    description:
      'Checks nothing beyond its own ability to answer. Dependency failures' +
      ' belong in readiness: restarting a process does not repair a database.',
  })
  @ApiResponse({ status: 200, description: 'The process is alive.' })
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  /**
   * Readiness: draining, Postgres, Redis.
   *
   * The draining flag is checked as a health indicator rather than before the
   * others so that a draining instance still reports *why* in the same body
   * shape - an orchestrator only reads the status code, but the human reading
   * the logs during a bad deploy needs to tell "shutting down" from "Postgres
   * is gone", and those two call for opposite responses.
   */
  @Get('ready')
  @HealthCheck()
  @ApiOperation({
    summary: 'Whether this instance should be sent traffic',
    description:
      'Fails while the process is draining, and while Postgres or Redis is' +
      ' unreachable. Returns 503 with a body naming which check failed.',
  })
  @ApiResponse({ status: 200, description: 'Ready for traffic.' })
  @ApiResponse({
    status: 503,
    description: 'Not ready; the body names the failing check.',
  })
  async ready(): Promise<HealthCheckResult> {
    return await this.health.check([
      () => this.draining(),
      // `withTimeout` rather than the deprecated `timeout` option. A query
      // with no deadline would make this probe hang on a database that has
      // accepted the connection and stopped answering, which is a state a
      // readiness probe exists to report, not to join.
      () => this.postgres.pingCheck('postgres', this.prisma).withTimeout(1_000),
      () => this.redis.pingCheck('redis'),
    ]);
  }

  /** The shutdown flag, in the shape terminus aggregates. */
  private draining(): Record<string, { status: 'up' | 'down' }> {
    return {
      shutdown: { status: this.shutdown.draining ? 'down' : 'up' },
    };
  }
}
