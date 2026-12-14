import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { parseEnv } from '@conveyor/contracts';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { BatchesModule } from './batches/batches.module';
import { HealthModule } from './health/health.module';
import { PrismaModule } from './prisma/prisma.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      // Global: every module reads configuration through ConfigService without
      // importing this one again.
      isGlobal: true,
      cache: true,

      // `validate` runs before anything else is constructed, so a missing or
      // malformed variable stops the process at startup rather than surfacing
      // as a connection error minutes later. It also strips undeclared
      // variables, so nothing unvalidated reaches ConfigService.
      validate: parseEnv,

      // Resolved from the working directory: `.env` when an app is run from its
      // own folder, `../../.env` for the single file at the repository root that
      // a developer actually edits. In a container there is no file at all - the
      // environment comes from compose's env_file or the pod spec.
      envFilePath: ['.env', '../../.env'],

      // Tests must not depend on whether this machine happens to have a .env:
      // a developer with a populated file would otherwise never see the failure
      // that an empty environment is supposed to produce.
      ignoreEnvFile: process.env.NODE_ENV === 'test',
    }),

    // Connects during startup and disconnects on shutdown, so a bad
    // connection is a boot failure and a SIGTERM releases the pool.
    PrismaModule,

    // Readiness, and the flag that says this process is draining.
    HealthModule,

    // The HTTP surface. Nothing else imports it: a controller is reached
    // through routing, not through injection.
    BatchesModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
