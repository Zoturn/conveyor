import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap(): Promise<void> {
  // The worker consumes queues and serves no HTTP traffic, so it binds no port.
  // Keeping the API's `PORT ?? 3000` default here would make running both on one
  // host - `pnpm dev`, or two containers in a single pod - fail with EADDRINUSE.
  const app = await NestFactory.createApplicationContext(AppModule);

  // Not on by default: without this, SIGTERM kills the process outright instead
  // of running the shutdown hooks that drain in-flight jobs.
  app.enableShutdownHooks();
}
void bootstrap();
