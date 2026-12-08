import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client';

/** What this package needs to reach a database. */
export interface PrismaConnection {
  connectionString: string;
}

/**
 * The database client, with this project's driver wired in.
 *
 * Prisma 7 has no Rust query engine: the client reaches Postgres through a
 * driver adapter, and an adapter is *required*. Here that is
 * `@prisma/adapter-pg` wrapping node-postgres, which means the connection pool
 * is pg's pool - its size and timeouts are configuration this project owns
 * rather than something a hidden engine decides.
 *
 * Framework-free on purpose. The obvious design is a `PrismaModule` exported
 * from here, and it has two problems in a pnpm workspace, both of which this
 * repository hit:
 *
 *   - If this package declares `@nestjs/common` as a dependency, pnpm resolves
 *     it a *separate copy* from the one the applications use, keyed by a
 *     different peer set. A Nest injection token is the class object, so the
 *     `ConfigService` this package would import is a different token than the
 *     one an application registered, and Nest cannot resolve a provider that is
 *     plainly there.
 *   - If it declares the framework as a peer dependency instead,
 *     `pnpm install --prod` does not place peers in this package's own
 *     `node_modules`, so the compiled output cannot require it at runtime. The
 *     unit tests pass and the container exits with MODULE_NOT_FOUND.
 *
 * So the applications own their Nest wiring - `apps/*\/src/prisma` - and this
 * package owns the one decision that must not be made twice: which driver, with
 * what options. Each application's `PrismaService` extends this class.
 */
export class Database extends PrismaClient {
  constructor(connection: PrismaConnection) {
    super({
      adapter: new PrismaPg({ connectionString: connection.connectionString }),
    });
  }
}
