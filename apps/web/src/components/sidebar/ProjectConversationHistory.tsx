import {
  scopedProjectKey,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { sortSettledThreads } from "@t3tools/client-runtime/state/thread-sort";
import type { OlderSettledScope } from "@t3tools/client-runtime/state/threads";
import type {
  EnvironmentId,
  ProjectId,
  ScopedProjectRef,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CheckCircle2Icon } from "lucide-react";
import { useState } from "react";

import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useQuietThreadShells } from "../../state/entities";
import { useOlderSettledShelf, useOlderSettledShelfGrowth } from "../../state/olderSettledShelf";
import { filterSidebarV2VisibleThreads, sortWorkingThreadsBySend } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";

const HISTORY_PAGE_SIZE = 25;

function projectConversationScopes(projects: readonly ScopedProjectRef[]): OlderSettledScope[] {
  const projectIdsByEnvironment = new Map<EnvironmentId, ProjectId[]>();
  for (const { environmentId, projectId } of projects) {
    const ids = projectIdsByEnvironment.get(environmentId) ?? [];
    ids.push(projectId);
    projectIdsByEnvironment.set(environmentId, ids);
  }
  return Array.from(projectIdsByEnvironment, ([environmentId, projectIds]) => ({
    environmentId,
    projectIds,
  }));
}

// An open folder can need threads below the environment-wide shell cut even before history opens.
export function LoadRecentProjectSettledThreads(props: {
  readonly projects: readonly ScopedProjectRef[];
  readonly threads: readonly EnvironmentThreadShell[];
  readonly visibleCount: number;
}) {
  const shelf = useOlderSettledShelf({
    scopes: projectConversationScopes(props.projects),
    expanded: true,
    visibleCount: props.visibleCount,
  });
  useOlderSettledShelfGrowth(shelf, props.threads.filter(shelf.isListed));
  return null;
}

export function ProjectConversationHistory(props: {
  readonly project: SidebarProjectSnapshot;
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly onClose: () => void;
  readonly onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const [visibleCount, setVisibleCount] = useState(HISTORY_PAGE_SIZE);
  const projectKeys = new Set(props.project.memberProjectRefs.map(scopedProjectKey));
  const threads = filterSidebarV2VisibleThreads(
    useQuietThreadShells(),
    projectKeys,
    props.delegatedUnderParent,
  );
  const unsettled: EnvironmentThreadShell[] = [];
  const settled: EnvironmentThreadShell[] = [];
  for (const thread of threads) {
    (thread.settledOverride === "settled" ? settled : unsettled).push(thread);
  }
  const shelf = useOlderSettledShelf({
    scopes: projectConversationScopes(props.project.memberProjectRefs),
    expanded: true,
    visibleCount: Math.max(0, visibleCount - unsettled.length),
  });
  const listedSettled = sortSettledThreads(settled.filter(shelf.isListed));
  useOlderSettledShelfGrowth(shelf, listedSettled);
  const visible = [...sortWorkingThreadsBySend(unsettled), ...listedSettled].slice(0, visibleCount);
  const hasMore =
    shelf.loading ||
    shelf.failed ||
    unsettled.length + listedSettled.length > visibleCount ||
    [...shelf.environments.values()].some(({ pages }) => pages.frontier !== null);
  const settledLabel = gt("Settled", { $context: "thread status" });

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {gt("All conversations in {project}", { project: props.project.displayName })}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <ul className="space-y-0.5">
            {visible.map((thread) => {
              const ref = scopeThreadRef(thread.environmentId, thread.id);
              const isSettled = thread.settledOverride === "settled";
              return (
                <li key={scopedThreadKey(ref)}>
                  <button
                    type="button"
                    className="flex min-h-9 w-full cursor-pointer items-center gap-3 rounded-md px-2 text-left text-sm hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
                    onClick={() => props.onOpenThread(ref)}
                  >
                    <span className="min-w-0 flex-1 wrap-break-word">{thread.title}</span>
                    {isSettled ? (
                      <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                        <CheckCircle2Icon aria-hidden className="size-3.5" />
                        {settledLabel}
                      </span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
          {visible.length === 0 && !hasMore ? (
            <p className="text-sm text-muted-foreground">
              {gt("No threads in {project} yet", { project: props.project.displayName })}
            </p>
          ) : null}
          {hasMore ? (
            <Button
              variant="ghost"
              aria-disabled={shelf.loading}
              onClick={() => {
                if (shelf.loading) return;
                if (shelf.failed) shelf.retry();
                else setVisibleCount((count) => count + HISTORY_PAGE_SIZE);
              }}
            >
              {shelf.loading
                ? gt("Loading")
                : shelf.failed
                  ? gt("Could not load older threads. Retry")
                  : gt("Show more")}
            </Button>
          ) : null}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
