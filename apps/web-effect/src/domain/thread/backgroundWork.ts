import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { deriveThreadPendingBackgroundTasks } from "@t3tools/client-runtime/state/thread-execution";
import { subagentCardDetail } from "@t3tools/client-runtime/state/subagent-display";
import { commandDisplayText } from "@t3tools/client-runtime/work-log/command-label";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2TurnItemStatus,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { SubagentMember, subagentMemberOf } from "./timeline.ts";

/** What the work line and its details read from the turn item that started a task. */
const BackgroundWorkItem = Schema.Struct({
  /** The command it ran, for a command item. */
  command: Schema.NullOr(Schema.String),
  /** A command item's id, whose output the details stream while it runs. */
  commandItemId: Schema.NullOr(TurnItemId),
  /** The thread the item ran in, which holds its output. */
  threadId: ThreadId,
  running: Schema.Boolean,
  /** The item's own status, which a subagent row and a task's Waiting read. */
  status: OrchestrationV2TurnItemStatus,
  startedAtMs: Schema.NullOr(Schema.Number),
  /** A subagent's latest progress line, on one line. */
  activity: Schema.NullOr(Schema.String),
  /** When a subagent last reported; 0 for other items. */
  updatedAtMs: Schema.Number,
  /** A task delegated to a linked environment, which opens there. */
  remoteChild: Schema.NullOr(
    Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId, label: Schema.String }),
  ),
  /** A subagent item's title, child thread and one-line detail, as its Details row shows them. */
  subagent: Schema.NullOr(
    Schema.Struct({
      title: Schema.NullOr(Schema.String),
      childThreadId: Schema.NullOr(ThreadId),
      detail: Schema.NullOr(Schema.String),
      /** The agent with its live state, for the row's hover card. */
      member: SubagentMember,
    }),
  ),
});
type BackgroundWorkItem = typeof BackgroundWorkItem.Type;

const BackgroundWorkTask = Schema.Struct({
  task: OrchestrationV2PendingBackgroundTask,
  /** The item the line reads, found by the task's native id as derivePendingBackgroundWork keys it. */
  line: Schema.NullOr(BackgroundWorkItem),
  /** The item the details read: the task's own `itemId` when it names one. */
  detail: Schema.NullOr(BackgroundWorkItem),
  /** A subagent with no turn item: its child thread's run status, which its row shows instead. */
  childStatus: Schema.optional(Schema.NullOr(Schema.String)),
});

export const BackgroundWork = Schema.Array(BackgroundWorkTask);
export type BackgroundWork = typeof BackgroundWork.Type;

type TurnItem = OrchestrationV2ThreadProjection["turnItems"][number];
type LiveSubagents = ReadonlyMap<string, OrchestrationV2ThreadProjection["subagents"][number]>;

const itemKey = (item: TurnItem) => item.nativeItemRef?.nativeId || item.id;

function presentItem(
  item: TurnItem | undefined,
  liveSubagents: LiveSubagents,
): BackgroundWorkItem | null {
  if (item === undefined) return null;
  const subagent = item.type === "subagent" ? item : undefined;
  return {
    command: item.type === "command_execution" ? item.input : null,
    commandItemId: item.type === "command_execution" ? item.id : null,
    threadId: item.threadId,
    running: item.status === "running",
    status: item.status,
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
    subagent: subagent
      ? {
          title: subagent.title || null,
          childThreadId: subagent.childThreadId,
          detail: subagentDetail(subagent),
          member: subagentMemberOf(
            subagent,
            liveSubagents.get(subagent.subagentId),
            subagent.title || "",
          ),
        }
      : null,
  };
}

const SETTLED = new Set(["completed", "failed", "cancelled", "interrupted"]);

/** apps/web SubagentTimelineLink's detail: its progress or result, else the start of its prompt. */
function subagentDetail(item: Extract<TurnItem, { type: "subagent" }>) {
  const progress = item.progress?.trim();
  const result = item.result?.trim();
  const raw = SETTLED.has(item.status) ? result || progress : progress || result;
  return subagentCardDetail(raw || item.prompt.slice(0, 500));
}

/**
 * apps/web ChatView's pending background tasks (the shell's roster while no run is live, so work
 * outside the loaded history counts), each with the turn item that started it.
 */
export function projectBackgroundWork(
  projection: OrchestrationV2ThreadProjection | null,
  shell: Pick<EnvironmentThreadShell, "pendingBackgroundTasks" | "runtime"> | null,
  /** A thread's shell on the same environment, which a subagent's child thread reads. */
  shellOf: (threadId: ThreadId) => Pick<EnvironmentThreadShell, "source"> | null = () => null,
): BackgroundWork {
  const tasks = deriveThreadPendingBackgroundTasks(projection, shell);
  const turnItems = projection?.turnItems ?? [];
  const liveSubagents: LiveSubagents = new Map(
    (projection?.subagents ?? []).map((agent) => [agent.id as string, agent]),
  );
  return tasks.map((task) => {
    const key = task.nativeItemId ?? task.taskId;
    const lineItem = turnItems.findLast(
      (candidate) =>
        itemKey(candidate) === key ||
        candidate.id === key ||
        (task.kind === "subagent" &&
          candidate.type === "subagent" &&
          candidate.subagentId === task.taskId),
    );
    const detailItem =
      task.itemId === undefined
        ? lineItem
        : turnItems.findLast((candidate) => candidate.id === task.itemId);
    const line = presentItem(lineItem, liveSubagents);
    const detail = detailItem === lineItem ? line : presentItem(detailItem, liveSubagents);
    // apps/web PendingSubagentStatus.
    const child =
      task.kind === "subagent" && detail?.subagent == null && task.childThreadId
        ? shellOf(task.childThreadId)
        : null;
    return {
      task,
      line,
      detail,
      childStatus: child === null ? null : (child.source.activityRunStatus ?? child.source.status),
    };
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
    left.status === right.status &&
    left.subagent?.title === right.subagent?.title &&
    left.subagent?.childThreadId === right.subagent?.childThreadId &&
    left.subagent?.detail === right.subagent?.detail &&
    JSON.stringify(left.subagent?.member) === JSON.stringify(right.subagent?.member) &&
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
      sameItem(entry.detail, other.detail) &&
      (entry.childStatus ?? null) === (other.childStatus ?? null)
    );
  });
