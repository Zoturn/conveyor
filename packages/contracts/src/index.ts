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
//
// This entry point is browser-safe, and that is a property of the file list
// rather than of a comment. `hash.ts` imports `node:crypto`, and tsc emits
// CommonJS here, so a `require` of it from this barrel is not something a
// bundler can shake out: one re-export line would be enough to pull a Node
// built-in into the dashboard's client graph. It is reachable as
// `@conveyor/contracts/hash` instead - see the `exports` map in package.json,
// and `index.spec.ts`, which fails if it ever reappears below.

export { envSchema, parseEnv } from './env';
export type { Env } from './env';

export { enrichmentDataSchema, uploadedRecordSchema } from './record';
export type { EnrichmentData, UploadedRecord } from './record';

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

export {
  ENRICHMENT_JOB_NAME,
  ENRICHMENT_QUEUE,
  QUEUE_PREFIX,
} from './queue';

export {
  batchAcceptedResponseSchema,
  batchIdSchema,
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
  BatchId,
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
