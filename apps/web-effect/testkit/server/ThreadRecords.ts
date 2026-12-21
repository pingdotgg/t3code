import type {
  OrchestrationV2Command,
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
  ThreadId,
} from "@t3tools/contracts";
import {
  archivedThreadRecord,
  issueLinkedThreadRecord,
  settledThreadRecord,
  snoozedThreadRecord,
  unarchivedThreadRecord,
  unsettledThreadRecord,
  unsnoozedThreadRecord,
} from "@t3tools/shared/orchestrationV2ThreadRecord";
import * as DateTime from "effect/DateTime";

type ThreadRecord = OrchestrationV2ThreadProjection["thread"];

export type ThreadRecordEvent = Extract<
  OrchestrationV2DomainEvent,
  { readonly payload: ThreadRecord }
>["type"];

/**
 * The commands that only change a thread's record, as apps/server's thread-record decider applies
 * them: the event it emits and the record after. Undefined for any other command, or a form of one
 * the fake does not apply yet.
 */
export const recordChange = (
  command: OrchestrationV2Command,
  now: DateTime.Utc,
):
  | {
      readonly threadId: ThreadId;
      readonly type: ThreadRecordEvent;
      readonly change: (current: ThreadRecord) => ThreadRecord;
    }
  | undefined => {
  switch (command.type) {
    case "thread.metadata.update":
      if (
        command.regenerateTitle !== undefined ||
        command.continuation !== undefined ||
        command.linkedPullRequest !== undefined ||
        command.limitRecovery !== undefined
      )
        return undefined;
      return {
        threadId: command.threadId,
        type: "thread.metadata-updated",
        change: (current) => ({
          ...current,
          ...(command.title === undefined ? {} : { title: command.title }),
          ...(command.branch === undefined ? {} : { branch: command.branch }),
          ...(command.worktreePath === undefined ? {} : { worktreePath: command.worktreePath }),
          updatedAt: now,
        }),
      };
    case "thread.settle":
      return {
        threadId: command.threadId,
        type: "thread.settled",
        change: (current) => settledThreadRecord(current, command.settledAt, now),
      };
    case "thread.unsettle": {
      const restored = command.restoreUnsettledAt;
      return {
        threadId: command.threadId,
        type: "thread.unsettled",
        change: (current) =>
          unsettledThreadRecord(
            current,
            restored === undefined || restored === null ? restored : DateTime.makeUnsafe(restored),
            now,
          ),
      };
    }
    case "thread.visit":
      return {
        threadId: command.threadId,
        type: "thread.visited",
        change: (current) => ({
          ...current,
          lastVisitedAt: DateTime.makeUnsafe(command.visitedAt),
        }),
      };
    case "thread.runtime-mode.set":
      return {
        threadId: command.threadId,
        type: "thread.runtime-mode-updated",
        change: (current) => ({ ...current, runtimeMode: command.runtimeMode, updatedAt: now }),
      };
    case "thread.interaction-mode.set":
      return {
        threadId: command.threadId,
        type: "thread.interaction-mode-updated",
        change: (current) => ({
          ...current,
          interactionMode: command.interactionMode,
          updatedAt: now,
        }),
      };
    case "thread.snooze":
      return {
        threadId: command.threadId,
        type: "thread.snoozed",
        change: (current) =>
          snoozedThreadRecord(current, DateTime.makeUnsafe(command.snoozedUntil), now),
      };
    case "thread.unsnooze":
      return {
        threadId: command.threadId,
        type: "thread.unsnoozed",
        change: (current) => unsnoozedThreadRecord(current, now),
      };
    case "thread.archive":
      return {
        threadId: command.threadId,
        type: "thread.archived",
        change: (current) => archivedThreadRecord(current, now),
      };
    case "thread.unarchive":
      return {
        threadId: command.threadId,
        type: "thread.unarchived",
        change: (current) => unarchivedThreadRecord(current, now),
      };
    case "thread.issue.link":
    case "thread.issue.unlink":
      return {
        threadId: command.threadId,
        type: "thread.issue-synced",
        change: (current) => issueLinkedThreadRecord(current, command, now),
      };
    default:
      return undefined;
  }
};
