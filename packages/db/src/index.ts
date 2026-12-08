// The data layer.
//
// Exports the generated Prisma client and the one class that knows how this
// project connects to Postgres. The storage-level guarantees live in
// prisma/schema.prisma: three unique constraints that make a replayed upload, a
// replayed fan-out and a re-executed job no-ops rather than duplicate rows.
//
// This package deliberately depends on no web framework; database.ts says why.

export { Database } from './database';
export type { PrismaConnection } from './database';

// The generated client's own surface: the `Prisma` namespace (input types, and
// `Prisma.PrismaClientKnownRequestError` for catching a unique violation), the
// enums that are the status models the specs describe, and the model types.
//
// `PrismaClient` itself is exported as a type only. Constructing one directly
// throws - Prisma 7 requires a driver adapter - so `Database` is the way in.
export { Prisma, BatchState, RecordStatus } from './generated/prisma/client';
export type {
  PrismaClient,
  Batch,
  BatchRecord,
  EnrichmentResult,
} from './generated/prisma/client';
