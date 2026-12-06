import type { EnvironmentId } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { resolveOlderSettledScopes } from "@t3tools/client-runtime/state/thread-list";
import { unloadedOlderSettledCount } from "@t3tools/client-runtime/state/threads";
import { useState } from "react";

import { scopedProjectKey } from "../../lib/scopedEntities";
import {
  showMoreOlderSettled,
  useOlderSettledShelf,
  useOlderSettledShelfGrowth,
} from "../../state/olderSettledShelf";
import type { HomeProjectScope } from "../home/homeThreadList";
import { isDrawerHistoryThread, type DrawerHistory } from "./drawer-project-items";
import {
  THREAD_LIST_V2_SETTLED_INITIAL_COUNT,
  THREAD_LIST_V2_SETTLED_PAGE_COUNT,
  type ThreadListV2ListItem,
  type ThreadListV2ThreadListItem,
} from "./threadListV2";

export function useDrawerHistory(input: {
  readonly visible: boolean;
  readonly scopes: readonly HomeProjectScope[];
  readonly expandedProjects: ReadonlySet<string>;
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly items: readonly ThreadListV2ListItem[];
  readonly catalog: ReturnType<typeof useOlderSettledShelf>["environments"];
}) {
  const [open, setOpen] = useState<{ readonly key: string; readonly limit: number } | null>(null);
  const active = input.scopes.find(
    (scope) =>
      scope.key === open?.key &&
      (scope.representative.isScratch || input.expandedProjects.has(scope.key)),
  );
  const environmentIds = [...input.settlementEnvironmentIds];
  const scopes = active
    ? resolveOlderSettledScopes({ environmentIds, projectRefs: active.projectRefs })
    : [];
  const shelf = useOlderSettledShelf({
    scopes,
    expanded: input.visible && active !== undefined,
    visibleCount: open?.limit ?? 0,
  });

  const scopeByProject = new Map(
    input.scopes.flatMap((scope) =>
      scope.projectRefs.map(
        (ref) => [scopedProjectKey(ref.environmentId, ref.projectId), scope.key] as const,
      ),
    ),
  );
  const localRows = new Map<string, ThreadListV2ThreadListItem[]>();
  const threadsByScope = new Map<string, EnvironmentThreadShell[]>();
  for (const item of input.items) {
    if (item.type !== "v2-thread" || !isDrawerHistoryThread(item)) continue;
    const { environmentId, projectId } = item.item.thread;
    const key = scopeByProject.get(scopedProjectKey(environmentId, projectId));
    if (key === undefined) continue;
    const rows = localRows.get(key) ?? [];
    rows.push(item);
    localRows.set(key, rows);
  }
  for (const thread of input.threads) {
    const key = scopeByProject.get(scopedProjectKey(thread.environmentId, thread.projectId));
    if (key === undefined) continue;
    const threads = threadsByScope.get(key) ?? [];
    threads.push(thread);
    threadsByScope.set(key, threads);
  }
  const counts = new Map(
    input.scopes.map((scope) => [
      scope.key,
      (localRows.get(scope.key)?.length ?? 0) +
        unloadedOlderSettledCount({
          olderSettled: (id) => input.catalog.get(id)?.older ?? null,
          scopes: resolveOlderSettledScopes({ environmentIds, projectRefs: scope.projectRefs }),
          threads: threadsByScope.get(scope.key) ?? [],
        }),
    ]),
  );
  const listed = active
    ? (localRows.get(active.key) ?? []).filter((item) => shelf.isListed(item.item.thread))
    : [];
  useOlderSettledShelfGrowth(
    shelf,
    listed.map((item) => item.item.thread),
  );
  const history: DrawerHistory = {
    counts,
    expandedKey: active?.key ?? null,
    rows: listed.slice(0, open?.limit ?? 0),
    state: shelf.loading ? "loading" : shelf.failed ? "failed" : undefined,
  };
  return {
    history,
    toggle: (key: string) =>
      setOpen((current) =>
        current?.key === key ? null : { key, limit: THREAD_LIST_V2_SETTLED_INITIAL_COUNT },
      ),
    close: (key: string) => setOpen((current) => (current?.key === key ? null : current)),
    showMore: () =>
      showMoreOlderSettled(shelf, () =>
        setOpen(
          (current) =>
            current && {
              ...current,
              limit: current.limit + THREAD_LIST_V2_SETTLED_PAGE_COUNT,
            },
        ),
      ),
  };
}
