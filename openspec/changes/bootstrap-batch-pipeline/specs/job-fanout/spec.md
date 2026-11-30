# job-fanout

## Purpose

Defines how a persisted batch becomes many independent units of work: how a job is identified,
how often it may be retried, where it goes when it cannot succeed, and what happens to work in
flight when a worker is told to stop.

## ADDED Requirements

### Requirement: One job per record

The system SHALL enqueue exactly one enrichment job per persisted record, after the batch
transaction commits. The number of jobs enqueued SHALL equal the batch's record count.

#### Scenario: Fan-out matches record count

- **WHEN** a batch of 5000 records is accepted
- **THEN** 5000 enrichment jobs exist for that batch
- **AND** each job identifies exactly one record

### Requirement: Stable job identity

The system SHALL derive each job's identifier from the batch id and the record's position, so
the same record always maps to the same job id. Enqueueing a job whose id already exists SHALL
be a no-op rather than a second job.

#### Scenario: Re-running fan-out enqueues nothing new

- **WHEN** fan-out is executed a second time for a batch that was already fanned out
- **THEN** no additional jobs are created and no record is processed twice as a result

#### Scenario: Crash between commit and enqueue is recoverable

- **WHEN** the process dies after the batch commits but before all jobs are enqueued
- **THEN** re-running fan-out for that batch enqueues only the missing jobs

### Requirement: Bounded retry with exponential backoff

The system SHALL retry a failed job with exponentially increasing delays up to a configured
maximum number of attempts. Each attempt SHALL be recorded so the attempt count is externally
visible.

#### Scenario: Transient failure succeeds on retry

- **WHEN** a job fails once with a retriable error and succeeds on its second attempt
- **THEN** the record ends in the enriched state and reports two attempts

#### Scenario: Backoff grows between attempts

- **WHEN** a job fails repeatedly with retriable errors
- **THEN** the delay before each successive attempt is longer than the one before it

#### Scenario: Non-retriable failure is not retried

- **WHEN** a job fails with an error classified as non-retriable
- **THEN** no further attempt is made and the record is marked failed immediately

### Requirement: Dead-letter queue for exhausted jobs

A job that exhausts its attempts SHALL be moved to a dead-letter queue, retaining its payload,
its attempt count and the last error. A dead-lettered job SHALL NOT be retried automatically and
SHALL NOT prevent its batch from reaching a terminal state.

#### Scenario: Exhausted job is dead-lettered

- **WHEN** a job fails on its final permitted attempt
- **THEN** it is present in the dead-letter queue with its last error and attempt count
- **AND** its record is reported as failed

#### Scenario: A poisoned job does not stall the batch

- **WHEN** one record of a batch dead-letters while the rest succeed
- **THEN** the batch still reaches a terminal state, reporting one failed record

### Requirement: Backpressure when producers outrun workers

The system SHALL refuse new uploads while the queue's depth exceeds a configured threshold,
responding `429 Too Many Requests` with a `Retry-After` header, rather than accepting work it
cannot hold.

#### Scenario: Upload rejected under queue pressure

- **WHEN** the enrichment queue's depth is above the configured threshold and a new upload
  arrives
- **THEN** the response is `429 Too Many Requests` with `Retry-After`
- **AND** no batch is persisted

#### Scenario: Accepting resumes when the queue drains

- **WHEN** queue depth falls back below the threshold
- **THEN** uploads are accepted again without operator intervention

### Requirement: Graceful shutdown preserves in-flight work

On `SIGTERM` a worker SHALL stop claiming new jobs, finish the jobs it already holds within a
configured grace period, and release any job it could not finish so another worker can claim it.
No job SHALL be silently lost by a shutdown.

#### Scenario: In-flight job finishes before exit

- **WHEN** a worker holding one in-flight job receives `SIGTERM`
- **THEN** it claims no further jobs, completes that job, and exits reporting success

#### Scenario: Unfinished job returns to the queue

- **WHEN** an in-flight job cannot finish within the grace period
- **THEN** the worker exits and the job becomes claimable again
- **AND** the record is eventually processed by another worker without duplicate results

#### Scenario: The API stops accepting during shutdown

- **WHEN** the API process receives `SIGTERM`
- **THEN** it fails readiness, stops accepting new uploads, finishes in-flight requests, and
  closes its database and queue connections
