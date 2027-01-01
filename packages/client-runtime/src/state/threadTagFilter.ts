import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isListedThreadLineage,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";

import { threadKey } from "./entities.ts";

type FilterableThread = Pick<
  OrchestrationV2ThreadShell,
  "id" | "lineage" | "tags" | "delegatedFrom"
> &
  Partial<Pick<OrchestrationV2ThreadShell, "handoff" | "movedFrom">>;

export interface TagFilteredEnvironment {
  readonly environmentId: EnvironmentId;
  readonly threads: ReadonlyArray<FilterableThread>;
  /** Tags this environment hides, or null while its filter is off; "unread" can be any tag. */
  readonly hiddenTags: ReadonlyArray<string> | "unread" | null;
}

export const NO_HIDDEN_THREADS: ReadonlySet<string> = new Set();

/** The thread a subagent, side chat or delegated task takes its visibility from, if any. */
export function visibilityParentKey(
  environmentId: EnvironmentId,
  thread: Pick<FilterableThread, "lineage" | "delegatedFrom">,
): string | null {
  const parentId = thread.lineage.parentThreadId;
  if (!isListedThreadLineage(thread.lineage) && parentId !== null) {
    return threadKey({ environmentId, threadId: parentId });
  }
  return thread.delegatedFrom === undefined ? null : threadKey(thread.delegatedFrom);
}

/** Items referencing a scoped thread that the tag filter leaves visible. */
export function visibleThreadRefs<Row extends ScopedThreadRef>(
  rows: ReadonlyArray<Row>,
  hiddenKeys: ReadonlySet<string>,
): ReadonlyArray<Row> {
  if (hiddenKeys.size === 0) return rows;
  return rows.filter((row) => !hiddenKeys.has(threadKey(row)));
}

/**
 * Pull request linked-thread rows the tag filter leaves visible. Loaded threads use the
 * parent-aware hidden set. Rows the shell leaves out carry no lineage, so while any
 * environment hides tags they stay out.
 */
export function visibleLinkedThreads<Row extends { readonly id: ThreadId }>(
  rows: ReadonlyArray<Row>,
  environmentId: EnvironmentId,
  loadedThreadRefs: ReadonlyArray<ScopedThreadRef>,
  hiddenKeys: ReadonlySet<string>,
  hidingAnywhere: boolean,
): ReadonlyArray<Row> {
  if (!hidingAnywhere && hiddenKeys.size === 0) return rows;
  const loaded = new Set(loadedThreadRefs.map((ref) => ref.threadId));
  return rows.filter((row) =>
    loaded.has(row.id)
      ? !hiddenKeys.has(threadKey({ environmentId, threadId: row.id }))
      : !hidingAnywhere,
  );
}

function hasHiddenTag(
  tags: ReadonlyArray<string> | undefined,
  hiddenTags: TagFilteredEnvironment["hiddenTags"],
): boolean {
  if (hiddenTags === "unread") return tags !== undefined && tags.length > 0;
  return hiddenTags?.some((tag) => tags?.includes(tag) === true) === true;
}

/**
 * Children follow their parent, or stay hidden while it is not loaded and any environment hides
 * tags; the copy a moved thread left behind follows its continuation. A partial list (an archive
 * page) passes live threads' hidden and loaded keys as `alreadyHidden` and `loadedElsewhere`.
 */
export function hiddenThreadKeys(
  environments: ReadonlyArray<TagFilteredEnvironment>,
  alreadyHidden: ReadonlySet<string> = NO_HIDDEN_THREADS,
  loadedElsewhere: ReadonlySet<string> = NO_HIDDEN_THREADS,
  hidingAnywhere: boolean = environments.some((environment) => environment.hiddenTags !== null),
): ReadonlySet<string> {
  if (alreadyHidden.size === 0 && !hidingAnywhere) return NO_HIDDEN_THREADS;
  const byKey = new Map<
    string,
    { thread: FilterableThread; environment: TagFilteredEnvironment }
  >();
  for (const environment of environments) {
    for (const thread of environment.threads) {
      byKey.set(threadKey({ environmentId: environment.environmentId, threadId: thread.id }), {
        thread,
        environment,
      });
    }
  }
  const dependents = new Map<string, string[]>();
  const addDependent = (from: string, to: string) => {
    let list = dependents.get(from);
    if (list === undefined) {
      list = [];
      dependents.set(from, list);
    }
    list.push(to);
  };
  const hiddenAll = new Set<string>(alreadyHidden);
  const queue = [...alreadyHidden];
  const markHidden = (key: string) => {
    if (hiddenAll.has(key)) return;
    hiddenAll.add(key);
    queue.push(key);
  };
  for (const [key, { thread, environment }] of byKey) {
    if (thread.movedFrom !== undefined) {
      addDependent(key, threadKey(thread.movedFrom));
    }
    if (thread.handoff?.state === "departed") {
      addDependent(threadKey(thread.handoff), key);
    }
    const parentKey = visibilityParentKey(environment.environmentId, thread);
    if (parentKey !== null) {
      if (byKey.has(parentKey) || alreadyHidden.has(parentKey) || loadedElsewhere.has(parentKey)) {
        addDependent(parentKey, key);
      } else if (hidingAnywhere) {
        markHidden(key);
      }
    } else if (hasHiddenTag(thread.tags, environment.hiddenTags)) {
      markHidden(key);
    }
  }
  for (const key of queue) {
    for (const dependent of dependents.get(key) ?? []) {
      markHidden(dependent);
    }
  }
  const hidden = new Set<string>();
  for (const [key, { thread }] of byKey) {
    if (!hiddenAll.has(key)) continue;
    hidden.add(key);
    // The copy may be loaded only by the archive, which gets these keys as `alreadyHidden`.
    if (thread.movedFrom !== undefined) hidden.add(threadKey(thread.movedFrom));
  }
  return hidden.size === 0 ? NO_HIDDEN_THREADS : hidden;
}
