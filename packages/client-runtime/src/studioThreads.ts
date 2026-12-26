import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isStudioProject } from "@t3tools/contracts/orchestrationProject";

import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "./environment/scoped.ts";

export interface StudioProjectLike {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly studioMainThreadId?: ThreadId | null | undefined;
}

export interface StudioThreadLike {
  readonly id: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly lineage?:
    | {
        readonly rootThreadId?: ThreadId | null | undefined;
        readonly parentThreadId?: ThreadId | null | undefined;
      }
    | null
    | undefined;
}

export function collectStudioProjectKeys(
  projects: ReadonlyArray<StudioProjectLike>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const project of projects) {
    if (!isStudioProject(project)) continue;
    keys.add(scopedProjectKey(scopeProjectRef(project.environmentId, project.id)));
  }
  return keys;
}

/**
 * Matches every child thread belonging to a Studio: threads created directly
 * inside the Studio project plus cross-project tasks delegated from the Studio
 * main chat into a linked coding project.
 */
export function isStudioChildThread(
  thread: StudioThreadLike,
  studio: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly mainThreadId: ThreadId | null;
  },
): boolean {
  if (thread.environmentId !== studio.environmentId) return false;
  if (studio.mainThreadId !== null && thread.id === studio.mainThreadId) return false;
  if (thread.projectId === studio.projectId) return true;
  if (studio.mainThreadId === null) return false;
  return (
    thread.lineage?.rootThreadId === studio.mainThreadId ||
    thread.lineage?.parentThreadId === studio.mainThreadId
  );
}

/**
 * Collects every scoped thread key owned by any Studio (main chats, direct
 * Studio threads, cross-project delegated Studio threads, and nested subagents)
 * so coding thread lists and activity monitors leave them out.
 */
export function collectStudioThreadKeys(
  projects: ReadonlyArray<StudioProjectLike>,
  threads: ReadonlyArray<StudioThreadLike>,
): ReadonlySet<string> {
  const studioProjectKeys = new Set<string>();
  const owned = new Set<string>();

  for (const project of projects) {
    if (!isStudioProject(project)) continue;
    studioProjectKeys.add(scopedProjectKey(scopeProjectRef(project.environmentId, project.id)));
    const mainThreadId = project.studioMainThreadId;
    if (mainThreadId != null) {
      owned.add(scopedThreadKey(scopeThreadRef(project.environmentId, mainThreadId)));
    }
  }

  if (studioProjectKeys.size === 0) return owned;

  for (const thread of threads) {
    if (
      studioProjectKeys.has(
        scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
      )
    ) {
      owned.add(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)));
    }
  }

  // Propagate through root/parent lineage so cross-project delegated threads and
  // subagents spawned by any Studio thread stay owned by their Studio.
  let added = true;
  while (added) {
    added = false;
    for (const thread of threads) {
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      if (owned.has(key)) continue;
      const rootThreadId = thread.lineage?.rootThreadId ?? null;
      const parentThreadId = thread.lineage?.parentThreadId ?? null;
      const rootOwned =
        rootThreadId !== null &&
        owned.has(scopedThreadKey(scopeThreadRef(thread.environmentId, rootThreadId)));
      const parentOwned =
        parentThreadId !== null &&
        owned.has(scopedThreadKey(scopeThreadRef(thread.environmentId, parentThreadId)));
      if (rootOwned || parentOwned) {
        owned.add(key);
        added = true;
      }
    }
  }

  return owned;
}
