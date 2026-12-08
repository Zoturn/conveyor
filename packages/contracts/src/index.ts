// The shared contract surface.
//
// Everything crossing a process boundary is declared here once and imported by
// the API, the worker and the dashboard: the environment, upload rows, job
// payloads, webhook bodies and the public API responses. A single declaration is
// what keeps a producer and a consumer from drifting apart - the API cannot
// enqueue a payload shape the worker does not accept, because both import this.

export { envSchema, parseEnv } from './env';
export type { Env } from './env';
