import type { OrchestrationV2Run, WorktreeSetupSnapshot } from "@t3tools/contracts";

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
  if (input.followUpSent) return null;
  if (snapshot.phase !== "done") return snapshot;
  if (!input.runs.some((run) => run.startedAt !== null)) return snapshot;
  return snapshot.stages.some((stage) => stage.status === "failed") ? snapshot : null;
}

export function worktreeSetupAgentStarted(snapshot: WorktreeSetupSnapshot): boolean {
  return snapshot.stages.some((stage) => stage.id === "agent" && stage.status === "done");
}

/** `latest` is undefined until the server answers; null means it has no setup for the thread. */
export function resolveHeldWorktreeSetup(
  held: WorktreeSetupSnapshot | null,
  latest: WorktreeSetupSnapshot | null | undefined,
): WorktreeSetupSnapshot | null {
  if (latest === undefined) return held;
  // The server only drops a snapshot after setup ends, so a held running one is stale.
  if (latest === null) return held?.phase === "running" ? null : held;
  return held?.threadId === latest.threadId && held.sequence > latest.sequence ? held : latest;
}
