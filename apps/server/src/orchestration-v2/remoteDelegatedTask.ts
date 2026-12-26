/**
 * An app-owned subagent row for a task delegated to another environment: it has no child thread
 * here. The partial index on it is only used when the read spells this text the same way.
 */
export const REMOTE_DELEGATED_TASK_CONDITION = `origin = 'app_owned' AND child_thread_id IS NULL
  AND json_valid(payload_json) AND json_type(payload_json, '$.remoteChild') = 'object'`;

/**
 * A remote delegated task that startup recovery must follow again: still running there, or owing
 * a stop. It leads the index, so recovery seeks it; reads compare it with `= 1`.
 */
export const OPEN_REMOTE_DELEGATED_TASK = `(
  json_type(payload_json, '$.result') = 'null'
  OR (
    json_extract(payload_json, '$.status') IN ('cancelled', 'interrupted')
    AND json_type(payload_json, '$.remoteChild.stoppedThere') IS NOT 'true'
  )
  OR json_type(payload_json, '$.remoteChild.stoppedThere') = 'false'
)`;

/** A finished one whose run Retry there can still start, which recovery listens for again. */
export const RETRYABLE_REMOTE_DELEGATED_TASK_CONDITION = `${REMOTE_DELEGATED_TASK_CONDITION}
  AND json_type(payload_json, '$.remoteChild.retryable') = 'true'`;
