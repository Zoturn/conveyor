# batch-status

## Purpose

Defines what a client can learn about a batch after submitting it: the status model, the
progress counts, and how an individual failed record is found so that it can be acted on.

## ADDED Requirements

### Requirement: Batch status model

A batch SHALL always be in exactly one of these states: `pending` (persisted, not yet started),
`processing` (at least one record terminal or in flight, not all terminal), `completed` (all
records enriched) or `completed_with_failures` (all records terminal, at least one failed).

#### Scenario: Progression through states

- **WHEN** a batch is accepted, starts processing and then finishes with every record enriched
- **THEN** its reported state moves `pending` to `processing` to `completed`, never backwards

#### Scenario: Terminal state with failures

- **WHEN** every record is terminal and at least one failed permanently
- **THEN** the batch's state is `completed_with_failures`

### Requirement: Batch progress is queryable

The system SHALL expose a batch's state together with its total record count and the count of
records in each status, so a client can show progress without listing every record.

#### Scenario: Counts returned for a batch

- **WHEN** a client requests a batch mid-run
- **THEN** the response reports its state, total records, and counts of pending, in-flight,
  enriched and failed records
- **AND** those counts sum to the total

#### Scenario: Unknown batch

- **WHEN** a client requests a batch id that does not exist
- **THEN** the response is `404 Not Found`

### Requirement: Jobs are individually listable

The system SHALL expose a batch's jobs as a paginated list, filterable by status, each entry
carrying the record's position, its status, its attempt count and the last error if it has one.

#### Scenario: Listing only failed jobs

- **WHEN** a client lists a batch's jobs filtered to failed
- **THEN** only failed entries are returned, each with its record position, attempt count and
  last error message

#### Scenario: Listing is paginated

- **WHEN** a batch has more jobs than the page size
- **THEN** the response returns one page and the means to request the next

#### Scenario: Filter value is validated

- **WHEN** a client filters by a status value that is not part of the status model
- **THEN** the response is `400 Bad Request` naming the permitted values
