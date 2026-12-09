import { SwaggerModule } from '@nestjs/swagger';
import type { INestApplication } from '@nestjs/common';
import { OPENAPI_PATH, buildOpenApiDocument } from './openapi-document';

/**
 * Everything that shapes the HTTP surface, in one place both entry points use.
 *
 * `main.ts` is not the place for it: the end-to-end suite builds the app
 * through `Test.createTestingModule`, never runs `main.ts`, and would therefore
 * be testing an application configured differently from the one that gets
 * deployed. Anything added here - global pipes, filters, interceptors - is in
 * the path of those tests by construction.
 */
export function configureApp(app: INestApplication): void {
  SwaggerModule.setup(OPENAPI_PATH, app, buildOpenApiDocument(app));
}
