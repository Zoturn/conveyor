// Test infrastructure, shared by every suite that needs a real dependency.
//
// This package is never built and never shipped: `main` points at the
// TypeScript source, which ts-jest and tsc compile directly, and there is no
// `build` script to produce a dist that could reach an image. That is the point
// - it imports @testcontainers, which belongs nowhere near production.

export { isDockerAvailable, refuseOrWarnAboutMissingDocker } from './docker';
export { startPostgres } from './postgres';
export type { StartedPostgres, StartPostgresOptions } from './postgres';

export { startRedis } from './redis';
export type { StartedRedis } from './redis';

export { until } from './until';
