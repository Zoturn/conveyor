import {
  batchAcceptedResponseSchema,
  batchStatusResponseSchema,
  errorResponseSchema,
  invalidRowsResponseSchema,
  jobListQuerySchema,
  jobPageResponseSchema,
} from './api';
import { batchStateSchema, recordStatusSchema } from './status';

const id = '0199a1b0-0000-7000-8000-000000000001';
const now = '2026-12-08T12:00:00.000Z';

describe('batchAcceptedResponseSchema', () => {
  it('accepts the answer to a fresh upload', () => {
    const response = {
      id,
      state: 'pending',
      totalRecords: 3,
      createdAt: now,
    };

    expect(batchAcceptedResponseSchema.parse(response)).toEqual(response);
  });

  it('accepts a state other than pending, which a duplicate upload returns', () => {
    // A client retrying a submission gets this same shape with 200, and the
    // batch it names may be well underway by then.
    expect(
      batchAcceptedResponseSchema.parse({
        id,
        state: 'processing',
        totalRecords: 3,
        createdAt: now,
      }).state,
    ).toBe('processing');
  });

  it('refuses a batch with no records, because an empty upload is rejected', () => {
    expect(
      batchAcceptedResponseSchema.safeParse({
        id,
        state: 'pending',
        totalRecords: 0,
        createdAt: now,
      }).success,
    ).toBe(false);
  });

  it('refuses a timestamp that is not ISO 8601', () => {
    // A response is JSON, where Date does not exist. Keeping the contract a
    // string makes the conversion someone's explicit job.
    expect(
      batchAcceptedResponseSchema.safeParse({
        id,
        state: 'pending',
        totalRecords: 1,
        createdAt: 'Mon Dec 08 2026',
      }).success,
    ).toBe(false);
  });
});

describe('batchStatusResponseSchema', () => {
  const status = {
    id,
    state: 'processing',
    totalRecords: 10,
    counts: { pending: 4, inFlight: 2, enriched: 3, failed: 1 },
    createdAt: now,
    updatedAt: now,
  };

  it('accepts a batch mid-run', () => {
    expect(batchStatusResponseSchema.parse(status)).toEqual(status);
  });

  it('carries one count per record status, so the four always sum to the total', () => {
    const counts = batchStatusResponseSchema.parse(status).counts;
    const summed = Object.values(counts).reduce((a, b) => a + b, 0);

    // The schema cannot enforce the sum - that is the endpoint's job - but it
    // can guarantee there is exactly one count per status in the model, so no
    // record can be in a state the response has no room for.
    expect(Object.keys(counts)).toHaveLength(recordStatusSchema.options.length);
    expect(summed).toBe(status.totalRecords);
  });

  it('refuses a negative count', () => {
    expect(
      batchStatusResponseSchema.safeParse({
        ...status,
        counts: { ...status.counts, failed: -1 },
      }).success,
    ).toBe(false);
  });

  it('refuses a state outside the status model', () => {
    expect(
      batchStatusResponseSchema.safeParse({ ...status, state: 'cancelled' })
        .success,
    ).toBe(false);
  });
});

describe('jobPageResponseSchema', () => {
  const failedJob = {
    position: 416,
    status: 'failed',
    attempts: 5,
    lastError: 'provider responded 400: unroutable address',
    lastErrorRetriable: false,
  };

  it('accepts a page of failed jobs carrying their reasons', () => {
    const page = { items: [failedJob], nextCursor: '416' };

    expect(jobPageResponseSchema.parse(page)).toEqual(page);
  });

  it('accepts a job that has not failed, with no error to report', () => {
    const page = jobPageResponseSchema.parse({
      items: [
        {
          position: 0,
          status: 'pending',
          attempts: 0,
          lastError: null,
          lastErrorRetriable: null,
        },
      ],
      nextCursor: null,
    });

    expect(page.items[0]?.lastError).toBeNull();
  });

  it('says there is no next page with null rather than by omission', () => {
    // An absent field and "no more pages" would be indistinguishable from a
    // serialisation bug; null is a statement.
    expect(
      jobPageResponseSchema.safeParse({ items: [], nextCursor: undefined })
        .success,
    ).toBe(false);
  });

  it('accepts an empty page, which a filter matching nothing produces', () => {
    expect(
      jobPageResponseSchema.parse({ items: [], nextCursor: null }).items,
    ).toEqual([]);
  });
});

describe('jobListQuerySchema', () => {
  it('defaults to every status and a bounded page', () => {
    const query = jobListQuerySchema.parse({});

    expect(query.status).toBeUndefined();
    expect(query.limit).toBe(50);
  });

  it('coerces the strings a query string is made of', () => {
    const query = jobListQuerySchema.parse({ limit: '10', after: '416' });

    expect(query.limit).toBe(10);
    expect(query.after).toBe(416);
  });

  it('refuses a status outside the model, so the API can name the permitted ones', () => {
    const result = jobListQuerySchema.safeParse({ status: 'broken' });

    expect(result.success).toBe(false);
  });

  it('refuses a page size beyond the cap, rather than serving it', () => {
    // Otherwise `?limit=1000000` is a request to load a batch into memory.
    expect(jobListQuerySchema.safeParse({ limit: '1000000' }).success).toBe(
      false,
    );
  });
});

describe('error responses', () => {
  it('carries a code a client can branch on as well as a message', () => {
    const body = {
      code: 'idempotency_key_conflict',
      message: 'This Idempotency-Key was used for different content.',
    };

    expect(errorResponseSchema.parse(body)).toEqual(body);
  });

  it('refuses a code that is not in the list', () => {
    expect(
      errorResponseSchema.safeParse({ code: 'oops', message: 'x' }).success,
    ).toBe(false);
  });

  it('reports a bounded list of rows and the true number of bad ones', () => {
    // The count is how a client learns the list was cut short. Being told it
    // had 2 bad rows when it had 4000 would send it fixing the wrong thing.
    const body = invalidRowsResponseSchema.parse({
      code: 'invalid_rows',
      message: '4000 rows are invalid; the first 2 are listed.',
      invalidRowCount: 4000,
      invalidRows: [
        { position: 416, issues: ['email: must be an email address'] },
        { position: 991, issues: ['email: must be an email address'] },
      ],
    });

    expect(body.invalidRowCount).toBe(4000);
    expect(body.invalidRows).toHaveLength(2);
  });

  it('refuses a listed row with no reason given', () => {
    expect(
      invalidRowsResponseSchema.safeParse({
        code: 'invalid_rows',
        message: 'x',
        invalidRowCount: 1,
        invalidRows: [{ position: 0, issues: [] }],
      }).success,
    ).toBe(false);
  });
});

describe('the status model', () => {
  it('names the states the specs describe, and no others', () => {
    expect(batchStateSchema.options).toEqual([
      'pending',
      'processing',
      'completed',
      'completed_with_failures',
    ]);
    expect(recordStatusSchema.options).toEqual([
      'pending',
      'in_flight',
      'enriched',
      'failed',
    ]);
  });
});
