import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { msg, type Msg } from "gt-i18n";

import type { EnvironmentThreadShell } from "./models.ts";
import { resolveThreadListRowStatus, type ThreadListStatus } from "./threadStatus.ts";

export const THREAD_STATUS_GROUPS = ["needsYou", "working", "failed", "ready"] as const;
export type ThreadStatusGroup = (typeof THREAD_STATUS_GROUPS)[number];

export const THREAD_STATUS_GROUP_LABELS: Readonly<Record<ThreadStatusGroup, string | Msg>> = {
  needsYou: msg("Needs you"),
  working: msg("Working"),
  failed: msg("Failed"),
  ready: msg({ context: "thread filter, nothing running" })`Ready`,
};

/** The question a person scans a thread list with: does it need me, is it busy, did it break? */
export function threadStatusGroup(status: ThreadListStatus): ThreadStatusGroup {
  switch (status) {
    case "approval":
    case "input":
    case "action":
    case "request":
      return "needsYou";
    case "preparing":
    case "working":
    case "waiting":
      return "working";
    case "failed":
    case "limited":
      return "failed";
    case "connecting":
    case "reconnecting":
    case "offline":
    case "ready":
      return "ready";
  }
}

/** Threads in `group`, or all of them for null. Subagents stay: their parent decides if they show. */
export function filterThreadsByStatusGroup<Thread extends EnvironmentThreadShell>(
  threads: ReadonlyArray<Thread>,
  group: ThreadStatusGroup | null,
): ReadonlyArray<Thread> {
  if (group === null) return threads;
  return threads.filter(
    (thread) =>
      !isListedThreadLineage(thread.lineage) ||
      threadStatusGroup(resolveThreadListRowStatus(thread)) === group,
  );
}
