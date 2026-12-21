import { jobListQuerySchema, recordStatusSchema } from '@conveyor/contracts';
import { invalidJobQuery } from './intake-errors';

/**
 * The decision about what a bad query means, tested without an HTTP server.
 *
 * It is a pure function for exactly this reason: the branch that matters is
 * "does the refusal tell the client what it may send", and reaching that
 * branch through a running application would need a container for a check that
 * needs none.
 */
describe('invalidJobQuery', () => {
  /** The issues the real pipe would hand it, from the real schema. */
  const issuesFor = (
    query: Record<string, unknown>,
    // Taken from the function under test rather than from
    // `@standard-schema/spec`, which is not a direct dependency here.
  ): Parameters<typeof invalidJobQuery>[0] => {
    const result = jobListQuerySchema.safeParse(query);
    if (result.success) {
      throw new Error('Expected this query to be refused');
    }

    return result.error.issues;
  };

  it('names every permitted status when the filter is wrong', () => {
    const failure = invalidJobQuery(issuesFor({ status: 'in-flight' }));
    const body = failure.getResponse() as { code: string; message: string };

    expect(failure.getStatus()).toBe(400);
    expect(body.code).toBe('invalid_query');

    // Read off the schema rather than written out here too: a test that
    // hard-coded the list would keep passing after the model gained a status
    // the error message had never heard of.
    for (const permitted of recordStatusSchema.options) {
      expect(body.message).toContain(permitted);
    }
  });

  it('names the offending field', () => {
    const body = invalidJobQuery(
      issuesFor({ status: 'nope' }),
    ).getResponse() as {
      message: string;
    };

    expect(body.message).toContain('status');
  });

  it('refuses a limit above the maximum without listing statuses', () => {
    const body = invalidJobQuery(issuesFor({ limit: 500 })).getResponse() as {
      message: string;
    };

    // The permitted statuses are irrelevant to a bad limit, and padding every
    // refusal with every enum this endpoint knows would bury the actual
    // problem.
    expect(body.message).not.toContain('enriched');
    expect(body.message).toContain('limit');
  });

  it('refuses a limit below the minimum', () => {
    const body = invalidJobQuery(issuesFor({ limit: 0 })).getResponse() as {
      message: string;
    };

    expect(body.message).toContain('limit');
  });

  it('refuses a negative cursor', () => {
    const body = invalidJobQuery(issuesFor({ after: -1 })).getResponse() as {
      message: string;
    };

    expect(body.message).toContain('after');
  });

  it('reports several problems at once', () => {
    const body = invalidJobQuery(
      issuesFor({ status: 'nope', limit: 9_000 }),
    ).getResponse() as { message: string };

    expect(body.message).toContain('status');
    expect(body.message).toContain('limit');
  });

  it('survives an issue carrying no path', () => {
    // Standard Schema allows an issue with no path, and a validator behind the
    // same pipe may send one. Reading only the shape zod happens to produce
    // would break on the day either changed.
    const body = invalidJobQuery([
      { message: 'the query as a whole is wrong' },
    ]).getResponse() as { message: string };

    expect(body.message).toContain('the query as a whole is wrong');
  });

  it('reads a path segment given as an object', () => {
    // The other shape Standard Schema permits: `{ key }` rather than a bare
    // key.
    const body = invalidJobQuery([
      { message: 'bad', path: [{ key: 'status' }] },
    ]).getResponse() as { message: string };

    expect(body.message).toContain('status: bad');
    expect(body.message).toContain('pending');
  });

  it('accepts a valid query, so the refusal is never reached', () => {
    // The other side of the branch: these are the values the endpoint must let
    // through, and a schema that refused them would make the error message
    // above meaningless.
    expect(
      jobListQuerySchema.safeParse({ status: 'failed', limit: 200, after: 0 })
        .success,
    ).toBe(true);

    // An empty query is valid, and fills in the documented defaults.
    expect(jobListQuerySchema.parse({})).toEqual({ limit: 50 });
  });
});
