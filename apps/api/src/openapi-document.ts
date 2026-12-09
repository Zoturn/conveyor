import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { INestApplication } from '@nestjs/common';
import type { OpenAPIObject } from '@nestjs/swagger';

export const OPENAPI_PATH = 'docs';

/**
 * The document, built in one place so the served docs and the generated file
 * cannot describe different APIs.
 */
export function buildOpenApiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('Conveyor')
    .setDescription(
      'Batch import and result delivery. A client uploads a file of records; ' +
        'each record becomes an independently retriable unit of work.',
    )
    .setVersion('0.0.1')
    .addTag('batches', 'Submitting uploads and reading their progress')
    .build();

  return SwaggerModule.createDocument(app, config);
}
