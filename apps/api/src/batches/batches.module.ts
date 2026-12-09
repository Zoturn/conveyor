import { Module } from '@nestjs/common';
import { BatchIntakeService } from './batch-intake.service';
import { BatchesController } from './batches.controller';

/**
 * The intake surface. `PrismaModule` is global, so the service gets its client
 * without this module importing anything.
 */
@Module({
  controllers: [BatchesController],
  providers: [BatchIntakeService],
})
export class BatchesModule {}
