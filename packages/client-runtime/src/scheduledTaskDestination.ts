import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import type { EnvironmentThreadShell } from "./state/models.ts";
import { filterSearchableThreads, threadTitleMatchesQuery } from "./state/threadSearch.ts";

/** Picker rows for a task's destination: the current thread first, then the rest newest first. */
export function scheduledTaskDestinationRows(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  target: {
    readonly environmentId: EnvironmentId | null;
    readonly projectId: string | null;
    readonly current: { readonly id: ThreadId; readonly title: string } | null;
    readonly query: string;
    /** Shown for threads without a title; each client translates it. */
    readonly untitledTitle: string;
  },
): ReadonlyArray<{ readonly id: ThreadId; readonly title: string }> {
  const displayTitle = (thread: EnvironmentThreadShell) =>
    thread.title.trim() || target.untitledTitle;
  const others = filterSearchableThreads(threads)
    .filter(
      (thread) =>
        thread.environmentId === target.environmentId &&
        thread.projectId === target.projectId &&
        thread.id !== target.current?.id &&
        (!target.query || threadTitleMatchesQuery(displayTitle(thread), target.query)),
    )
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .map((thread) => ({ id: thread.id, title: displayTitle(thread) }));
  return target.current !== null && threadTitleMatchesQuery(target.current.title, target.query)
    ? [target.current, ...others]
    : others;
}
