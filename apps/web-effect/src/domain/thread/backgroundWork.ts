import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { deriveThreadPendingBackgroundTasks } from "@t3tools/client-runtime/state/thread-execution";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import {
  EnvironmentId,
  OrchestrationV2PendingBackgroundTask,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

/** What the work line and its details read from the turn item that started a task. */
const BackgroundWorkItem = Schema.Struct({
  /** The command it ran, for a command item. */
  command: Schema.NullOr(Schema.String),
  /** A command item's id, whose output the details stream while it runs. */
  commandItemId: Schema.NullOr(TurnItemId),
  /** The thread the item ran in, which holds its output. */
  threadId: ThreadId,
  running: Schema.Boolean,
  startedAtMs: Schema.NullOr(Schema.Number),
  /** A subagent's latest progress line, on one line. */
  activity: Schema.NullOr(Schema.String),
  /** When a subagent last reported; 0 for other items. */
  updatedAtMs: Schema.Number,
  /** A task delegated to a linked environment, which opens there. */
  remoteChild: Schema.NullOr(
    Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId, label: Schema.String }),
  ),
});
type BackgroundWorkItem = typeof BackgroundWorkItem.Type;

const BackgroundWorkTask = Schema.Struct({
  task: OrchestrationV2PendingBackgroundTask,
  /** The item the line reads, found by the task's native id as derivePendingBackgroundWork keys it. */
  line: Schema.NullOr(BackgroundWorkItem),
  /** The item the details read: the task's own `itemId` when it names one. */
  detail: Schema.NullOr(BackgroundWorkItem),
});

export const BackgroundWork = Schema.Array(BackgroundWorkTask);
export type BackgroundWork = typeof BackgroundWork.Type;

type TurnItem = OrchestrationV2ThreadProjection["turnItems"][number];

const itemKey = (item: TurnItem) => item.nativeItemRef?.nativeId || item.id;

function presentItem(item: TurnItem | undefined): BackgroundWorkItem | null {
  if (item === undefined) return null;
  const subagent = item.type === "subagent" ? item : undefined;
  return {
    command: item.type === "command_execution" ? item.input : null,
    commandItemId: item.type === "command_execution" ? item.id : null,
    threadId: item.threadId,
    running: item.status === "running",
    startedAtMs: item.startedAt ? DateTime.toEpochMillis(item.startedAt) : null,
    activity: subagent?.progress?.replace(/\s+/gu, " ").trim() || null,
    updatedAtMs: subagent ? DateTime.toEpochMillis(subagent.updatedAt) : 0,
    remoteChild:
      subagent?.remoteChild === undefined || subagent.remoteChild === null
        ? null
        : {
            environmentId: subagent.remoteChild.environmentId,
            threadId: subagent.remoteChild.threadId,
            label: subagent.remoteChild.label,
          },
  };
}

/**
 * apps/web ChatView's pending background tasks (the shell's roster while no run is live, so work
 * outside the loaded history counts), each with the turn item that started it.
 */
export function projectBackgroundWork(
  projection: OrchestrationV2ThreadProjection | null,
  shell: Pick<EnvironmentThreadShell, "pendingBackgroundTasks" | "runtime"> | null,
): BackgroundWork {
  const tasks = deriveThreadPendingBackgroundTasks(projection, shell);
  const turnItems = projection?.turnItems ?? [];
  return tasks.map((task) => {
    const key = task.nativeItemId ?? task.taskId;
    const lineItem = turnItems.findLast((candidate) => itemKey(candidate) === key);
    const detailItem =
      task.itemId === undefined
        ? lineItem
        : turnItems.findLast((candidate) => candidate.id === task.itemId);
    const line = presentItem(lineItem);
    return { task, line, detail: detailItem === lineItem ? line : presentItem(detailItem) };
  });
}

/** apps/web shows a command's label in monospace when it is the command its item ran. */
export const labelIsCommand = (item: BackgroundWorkItem | null, label: string) =>
  item?.command != null && commandDisplayText(item.command) === label;

const sameItem = (left: BackgroundWorkItem | null, right: BackgroundWorkItem | null) =>
  left === right ||
  (left !== null &&
    right !== null &&
    left.command === right.command &&
    left.commandItemId === right.commandItemId &&
    left.threadId === right.threadId &&
    left.running === right.running &&
    left.startedAtMs === right.startedAtMs &&
    left.activity === right.activity &&
    left.updatedAtMs === right.updatedAtMs &&
    left.remoteChild?.environmentId === right.remoteChild?.environmentId &&
    left.remoteChild?.threadId === right.remoteChild?.threadId);

/** Streamed tokens change the projection, not the work: only a real change reaches the view. */
export const sameBackgroundWork = (left: BackgroundWork, right: BackgroundWork) =>
  left.length === right.length &&
  left.every((entry, index) => {
    const other = right[index]!;
    return (
      (entry.task === other.task || JSON.stringify(entry.task) === JSON.stringify(other.task)) &&
      sameItem(entry.line, other.line) &&
      sameItem(entry.detail, other.detail)
    );
  });
