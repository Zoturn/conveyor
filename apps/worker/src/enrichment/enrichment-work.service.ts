import { Injectable } from '@nestjs/common';
import type { EnrichmentJob } from '@conveyor/contracts';
import { EnrichmentProvider } from './enrichment-provider';
import { RecordState } from './record-state.service';
import { RecordWork } from './record-work';

/**
 * What enriching one record actually is: call the provider, store the answer.
 *
 * Two lines of work and no error handling, which is the point of where it sits.
 * A failure from the provider arrives already classified as retriable or not,
 * and the processor around this is what decides what a classified failure
 * means for the record and for the queue. Catching anything here would be
 * deciding that twice, in two places, differently.
 *
 * The record comes from the job's payload rather than being read back from the
 * database. It was validated against the same schema on the way in and again on
 * the way out of the queue, and a job carrying its own input is a job that can
 * be replayed from the dead-letter queue without the row still existing.
 */
@Injectable()
export class EnrichmentWork extends RecordWork {
  constructor(
    private readonly provider: EnrichmentProvider,
    private readonly state: RecordState,
  ) {
    super();
  }

  async run(job: EnrichmentJob): Promise<void> {
    const result = await this.provider.enrich(job.record);

    await this.state.storeResult(job.batchRecordId, result);
  }
}
