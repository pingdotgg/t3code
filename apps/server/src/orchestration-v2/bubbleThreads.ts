import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";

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
    case "thread.fork":
      return command.sourceThreadId;
    default:
      return undefined;
  }
};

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
