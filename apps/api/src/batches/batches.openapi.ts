import { applyDecorators } from '@nestjs/common';
import {
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
} from '@nestjs/swagger';
import type { SchemaObject } from '@nestjs/swagger';
import { z } from 'zod';
import {
  batchAcceptedResponseSchema,
  batchStatusResponseSchema,
  errorResponseSchema,
  invalidRowsResponseSchema,
  jobPageResponseSchema,
  recordStatusSchema,
} from '@conveyor/contracts';

/**
 * The documentation is generated from the schemas that do the validating.
 *
 * Writing the OpenAPI shapes by hand would be a third declaration of each one,
 * next to the zod schema and the inferred type - and the one that drifts first,
 * because nothing fails when documentation is wrong. Converting the same schema
 * means the documented response is the response, by construction.
 */
function openApiSchema(schema: z.ZodType): SchemaObject {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, {
    target: 'draft-7',
    // The responses hold no transforms, but saying so rather than throwing
    // keeps a later contract change from breaking the build for a cosmetic
    // reason.
    unrepresentable: 'any',
  }) as Record<string, unknown> & { $schema?: string };

  return rest as SchemaObject;
}

const error = (description: string): Parameters<typeof ApiResponse>[0] => ({
  description,
  schema: openApiSchema(errorResponseSchema),
});

export const ApiBatchUpload = (): MethodDecorator =>
  applyDecorators(
    ApiOperation({
      summary: 'Submit a batch of records',
      description:
        'Accepts one multipart CSV or JSON file. Every row is validated before ' +
        'anything is stored, and the whole upload is rejected if any row fails. ' +
        'The `Idempotency-Key` header is required: together with a hash of the ' +
        'uploaded bytes it decides whether a repeat submission is a retry of ' +
        'this upload or a different file sent under a reused key.',
    }),
    ApiConsumes('multipart/form-data'),
    ApiBody({
      required: true,
      schema: {
        type: 'object',
        properties: {
          file: {
            type: 'string',
            format: 'binary',
            description: 'A .csv or .json file of records.',
          },
        },
        required: ['file'],
      },
    }),
    ApiResponse({
      status: 202,
      description: 'The batch and all of its records are stored.',
      schema: openApiSchema(batchAcceptedResponseSchema),
    }),
    ApiResponse({
      status: 200,
      description:
        'This upload was already accepted under the same key with the same ' +
        'bytes. The original batch is returned and nothing new was created.',
      schema: openApiSchema(batchAcceptedResponseSchema),
    }),
    ApiResponse({
      status: 400,
      ...error(
        'The `Idempotency-Key` header is missing, or the request was not one multipart file.',
      ),
    }),
    ApiResponse({
      status: 409,
      ...error('The `Idempotency-Key` was already used for different content.'),
    }),
    ApiResponse({
      status: 413,
      ...error('The upload exceeds the configured byte or record limit.'),
    }),
    ApiResponse({
      status: 415,
      ...error('The file is neither CSV nor JSON.'),
    }),
    ApiResponse({
      status: 422,
      description:
        'The file parsed to zero records, or one or more rows did not match ' +
        'the record schema. The row list is capped; `invalidRowCount` is the total.',
      schema: openApiSchema(invalidRowsResponseSchema),
    }),
    ApiResponse({
      status: 429,
      headers: {
        'Retry-After': {
          description: 'Seconds to wait before retrying.',
          schema: { type: 'integer' },
        },
      },
      ...error(
        'The enrichment queue is above its depth limit. Nothing was stored, ' +
          'so the same file may be resent with the same key.',
      ),
    }),
  );

/** Documents `GET /v1/batches/:id`. */
export const ApiBatchStatus = (): MethodDecorator =>
  applyDecorators(
    ApiOperation({
      summary: "A batch's state and progress counts",
      description:
        'The counts always sum to `totalRecords`: every record is in exactly' +
        ' one status.',
    }),
    ApiParam({ name: 'id', description: 'The batch id.', format: 'uuid' }),
    ApiResponse({
      status: 200,
      description: 'The batch.',
      schema: openApiSchema(batchStatusResponseSchema),
    }),
    ApiResponse({ status: 404, ...error('No batch with that id.') }),
  );

/** Documents `GET /v1/batches/:id/jobs`. */
export const ApiJobListing = (): MethodDecorator =>
  applyDecorators(
    ApiOperation({
      summary: "A page of a batch's jobs",
      description:
        'Paged on `position`, which never changes for the life of a batch, so' +
        ' a page boundary cannot move while a client reads. `nextCursor` is' +
        ' `null` on the last page.',
    }),
    ApiParam({ name: 'id', description: 'The batch id.', format: 'uuid' }),
    ApiQuery({
      name: 'status',
      required: false,
      // Listed from the schema, like everything else here: a documented value
      // the validator rejects is worse than no documentation at all.
      enum: recordStatusSchema.options,
      description: 'Return only records in this status. Omit for all of them.',
    }),
    ApiQuery({
      name: 'limit',
      required: false,
      schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
    }),
    ApiQuery({
      name: 'after',
      required: false,
      schema: { type: 'integer', minimum: 0 },
      description: 'The `nextCursor` from the previous page.',
    }),
    ApiResponse({
      status: 200,
      description: 'One page of jobs.',
      schema: openApiSchema(jobPageResponseSchema),
    }),
    ApiResponse({
      status: 400,
      ...error('The query could not be answered; names the permitted values.'),
    }),
    ApiResponse({ status: 404, ...error('No batch with that id.') }),
  );
