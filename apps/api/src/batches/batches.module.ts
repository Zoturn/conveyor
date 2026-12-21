import { Module } from '@nestjs/common';
import { HealthModule } from '../health/health.module';
import { QueueModule } from '../queue/queue.module';
import { AdmissionGate } from './admission-gate.service';
import { BatchFanOut } from './batch-fanout.service';
import { BatchIntakeService } from './batch-intake.service';
import { BatchQueryService } from './batch-query.service';
import { BatchesController } from './batches.controller';

/**
 * The intake surface. `PrismaModule` is global, so the service gets its client
 * without this module importing anything; `QueueModule` is not, because only
 * the parts that produce or consume work should be able to reach the queue.
 * `HealthModule` is imported for `ShutdownState`, not for its controller - a
 * draining instance has to refuse uploads, not only fail readiness.
 */
@Module({
  imports: [QueueModule, HealthModule],
  controllers: [BatchesController],
  providers: [
    AdmissionGate,
    BatchIntakeService,
    BatchQueryService,
    BatchFanOut,
  ],
})
export class BatchesModule {}
