import { Atom } from "effect/reactivity";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";

import { environmentThreadShells } from "../../state/threads";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";

export const MISSION_GROUPS = ["needs", "working", "done", "failed"] as const;
export type MissionGroup = (typeof MISSION_GROUPS)[number];

export function resolveMissionGroup(
  status: ThreadListStatus,
  unread: boolean,
): MissionGroup | null {
  switch (status) {
    case "approval":
    case "input":
    case "action":
    case "request":
      return "needs";
    case "failed":
    case "limited":
      return "failed";
    case "preparing":
    case "working":
    case "connecting":
      return "working";
    default:
      return unread ? "done" : null;
  }
}

export interface MissionEntry {
  readonly thread: EnvironmentThreadShell;
  readonly group: MissionGroup;
  readonly lastVisitedAt: string | undefined;
}

/** The threads that matter right now: unarchived, awake and in one of the mission groups, newest first. */
export function collectMissionThreads(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  delegatedUnderParent: ReadonlySet<string>,
  localLastVisitedAt: Readonly<Record<string, string>>,
  now: string,
  sorted = true,
): MissionEntry[] {
  const entries = filterVisibleThreadListThreads(threads, { delegatedUnderParent }).flatMap(
    (thread) => {
      if (effectiveSnoozed(thread, { now })) return [];
      const lastVisitedAt = resolveThreadLastVisitedAt(
        thread.lastVisitedAt,
        localLastVisitedAt[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
      );
      const input = { ...thread, lastVisitedAt };
      const group = resolveMissionGroup(
        resolveThreadListRowStatus(input),
        hasUnseenCompletion(input),
      );
      return group === null ? [] : [{ thread, group, lastVisitedAt }];
    },
  );
  return !sorted
    ? entries
    : entries.sort(
        (a, b) =>
          (Date.parse(resolveThreadActivityTimestamp(b.thread) ?? "") || 0) -
          (Date.parse(resolveThreadActivityTimestamp(a.thread) ?? "") || 0),
      );
}

/** Threads waiting on the user; read by the sidebar entry, so it holds a number, not the list. */
export const missionNeedsYouCountAtom = Atom.make(
  (get) =>
    collectMissionThreads(
      get(environmentThreadShells.quietThreadShellsAtom),
      get(environmentThreadShells.delegatedUnderParentAtom),
      {},
      new Date().toISOString(),
      false,
    ).filter((entry) => entry.group === "needs").length,
);
