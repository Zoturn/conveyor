import { parse } from 'csv-parse';
import { uploadedRecordSchema } from '@conveyor/contracts';
import type { RowError, UploadedRecord } from '@conveyor/contracts';
import {
  describeCause,
  IntakeException,
  invalidUpload,
  tooManyRecords,
} from './intake-errors';
import type { UploadFile } from './upload-stream';

/**
 * A row as the file gave it, before the schema has an opinion.
 *
 * `position` is the record's zero-based index among records, not its line in
 * the file. It has to be format-independent, because it is what
 * `enrichmentJobId` derives a job id from and what a client uses to find a
 * failed record - and a JSON array has no header line to offset against.
 * `sourceLine` carries the file line where there is one, so a CSV client can
 * still be pointed at the right line.
 */
interface RawRow {
  position: number;
  value: unknown;
  sourceLine?: number;
}

export interface ValidatedUpload {
  records: UploadedRecord[];
  /** Every invalid row, not just the reported ones. */
  invalidRowCount: number;
  /** Capped at the configured reporting limit. */
  invalidRows: RowError[];
}

export interface ValidationLimits {
  maxRecords: number;
  maxRowErrors: number;
}

/**
 * Read a CSV as a stream of rows.
 *
 * `relax_column_count` on purpose: a row with a missing or extra column is a
 * data problem, and letting the parser throw on it would answer with one
 * tokenizer message instead of the per-row report this endpoint promises. Let
 * it through and the schema says which field is missing, in the same bounded
 * list as every other bad row.
 */
async function* csvRows(file: UploadFile): AsyncGenerator<RawRow> {
  const parser = parse({
    columns: true,
    bom: true,
    skip_empty_lines: true,
    relax_column_count: true,
    info: true,
  });

  // Two ways the upstream stream can fail, and both have to be handled or the
  // iteration below never ends.
  //
  // `pipe` does not forward errors, so a failure that happens while we are
  // reading has to be pushed into the parser by hand - otherwise the parser
  // just stops receiving data, its readable side never ends, and `for await`
  // waits forever.
  file.content.on('error', (error: Error) => {
    parser.destroy(error);
  });

  // And a failure that happened *before* we got here would never reach that
  // listener at all, because the stream has already emitted its error. An
  // oversized upload fails on its first chunk, which is before this function
  // exists. So ask.
  const alreadyFailed = file.failure();
  if (alreadyFailed) {
    parser.destroy(alreadyFailed);
  } else {
    file.content.pipe(parser);
  }

  let position = 0;
  try {
    for await (const entry of parser) {
      const { record, info } = entry as {
        record: unknown;
        info: { lines: number };
      };
      yield { position, value: record, sourceLine: info.lines };
      position += 1;
    }
  } catch (error) {
    // A refusal raised upstream - the size limit, say - must stay what it is;
    // anything else here is the CSV failing to tokenize at all.
    if (error instanceof IntakeException) {
      throw error;
    }
    throw invalidUpload(`the CSV could not be read (${describeCause(error)})`);
  }
}

/**
 * Read a JSON array of records.
 *
 * Buffered rather than streamed, which is a deliberate departure from the
 * design note's "parsed as a stream" for both formats. A JSON array cannot be
 * validated incrementally without a streaming JSON parser, and the byte limit
 * has already been enforced by the transform these bytes came through - so the
 * buffer is bounded by `UPLOAD_MAX_BYTES` before this function sees anything.
 * Adding a streaming JSON parser would buy nothing under that ceiling.
 */
async function* jsonRows(file: UploadFile): AsyncGenerator<RawRow> {
  // Same reason as the CSV path: iterating a stream that has already errored
  // is not something to find out about by waiting.
  const alreadyFailed = file.failure();
  if (alreadyFailed) {
    throw alreadyFailed;
  }

  const chunks: Buffer[] = [];
  for await (const chunk of file.content) {
    chunks.push(chunk as Buffer);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    throw invalidUpload(
      `the JSON could not be parsed (${describeCause(error)})`,
    );
  }

  if (!Array.isArray(parsed)) {
    throw invalidUpload(
      'the JSON file must hold an array of record objects at its top level',
    );
  }

  for (const [position, value] of parsed.entries()) {
    yield { position, value };
  }
}

/** How a zod issue reads in a row error: the field, then what is wrong with it. */
function describeIssues(error: {
  issues: readonly { path: readonly PropertyKey[]; message: string }[];
}): string[] {
  return error.issues.map((issue) => {
    const field = issue.path.map(String).join('.');
    return field === '' ? issue.message : `${field}: ${issue.message}`;
  });
}

/**
 * Validate every row, and keep only what is still useful.
 *
 * The whole file is read even after the first failure, because the response has
 * to report the *total* number of invalid rows - a client told it had 100 bad
 * rows when it had 100,000 would fix a hundred and resubmit. Only the first N
 * are described.
 *
 * Once a row has failed, the valid records stop being accumulated: the upload
 * is already going to be rejected, so holding 50,000 objects that nobody will
 * insert is pure memory for no purpose.
 */
export async function validateUpload(
  file: UploadFile,
  limits: ValidationLimits,
): Promise<ValidatedUpload> {
  const rows = file.format === 'csv' ? csvRows(file) : jsonRows(file);

  const records: UploadedRecord[] = [];
  const invalidRows: RowError[] = [];
  let invalidRowCount = 0;
  let seen = 0;

  try {
    for await (const row of rows) {
      seen += 1;
      if (seen > limits.maxRecords) {
        throw tooManyRecords(limits.maxRecords);
      }

      const result = uploadedRecordSchema.safeParse(row.value);
      if (result.success) {
        if (invalidRowCount === 0) {
          records.push(result.data);
        }
        continue;
      }

      invalidRowCount += 1;
      if (invalidRows.length < limits.maxRowErrors) {
        invalidRows.push({
          position: row.position,
          issues: describeIssues(result.error),
        });
      }
    }
  } catch (error) {
    // The multipart layer's verdict still outranks the parser's: an oversized
    // upload is truncated, and a truncated CSV usually fails to tokenize, so
    // the parser's complaint would be "the CSV could not be read" when the
    // honest answer is "it was too big".
    //
    // But this asks rather than awaits, and the difference is the whole bug it
    // replaces. Leaving the loop early destroys the parser, so nothing drains
    // the upload any more, so busboy stops on backpressure and never reports
    // the body closed - and `settled` only resolves when it does. Awaiting it
    // here waits for an event that can no longer happen, and the request gets
    // no answer at all. `failure` is readable now, without waiting.
    const upstream = file.failure();
    if (upstream) {
      throw upstream;
    }

    file.abandon();
    throw error;
  }

  // A clean parse is still only half the question: whether the request was one
  // file is not knowable until the body ends. Nothing is persisted before this
  // resolves. See `UploadFile.settled`.
  await file.settled;

  return { records, invalidRowCount, invalidRows };
}
