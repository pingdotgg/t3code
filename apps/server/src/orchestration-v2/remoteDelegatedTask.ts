/**
 * An app-owned subagent row for a task delegated to another environment: it has no child thread
 * here. The partial index on it is only used when the read spells this text the same way.
 */
export const REMOTE_DELEGATED_TASK_CONDITION = `origin = 'app_owned' AND child_thread_id IS NULL
  AND json_valid(payload_json) AND json_type(payload_json, '$.remoteChild') = 'object'`;
