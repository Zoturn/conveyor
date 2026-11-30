# record-enrichment

## Purpose

Defines what happens to a single record when its job runs: the call to the external provider,
the durable outcome that call produces, and the rule that makes running the same job twice
harmless rather than duplicating data.

## ADDED Requirements

### Requirement: Enrichment call per record

For each job the system SHALL call the external enrichment provider once with the record's
payload, under a configured request timeout, and SHALL persist the provider's response as that
record's enrichment result.

#### Scenario: Successful enrichment is persisted

- **WHEN** the provider returns a successful response for a record
- **THEN** the response is stored as that record's enrichment result
- **AND** the record's status becomes enriched

#### Scenario: Call exceeds the timeout

- **WHEN** the provider does not respond within the configured timeout
- **THEN** the attempt fails as a retriable error and the connection is released

### Requirement: Repeat execution is safe

Job execution is at-least-once: a job MAY run more than once after a crash, a lost
acknowledgement or a manual retry. A repeated execution for the same record SHALL leave exactly
one enrichment result, enforced by the storage layer rather than by application timing.

#### Scenario: Duplicate execution yields one result

- **WHEN** the same job is executed twice concurrently
- **THEN** exactly one enrichment result exists for that record afterwards
- **AND** neither execution reports an unhandled error to the queue

#### Scenario: Re-running a completed job changes nothing

- **WHEN** a job for an already-enriched record runs again
- **THEN** the stored result and the record's status are unchanged

### Requirement: Failure classification

The system SHALL classify each provider failure as retriable or non-retriable, and SHALL base
the retry decision on that classification. Timeouts, connection errors, `429` and `5xx`
responses are retriable; `4xx` responses other than `429` are not.

#### Scenario: Provider rate limit is retried

- **WHEN** the provider responds `429`
- **THEN** the attempt is retriable and is scheduled again after backoff

#### Scenario: Rejected payload is not retried

- **WHEN** the provider responds `400` because the record's payload is unacceptable
- **THEN** the record fails permanently with the provider's reason recorded

### Requirement: Recorded failure detail

When a record fails, the system SHALL persist the attempt count and the last error's message
and classification, so a failed record can be diagnosed without reading process logs.

#### Scenario: Failed record carries its reason

- **WHEN** a record has failed permanently
- **THEN** its stored outcome includes the attempt count, the last error message and whether
  that error was retriable

### Requirement: Batch terminality

A batch SHALL reach a terminal state when every one of its records is terminal — enriched or
failed. One record's permanent failure SHALL NOT prevent the rest of the batch from completing.

#### Scenario: Batch completes with a partial failure

- **WHEN** 4998 of 5000 records are enriched and 2 have failed permanently
- **THEN** the batch is terminal and reports 4998 enriched and 2 failed
