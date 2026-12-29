import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  TandemTask,
  TandemTasksSnapshot,
  TandemTaskStatus,
} from "@t3tools/contracts/desktopControl";
import type { ServerConfig } from "@t3tools/contracts/server";
import { type M, msg, type Msg } from "gt-i18n";

import { isTandemEnabled } from "./tandemSettings.ts";

export const TANDEM_TASK_STATUS_LABELS: Record<TandemTaskStatus, string | Msg> = {
  "waiting-on-user": msg("Waiting on you"),
  "waiting-on-thread": msg("Waiting on a thread"),
  open: msg({ context: "task status" })`Open`,
  blocked: msg("Blocked"),
  done: msg("Done"),
};

const statusRank = (status: TandemTaskStatus) =>
  status === "done" ? 2 : status === "waiting-on-user" || status === "waiting-on-thread" ? 0 : 1;

/** Waiting tasks first, then the rest, each longest-untouched first; done ones last. */
export const sortTandemTasks = (tasks: ReadonlyArray<TandemTask>) =>
  [...tasks].sort(
    (left, right) =>
      statusRank(left.status) - statusRank(right.status) ||
      left.updatedAt.localeCompare(right.updatedAt),
  );

export function hasTandemTasks(
  config: Pick<ServerConfig, "featureFlags" | "settings"> | null | undefined,
): boolean {
  return isTandemEnabled(config) && config?.settings.tandemTaskLedgerEnabled === true;
}

/** The open tasks to show beside a thread: all of them on the thread the pill talks to, else none. */
export const tandemTasksForThread = (
  snapshot: TandemTasksSnapshot,
  threadId: ThreadId,
): ReadonlyArray<TandemTask> =>
  snapshot.pillThreadId === threadId
    ? sortTandemTasks(snapshot.tasks.filter((task) => task.status !== "done"))
    : [];

export const tandemPrLabel = (url: string) => url.replace(/^https?:\/\//, "");

/** A phone's menu of open tasks: each one names its status and holds its linked threads and PRs. */
export const tandemTaskMenu = (
  tasks: ReadonlyArray<TandemTask>,
  input: { readonly m: M; readonly threadTitle: (threadId: string) => string | undefined },
) =>
  tasks.map((task) => ({
    id: `task:${task.id}`,
    title: `${input.m(TANDEM_TASK_STATUS_LABELS[task.status])}: ${task.title}`,
    children: [
      ...task.threadIds.map((threadId) => ({
        id: `thread:${threadId}`,
        title: input.threadTitle(threadId) ?? threadId,
      })),
      ...task.prLinks.map((url) => ({ id: `pr:${url}`, title: tandemPrLabel(url) })),
    ],
  }));

/** What a chosen `tandemTaskMenu` entry opens; null for a task itself. */
export function tandemTaskMenuTarget(
  id: string,
): { readonly type: "thread" | "pr"; readonly value: string } | null {
  if (id.startsWith("thread:")) return { type: "thread", value: id.slice("thread:".length) };
  if (id.startsWith("pr:")) return { type: "pr", value: id.slice("pr:".length) };
  return null;
}
