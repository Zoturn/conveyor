#!/usr/bin/env node
// End-to-end verification of the composed stack.
//
//   pnpm verify:pipeline
//
// Three things are checked against real containers, in order, and each one
// prints what it asserted:
//
//   1. a thousand-row CSV reaches `completed` with counts matching the file
//   2. the same bytes under the same key return the original id and queue
//      nothing new
//   3. a worker killed with SIGTERM mid-batch, then restarted, still finishes
//      the batch with exactly one result per record
//
// This exists as a committed script rather than a list of commands in a
// document because a verification nobody can re-run is not a verification. It
// talks to the stack the way a client would - HTTP for everything the service
// offers, and `docker compose exec` only for the two facts the service does not
// expose about itself (row counts and queue depth).
//
// It is destructive: it brings the stack down with its volumes at the start, so
// every run begins from an empty database and an empty queue. Do not point it
// at anything you care about.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const exec = promisify(execFile);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COMPOSE_FILE = path.join(ROOT, 'infra', 'docker-compose.yml');
const API = 'http://127.0.0.1:3000';

/** Records per batch. Large enough that phase 3 has a window to interrupt. */
const RECORD_COUNT = 1_000;

/** What the counts must read once a batch of that size has finished cleanly. */
const ALL_ENRICHED = {
  pending: 0,
  inFlight: 0,
  enriched: RECORD_COUNT,
  failed: 0,
};

let failures = 0;

// --- plumbing ---------------------------------------------------------------

/**
 * Run a command and return its stdout.
 *
 * Asynchronous, and that is not a style preference. `spawnSync` blocks the event
 * loop for as long as the child runs, and a `docker compose exec` takes a second
 * or two. Meanwhile this script holds a keep-alive connection to the API open:
 * the server closes it after five idle seconds, nothing here is running to
 * notice, and the next `fetch` goes out on a dead socket and fails with nothing
 * but "fetch failed". Blocking the loop was costing a phase.
 */
async function run(command, args) {
  try {
    const { stdout } = await exec(command, args, { cwd: ROOT, shell: false });

    return stdout.trim();
  } catch (error) {
    throw new Error(
      `${command} ${args.join(' ')} failed: ${error.message}\n` +
        `${error.stdout ?? ''}${error.stderr ?? ''}`,
    );
  }
}

const compose = async (...args) =>
  await run('docker', ['compose', '-f', COMPOSE_FILE, ...args]);

/** A number the service does not report about itself: a row count. */
const count = async (sql) =>
  Number(
    await compose(
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      'conveyor',
      '-d',
      'conveyor',
      '-tAc',
      sql,
    ),
  );

/**
 * Every job the queue is holding, by state.
 *
 * Read from Redis rather than through BullMQ because this script has no
 * dependencies and does not get to import the queue's client. The key layout is
 * BullMQ's: lists for `wait` and `active`, sorted sets for the rest.
 */
async function queueDepth() {
  const key = (name) => `conveyor:queue:enrichment:${name}`;
  const redis = async (...args) =>
    Number(await compose('exec', '-T', 'redis', 'redis-cli', ...args));

  const [wait, active, delayed, completed, failed] = await Promise.all([
    redis('LLEN', key('wait')),
    redis('LLEN', key('active')),
    redis('ZCARD', key('delayed')),
    redis('ZCARD', key('completed')),
    redis('ZCARD', key('failed')),
  ]);

  return { wait, active, delayed, completed, failed };
}

const total = (depth) => Object.values(depth).reduce((sum, n) => sum + n, 0);

/**
 * Poll until something is true, or give up and say what was being waited for.
 *
 * A local copy of `@conveyor/testing`'s `until`, which is the same fifteen
 * lines. That package is TypeScript compiled to `dist` and is not a dependency
 * of the workspace root, so importing it here would mean adding one to run a
 * script - a heavier change than the duplication it removes.
 */
async function until(what, predicate, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const answer = await predicate();
    if (answer) {
      return answer;
    }

    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${String(timeoutMs)}ms waiting for: ${what}`,
      );
    }

    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) {
    failures += 1;
  }

  const shown = typeof actual === 'object' ? JSON.stringify(actual) : actual;
  console.log(
    `  ${ok ? 'ok  ' : 'FAIL'} ${label}: ${String(shown)}` +
      (ok ? '' : ` (expected ${JSON.stringify(expected)})`),
  );
}

// --- the service, as a client sees it ---------------------------------------

/** The same shape the API's own test harness builds, so one format is tested. */
function csv(recordCount, tag) {
  const rows = Array.from(
    { length: recordCount },
    (_unused, index) =>
      `${tag}-row${String(index)}@example.test,Name ${String(index)},x.test`,
  );

  return ['email,name,companyDomain', ...rows].join('\n');
}

async function upload(body, key) {
  const form = new FormData();
  form.append('file', new Blob([body], { type: 'text/csv' }), 'records.csv');

  const response = await fetch(`${API}/v1/batches`, {
    method: 'POST',
    headers: { 'Idempotency-Key': key },
    body: form,
  });

  return { status: response.status, body: await response.json() };
}

async function status(batchId) {
  const response = await fetch(`${API}/v1/batches/${batchId}`);
  if (!response.ok) {
    throw new Error(
      `GET /v1/batches/${batchId} answered ${String(response.status)}`,
    );
  }

  return await response.json();
}

/**
 * Wait for a batch to stop moving.
 *
 * Settles on either terminal state and returns the body, so a phase that
 * expected `completed` reports the one it actually got rather than timing out
 * with nothing to show.
 */
async function untilSettled(batchId, what) {
  return await until(what, async () => {
    const current = await status(batchId);

    return current.state === 'completed' ||
      current.state === 'completed_with_failures'
      ? current
      : false;
  });
}

/** How many results exist for one batch, joined back through its records. */
const resultsFor = async (batchId, column = '*') =>
  await count(
    `select count(${column}) from enrichment_results r
     join batch_records b on b.id = r.batch_record_id
     where b.batch_id = '${batchId}'`,
  );

/** How many records the intake wrote for one batch. */
const recordsFor = async (batchId) =>
  await count(
    `select count(*) from batch_records where batch_id = '${batchId}'`,
  );

// --- phases -----------------------------------------------------------------

async function startStack() {
  console.log('Bringing the stack up from clean (this builds the images)...');
  await compose('down', '--volumes', '--remove-orphans');
  await compose('up', '-d', '--build');

  // Readiness, not liveness: liveness answers before Postgres and Redis have
  // been checked, which is the whole point of having both.
  await until('the API to report ready', async () => {
    try {
      const response = await fetch(`${API}/health/ready`);

      return response.status === 200;
    } catch {
      return false;
    }
  });
  console.log('Stack is up and the API reports ready.\n');
}

async function phaseOne() {
  console.log(`8.1 - ${String(RECORD_COUNT)} rows through the composed stack`);
  const body = csv(RECORD_COUNT, 'run1');
  const accepted = await upload(body, 'verify-pipeline-1');
  check('upload accepted', accepted.status, 202);

  const batchId = accepted.body.id;
  const final = await untilSettled(
    batchId,
    'the batch to reach a terminal state',
  );

  check('batch state', final.state, 'completed');
  check('total recorded at intake', final.totalRecords, RECORD_COUNT);
  check('counts', final.counts, ALL_ENRICHED);
  check('rows stored', await recordsFor(batchId), RECORD_COUNT);
  check('results stored', await resultsFor(batchId), RECORD_COUNT);

  console.log('');

  return { batchId, body };
}

async function phaseTwo({ batchId, body }) {
  console.log('8.2 - the same file, the same key');
  const before = await queueDepth();

  const again = await upload(body, 'verify-pipeline-1');
  check('status is 200, not 202', again.status, 200);
  check('same batch id returned', again.body.id, batchId);

  const after = await queueDepth();
  check('queue job count unchanged', total(after), total(before));
  check('no new records written', await recordsFor(batchId), RECORD_COUNT);
  check(
    'still one batch for this key',
    await count(
      `select count(*) from batches where idempotency_key = 'verify-pipeline-1'`,
    ),
    1,
  );

  console.log('');
}

async function phaseThree() {
  console.log('8.3 - SIGTERM to the worker, mid-batch');
  const accepted = await upload(csv(RECORD_COUNT, 'run3'), 'verify-pipeline-3');
  check('upload accepted', accepted.status, 202);
  const batchId = accepted.body.id;

  // Wait until the batch is demonstrably in progress - some records done, some
  // not yet - so the signal lands on real work. Without this the phase could
  // "pass" by killing an idle worker after the batch had already finished,
  // which proves nothing at all.
  const inProgress = await until(
    'the batch to be partly enriched and partly outstanding',
    async () => {
      const current = await status(batchId);
      const { enriched, pending, inFlight } = current.counts;

      return enriched > 0 && pending + inFlight > 0 ? current : false;
    },
    60_000,
  );
  console.log(`  .... interrupting at ${JSON.stringify(inProgress.counts)}`);
  check(
    'batch was still running when signalled',
    inProgress.state,
    'processing',
  );

  // `kill -s SIGTERM` rather than `stop`: compose's stop sends the same signal
  // but gives the container 10 seconds before SIGKILL, and this stack's
  // SHUTDOWN_GRACE_MS is 30 000 - so `stop` would cut the drain short and test
  // the kill rather than the drain.
  await compose('kill', '-s', 'SIGTERM', 'worker');
  await until(
    'the worker container to exit',
    async () => {
      const running = await compose('ps', '--status', 'running', '--services');

      return !running.split('\n').includes('worker');
    },
    60_000,
  );
  console.log('  .... worker drained and exited');

  const halfway = await status(batchId);
  console.log(`  .... with the worker down: ${JSON.stringify(halfway.counts)}`);

  await compose('up', '-d', 'worker');
  console.log('  .... worker restarted');

  const final = await untilSettled(
    batchId,
    'the batch to finish after the restart',
  );

  check('batch state after the restart', final.state, 'completed');
  check('counts', final.counts, ALL_ENRICHED);

  // The assertion the task asks for: exactly one result per record. Fewer means
  // the interruption lost work; more would mean the retry duplicated it, which
  // is what `UNIQUE (batch_record_id)` exists to make impossible.
  check(
    'result rows equal record count exactly',
    await resultsFor(batchId),
    RECORD_COUNT,
  );
  check(
    'one result per record, none shared',
    await resultsFor(batchId, 'distinct r.batch_record_id'),
    RECORD_COUNT,
  );

  // Not an assertion: a record enriched twice would still be one row, so the
  // attempt count is the only place a re-run shows up at all. Printed because
  // it says whether the drain finished its work or the stalled check had to
  // recover it, and both are legitimate outcomes of the same signal.
  const retried = await count(
    `select count(*) from batch_records
     where batch_id = '${batchId}' and attempts > 1`,
  );
  console.log(
    `  .... records that needed more than one attempt: ${String(retried)}`,
  );

  console.log('');
}

// --- main -------------------------------------------------------------------

try {
  await startStack();
  const first = await phaseOne();
  await phaseTwo(first);
  await phaseThree();
} catch (error) {
  console.error(`\nVerification stopped: ${error.message}`);
  process.exitCode = 1;
}

if (failures > 0) {
  console.error(`${String(failures)} assertion(s) failed.`);
  process.exitCode = 1;
} else if (process.exitCode !== 1) {
  console.log('All phases passed.');
}

console.log(
  '\nThe stack is still running. `docker compose -f infra/docker-compose.yml down -v` clears it.',
);
