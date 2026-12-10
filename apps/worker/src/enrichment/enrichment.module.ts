import { Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module';
import { EnrichmentProcessor } from './enrichment.processor';
import { RecordState } from './record-state.service';
import { RecordWork, UnimplementedRecordWork } from './record-work';

/**
 * The consuming half of the pipeline.
 *
 * `RecordWork` is bound to its placeholder here, which is the one line that
 * changes when the real provider-backed implementation arrives. Tests override
 * the same token to drive failures on demand.
 */
@Module({
  imports: [QueueModule],
  providers: [
    EnrichmentProcessor,
    RecordState,
    { provide: RecordWork, useClass: UnimplementedRecordWork },
  ],
})
export class EnrichmentModule {}
