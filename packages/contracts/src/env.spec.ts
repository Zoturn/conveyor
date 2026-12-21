import { envSchema, parseEnv } from './env';

/**
 * A valid environment, holding only the two variables that have no default.
 * Each test starts from this and breaks exactly one thing.
 */
const minimalEnv = {
  DATABASE_URL: 'postgresql://conveyor:conveyor@localhost:5432/conveyor',
  REDIS_URL: 'redis://localhost:6379',
};

describe('parseEnv', () => {
  it('accepts an environment holding only the required variables', () => {
    const env = parseEnv({ ...minimalEnv });

    expect(env.DATABASE_URL).toBe(minimalEnv.DATABASE_URL);
    expect(env.REDIS_URL).toBe(minimalEnv.REDIS_URL);
  });

  it('applies the documented defaults when a tuning variable is absent', () => {
    const env = parseEnv({ ...minimalEnv });

    expect(env.NODE_ENV).toBe('development');
    expect(env.LOG_LEVEL).toBe('info');
    expect(env.PORT).toBe(3000);
    expect(env.SHUTDOWN_GRACE_MS).toBe(30_000);
    expect(env.QUEUE_MAX_ATTEMPTS).toBe(5);
    expect(env.QUEUE_DEPTH_LIMIT).toBe(10_000);
    expect(env.UPLOAD_MAX_RECORDS).toBe(50_000);
  });

  it('coerces the numeric variables from the strings an environment supplies', () => {
    const env = parseEnv({
      ...minimalEnv,
      PORT: '8080',
      QUEUE_MAX_ATTEMPTS: '3',
    });

    expect(env.PORT).toBe(8080);
    expect(env.QUEUE_MAX_ATTEMPTS).toBe(3);
  });

  it('refuses to start without DATABASE_URL, naming it', () => {
    expect(() => parseEnv({ REDIS_URL: minimalEnv.REDIS_URL })).toThrow(
      /DATABASE_URL/,
    );
  });

  it('refuses a DATABASE_URL that is a valid URL but the wrong store', () => {
    expect(() =>
      parseEnv({
        ...minimalEnv,
        DATABASE_URL: 'mysql://localhost:3306/conveyor',
      }),
    ).toThrow(/DATABASE_URL: must be a postgres/);
  });

  it('refuses a malformed PORT', () => {
    expect(() => parseEnv({ ...minimalEnv, PORT: 'eighty' })).toThrow(/PORT/);
  });

  it('refuses a PORT outside the valid range', () => {
    expect(() => parseEnv({ ...minimalEnv, PORT: '70000' })).toThrow(/PORT/);
  });

  it('refuses a non-positive duration', () => {
    expect(() => parseEnv({ ...minimalEnv, SHUTDOWN_GRACE_MS: '0' })).toThrow(
      /SHUTDOWN_GRACE_MS/,
    );
  });

  it('reports every problem at once rather than only the first', () => {
    let message = '';
    try {
      parseEnv({ PORT: 'eighty' });
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toContain('DATABASE_URL');
    expect(message).toContain('REDIS_URL');
    expect(message).toContain('PORT');
  });

  it('points the reader at .env.example', () => {
    expect(() => parseEnv({})).toThrow(/\.env\.example/);
  });

  it('drops variables it does not declare, so nothing unvalidated is passed on', () => {
    const env = parseEnv({ ...minimalEnv, AWS_SECRET_ACCESS_KEY: 'leaked' });

    expect(env).not.toHaveProperty('AWS_SECRET_ACCESS_KEY');
  });

  it('leaves ENRICHMENT_API_URL unset while the provider is faked', () => {
    expect(
      envSchema.parse({ ...minimalEnv }).ENRICHMENT_API_URL,
    ).toBeUndefined();
  });

  it('refuses an ENRICHMENT_API_URL that is not http', () => {
    expect(() =>
      parseEnv({ ...minimalEnv, ENRICHMENT_API_URL: 'ftp://provider.example' }),
    ).toThrow(/ENRICHMENT_API_URL/);
  });
});
