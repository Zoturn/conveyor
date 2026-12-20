import {
  Controller,
  Get,
  Headers,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  Res,
  StandardSchemaValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { jobListQuerySchema } from '@conveyor/contracts';
import type {
  BatchAcceptedResponse,
  BatchStatusResponse,
  Env,
  JobListQuery,
  JobPageResponse,
} from '@conveyor/contracts';
import {
  BatchIntakeService,
  IDEMPOTENCY_HEADER,
} from './batch-intake.service';
import {
  batchNotFound,
  idempotencyKeyRequired,
  invalidJobQuery,
  queueAtCapacity,
  serviceDraining,
} from './intake-errors';
import { AdmissionGate } from './admission-gate.service';
import { BatchQueryService } from './batch-query.service';
import { ShutdownState } from '../health/shutdown-state.service';
import { readUpload } from './upload-stream';
import {
  ApiBatchUpload,
  ApiBatchStatus,
  ApiJobListing,
} from './batches.openapi';

@Controller('v1/batches')
export class BatchesController {
  constructor(
    private readonly intake: BatchIntakeService,
    private readonly gate: AdmissionGate,
    private readonly queries: BatchQueryService,
    private readonly shutdown: ShutdownState,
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
   * The key and the queue's depth are both checked before the body is touched.
   * Reading ten megabytes only to refuse the request wastes the client's upload
   * and this process's time - and for the depth check that is the entire point:
   * a service shedding load should spend as little as possible on the requests
   * it sheds.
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

    // Checked before the queue's depth, and before the body, because a
    // draining process should spend nothing at all on work it will not do.
    // Failing readiness tells the orchestrator to stop routing here, but that
    // takes a moment to take effect and anything already in flight towards this
    // process still arrives - so the refusal has to exist as well as the
    // readiness signal.
    if (this.shutdown.draining) {
      request.resume();

      throw serviceDraining();
    }

    const retryAfter = await this.gate.retryAfterIfFull();
    if (retryAfter !== undefined) {
      // The body was never read, and an unread body keeps the socket open -
      // the same mechanism that stalls shutdown when an upload is abandoned
      // mid-stream. Draining it is what lets this connection finish.
      request.resume();
      response.setHeader('Retry-After', String(retryAfter));

      throw queueAtCapacity(retryAfter);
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
  /**
   * How far a batch has got.
   *
   * Five numbers rather than a list, because rendering a progress bar for a
   * 50 000-row batch should not mean paging through 50 000 rows to add them up.
   * The counts always sum to the total - every record is in exactly one status -
   * and the suite asserts that mid-run, where it could actually be wrong.
   */
  @Get(':id')
  @ApiBatchStatus()
  async status(@Param('id') id: string): Promise<BatchStatusResponse> {
    const status = await this.queries.status(id);

    if (status === undefined) {
      // 404 covers an id that never existed and one that is not a UUID at all.
      // They are the same answer to the only question being asked - is there a
      // batch here - and splitting them would tell an unauthenticated caller
      // what this service's ids look like, which is not information a 404 owes
      // anyone.
      throw batchNotFound(id);
    }

    return status;
  }

  /**
   * A batch's jobs, a page at a time.
   *
   * The query goes through the schema in `@conveyor/contracts`, with the
   * refusal routed to this API's own error envelope rather than Nest's default
   * shape - a client branching on `code` should not have to learn a second
   * error format for one endpoint. The permitted status values are named in
   * that refusal, read off the schema so the two cannot drift.
   */
  @Get(':id/jobs')
  @ApiJobListing()
  async jobs(
    @Param('id') id: string,
    @Query({
      schema: jobListQuerySchema,
      pipes: [
        new StandardSchemaValidationPipe({
          exceptionFactory: (issues) => invalidJobQuery(issues),
        }),
      ],
    })
    query: JobListQuery,
  ): Promise<JobPageResponse> {
    // Asked before the listing, so an unknown batch is a 404 rather than an
    // empty page. "No such batch" and "that batch has no failed records" are
    // different answers, and a client acting on the second one when the first
    // is true would wait for ever for work that is not coming.
    if (!(await this.queries.exists(id))) {
      throw batchNotFound(id);
    }

    return await this.queries.jobs(id, query);
  }

}
