import type { EnrichmentData, UploadedRecord } from '@conveyor/contracts';

/**
 * The external enrichment service, as a port.
 *
 * An abstract class rather than an interface for the same reason as
 * `RecordWork`: Nest's injection token has to exist at runtime.
 *
 * The port takes a record and returns the provider's answer, and that is all.
 * Everything about *how* the call is made - the timeout, the retry
 * classification, which HTTP status means what - belongs to the implementation,
 * because those are facts about one provider rather than about enrichment. What
 * crosses this boundary is a result or an `EnrichmentFailure` carrying a
 * verdict on whether another attempt is worth making.
 */
export abstract class EnrichmentProvider {
  abstract enrich(record: UploadedRecord): Promise<EnrichmentData>;
}
