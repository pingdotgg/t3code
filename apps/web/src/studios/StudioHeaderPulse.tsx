import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useRouter } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { ArrowLeftIcon, BookOpenIcon, LayersIcon, ListTodoIcon } from "lucide-react";

import { resolveThreadLastVisitedAt } from "~/components/Sidebar.logic";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useVisibleThreadShells } from "~/state/entities";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useUiStateStore } from "~/uiStateStore";
import { StudioSignalPill, StudioStatusGlyph } from "./StudioStatusIndicator";
import {
  isStudioChildThread,
  resolveStudioSummaryStatus,
  resolveStudioThreadStatusLabel,
} from "./studioThreads";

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
  const localLastVisitedAtById = useUiStateStore((store) => store.threadLastVisitedAtById);
  const resolveVisitedAt = (thread: EnvironmentThreadShell) =>
    resolveThreadLastVisitedAt(
      thread.lastVisitedAt,
      localLastVisitedAtById[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
    );
  const mainThread = threads.find(
    (thread) => thread.environmentId === environmentId && thread.id === mainThreadId,
  );
  const mainStatus = mainThread
    ? resolveStudioThreadStatusLabel(mainThread, resolveVisitedAt(mainThread))
    : null;
  const childThreads = threads.filter((thread) =>
    isStudioChildThread(thread, {
      environmentId,
      projectId,
      mainThreadId,
    }),
  );
  const childSummary = resolveStudioSummaryStatus(childThreads, resolveVisitedAt);

  const openTab = (tab: "studio-threads" | "studio-context") => {
    useRightPanelStore.getState().openStudioWorkspace(threadRef, tab);
  };

  if (!isMainChat) {
    const mainRef = scopeThreadRef(environmentId, mainThreadId);
    const mainReady = mainStatus === null && mainThread?.latestRun?.status === "completed";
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
          {mainStatus !== null ? (
            <StudioSignalPill status={mainStatus} />
          ) : mainReady ? (
            <StudioStatusGlyph kind="done" />
          ) : null}
        </Button>
      </div>
    );
  }

  const mainNeedsYou =
    mainStatus !== null &&
    (mainStatus.kind === "approval" ||
      mainStatus.kind === "input" ||
      mainStatus.kind === "action" ||
      mainStatus.kind === "request");
  const mainLive =
    mainStatus !== null && (mainStatus.kind === "working" || mainStatus.kind === "preparing");
  const mainWaiting = mainStatus?.kind === "waiting";
  const mainFailed =
    mainStatus !== null && (mainStatus.kind === "failed" || mainStatus.kind === "limited");
  const mainReady = mainStatus === null && mainThread?.latestRun?.status === "completed";

  const totalNeedsYou = childSummary.needsYouCount + (mainNeedsYou ? 1 : 0);
  const totalFailed = childSummary.failedCount + (mainFailed ? 1 : 0);
  const pillKind =
    totalNeedsYou > 0
      ? mainNeedsYou && mainStatus !== null
        ? mainStatus.kind
        : (childSummary.topStatus?.kind ?? "approval")
      : mainLive || childSummary.activeCount > 0
        ? "working"
        : mainWaiting
          ? "waiting"
          : totalFailed > 0
            ? mainFailed && mainStatus !== null
              ? mainStatus.kind
              : "failed"
            : childSummary.completedCount > 0 || mainReady
              ? "done"
              : null;

  const pillToneClass =
    pillKind === "working"
      ? "border-info/35 bg-info/12 text-info hover:bg-info/18"
      : pillKind === "done"
        ? "border-success/35 bg-success/12 text-success hover:bg-success/18"
        : pillKind === "approval" ||
            pillKind === "input" ||
            pillKind === "action" ||
            pillKind === "limited"
          ? "border-warning/40 bg-warning/12 text-warning hover:bg-warning/18"
          : pillKind === "request"
            ? "border-guest/35 bg-guest/12 text-guest hover:bg-guest/18"
            : pillKind === "failed"
              ? "border-error/40 bg-error/12 text-error hover:bg-error/18"
              : "border-border/70 bg-secondary/60 text-muted-foreground hover:bg-secondary hover:text-foreground";

  return (
    <div className="flex shrink-0 items-center gap-1.5">
      <button
        type="button"
        onClick={() => openTab("studio-threads")}
        aria-label={gt`Open Studio threads`}
        data-studio-console-status={pillKind ?? "idle"}
        className={cn(
          "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-2xs font-medium transition-colors",
          pillToneClass,
        )}
      >
        {pillKind !== null ? (
          <StudioStatusGlyph kind={pillKind} />
        ) : (
          <LayersIcon className="size-3 shrink-0" />
        )}
        {totalNeedsYou > 0 && (mainLive || childSummary.activeCount > 0) ? (
          <T>
            <Var>{childSummary.activeCount + (mainLive ? 1 : 0)}</Var> live ·{" "}
            <Var>{totalNeedsYou}</Var> needs you
          </T>
        ) : totalNeedsYou > 0 ? (
          totalNeedsYou === 1 && mainNeedsYou ? (
            <T>Needs you</T>
          ) : (
            <T>
              <Var>{totalNeedsYou}</Var> needs you
            </T>
          )
        ) : mainLive && childSummary.activeCount > 0 ? (
          <T>
            Live · <Var>{childSummary.activeCount}</Var> active
          </T>
        ) : mainLive ? (
          <T>Live</T>
        ) : mainWaiting && childSummary.activeCount > 0 ? (
          <T>
            Waiting · <Var>{childSummary.activeCount}</Var> live
          </T>
        ) : mainWaiting ? (
          <T>Waiting</T>
        ) : childSummary.activeCount > 0 ? (
          <T>
            <Var>{childSummary.activeCount}</Var> live
          </T>
        ) : totalFailed > 0 ? (
          totalFailed === 1 && mainFailed ? (
            <T>Failed</T>
          ) : (
            <T>
              <Var>{totalFailed}</Var> failed
            </T>
          )
        ) : childSummary.completedCount > 0 ? (
          <T>
            <Var>{childSummary.completedCount}</Var> ready
          </T>
        ) : mainReady ? (
          <T>Ready</T>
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
