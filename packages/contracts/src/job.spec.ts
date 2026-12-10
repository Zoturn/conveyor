import { enrichmentJobId, enrichmentJobSchema } from './job';

const batchId = '0199a1b0-0000-7000-8000-000000000001';
const otherBatchId = '0199a1b0-0000-7000-8000-000000000002';
const batchRecordId = '0199a1b0-0000-7000-8000-00000000000a';

const job = {
  batchId,
  batchRecordId,
  position: 0,
  record: { email: 'ada@example.test' },
};

describe('enrichmentJobId', () => {
  it('derives the same id from the same record every time', () => {
    // The property the whole fan-out rests on. BullMQ refuses a job whose id
    // exists, so a stable id is what makes "enqueue this batch" repeatable:
    // run it twice and the second run adds nothing.
    const first = enrichmentJobId(batchId, 417);
    const second = enrichmentJobId(batchId, 417);

    expect(second).toBe(first);
  });

  it('never gives two positions in one batch the same id', () => {
    const ids = new Set(
      Array.from({ length: 1000 }, (_, position) =>
        enrichmentJobId(batchId, position),
      ),
    );

    expect(ids.size).toBe(1000);
  });

  it('never gives two batches the same id for one position', () => {
    expect(enrichmentJobId(otherBatchId, 7)).not.toBe(
      enrichmentJobId(batchId, 7),
    );
  });

  it('separates the batch from the position, so no two records can collide', () => {
    // The failure a bare concatenation would produce: a batch whose id ends
    // `1` at position 10, and one ending `11` at position 0, would both read
    // `...110`. A separator a UUID cannot contain is what rules that out.
    const a = enrichmentJobId('0199a1b0-0000-7000-8000-000000000011', 0);
    const b = enrichmentJobId('0199a1b0-0000-7000-8000-00000000001', 10);

    expect(a).not.toBe(b);
    expect(a.endsWith('_0')).toBe(true);
  });

  it('produces an id BullMQ will accept as a custom job id', () => {
    // Not a style rule - an external constraint, and the reason the separator
    // is an underscore. BullMQ rejects a `jobId` containing a colon outright,
    // and rejects one that parses as an integer. Either would stop fan-out
    // dead, so both are pinned here where a change to the separator is made.
    const id = enrichmentJobId(batchId, 417);

    expect(id).not.toContain(':');
    expect(String(Number.parseInt(id, 10))).not.toBe(id);
  });
});

describe('enrichmentJobSchema', () => {
  it('accepts a job carrying a validated record', () => {
    expect(enrichmentJobSchema.parse(job)).toEqual(job);
  });

  it('refuses a payload whose record would not have been accepted on upload', () => {
    // The same record schema guards the HTTP boundary and the queue, so a job
    // cannot carry something that could never have been uploaded - including
    // one hand-crafted straight onto the queue.
    const result = enrichmentJobSchema.safeParse({
      ...job,
      record: { email: 'not-an-address' },
    });

    expect(result.success).toBe(false);
  });

  it('refuses a batch id that is not a uuid', () => {
    expect(
      enrichmentJobSchema.safeParse({ ...job, batchId: 'batch-1' }).success,
    ).toBe(false);
  });

  it('refuses a negative position', () => {
    expect(
      enrichmentJobSchema.safeParse({ ...job, position: -1 }).success,
    ).toBe(false);
  });

  it('refuses a fractional position', () => {
    expect(
      enrichmentJobSchema.safeParse({ ...job, position: 1.5 }).success,
    ).toBe(false);
  });
});
