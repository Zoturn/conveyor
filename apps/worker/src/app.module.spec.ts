import type { ConfigService } from '@nestjs/config';
import type { TestingModule } from '@nestjs/testing';

/** The two variables that have no default; everything else may be absent. */
const requiredEnv = {
  DATABASE_URL: 'postgresql://conveyor:conveyor@localhost:5432/conveyor',
  REDIS_URL: 'redis://localhost:6379',
};

/**
 * `ConfigModule.forRoot({ validate })` validates while the dynamic module is
 * being built, which happens the moment `app.module.ts` is first evaluated - not
 * when the testing module compiles. A top-level `import { AppModule }` would
 * therefore lock in whatever environment existed when the file loaded, and every
 * case below would assert against that single outcome. Loading the module inside
 * each test, after its environment is in place, is what makes the cases real.
 *
 * Everything is loaded from the same reset registry on purpose: the injection
 * token *is* the class object, so a `ConfigService` imported at the top of this
 * file would be a different token than the one the fresh module graph provides,
 * and the lookup would miss.
 */
const compile = async (): Promise<{
  moduleRef: TestingModule;
  config: ConfigService;
}> => {
  jest.resetModules();
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { AppModule } =
    require('./app.module') as typeof import('./app.module');
  const { ConfigService } =
    require('@nestjs/config') as typeof import('@nestjs/config');
  const { Test } =
    require('@nestjs/testing') as typeof import('@nestjs/testing');
  /* eslint-enable @typescript-eslint/no-require-imports */

  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

  return { moduleRef, config: moduleRef.get(ConfigService) };
};

describe('AppModule environment validation', () => {
  const original = process.env;

  beforeEach(() => {
    // A fresh copy per test. NODE_ENV must survive: jest sets it to `test`, and
    // that is what stops ConfigModule reading a developer's own .env, which
    // would otherwise supply the very variables these tests remove.
    process.env = { ...original, ...requiredEnv };
  });

  afterAll(() => {
    process.env = original;
  });

  it('refuses to boot without DATABASE_URL', async () => {
    delete process.env.DATABASE_URL;

    await expect(compile()).rejects.toThrow(/DATABASE_URL/);
  });

  it('refuses to boot without REDIS_URL', async () => {
    delete process.env.REDIS_URL;

    await expect(compile()).rejects.toThrow(/REDIS_URL/);
  });

  it('refuses to boot with a malformed PORT', async () => {
    process.env.PORT = 'eighty';

    await expect(compile()).rejects.toThrow(/PORT/);
  });

  it('boots with only the required variables and serves the defaults', async () => {
    const { moduleRef, config } = await compile();

    expect(config.get('DATABASE_URL')).toBe(requiredEnv.DATABASE_URL);
    expect(config.get('PORT')).toBe(3000);
    expect(config.get('QUEUE_MAX_ATTEMPTS')).toBe(5);

    await moduleRef.close();
  });
});
