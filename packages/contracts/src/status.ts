import { z } from 'zod';

/**
 * The status model, as clients see it.
 *
 * Declared here rather than taken from the generated Prisma client, because
 * this is the public vocabulary: the dashboard filters on these values and they
 * appear in responses, so a consumer must be able to know them without
 * importing a database client. `packages/db/prisma/schema.prisma` necessarily
 * repeats them - a .prisma file cannot import TypeScript - and
 * `packages/db/test/status-model.integration.spec.ts` compares the two against
 * the Postgres enums themselves, so the pair cannot drift apart unnoticed.
 */

/**
 * Where a batch is. It only moves forward: `pending` once persisted,
 * `processing` once any record has left `pending`, and one of the two terminal
 * states once every record is terminal. There is no `failed` batch - a batch
 * whose records all failed still *finished*, which is why the distinction is
 * carried by `completed_with_failures` rather than by a separate state.
 */
export const batchStateSchema = z.enum([
  'pending',
  'processing',
  'completed',
  'completed_with_failures',
]);

/**
 * Where one record is. `enriched` and `failed` are terminal.
 *
 * `in_flight` says a worker claimed it, which is not a promise that anything is
 * still running: a killed worker leaves records in this state, and that is the
 * honest reading of it. Whatever reclaims them is the queue's business, not a
 * status this model needs.
 */
export const recordStatusSchema = z.enum([
  'pending',
  'in_flight',
  'enriched',
  'failed',
]);

export type BatchState = z.infer<typeof batchStateSchema>;
export type RecordStatus = z.infer<typeof recordStatusSchema>;

/** The terminal states, named once so nothing has to re-derive the list. */
export const terminalBatchStates = [
  'completed',
  'completed_with_failures',
] as const satisfies readonly BatchState[];

export const terminalRecordStatuses = [
  'enriched',
  'failed',
] as const satisfies readonly RecordStatus[];
