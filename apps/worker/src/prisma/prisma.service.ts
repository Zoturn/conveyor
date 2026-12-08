import { Injectable, Logger } from '@nestjs/common';
import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '@conveyor/contracts';
import { Database } from '@conveyor/db';

/**
 * The database client as a Nest provider, with a lifecycle.
 *
 * Lives in the application rather than in `@conveyor/db` so that the
 * `ConfigService` it injects is this application's own class - which is the
 * injection token. A shared package resolves its own copy of the framework from
 * the pnpm store and would inject a different token for the same name. The
 * API has its own copy of this file for the same reason, and because the two
 * processes are specified to shut down differently: the API fails readiness and
 * finishes in-flight requests, the worker drains the jobs it holds.
 */
@Injectable()
export class PrismaService
  extends Database
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PrismaService.name);

  constructor(config: ConfigService<Env, true>) {
    super({ connectionString: config.get('DATABASE_URL', { infer: true }) });
  }

  /**
   * Connect during startup rather than lazily on the first query.
   *
   * Prisma would connect on demand, which means a wrong `DATABASE_URL` or an
   * unreachable database surfaces as a failed request minutes later instead of
   * a process that never came up. Nest aborts the bootstrap if this throws, so
   * a bad connection is a start-up failure - the same bargain the environment
   * schema makes.
   */
  async onModuleInit(): Promise<void> {
    await this.$connect();
    this.logger.log('Connected to Postgres');
  }

  /**
   * Release the pool on shutdown.
   *
   * Nest calls this from `app.close()`, which the shutdown hooks run on
   * SIGTERM - and it runs *after* the modules that depend on this one have
   * stopped, so an in-flight request or job still has a live connection to
   * finish with. Without it the process would exit with pg sockets open, and
   * Postgres would hold those backends until it noticed the peer was gone.
   *
   * Note for anyone porting older Prisma code: the `$on('beforeExit')` hook
   * that used to appear in Nest guides is not the mechanism. It never fired for
   * the library engine, and with a driver adapter there is no engine process to
   * emit it at all.
   */
  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
    this.logger.log('Disconnected from Postgres');
  }
}
