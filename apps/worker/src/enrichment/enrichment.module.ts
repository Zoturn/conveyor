import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '@conveyor/contracts';
import { QueueModule } from '../queue/queue.module';
import { BatchProgress } from './batch-progress.service';
import { EnrichmentProcessor } from './enrichment.processor';
import { EnrichmentProvider } from './enrichment-provider';
import { EnrichmentWork } from './enrichment-work.service';
import { FakeEnrichmentProvider } from './fake-enrichment.provider';
import { HttpEnrichmentProvider } from './http-enrichment.provider';
import { RecordState } from './record-state.service';
import { RecordWork } from './record-work';

/**
 * Which provider this worker talks to.
 *
 * A factory rather than two conditionally-registered classes, because the
 * decision is one value and reads better as one function than as a pair of
 * module-level ternaries.
 *
 * The rule is deliberately asymmetric. In production a missing
 * `ENRICHMENT_API_URL` is a boot failure: a worker that quietly enriched a
 * client's records with synthetic data would be a far worse outcome than a
 * container that refuses to start, and the refusal is visible in seconds while
 * the fiction might not be noticed for weeks. Outside production the fake
 * stands in, which is what lets the integration suites and a laptop with no
 * credentials both run the real pipeline.
 *
 * The shared env schema keeps the URL optional, even though this process needs
 * it, because the same schema validates the API - and the API has no business
 * requiring a provider it never calls. The requirement belongs to the process
 * that makes the call, which is here.
 */
const provideEnrichmentProvider = {
  provide: EnrichmentProvider,
  inject: [ConfigService],
  useFactory: (config: ConfigService<Env, true>): EnrichmentProvider => {
    const url = config.get('ENRICHMENT_API_URL', { infer: true });

    if (url !== undefined) {
      return new HttpEnrichmentProvider(config);
    }

    if (config.get('NODE_ENV', { infer: true }) === 'production') {
      throw new Error(
        'ENRICHMENT_API_URL must be set: the worker will not enrich production' +
          ' records with the fake provider.',
      );
    }

    return new FakeEnrichmentProvider();
  },
};

/**
 * The consuming half of the pipeline.
 *
 * `RecordWork` is bound to the provider-backed implementation; the integration
 * suites override either that token - to drive failures the queue has to react
 * to - or `EnrichmentProvider`, to drive what the provider says while the real
 * work runs. Which one a test overrides says what it is testing.
 */
@Module({
  imports: [QueueModule],
  providers: [
    EnrichmentProcessor,
    RecordState,
    BatchProgress,
    provideEnrichmentProvider,
    { provide: RecordWork, useClass: EnrichmentWork },
  ],
})
export class EnrichmentModule {}
