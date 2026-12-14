import { Module } from '@nestjs/common';
import { HealthController } from './health.controller';
import { ShutdownState } from './shutdown-state.service';

/**
 * Exports `ShutdownState` because the intake endpoint needs it too: failing
 * readiness tells an orchestrator to stop routing, but anything already
 * in flight towards this process still has to be refused.
 */
@Module({
  controllers: [HealthController],
  providers: [ShutdownState],
  exports: [ShutdownState],
})
export class HealthModule {}
