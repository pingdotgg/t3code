import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { ArrowLeftIcon, BookOpenIcon, LayersIcon, ListTodoIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { useRightPanelStore } from "~/rightPanelStore";
import { useVisibleThreadShells } from "~/state/entities";
import { buildThreadRouteParams } from "~/threadRoutes";
import { isStudioChildThread } from "./studioThreads";

export function StudioHeaderPulse({
  threadRef,
  environmentId,
  projectId,
  mainThreadId,
  isMainChat,
  rightPanelOpen,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly mainThreadId: ThreadId;
  readonly isMainChat: boolean;
  readonly rightPanelOpen: boolean;
}) {
  const gt = useGT();
  const router = useRouter();
  const threads = useVisibleThreadShells();
  const childThreads = threads.filter((thread) =>
    isStudioChildThread(thread, {
      environmentId,
      projectId,
      mainThreadId,
    }),
  );
  const runningCount = childThreads.filter((thread) =>
    threadRuntimeIsActive(thread.runtime),
  ).length;
  const needsYouCount = childThreads.filter(
    (thread) => thread.hasPendingApprovals || thread.hasPendingUserInput,
  ).length;

  const openTab = (tab: "studio-threads" | "studio-context") => {
    useRightPanelStore.getState().openStudioWorkspace(threadRef, tab);
  };

  if (!isMainChat) {
    const mainRef = scopeThreadRef(environmentId, mainThreadId);
    return (
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() => {
            useRightPanelStore.getState().openStudioWorkspace(mainRef, "studio-threads");
            void router.navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(mainRef),
            });
          }}
        >
          <ArrowLeftIcon className="size-3.5" />
          <T>Studio main chat</T>
        </Button>
      </div>
    );
  }

  return (
    <div className="flex shrink-0 items-center gap-1.5">
      <button
        type="button"
        onClick={() => openTab("studio-threads")}
        aria-label={gt`Open Studio threads`}
        className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-border/70 bg-secondary/60 px-2.5 py-0.5 text-2xs font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
      >
        {needsYouCount > 0 ? (
          <span className="size-1.5 rounded-full bg-warning" />
        ) : runningCount > 0 ? (
          <span className="size-1.5 rounded-full bg-info" />
        ) : (
          <LayersIcon className="size-3 shrink-0" />
        )}
        {needsYouCount > 0 && runningCount > 0 ? (
          <T>
            <Var>{runningCount}</Var> active · <Var>{needsYouCount}</Var> needs you
          </T>
        ) : needsYouCount > 0 ? (
          <T>
            <Var>{needsYouCount}</Var> needs you
          </T>
        ) : runningCount > 0 ? (
          <T>
            <Var>{runningCount}</Var> active
          </T>
        ) : (
          <T>Studio</T>
        )}
      </button>
      {!rightPanelOpen ? (
        <div className="flex items-center gap-1">
          <Button type="button" size="xs" variant="ghost" onClick={() => openTab("studio-threads")}>
            <ListTodoIcon className="size-3.5" />
            <T>Threads</T>
          </Button>
          <Button type="button" size="xs" variant="ghost" onClick={() => openTab("studio-context")}>
            <BookOpenIcon className="size-3.5" />
            <T>Context</T>
          </Button>
        </div>
      ) : null}
    </div>
  );
}
