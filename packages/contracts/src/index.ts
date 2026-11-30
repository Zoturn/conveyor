// The shared contract surface.
//
// Everything crossing a process boundary is declared here once and imported by
// the API, the worker and the dashboard: upload rows, job payloads, webhook
// bodies and the public API responses. A single declaration is what keeps the
// producer and the consumer from drifting apart - the API cannot enqueue a
// payload shape the worker does not accept, because both import this type.
//
// Populated by the batch-intake change; intentionally empty until then.

export {};
