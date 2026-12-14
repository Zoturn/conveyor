import { Controller, Get, HttpStatus, Res } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ShutdownState } from './shutdown-state.service';

/**
 * Readiness, in its minimal form.
 *
 * Liveness and readiness answer two different questions, and conflating them
 * is the classic mistake: liveness is "should this process be restarted",
 * readiness is "should this process be sent traffic". A process that is
 * draining is perfectly alive and must not be restarted - it just must not be
 * given anything new.
 *
 * This checks only that one thing. It does not yet check that Postgres and
 * Redis are reachable; that is a later change, which adds the dependency
 * probes on top of this flag rather than replacing it. Deliberately shipped
 * narrow instead of not shipped: without it there is nothing for a terminating
 * pod to fail.
 */
@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(private readonly shutdown: ShutdownState) {}

  @Get('ready')
  @ApiOperation({
    summary: 'Whether this instance should be sent traffic',
    description:
      'Returns 503 once the process has begun shutting down, so an' +
      ' orchestrator stops routing to it while it drains.',
  })
  @ApiResponse({ status: 200, description: 'Ready for traffic.' })
  @ApiResponse({ status: 503, description: 'Draining; do not send traffic.' })
  ready(@Res() response: Response): void {
    // The status code is the entire contract here - an orchestrator reads that
    // and nothing else - so it is set explicitly rather than left to the
    // framework's default for a returned object.
    const draining = this.shutdown.draining;

    response
      .status(draining ? HttpStatus.SERVICE_UNAVAILABLE : HttpStatus.OK)
      .json({ status: draining ? 'draining' : 'ready' });
  }
}
