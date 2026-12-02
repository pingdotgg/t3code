import type { OrchestrationV2Run, WorktreeSetupSnapshot } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export function resolveVisibleWorktreeSetup(input: {
  live: WorktreeSetupSnapshot | null;
  recorded: WorktreeSetupSnapshot | null;
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "startedAt">>;
  followUpSent: boolean;
}): WorktreeSetupSnapshot | null {
  const snapshot =
    input.live && (!input.recorded || input.live.sequence >= input.recorded.sequence)
      ? input.live
      : input.recorded;
  if (!snapshot) return null;
  if (snapshot.phase === "running") return snapshot;
  if (input.followUpSent && !settledAfterLatestRunStarted(snapshot, input.runs)) return null;
  if (snapshot.phase !== "done") return snapshot;
  if (!input.runs.some((run) => run.startedAt !== null)) return snapshot;
  return snapshot.stages.some((stage) => stage.status === "failed") ? snapshot : null;
}

// Background setup can settle after a follow-up; that result has not been seen yet.
function settledAfterLatestRunStarted(
  snapshot: WorktreeSetupSnapshot,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "startedAt">>,
): boolean {
  if (snapshot.endedAt === null) return false;
  const endedAt = Date.parse(snapshot.endedAt);
  const starts = runs.flatMap((run) =>
    run.startedAt === null ? [] : [DateTime.toEpochMillis(run.startedAt)],
  );
  return starts.length > 0 && starts.every((startedAt) => startedAt < endedAt);
}

export function worktreeSetupAgentStarted(snapshot: WorktreeSetupSnapshot): boolean {
  return snapshot.stages.some((stage) => stage.id === "agent" && stage.status === "done");
}
