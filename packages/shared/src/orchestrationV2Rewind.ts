import { CheckpointId, CheckpointRef } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Checkpoint,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";

type RewindProjection = Pick<OrchestrationV2ThreadProjection, "checkpoints"> &
  Partial<Pick<OrchestrationV2ThreadProjection, "runs" | "nodes" | "checkpointScopes">> & {
    readonly thread?: Pick<OrchestrationV2ThreadProjection["thread"], "activeProviderThreadId">;
  };

// Older failed runs have no file capture. Their persisted conversation position still exists.
export function conversationRewindCheckpoints(
  projection: RewindProjection,
): ReadonlyArray<OrchestrationV2Checkpoint> {
  const recorded = new Set(projection.checkpoints.map((checkpoint) => checkpoint.runId));
  const missing: OrchestrationV2Checkpoint[] = [];
  for (const run of projection.runs ?? []) {
    if (run.status !== "failed" || recorded.has(run.id) || run.rootNodeId === null) continue;
    const node = projection.nodes?.find((candidate) => candidate.id === run.rootNodeId);
    const scope = projection.checkpointScopes?.find(
      (candidate) => candidate.id === node?.checkpointScopeId,
    );
    if (!scope || typeof scope.repositoryPath === "string") continue;
    const baseline = projection.checkpoints.find(
      (checkpoint) =>
        checkpoint.scopeId === scope.id &&
        checkpoint.ordinalWithinScope === run.ordinal &&
        checkpoint.appRunOrdinal === null,
    );
    // A baseline at a provider handoff belongs to the destination conversation.
    if (
      projection.thread?.activeProviderThreadId != null &&
      run.providerThreadId != null &&
      projection.thread.activeProviderThreadId !== run.providerThreadId
    ) {
      continue;
    }
    missing.push({
      id: baseline?.id ?? CheckpointId.make(`checkpoint:conversation:${run.id}`),
      threadId: run.threadId,
      scopeId: scope.id,
      runId: run.id,
      nodeId: run.rootNodeId,
      parentCheckpointId: null,
      ordinalWithinScope: run.ordinal,
      appRunOrdinal: run.ordinal,
      ref: baseline?.ref ?? CheckpointRef.make(`conversation:${run.id}`),
      status: baseline?.status ?? "missing",
      conversationOnly: true,
      files: baseline?.files ?? [],
      ...(baseline?.filesTotal === undefined ? {} : { filesTotal: baseline.filesTotal }),
      capturedAt: run.completedAt ?? run.requestedAt,
    });
  }
  if (missing.length === 0) return projection.checkpoints;
  const replaced = new Set(missing.map((checkpoint) => checkpoint.id));
  return [
    ...projection.checkpoints.filter((checkpoint) => !replaced.has(checkpoint.id)),
    ...missing,
  ];
}
