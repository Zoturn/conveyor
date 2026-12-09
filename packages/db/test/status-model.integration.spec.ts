import { batchStateSchema, recordStatusSchema } from '@conveyor/contracts';
import {
  isDockerAvailable,
  refuseOrWarnAboutMissingDocker,
  startDatabase,
} from './postgres-harness';
import type { Harness } from './postgres-harness';

/**
 * The status model exists in two places that cannot import each other.
 *
 * `@conveyor/contracts` owns it, because it is the public vocabulary: the
 * dashboard filters on these values and they appear in API responses, so a
 * consumer must be able to know them without pulling in a database client.
 * `prisma/schema.prisma` has to repeat it, because a .prisma file cannot import
 * TypeScript.
 *
 * Duplication that nothing checks is duplication that drifts. Someone adds a
 * `cancelled` state to the database and not to the contract, the API cannot
 * name a state it is handed, and nothing fails until a row with that state
 * exists in production. So this asks Postgres itself what the enums contain and
 * compares the answer to the contract, in both directions - an extra label in
 * the database fails here just as a missing one does.
 *
 * It asks the database rather than the generated client on purpose: the client
 * is generated from the same schema file as the migration, so comparing the two
 * would only prove Prisma is self-consistent. The migration is what production
 * runs, and the labels in the live database are its only honest record.
 */

const dockerUp = isDockerAvailable();
if (!dockerUp) {
  refuseOrWarnAboutMissingDocker('status-model integration suite');
}
const describeWithPostgres = dockerUp ? describe : describe.skip;

interface EnumLabelRow {
  enum_name: string;
  label: string;
}

describeWithPostgres('the status model in Postgres', () => {
  let harness: Harness;
  let labels: Map<string, string[]>;

  beforeAll(async () => {
    harness = await startDatabase();

    const rows = await harness.prisma.$queryRaw<EnumLabelRow[]>`
      SELECT t.typname AS enum_name, e.enumlabel AS label
      FROM pg_type t
      JOIN pg_enum e ON e.enumtypid = t.oid
      WHERE t.typname IN ('BatchState', 'RecordStatus')
      ORDER BY t.typname, e.enumsortorder
    `;

    labels = new Map();
    for (const row of rows) {
      labels.set(row.enum_name, [
        ...(labels.get(row.enum_name) ?? []),
        row.label,
      ]);
    }
  }, 180_000);

  afterAll(async () => {
    await harness?.stop();
  }, 60_000);

  it('holds exactly the batch states the contract declares', () => {
    expect(labels.get('BatchState')).toEqual([...batchStateSchema.options]);
  });

  it('holds exactly the record statuses the contract declares', () => {
    expect(labels.get('RecordStatus')).toEqual([...recordStatusSchema.options]);
  });

  it('takes a row in every record status the contract allows', async () => {
    // The comparisons above are about names in `pg_enum`. This is about the
    // column actually accepting them, which is what the worker will do when it
    // moves a record along - a label that exists on the type but is not the one
    // the column uses would satisfy a name check and fail on write.
    const batch = await harness.prisma.batch.create({
      data: {
        idempotencyKey: 'status-model',
        payloadHash: 'd'.repeat(64),
        totalRecords: recordStatusSchema.options.length,
      },
      select: { id: true },
    });

    const written = await Promise.all(
      recordStatusSchema.options.map((status, position) =>
        harness.prisma.batchRecord.create({
          data: { batchId: batch.id, position, payload: {}, status },
          select: { status: true },
        }),
      ),
    );

    expect(written.map((record) => record.status)).toEqual([
      ...recordStatusSchema.options,
    ]);
  });
});
