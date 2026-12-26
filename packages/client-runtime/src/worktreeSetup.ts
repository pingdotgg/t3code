import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type { WorktreeSetupSnapshot } from "@t3tools/contracts/worktreeSetup";
import * as DateTime from "effect/DateTime";

type SetupRun = Pick<
  OrchestrationV2Run,
  "startedAt" | "status" | "userMessageId" | "requestedAt" | "workspacePreparation"
>;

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
  let ranInProjectFolder = false;
  for (const run of input.runs) {
    ranInProjectFolder ||= run.startedAt !== null && run.workspacePreparation?.type === "root";
    // Queued follow-ups live in the queue, not the transcript.
    if (run.status === "queued" && !sentAt.has(run.userMessageId)) {
      sentAt.set(run.userMessageId, DateTime.formatIso(run.requestedAt));
    }
  }
  const latestFollowUp =
    sentAt.size > 1 ? Math.max(...[...sentAt.values()].map((at) => Date.parse(at))) : null;
  if (latestFollowUp !== null && !worktreeSetupSettledAfter(snapshot, latestFollowUp)) return null;
  // Work locally moved the run to the project folder, so the ended setup no longer concerns it.
  if (snapshot.phase !== "done") return ranInProjectFolder ? null : snapshot;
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
