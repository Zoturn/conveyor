import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';

/**
 * Global for the same reason `ConfigModule` is: nearly everything that does any
 * work touches the database, and threading this import through every module
 * would add noise without adding a boundary.
 */
@Global()
@Module({
  providers: [PrismaService],
  exports: [PrismaService],
})
export class PrismaModule {}
