import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isBubbleThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import type { OrchestratorV2Shape } from "./Orchestrator.ts";

/** Read from migration fork 024's index, which holds bubbles alone, so no payload is parsed. */
export const BUBBLE_THREAD_IDS_SQL = `
  SELECT bubble.thread_id FROM orchestration_v2_projection_threads bubble
    INDEXED BY orchestration_v2_projection_threads_bubble_idx
  WHERE CASE WHEN json_valid(bubble.payload_json)
    THEN json_extract(bubble.payload_json, '$.kind') END = 'bubble'
`;

/** For what makes a thread lasting without a command of its own, such as a Ping share. */
export const promoteIfBubble = Effect.fn("bubbleThreads.promoteIfBubble")(function* <E>(
  threads: Pick<OrchestratorV2Shape, "getThreadShell"> & {
    readonly dispatch: (command: OrchestrationV2ServerCommand) => Effect.Effect<unknown, E>;
  },
  threadId: ThreadId,
) {
  const shell = yield* threads.getThreadShell(threadId);
  if (shell === null || !isBubbleThread(shell)) return;
  yield* threads.dispatch({
    type: "thread.promote",
    // It happens once in a thread's life.
    commandId: CommandId.make(`promote:${threadId}`),
    threadId,
  });
});

/**
 * The thread this command gives something only a thread has: a share, a link, delegated work,
 * a fork, a move, a schedule, or a worktree. If it is a bubble, it is
 * promoted first and the command then goes ahead.
 */
export const bubbleToPromote = (command: OrchestrationV2ServerCommand): ThreadId | undefined => {
  switch (command.type) {
    case "thread.guest-share.open":
    case "thread.pull-request.link":
    case "thread.issue.link":
    case "thread.workspace.move":
    case "thread.project.adopt-folder":
      return command.threadId;
    case "thread.pull-request.watch":
      return command.watching ? command.threadId : undefined;
    case "thread.handoff.update":
      return command.handoff === null ? undefined : command.threadId;
    case "thread.metadata.update":
      return command.linkedPullRequest != null || command.worktreePath != null
        ? command.threadId
        : undefined;
    case "message.dispatch":
      return command.scheduledTaskId === undefined ? undefined : command.threadId;
    case "delegated_task.request":
    case "delegated_task.project.request":
    case "delegated_task.remote.request":
      return command.parentThreadId;
    case "handoff_request.record":
      return command.handoffStatus === "pending" ? command.threadId : undefined;
    case "thread.fork":
    case "thread.merge_back":
      return command.sourceThreadId;
    default:
      return undefined;
  }
};

/** A launch records the scratch folder its bubble already has, which opens no worktree. */
export const keepsWorkspace = (
  command: OrchestrationV2ServerCommand,
  bubble: Pick<OrchestrationV2AppThread, "worktreePath">,
): boolean =>
  command.type === "thread.metadata.update" &&
  command.linkedPullRequest == null &&
  command.worktreePath === bubble.worktreePath;

const LIST_STATE_COMMANDS: ReadonlySet<OrchestrationV2ServerCommand["type"]> = new Set([
  "thread.settle",
  "thread.auto-settle",
  "thread.unsettle",
  "thread.snooze",
  "thread.unsnooze",
  "thread.auto-settle.set",
  "thread.pin",
  "thread.unpin",
  "thread.pin.reorder",
  "thread.active.reorder",
  "thread.tag.set",
  "thread.group.set",
  "thread.mark-unread",
]);

/** Where a thread stands in the lists. No list holds a bubble, so these do nothing to one. */
export const isBubbleExemptCommand = ({
  type,
}: Pick<OrchestrationV2ServerCommand, "type">): boolean => LIST_STATE_COMMANDS.has(type);
