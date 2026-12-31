import type {
  OrchestrationV2AppThread,
  OrchestrationV2LaunchRefusal,
  OrchestrationV2Run,
  OrchestrationV2StartFailure,
} from "@t3tools/contracts/orchestrationV2";
import type { RunAttemptId } from "@t3tools/contracts/baseSchemas";

/** Records why a run ended before its provider started a turn, and the delegated task it ran for. */
export function startFailureOf(input: {
  readonly run: Pick<OrchestrationV2Run, "delegatedTaskId">;
  readonly thread: Pick<OrchestrationV2AppThread, "lineage" | "forkedFrom"> | undefined;
  readonly stage: string;
  readonly attemptId: RunAttemptId;
  readonly refusal?: OrchestrationV2LaunchRefusal | undefined;
}): OrchestrationV2StartFailure {
  const { run, thread, stage, attemptId, refusal } = input;
  const taskId =
    run.delegatedTaskId ??
    (thread?.lineage.relationshipToParent === "subagent" && thread.forkedFrom?.type === "node"
      ? thread.forkedFrom.nodeId
      : undefined);
  return {
    stage,
    attemptId,
    ...(taskId === undefined ? {} : { taskId }),
    ...(refusal === undefined ? {} : { refusal }),
  };
}
