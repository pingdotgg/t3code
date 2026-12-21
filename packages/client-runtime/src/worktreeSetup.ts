import type { OrchestrationV2Run, WorktreeSetupSnapshot } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

type SetupRun = Pick<OrchestrationV2Run, "startedAt" | "status" | "userMessageId" | "requestedAt">;

export function resolveVisibleWorktreeSetup(input: {
  live: WorktreeSetupSnapshot | null;
  recorded: WorktreeSetupSnapshot | null;
  runs: ReadonlyArray<SetupRun>;
  /** User messages the client shows or has submitted, including optimistic and steering sends. */
  userMessages: ReadonlyArray<{ readonly id: string; readonly createdAt: string }>;
}): WorktreeSetupSnapshot | null {
  const snapshot =
    input.live && (!input.recorded || input.live.sequence >= input.recorded.sequence)
      ? input.live
      : input.recorded;
  if (!snapshot) return null;
  if (snapshot.phase === "running") return snapshot;
  const sentAt = new Map(input.userMessages.map((message) => [message.id, message.createdAt]));
  for (const run of input.runs) {
    // Queued follow-ups live in the queue, not the transcript.
    if (run.status === "queued" && !sentAt.has(run.userMessageId)) {
      sentAt.set(run.userMessageId, DateTime.formatIso(run.requestedAt));
    }
  }
  const latestFollowUp =
    sentAt.size > 1 ? Math.max(...[...sentAt.values()].map((at) => Date.parse(at))) : null;
  if (latestFollowUp !== null && !worktreeSetupSettledAfter(snapshot, latestFollowUp)) return null;
  if (snapshot.phase !== "done") return snapshot;
  if (!input.runs.some((run) => run.startedAt !== null)) return snapshot;
  return snapshot.stages.some((stage) => stage.status === "failed") ? snapshot : null;
}

/**
 * The follow-up turn (index into `userMessagesSentAt`, oldest first) that a handed-off setup
 * settled in, or -1 when it settled during the first turn.
 */
export function worktreeSetupSettledTurn(
  snapshot: WorktreeSetupSnapshot,
  userMessagesSentAt: ReadonlyArray<string>,
): number {
  return userMessagesSentAt.findLastIndex(
    (sentAt, turn) => turn > 0 && worktreeSetupSettledAfter(snapshot, sentAt),
  );
}

function worktreeSetupSettledAfter(
  snapshot: WorktreeSetupSnapshot,
  sentAt: string | number,
): boolean {
  const sent = typeof sentAt === "number" ? sentAt : Date.parse(sentAt);
  return snapshot.endedAt !== null && Date.parse(snapshot.endedAt) > sent;
}

/**
 * Every first send defers its start; only a run that creates a worktree has one to set up.
 * A root launch and an existing folder (a No project thread's own Scratch folder) have none, and a
 * reused worktree reports its setup through its snapshot instead.
 */
export function runPreparesWorkspace(
  run: Pick<OrchestrationV2Run, "status" | "workspacePreparation">,
): boolean {
  return run.status === "preparing" && run.workspacePreparation?.type === "worktree";
}

export function worktreeSetupAgentStarted(snapshot: WorktreeSetupSnapshot): boolean {
  return snapshot.stages.some((stage) => stage.id === "agent" && stage.status === "done");
}

export interface HeldWorktreeSetup {
  readonly snapshot: WorktreeSetupSnapshot;
  readonly released: boolean;
}

// The tracker restarts sequences once it drops a finished setup, so sequences only order
// snapshots of the same attempt.
export function holdWorktreeSetupSnapshot(
  held: HeldWorktreeSetup | null,
  latest: WorktreeSetupSnapshot | null,
): HeldWorktreeSetup | null {
  if (latest === null) {
    // The server only drops a snapshot after setup ends, so a held running one is stale.
    if (!held || held.snapshot.phase === "running") return null;
    return held.released ? held : { ...held, released: true };
  }
  if (held?.snapshot === latest && !held.released) return held;
  return held &&
    !held.released &&
    held.snapshot.threadId === latest.threadId &&
    held.snapshot.attemptId === latest.attemptId &&
    held.snapshot.sequence > latest.sequence
    ? held
    : { snapshot: latest, released: false };
}
