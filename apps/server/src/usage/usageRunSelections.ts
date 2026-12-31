import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

/**
 * Match a batch of turns by thread_id, run_id and attempt_id. The first running
 * event precedes steering changes and can outlive the run projection. A missing
 * selection there must not fall through to a later event.
 */
export function withRunSelections(
  sql: SqlClient.SqlClient,
  turns: Statement.Fragment,
  needsSelection: Statement.Fragment = sql`1`,
) {
  return sql`
    WITH matched AS MATERIALIZED (${turns}),
    selection_attempts AS MATERIALIZED (
      SELECT thread_id, attempt_id
      FROM matched
      WHERE thread_id IS NOT NULL AND attempt_id IS NOT NULL AND ${needsSelection}
    ),
    matched_streams AS MATERIALIZED (
      SELECT DISTINCT thread_id FROM selection_attempts
    ),
    first_running_selections AS MATERIALIZED (
      SELECT
        thread_id,
        run_id,
        attempt_id,
        selection_json
      FROM (
        SELECT
          event.stream_id AS thread_id,
          json_extract(event.payload_json, '$.id') AS run_id,
          json_extract(event.payload_json, '$.activeAttemptId') AS attempt_id,
          json_extract(event.payload_json, '$.modelSelection') AS selection_json,
          ROW_NUMBER() OVER (
            PARTITION BY
              event.stream_id,
              json_extract(event.payload_json, '$.id'),
              json_extract(event.payload_json, '$.activeAttemptId')
            ORDER BY event.sequence ASC
          ) AS rn
        FROM matched_streams
        -- Force matched_streams outer so SQLite seeks each matched thread's run.updated events.
        CROSS JOIN orchestration_events AS event
          INDEXED BY orchestration_events_v2_run_updated_idx
        WHERE event.aggregate_kind = 'thread'
          AND event.stream_id = matched_streams.thread_id
          AND event.application_event_version = 2
          AND event.event_type = 'run.updated'
          AND json_extract(event.payload_json, '$.status') = 'running'
          AND json_extract(event.payload_json, '$.activeAttemptId') IN (
            SELECT attempt_id FROM selection_attempts
          )
      )
      WHERE rn = 1
    )
  `;
}
