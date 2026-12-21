import request from 'supertest';
import {
  isDockerAvailable,
  refuseOrWarnAboutMissingDocker,
} from '@conveyor/testing';
import type { StartedPostgres, StartedRedis } from '@conveyor/testing';
import type { Database } from '@conveyor/db';
import {
  connect,
  csv,
  startApi,
  startDatabase,
  startQueue,
  truncate,
} from './api-harness';
import type { StartedApi } from './api-harness';

const dockerUp = isDockerAvailable();
if (!dockerUp) {
  refuseOrWarnAboutMissingDocker('batch intake e2e suite');
}
const describeWithPostgres = dockerUp ? describe : describe.skip;

const upload = (
  api: StartedApi,
  body: string | Buffer,
  options: { filename?: string; type?: string; key?: string | null } = {},
): request.Test => {
  const test = request(api.app.getHttpServer()).post('/v1/batches');
  if (options.key !== null) {
    test.set('Idempotency-Key', options.key ?? 'key-1');
  }

  return test.attach('file', Buffer.from(body), {
    filename: options.filename ?? 'records.csv',
    contentType: options.type ?? 'text/csv',
  });
};

describeWithPostgres('POST /v1/batches', () => {
  let postgres: StartedPostgres;
  let redis: StartedRedis;
  let prisma: Database;
  let api: StartedApi;

  beforeAll(async () => {
    [postgres, redis] = await Promise.all([startDatabase(), startQueue()]);
    prisma = await connect(postgres);
    api = await startApi({ postgres, redis });
  }, 240_000);

  afterAll(async () => {
    await api?.stop();
    await prisma?.$disconnect();
    await postgres?.stop();
    await redis?.stop();
  }, 60_000);

  afterEach(async () => {
    await truncate(prisma);
  });

  describe('accepting an upload', () => {
    it('accepts a CSV and stores every row before answering', async () => {
      const response = await upload(
        api,
        csv(['a@example.test,Ann,Example.com', 'b@example.test,,']),
      );

      expect(response.status).toBe(202);
      expect(response.body).toMatchObject({
        state: 'pending',
        totalRecords: 2,
      });
      expect(typeof response.body.id).toBe('string');
      expect(typeof response.body.createdAt).toBe('string');

      // Asserted against the database rather than the response: "accepted"
      // means the records are stored, so the response arriving is not the
      // claim being tested here.
      const stored = await prisma.batchRecord.findMany({
        where: { batchId: response.body.id as string },
        orderBy: { position: 'asc' },
      });
      expect(stored).toHaveLength(2);
      expect(stored.map((record) => record.status)).toEqual([
        'pending',
        'pending',
      ]);
      expect(stored[0]?.payload).toEqual({
        email: 'a@example.test',
        name: 'Ann',
        // Lower-cased by the record schema: DNS is case-insensitive.
        companyDomain: 'example.com',
      });
      // An empty CSV cell means "not given", so the optional fields are absent
      // rather than stored as empty strings.
      expect(stored[1]?.payload).toEqual({ email: 'b@example.test' });
    });

    it('accepts JSON on the same terms as the equivalent CSV', async () => {
      const response = await upload(
        api,
        JSON.stringify([
          { email: 'a@example.test', name: 'Ann' },
          { email: 'b@example.test' },
        ]),
        { filename: 'records.json', type: 'application/json' },
      );

      expect(response.status).toBe(202);
      expect(response.body.totalRecords).toBe(2);
      await expect(prisma.batchRecord.count()).resolves.toBe(2);
    });

    it('drops a column the record schema does not know', async () => {
      const response = await upload(
        api,
        'email,name,notes\na@example.test,Ann,call back on Tuesday',
      );

      expect(response.status).toBe(202);
      const stored = await prisma.batchRecord.findFirst();
      expect(stored?.payload).toEqual({
        email: 'a@example.test',
        name: 'Ann',
      });
    });
  });

  describe('refusing an upload', () => {
    it('refuses a file that is neither CSV nor JSON', async () => {
      const response = await upload(api, 'some text', {
        filename: 'records.txt',
        type: 'application/pdf',
      });

      expect(response.status).toBe(415);
      expect(response.body.code).toBe('unsupported_media_type');
      await expect(prisma.batch.count()).resolves.toBe(0);
    });

    it('refuses a request with no file part', async () => {
      const response = await request(api.app.getHttpServer())
        .post('/v1/batches')
        .set('Idempotency-Key', 'key-1')
        .field('note', 'no file here');

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('invalid_upload');
    });

    it('refuses a request carrying more than one file', async () => {
      const response = await request(api.app.getHttpServer())
        .post('/v1/batches')
        .set('Idempotency-Key', 'key-1')
        .attach('file', Buffer.from(csv(['a@example.test,,'])), {
          filename: 'one.csv',
          contentType: 'text/csv',
        })
        .attach('second', Buffer.from(csv(['b@example.test,,'])), {
          filename: 'two.csv',
          contentType: 'text/csv',
        });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('invalid_upload');
      await expect(prisma.batch.count()).resolves.toBe(0);
    });

    it('refuses a file that parses to zero records', async () => {
      const response = await upload(api, 'email,name,companyDomain\n');

      expect(response.status).toBe(422);
      expect(response.body.code).toBe('empty_upload');
      await expect(prisma.batch.count()).resolves.toBe(0);
    });

    it('refuses the whole upload for one invalid row, naming it', async () => {
      const rows = Array.from({ length: 20 }, (_, index) =>
        index === 7
          ? 'not-an-email,Bad,example.com'
          : `ok${String(index)}@example.test,,`,
      );

      const response = await upload(api, csv(rows));

      expect(response.status).toBe(422);
      expect(response.body.code).toBe('invalid_rows');
      expect(response.body.invalidRowCount).toBe(1);
      expect(response.body.invalidRows).toEqual([
        { position: 7, issues: ['email: must be an email address'] },
      ]);

      // "no batch, record or job exists afterwards"
      await expect(prisma.batch.count()).resolves.toBe(0);
      await expect(prisma.batchRecord.count()).resolves.toBe(0);
    });

    it('reports every reason a row failed, not just the first', async () => {
      const response = await upload(
        api,
        csv([`bad-email,${'n'.repeat(201)},not a domain`]),
      );

      expect(response.status).toBe(422);
      const [row] = response.body.invalidRows as {
        position: number;
        issues: string[];
      }[];
      expect(row?.position).toBe(0);
      expect(row?.issues.length).toBeGreaterThan(1);
      expect(row?.issues.join(' ')).toContain('email');
      expect(row?.issues.join(' ')).toContain('name');
    });
  });

  describe('idempotency', () => {
    const body = csv(['a@example.test,Ann,example.com']);

    it('refuses an upload with no Idempotency-Key, naming the header', async () => {
      const response = await upload(api, body, { key: null });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('idempotency_key_required');
      expect(response.body.message).toContain('Idempotency-Key');
      await expect(prisma.batch.count()).resolves.toBe(0);
    });

    it('returns the original batch for a byte-identical resubmission', async () => {
      const first = await upload(api, body, { key: 'retry-me' });
      expect(first.status).toBe(202);

      const second = await upload(api, body, { key: 'retry-me' });

      expect(second.status).toBe(200);
      expect(second.body.id).toBe(first.body.id);
      // "no additional records or jobs are created"
      await expect(prisma.batch.count()).resolves.toBe(1);
      await expect(prisma.batchRecord.count()).resolves.toBe(1);
    });

    it('refuses the same key carrying different bytes, leaving the original', async () => {
      const first = await upload(api, body, { key: 'reused' });

      const response = await upload(
        api,
        csv(['different@example.test,Bob,example.com']),
        { key: 'reused' },
      );

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('idempotency_key_conflict');

      const batches = await prisma.batch.findMany();
      expect(batches).toHaveLength(1);
      expect(batches[0]?.id).toBe(first.body.id);
      await expect(prisma.batchRecord.count()).resolves.toBe(1);
    });

    it('treats the same bytes under a new key as a separate submission', async () => {
      const first = await upload(api, body, { key: 'submission-1' });
      const second = await upload(api, body, { key: 'submission-2' });

      expect(second.status).toBe(202);
      expect(second.body.id).not.toBe(first.body.id);
      await expect(prisma.batch.count()).resolves.toBe(2);
    });

    it('settles two identical uploads sent at once with one batch', async () => {
      // The read-then-write in the service cannot be atomic, so the unique
      // constraint on idempotency_key is what decides this. Both callers must
      // get the same batch and the loser must not error.
      const [a, b] = await Promise.all([
        upload(api, body, { key: 'at-once' }),
        upload(api, body, { key: 'at-once' }),
      ]);

      expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 202]);
      expect(a.body.id).toBe(b.body.id);
      await expect(prisma.batch.count()).resolves.toBe(1);
      await expect(prisma.batchRecord.count()).resolves.toBe(1);
    });
  });

  describe('record position', () => {
    it('keeps each record at the position it occupied in the file', async () => {
      const emails = Array.from(
        { length: 25 },
        (_, index) => `row${String(index)}@example.test`,
      );

      const response = await upload(
        api,
        csv(emails.map((email) => `${email},,`)),
      );
      expect(response.status).toBe(202);

      const stored = await prisma.batchRecord.findMany({
        orderBy: { position: 'asc' },
      });
      expect(stored.map((record) => record.position)).toEqual(
        emails.map((_, index) => index),
      );
      expect(
        stored.map((record) => (record.payload as { email: string }).email),
      ).toEqual(emails);
    });
  });

  describe('atomic persistence', () => {
    it('leaves nothing behind when the database rejects a record mid-write', async () => {
      // A NUL byte passes the record schema - it is a string - and Postgres
      // refuses it in a jsonb column ("unsupported Unicode escape sequence").
      // So this is a real failure from the database, arriving after the batch
      // row has been created and partway through the records, which is exactly
      // the case the transaction exists for. No mock involved.
      const rows = Array.from({ length: 1_200 }, (_, index) =>
        index === 1_100
          ? `poison@example.test,bad\u0000name,`
          : `row${String(index)}@example.test,,`,
      );

      const response = await upload(api, csv(rows));

      expect(response.status).toBeGreaterThanOrEqual(500);
      await expect(prisma.batch.count()).resolves.toBe(0);
      await expect(prisma.batchRecord.count()).resolves.toBe(0);
    }, 60_000);
  });

  describe('limits', () => {
    let limited: StartedApi;

    beforeAll(async () => {
      limited = await startApi(
        { postgres, redis },
        {
          UPLOAD_MAX_BYTES: '512',
          UPLOAD_MAX_RECORDS: '5',
          UPLOAD_MAX_ROW_ERRORS: '3',
        },
      );
    }, 120_000);

    afterAll(async () => {
      await limited?.stop();
    }, 60_000);

    it('refuses an upload over the byte limit, naming it', async () => {
      const rows = Array.from(
        { length: 200 },
        (_, index) => `row${String(index)}@example.test,,`,
      );

      const response = await upload(limited, csv(rows));

      expect(response.status).toBe(413);
      expect(response.body.code).toBe('payload_too_large');
      expect(response.body.message).toContain('512');
      await expect(prisma.batch.count()).resolves.toBe(0);
    });

    it('refuses an upload over the record limit, naming it', async () => {
      const rows = Array.from(
        { length: 8 },
        (_, index) => `r${String(index)}@e.test,,`,
      );

      const response = await upload(limited, csv(rows));

      expect(response.status).toBe(413);
      expect(response.body.code).toBe('payload_too_large');
      expect(response.body.message).toContain('5 record limit');
    });

    it('caps the error list but reports the true number of bad rows', async () => {
      const response = await upload(
        limited,
        csv(['bad1,,', 'bad2,,', 'bad3,,', 'bad4,,', 'bad5,,']),
      );

      expect(response.status).toBe(422);
      expect(response.body.code).toBe('invalid_rows');
      // The list is cut to the limit; the count is the whole truth, which is
      // how a client learns it was cut.
      expect(response.body.invalidRows).toHaveLength(3);
      expect(response.body.invalidRowCount).toBe(5);
    });
  });

  /**
   * A body too large to be buffered before the first row is validated.
   *
   * Every other test in this file sends a file of a few hundred bytes, which
   * the stream buffers hold whole - so busboy has already finished reading the
   * request before the first row is looked at, and a refusal mid-iteration is
   * never actually mid-stream. These two files are ~500 KB, which is past any
   * of those buffers, so the upload is still arriving when the refusal happens.
   * That is the only condition under which abandoning the rest of the body
   * matters, and the only one that catches a request that answers nothing.
   */
  describe('a body too large to buffer', () => {
    let streaming: StartedApi;

    beforeAll(async () => {
      streaming = await startApi(
        { postgres, redis },
        { UPLOAD_MAX_RECORDS: '5' },
      );
    }, 120_000);

    afterAll(async () => {
      await streaming?.stop();
    }, 60_000);

    const bigCsv = (badRowAt?: number): string =>
      csv(
        Array.from({ length: 10_000 }, (_, index) =>
          index === badRowAt
            ? `va"lue,bad,x`
            : `row${String(index)}@example.test,Name ${String(index)},x${'y'.repeat(20)}`,
        ),
      );

    it('answers when the record limit trips while the body is still arriving', async () => {
      const response = await upload(streaming, bigCsv());

      expect(response.status).toBe(413);
      expect(response.body.code).toBe('payload_too_large');
      expect(response.body.message).toContain('5 record limit');
      await expect(prisma.batch.count()).resolves.toBe(0);
    }, 30_000);

    it('answers when the CSV stops tokenizing while the body is still arriving', async () => {
      // Row 1, so the parser gives up long before the record limit would.
      const response = await upload(streaming, bigCsv(1));

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('invalid_upload');
      expect(response.body.message).toContain('the CSV could not be read');
      await expect(prisma.batch.count()).resolves.toBe(0);
    }, 30_000);
  });
});
