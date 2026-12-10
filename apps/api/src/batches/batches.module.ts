import { Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module';
import { AdmissionGate } from './admission-gate.service';
import { BatchFanOut } from './batch-fanout.service';
import { BatchIntakeService } from './batch-intake.service';
import { BatchesController } from './batches.controller';

/**
 * The intake surface. `PrismaModule` is global, so the service gets its client
 * without this module importing anything; `QueueModule` is not, because only
 * the parts that produce or consume work should be able to reach the queue.
 */
@Module({
  imports: [QueueModule],
  controllers: [BatchesController],
  providers: [AdmissionGate, BatchIntakeService, BatchFanOut],
})
export class BatchesModule {}
