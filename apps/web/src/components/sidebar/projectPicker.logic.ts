import type { ScopedProjectRef } from "@t3tools/contracts";
import {
  getThreadSortTimestamp,
  type ThreadSortInput,
} from "@t3tools/client-runtime/state/thread-sort";

import type { SidebarThreadSummary } from "../../types";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";

/** Chats newer than this count toward a project's tile rank. */
export const PROJECT_PICKER_RECENT_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

export interface ProjectPickerActivity {
  /** Listed, unarchived chats with activity inside the recent window. */
  readonly recentChats: number;
  /** The newest chat's activity time, or null when the project has none. */
  readonly lastChatAt: number | null;
  readonly workingChats: number;
}

const NO_ACTIVITY: ProjectPickerActivity = { recentChats: 0, lastChatAt: null, workingChats: 0 };

interface PickerProject {
  readonly projectKey: string;
  readonly displayName: string;
  readonly pinned: boolean;
}

type PickerThread = Pick<SidebarThreadSummary, "archivedAt" | "environmentId" | "id" | "lineage"> &
  ThreadSortInput & {
    readonly projectId: string;
    readonly handoff?: SidebarThreadSummary["handoff"];
  };

/**
 * Per-project chat activity for the picker, keyed by project key. Counts only the chats the
 * sidebar lists, so subagent and delegated threads do not inflate a project.
 */
export function summarizeProjectPickerActivity<TThread extends PickerThread>(input: {
  readonly projects: ReadonlyArray<{
    readonly projectKey: string;
    readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
  }>;
  readonly threads: ReadonlyArray<TThread>;
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly isWorking: (thread: TThread) => boolean;
  readonly nowMs: number;
}): ReadonlyMap<string, ProjectPickerActivity> {
  const projectKeyByRef = new Map<string, string>();
  for (const project of input.projects) {
    for (const ref of project.memberProjectRefs) {
      projectKeyByRef.set(`${ref.environmentId}\0${ref.projectId}`, project.projectKey);
    }
  }
  const recentSince = input.nowMs - PROJECT_PICKER_RECENT_WINDOW_MS;
  const activity = new Map<string, ProjectPickerActivity>();
  for (const thread of filterVisibleThreadListThreads(input.threads, {
    delegatedUnderParent: input.delegatedUnderParent,
  })) {
    const projectKey = projectKeyByRef.get(`${thread.environmentId}\0${thread.projectId}`);
    if (projectKey === undefined) continue;
    const timestamp = getThreadSortTimestamp(thread, "updated_at");
    const known = Number.isFinite(timestamp);
    const current = activity.get(projectKey) ?? NO_ACTIVITY;
    activity.set(projectKey, {
      recentChats: current.recentChats + (known && timestamp >= recentSince ? 1 : 0),
      lastChatAt: known ? Math.max(current.lastChatAt ?? timestamp, timestamp) : current.lastChatAt,
      workingChats: current.workingChats + (input.isWorking(thread) ? 1 : 0),
    });
  }
  return activity;
}

export function projectPickerActivity(
  activity: ReadonlyMap<string, ProjectPickerActivity>,
  projectKey: string,
): ProjectPickerActivity {
  return activity.get(projectKey) ?? NO_ACTIVITY;
}

function compareNames(left: PickerProject, right: PickerProject): number {
  return (
    left.displayName.localeCompare(right.displayName, undefined, {
      sensitivity: "base",
      numeric: true,
    }) || left.projectKey.localeCompare(right.projectKey)
  );
}

/**
 * The picker's tile order: pinned projects first, in the order given, then the most recent chats
 * in the window, then the newest chat, then the name.
 */
export function rankProjectsForPicker<TProject extends PickerProject>(
  projects: ReadonlyArray<TProject>,
  activity: ReadonlyMap<string, ProjectPickerActivity>,
): TProject[] {
  const pinned = projects.filter((project) => project.pinned);
  const rest = projects
    .filter((project) => !project.pinned)
    .toSorted((left, right) => {
      const a = projectPickerActivity(activity, left.projectKey);
      const b = projectPickerActivity(activity, right.projectKey);
      return (
        b.recentChats - a.recentChats ||
        (b.lastChatAt ?? Number.NEGATIVE_INFINITY) - (a.lastChatAt ?? Number.NEGATIVE_INFINITY) ||
        compareNames(left, right)
      );
    });
  return [...pinned, ...rest];
}

export type ProjectPickerSize = "full" | "compact";

export function projectPickerTileCount(size: ProjectPickerSize): number {
  return size === "full" ? 6 : 4;
}

/** The car's driving card fits seven rows of three; past that a fourth column keeps it unscrolled. */
export function projectPickerListColumns(size: ProjectPickerSize, listCount: number): number {
  return size === "full" || listCount > 21 ? 4 : 3;
}

/**
 * Splits ranked projects into the tile row and an A-to-Z list. A query keeps only matches, and
 * names that start with it take the tiles first, so the likely pick is the biggest target.
 */
export function layoutProjectPicker<TProject extends PickerProject>(input: {
  readonly ranked: ReadonlyArray<TProject>;
  readonly query: string;
  readonly matches: (project: TProject, query: string) => boolean;
  readonly tileCount: number;
}): { readonly tiles: TProject[]; readonly list: TProject[] } {
  const query = input.query.trim();
  let candidates = [...input.ranked];
  if (query.length > 0) {
    const prefix = query.toLocaleLowerCase();
    const matched = candidates.filter((project) => input.matches(project, query));
    const startsWith = (project: TProject) =>
      project.displayName.toLocaleLowerCase().startsWith(prefix);
    candidates = [...matched.filter(startsWith), ...matched.filter((p) => !startsWith(p))];
  }
  return {
    tiles: candidates.slice(0, input.tileCount),
    list: candidates.slice(input.tileCount).toSorted(compareNames),
  };
}

/**
 * Lays a list that reads down each column into grid rows, so keyboard order (row by row)
 * matches what sits beside each item on screen.
 */
export function arrangeInColumns<T>(items: ReadonlyArray<T>, columns: number): T[][] {
  const rowCount = Math.ceil(items.length / Math.max(1, columns));
  return Array.from({ length: rowCount }, (_, row) =>
    Array.from({ length: columns }, (_, column) => items[column * rowCount + row]).filter(
      (item): item is T => item !== undefined,
    ),
  );
}
