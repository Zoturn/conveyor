import { Injectable, Logger } from '@nestjs/common';
import type { EnrichmentData, UploadedRecord } from '@conveyor/contracts';
import { EnrichmentProvider } from './enrichment-provider';
import { EnrichmentFailure } from './record-work';

/**
 * What a record's address asks this fake to do.
 *
 * The outcome is carried by the input rather than held as state on the fake,
 * which is what makes it deterministic: the same record gets the same answer
 * however many times it is enriched, in any order, from any number of workers
 * at once. A fake with a `failNextCall()` switch cannot say that - two
 * concurrent jobs would race for the switch, and the test that exposed it would
 * fail once a month for no visible reason.
 *
 * It also lets one batch carry several fates at once, which is how the
 * partial-failure behaviour gets tested: 4998 ordinary rows and two that the
 * provider will always reject.
 */
const BEHAVIOURS = {
  'reject-': () =>
    new EnrichmentFailure('Fake provider rejected this payload (400)', false),
  'ratelimit-': () =>
    new EnrichmentFailure(
      'Fake provider rate limited this request (429)',
      true,
    ),
  'timeout-': () =>
    new EnrichmentFailure('Fake provider did not respond in time', true),
  'unavailable-': () =>
    new EnrichmentFailure('Fake provider failed with 503', true),
} as const;

/**
 * Stands in for the provider when there is no provider.
 *
 * Two jobs, and they are the same job: it is what the integration suites drive,
 * and it is what makes `pnpm dev` work on a laptop with no credentials for an
 * external service. It is bound only when `ENRICHMENT_API_URL` is unset, and
 * only outside production - see `EnrichmentModule`.
 *
 * The data it returns is derived from the record rather than invented per call,
 * so a test can assert on an exact stored value instead of on "something was
 * stored". `source: 'fake'` is in every result on purpose: if one of these ever
 * reaches a real database, the row says where it came from.
 */
@Injectable()
export class FakeEnrichmentProvider extends EnrichmentProvider {
  private readonly log = new Logger(FakeEnrichmentProvider.name);

  constructor() {
    super();
    this.log.warn(
      'No ENRICHMENT_API_URL: enriching with the fake provider. Results are synthetic.',
    );
  }

  async enrich(record: UploadedRecord): Promise<EnrichmentData> {
    await Promise.resolve();

    for (const [marker, failure] of Object.entries(BEHAVIOURS)) {
      if (record.email.startsWith(marker)) {
        throw failure();
      }
    }

    const domain = record.companyDomain ?? record.email.split('@')[1] ?? '';

    return {
      source: 'fake',
      email: record.email,
      companyDomain: domain,
      // Deterministic, and obviously derived rather than plausible. A fake that
      // returned a convincing company name would eventually be mistaken for
      // real data by someone reading the table.
      companyName: domain === '' ? null : `Example company for ${domain}`,
      confidence: record.name === undefined ? 0.5 : 0.9,
    };
  }
}
