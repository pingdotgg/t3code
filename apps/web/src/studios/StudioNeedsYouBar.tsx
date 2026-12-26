import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, Var } from "gt-react";
import { ArrowRightIcon } from "lucide-react";

import { useRightPanelStore } from "~/rightPanelStore";
import { useVisibleThreadShells } from "~/state/entities";
import { childThreadApprovalsAtom } from "~/state/threads";
import { isStudioChildThread } from "./studioThreads";

export function StudioNeedsYouBar({
  threadRef,
  environmentId,
  projectId,
}: {
  readonly threadRef: ScopedThreadRef | null;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
}) {
  const gt = useGT();
  const allThreads = useVisibleThreadShells();
  const inlineApprovals = useAtomValue(childThreadApprovalsAtom(threadRef));

  if (threadRef === null || projectId === null) return null;

  const inlineApprovalThreadIds = new Set(inlineApprovals.map((entry) => entry.thread.threadId));

  const waitingThreads = allThreads
    .filter((thread) => {
      if (
        !isStudioChildThread(thread, {
          environmentId,
          projectId,
          mainThreadId: threadRef.threadId,
        })
      ) {
        return false;
      }
      if (thread.hasPendingUserInput) return true;
      if (thread.hasPendingApprovals && !inlineApprovalThreadIds.has(thread.id)) {
        return true;
      }
      return false;
    })
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));

  if (waitingThreads.length === 0) return null;

  return (
    <div
      data-testid="studio-needs-you-bar"
      className="mb-2 flex flex-col gap-1.5 rounded-2xl border border-warning/30 bg-card/85 px-3.5 py-2.5 shadow-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-2xs font-semibold text-warning">
          <span className="size-1.5 rounded-full bg-warning" />
          <T>
            <Var>{waitingThreads.length}</Var> Studio thread needs you
          </T>
        </span>
        <button
          type="button"
          onClick={() =>
            useRightPanelStore.getState().openStudioWorkspace(threadRef, "studio-threads")
          }
          className="cursor-pointer text-2xs text-muted-foreground transition-colors hover:text-foreground"
        >
          <T>View all</T>
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {waitingThreads.slice(0, 4).map((thread) => {
          const reason = thread.hasPendingApprovals ? gt`Approval` : gt`Question`;
          return (
            <button
              key={thread.id}
              type="button"
              onClick={() => useRightPanelStore.getState().openThread(threadRef, thread.id)}
              className="inline-flex max-w-64 cursor-pointer items-center gap-1.5 rounded-lg bg-muted/60 px-2.5 py-1 text-left text-xs text-foreground transition-colors hover:bg-muted"
            >
              <span className="shrink-0 text-3xs font-medium text-warning">{reason}</span>
              <span className="truncate">{thread.title}</span>
              <ArrowRightIcon className="size-3 shrink-0 text-muted-foreground" />
            </button>
          );
        })}
      </div>
    </div>
  );
}
