import {
  Controller,
  Headers,
  HttpStatus,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import type { BatchAcceptedResponse, Env } from '@conveyor/contracts';
import {
  BatchIntakeService,
  IDEMPOTENCY_HEADER,
} from './batch-intake.service';
import { idempotencyKeyRequired } from './intake-errors';
import { readUpload } from './upload-stream';
import { ApiBatchUpload } from './batches.openapi';

@Controller('v1/batches')
export class BatchesController {
  constructor(
    private readonly intake: BatchIntakeService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  /**
   * Accept one upload.
   *
   * `202` for a new batch and `200` for one that already existed, which is why
   * the status is set here rather than declared with `@HttpCode`: the two
   * answers carry the same body and differ only in whether this call created
   * anything. A client retrying a timed-out request cannot tell whether its
   * first attempt landed, and the status code is the answer.
   *
   * The key is checked before the body is touched. Reading ten megabytes only
   * to refuse the request for a missing header wastes the client's upload and
   * this process's time.
   */
  @Post()
  @ApiBatchUpload()
  async upload(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<BatchAcceptedResponse> {
    const key = idempotencyKey?.trim();
    if (key === undefined || key === '') {
      throw idempotencyKeyRequired(IDEMPOTENCY_HEADER);
    }

    const file = await readUpload({
      headers: request.headers,
      request,
      maxBytes: this.config.get('UPLOAD_MAX_BYTES', { infer: true }),
    });

    const { batch, duplicate } = await this.intake.accept(key, file);

    response.status(duplicate ? HttpStatus.OK : HttpStatus.ACCEPTED);

    return {
      id: batch.id,
      state: batch.state,
      totalRecords: batch.totalRecords,
      // A response is JSON and `Date` is not a JSON type, so the conversion
      // happens at the boundary that owns it rather than wherever someone
      // remembers. The contract says `z.iso.datetime()`; this is where that
      // becomes true.
      createdAt: batch.createdAt.toISOString(),
    };
  }
}
