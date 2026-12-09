import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { Env } from '@conveyor/contracts';
import { AppModule } from './app.module';
import { configureApp } from './configure-app';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);

  // Not on by default. Without it SIGTERM kills the process outright, dropping
  // in-flight requests and leaving database and queue connections open.
  app.enableShutdownHooks();

  // The same configuration the end-to-end suite applies, so what is tested is
  // what runs.
  configureApp(app);

  // Read through ConfigService rather than process.env: this value has been
  // through the schema, so it is a number in range rather than whatever string
  // the environment held.
  const config = app.get(ConfigService<Env, true>);
  await app.listen(config.get('PORT', { infer: true }));
}
void bootstrap();
