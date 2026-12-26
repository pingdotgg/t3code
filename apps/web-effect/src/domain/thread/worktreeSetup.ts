import { deriveThreadActivityRun } from "@t3tools/client-runtime/state/thread-execution";
import { workspacePreparationRetryRunIds } from "@t3tools/client-runtime/state/turn-item-presentation";
import {
  resolveVisibleWorktreeSetup,
  worktreeSetupAgentStarted,
  worktreeSetupSettledTurn,
} from "@t3tools/client-runtime/worktree-setup";
import { WorktreeSetupSnapshot } from "@t3tools/contracts/worktreeSetup";
import { type OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { ThreadRow } from "./timeline.ts";

/** A thread's worktree setup as its timeline and composer show it (apps/web useWorktreeSetup). */
export const WorktreeSetupState = Schema.Struct({
  snapshot: WorktreeSetupSnapshot,
  /** The agent started while setup went on: the card folds to a summary or a working-row chip. */
  handedOff: Schema.Boolean,
  /** Sending waits on the setup: it runs and nothing queues a message behind it yet. */
  blocksSend: Schema.Boolean,
});
export type WorktreeSetupState = typeof WorktreeSetupState.Type;

/**
 * Whether the thread may have a setup to show, so it is worth subscribing: a preparing run, its
 * own worktree, or a preparation that failed and can be retried (apps/web's query gate).
 */
export function followsWorktreeSetup(projection: OrchestrationV2ThreadProjection): boolean {
  return (
    projection.thread.worktreePath !== null ||
    projection.runs.some((run) => run.status === "preparing") ||
    workspacePreparationRetryRunIds(projection.runs, projection.turnItems).size > 0
  );
}

export function resolveWorktreeSetupState(
  live: WorktreeSetupSnapshot | null,
  projection: OrchestrationV2ThreadProjection,
): WorktreeSetupState | null {
  const snapshot = resolveVisibleWorktreeSetup({
    live: live?.threadId === projection.thread.id ? live : null,
    recorded: null,
    runs: projection.runs,
    userMessages: projection.messages.flatMap((message) =>
      message.role === "user"
        ? [{ id: message.id, createdAt: DateTime.formatIso(message.createdAt) }]
        : [],
    ),
  });
  if (snapshot === null) return null;
  const run = deriveThreadActivityRun(projection);
  const agentStarted = worktreeSetupAgentStarted(snapshot);
  // A preparing or starting server run queues new messages behind the setup.
  const queuesBehindSetup = run?.status === "preparing" || run?.status === "starting";
  return {
    snapshot,
    handedOff: agentStarted && run?.startedAt != null,
    blocksSend: !queuesBehindSetup && snapshot.phase === "running" && !agentStarted,
  };
}

const SETUP_ROW_ID = "worktree-setup";

/**
 * The rows with the setup placed as apps/web MessagesTimeline.logic places it: after the first
 * message (with a working row while it holds the turn), or late in the turn it settled in. Setup
 * still running after the agent started rides the working row as a chip instead.
 */
export function withWorktreeSetupRow(
  rows: ReadonlyArray<ThreadRow>,
  setup: WorktreeSetupState | null,
): ReadonlyArray<ThreadRow> {
  if (setup === null) return rows;
  const { snapshot, handedOff } = setup;
  const workingIndex = rows.findIndex((row) => row._tag === "Working");
  const working =
    workingIndex >= 0 ? (rows[workingIndex] as Extract<ThreadRow, { _tag: "Working" }>) : null;
  if (handedOff && snapshot.phase === "running" && working !== null) {
    return rows.with(workingIndex, ThreadRow.Working({ ...working, backgroundSetup: snapshot }));
  }
  const preparing = snapshot.phase === "running" && !worktreeSetupAgentStarted(snapshot);
  const next = [...rows];
  if (preparing && working !== null && working.preparing !== true) {
    next[workingIndex] = ThreadRow.Working({ ...working, preparing: true });
  }
  const setupRow = ThreadRow.WorktreeSetup({ id: SETUP_ROW_ID, snapshot, embedded: handedOff });
  const userRows = next.flatMap((row, index) =>
    row._tag === "UserMessage" ? [{ index, sentAt: row.createdAt }] : [],
  );
  const ownsWorkingSlot = !handedOff && (snapshot.phase === "running" || snapshot.phase === "done");
  const lateTurn = handedOff
    ? worktreeSetupSettledTurn(
        snapshot,
        userRows.map((row) => row.sentAt),
      )
    : -1;
  if (lateTurn > 0) {
    next.splice(userRows[lateTurn + 1]?.index ?? next.length, 0, setupRow);
  } else if (ownsWorkingSlot && workingIndex >= 0) {
    next.splice(workingIndex + 1, 0, setupRow);
  } else {
    const firstUser = userRows[0]?.index ?? -1;
    next.splice(
      firstUser >= 0 ? firstUser + 1 : next.length,
      0,
      ...(ownsWorkingSlot
        ? [
            ThreadRow.Working({
              id: "working:worktree-setup",
              startedAt: snapshot.startedAt,
              compacting: false,
              ...(preparing ? { preparing: true } : {}),
            }),
            setupRow,
          ]
        : [setupRow]),
    );
  }
  return next;
}
