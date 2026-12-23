import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";

/** Whether a finished remote task still has to be stopped there. */
export const owesStopThere = (task: OrchestrationV2Subagent) =>
  task.remoteChild?.stoppedThere === false ||
  ((task.status === "cancelled" || task.status === "interrupted") &&
    task.remoteChild?.stoppedThere !== true);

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

/**
 * A finished remote delegated task whose thread there a later run may continue. A partial index
 * on when these finished lets startup seek the recent ones; it is used only for this same text.
 */
export const CONTINUABLE_REMOTE_DELEGATED_TASK = `${REMOTE_DELEGATED_TASK_CONDITION}
  AND json_type(payload_json, '$.remoteChild.followsAfterRunId') = 'text'`;
export const REMOTE_DELEGATED_TASK_COMPLETED_AT = `json_extract(payload_json, '$.completedAt')`;
