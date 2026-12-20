import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { QueueModule } from '../queue/queue.module';
import { HealthController } from './health.controller';
import { RedisHealthIndicator } from './redis.health';
import { ShutdownState } from './shutdown-state.service';

/**
 * `QueueModule` is imported for the queue's Redis client: the readiness probe
 * pings the connection the service enqueues on, not a second one of its own.
 *
 * Exports `ShutdownState` because the intake endpoint needs it too: failing
 * readiness tells an orchestrator to stop routing, but anything already in
 * flight towards this process still has to be refused.
 */
@Module({
  imports: [TerminusModule, QueueModule],
  controllers: [HealthController],
  providers: [RedisHealthIndicator, ShutdownState],
  exports: [ShutdownState],
})
export class HealthModule {}
