# batch-intake

## Purpose

Defines how a client hands Conveyor a file of records: which uploads are accepted, how they are
validated, and the guarantee that submitting the same upload more than once produces one batch
rather than duplicated work.

## ADDED Requirements

### Requirement: Upload acceptance

The system SHALL accept a batch upload as a multipart request containing one CSV or JSON file,
and SHALL respond `202 Accepted` with a batch identifier once the batch is durably persisted.
Acceptance means the records are stored, not that they are processed.

#### Scenario: CSV upload accepted

- **WHEN** a client POSTs a well-formed CSV file whose rows all match the record schema
- **THEN** the response is `202 Accepted` with a batch id and the batch's initial state
- **AND** every row is persisted as a record of that batch before the response is sent

#### Scenario: JSON upload accepted

- **WHEN** a client POSTs a JSON file containing an array of record objects
- **THEN** it is accepted on the same terms as the equivalent CSV

#### Scenario: Unsupported file type rejected

- **WHEN** the uploaded file is neither CSV nor JSON
- **THEN** the response is `415 Unsupported Media Type` and nothing is persisted

#### Scenario: Oversized upload rejected

- **WHEN** the upload exceeds the configured maximum size or record count
- **THEN** the response is `413 Payload Too Large` naming the limit, and nothing is persisted

### Requirement: Row validation before acceptance

The system SHALL validate every row against the record schema before persisting anything, and
SHALL reject the whole upload if any row is invalid. A partially valid file is not accepted:
a client that discovers errors must fix the file and resubmit, so a batch never carries rows
whose meaning is unknown.

#### Scenario: One invalid row rejects the upload

- **WHEN** a 1000-row upload has an invalid value in row 417
- **THEN** the response is `422 Unprocessable Entity` listing the offending row numbers and the
  reason for each
- **AND** no batch, record or job exists afterwards

#### Scenario: Empty upload rejected

- **WHEN** the uploaded file parses to zero records
- **THEN** the response is `422 Unprocessable Entity` and nothing is persisted

#### Scenario: Error list is bounded

- **WHEN** an upload has more invalid rows than the configured reporting limit
- **THEN** the response reports the first N errors and the total count of invalid rows

### Requirement: Atomic batch persistence

The system SHALL persist a batch and all of its records in a single transaction, and SHALL
enqueue work only after that transaction commits. A failure during persistence SHALL leave no
partial batch behind.

#### Scenario: Persistence failure leaves nothing behind

- **WHEN** the database rejects the write midway through storing a batch's records
- **THEN** the client receives a `5xx` error
- **AND** no batch, no records and no queued jobs exist for that upload

### Requirement: Duplicate upload idempotency

The system SHALL treat an upload as uniquely identified by the client's `Idempotency-Key`
header together with a hash of the uploaded bytes. Resubmitting an identical upload under the
same key SHALL return the original batch instead of creating a second one.

#### Scenario: Identical resubmission returns the original batch

- **WHEN** a client resubmits byte-identical content with the same `Idempotency-Key`
- **THEN** the response is `200 OK` with the original batch id
- **AND** no additional records or jobs are created

#### Scenario: Same key with different content is a conflict

- **WHEN** a client reuses an `Idempotency-Key` with different file content
- **THEN** the response is `409 Conflict` and the original batch is untouched

#### Scenario: Missing idempotency key is rejected

- **WHEN** an upload arrives without an `Idempotency-Key` header
- **THEN** the response is `400 Bad Request` naming the required header

#### Scenario: Same content under a new key is a new batch

- **WHEN** a client submits identical content with a different `Idempotency-Key`
- **THEN** a new batch is created, because the key is the client's statement that this is a
  separate submission

### Requirement: Record position is preserved

The system SHALL record each record's zero-based position in the uploaded file and SHALL keep
that position stable for the life of the batch, so that a failure can be traced back to a line
in the file the client sent.

#### Scenario: Position reported with a failed record

- **WHEN** a client inspects a failed record of a batch
- **THEN** the record reports the position it occupied in the original upload
