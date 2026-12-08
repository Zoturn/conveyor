// The shared contract surface.
//
// Everything crossing a process boundary is declared here once and imported by
// the API, the worker and the dashboard: the environment, upload rows, job
// payloads and the public API responses. A single declaration is what keeps a
// producer and a consumer from drifting apart - the API cannot enqueue a payload
// shape the worker does not accept, because both import this.
//
// Every type here is inferred from its schema. None is hand-written, so a type
// and the validation that is supposed to produce it cannot disagree.

export { envSchema, parseEnv } from './env';
export type { Env } from './env';

export { uploadedRecordSchema } from './record';
export type { UploadedRecord } from './record';

export {
  batchStateSchema,
  recordStatusSchema,
  terminalBatchStates,
  terminalRecordStatuses,
} from './status';
export type { BatchState, RecordStatus } from './status';

export {
  enrichmentJobSchema,
  enrichmentJobId,
  recordPositionSchema,
} from './job';
export type { EnrichmentJob } from './job';

// Reaches for node:crypto, so it is for the API and the worker rather than a
// browser consumer.
export { batchPayloadHash, createBatchPayloadHasher } from './hash';
export type { BatchPayloadHasher, PayloadHash } from './hash';

export {
  batchAcceptedResponseSchema,
  batchRecordCountsSchema,
  batchStatusResponseSchema,
  errorCodeSchema,
  errorResponseSchema,
  invalidRowsResponseSchema,
  jobListQuerySchema,
  jobPageResponseSchema,
  jobSummarySchema,
  rowErrorSchema,
} from './api';
export type {
  BatchAcceptedResponse,
  BatchRecordCounts,
  BatchStatusResponse,
  ErrorCode,
  ErrorResponse,
  InvalidRowsResponse,
  JobListQuery,
  JobPageResponse,
  JobSummary,
  RowError,
} from './api';
