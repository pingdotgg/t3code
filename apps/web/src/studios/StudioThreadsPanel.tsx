import {
  scopeProjectRef,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  PlusIcon,
  RotateCcwIcon,
  SearchIcon,
} from "lucide-react";
import { useState } from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useVisibleThreadShells } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";

type StudioThreadFilter = "all" | "needs-you" | "running" | "resolved";

function threadBucket(
  thread: EnvironmentThreadShell,
): "needs-you" | "running" | "idle" | "resolved" {
  if (thread.hasPendingApprovals || thread.hasPendingUserInput) {
    return "needs-you";
  }
  if (threadRuntimeIsActive(thread.runtime)) return "running";
  if (thread.settledAt !== null) return "resolved";
  return "idle";
}

function StudioThreadGroupSection({
  title,
  count,
  tone,
  defaultOpen = true,
  children,
}: {
  readonly title: string;
  readonly count: number;
  readonly tone: "warning" | "info" | "muted" | "success";
  readonly defaultOpen?: boolean;
  readonly children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  if (count === 0) return null;
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <section className="flex flex-col gap-1.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex cursor-pointer items-center justify-between gap-2 px-1 py-0.5 text-2xs font-medium tracking-wide text-muted-foreground uppercase transition-colors hover:text-foreground"
      >
        <span className="inline-flex items-center gap-1.5">
          <Chevron className="size-3 shrink-0" />
          <span
            className={cn(
              "size-1.5 rounded-full",
              tone === "warning" && "bg-warning",
              tone === "info" && "bg-info",
              tone === "success" && "bg-success",
              tone === "muted" && "bg-muted-foreground/50",
            )}
          />
          {title}
        </span>
        <span className="tabular-nums">{count}</span>
      </button>
      {open ? <div className="flex flex-col gap-1">{children}</div> : null}
    </section>
  );
}

export function StudioThreadsPanel({
  threadRef,
  environmentId,
  projectId,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
}) {
  const gt = useGT();
  const router = useRouter();
  const handleNewThread = useNewThreadHandler();
  const settleThread = useAtomCommand(threadEnvironment.settle);
  const unsettleThread = useAtomCommand(threadEnvironment.unsettle);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<StudioThreadFilter>("all");

  const panelState = useRightPanelStore((state) => state.byThreadKey[scopedThreadKey(threadRef)]);
  const openSideThreadIds = new Set(
    (panelState?.surfaces ?? [])
      .filter((surface) => surface.kind === "thread")
      .map((surface) => surface.threadId),
  );

  const allThreads = useVisibleThreadShells();
  const studioThreads = allThreads
    .filter(
      (thread) =>
        projectId !== null &&
        thread.environmentId === environmentId &&
        thread.projectId === projectId &&
        thread.id !== threadRef.threadId,
    )
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));

  const normalizedQuery = query.trim().toLowerCase();
  const searched = normalizedQuery
    ? studioThreads.filter(
        (thread) =>
          thread.title.toLowerCase().includes(normalizedQuery) ||
          (thread.branch?.toLowerCase().includes(normalizedQuery) ?? false),
      )
    : studioThreads;

  const needsYou = searched.filter((thread) => threadBucket(thread) === "needs-you");
  const running = searched.filter((thread) => threadBucket(thread) === "running");
  const idle = searched.filter((thread) => threadBucket(thread) === "idle");
  const resolved = searched.filter((thread) => threadBucket(thread) === "resolved");

  const openInSideTab = (thread: EnvironmentThreadShell) => {
    useRightPanelStore.getState().openThread(threadRef, thread.id);
  };

  const openFullScreen = (thread: EnvironmentThreadShell) => {
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
    });
  };

  const toggleSettled = (thread: EnvironmentThreadShell) => {
    if (thread.settledAt !== null) {
      void unsettleThread({
        environmentId: thread.environmentId,
        input: { threadId: thread.id, reason: "user" },
      });
    } else {
      void settleThread({
        environmentId: thread.environmentId,
        input: { threadId: thread.id },
      });
    }
  };

  const renderRow = (thread: EnvironmentThreadShell) => {
    const bucket = threadBucket(thread);
    const isOpenInPane = openSideThreadIds.has(thread.id);
    const attention = thread.hasPendingApprovals
      ? gt`Approval needed`
      : thread.hasPendingUserInput
        ? gt`Waiting for input`
        : null;
    return (
      <div
        key={thread.id}
        className={cn(
          "group flex items-start gap-1.5 rounded-lg border px-2.5 py-2 transition-colors hover:border-border/80",
          bucket === "needs-you"
            ? "border-warning/50 bg-card"
            : isOpenInPane
              ? "border-primary/40 bg-secondary/40"
              : "border-border/60 bg-card",
        )}
      >
        <button
          type="button"
          onClick={() => openInSideTab(thread)}
          className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 text-left"
        >
          <span className="mt-1 flex shrink-0 items-center justify-center">
            {bucket === "resolved" ? (
              <CheckCircle2Icon className="size-3.5 text-success" />
            ) : bucket === "needs-you" ? (
              <span className="size-2 rounded-full bg-warning" />
            ) : bucket === "running" ? (
              <span className="size-2 rounded-full bg-info" />
            ) : (
              <ClockIcon className="size-3.5 text-muted-foreground/70" />
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center justify-between gap-2">
              <span className="truncate text-xs font-medium text-foreground">{thread.title}</span>
              <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
                <RelativeTime timestamp={thread.updatedAt} />
              </span>
            </span>
            <span className="mt-0.5 flex items-center gap-1.5 truncate text-2xs text-muted-foreground">
              {attention ? (
                <span className="font-medium text-warning">{attention}</span>
              ) : bucket === "running" ? (
                <span className="text-info">
                  <T>Working…</T>
                </span>
              ) : thread.branch ? (
                <span className="font-mono">{thread.branch}</span>
              ) : (
                <T>Studio thread</T>
              )}
              {isOpenInPane ? (
                <span className="rounded-sm bg-secondary px-1 py-0.5 text-3xs font-medium text-foreground">
                  <T>Side tab</T>
                </span>
              ) : null}
            </span>
          </span>
        </button>
        <div className="mt-0.5 flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
          {bucket !== "running" ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-label={
                      bucket === "resolved"
                        ? gt`Reopen ${{ title: thread.title }}`
                        : gt`Resolve ${{ title: thread.title }}`
                    }
                    onClick={() => toggleSettled(thread)}
                    className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground"
                  />
                }
              >
                {bucket === "resolved" ? (
                  <RotateCcwIcon className="size-3.5" />
                ) : (
                  <CheckCircle2Icon className="size-3.5" />
                )}
              </TooltipTrigger>
              <TooltipPopup side="top">
                {bucket === "resolved" ? <T>Reopen thread</T> : <T>Mark resolved</T>}
              </TooltipPopup>
            </Tooltip>
          ) : null}
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={gt`Open ${{ title: thread.title }} full screen`}
                  onClick={() => openFullScreen(thread)}
                  className="flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground"
                />
              }
            >
              <ArrowUpRightIcon className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup side="top">
              <T>Open full thread</T>
            </TooltipPopup>
          </Tooltip>
        </div>
      </div>
    );
  };

  const showNeedsYou = filter === "all" || filter === "needs-you";
  const showRunning = filter === "all" || filter === "running";
  const showIdle = filter === "all";
  const showResolved = filter === "all" || filter === "resolved";
  const visibleCount =
    (showNeedsYou ? needsYou.length : 0) +
    (showRunning ? running.length : 0) +
    (showIdle ? idle.length : 0) +
    (showResolved ? resolved.length : 0);

  return (
    <div data-testid="studio-threads-panel" className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex flex-col gap-2 border-b border-border/60 p-3">
        <div className="flex items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <Input
              size="sm"
              placeholder={gt`Search Studio threads…`}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          {projectId ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void handleNewThread(scopeProjectRef(environmentId, projectId))}
            >
              <PlusIcon className="size-3.5" />
              <T>Thread</T>
            </Button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              { id: "all", label: gt`All`, count: searched.length },
              { id: "needs-you", label: gt`Needs you`, count: needsYou.length },
              { id: "running", label: gt`Running`, count: running.length },
              { id: "resolved", label: gt`Resolved`, count: resolved.length },
            ] as const
          ).map((pill) => (
            <button
              key={pill.id}
              type="button"
              aria-pressed={filter === pill.id}
              onClick={() => setFilter(pill.id)}
              className={cn(
                "cursor-pointer rounded-full border px-2.5 py-0.5 text-2xs font-medium transition-colors",
                filter === pill.id
                  ? "border-transparent bg-primary text-primary-foreground"
                  : "border-border/70 bg-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              {pill.label} ({pill.count})
            </button>
          ))}
        </div>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-4 p-3">
          {showNeedsYou ? (
            <StudioThreadGroupSection title={gt`Needs you`} count={needsYou.length} tone="warning">
              {needsYou.map(renderRow)}
            </StudioThreadGroupSection>
          ) : null}

          {showRunning ? (
            <StudioThreadGroupSection title={gt`Running`} count={running.length} tone="info">
              {running.map(renderRow)}
            </StudioThreadGroupSection>
          ) : null}

          {showIdle ? (
            <StudioThreadGroupSection title={gt`Open`} count={idle.length} tone="muted">
              {idle.map(renderRow)}
            </StudioThreadGroupSection>
          ) : null}

          {showResolved ? (
            <StudioThreadGroupSection title={gt`Resolved`} count={resolved.length} tone="success">
              {resolved.map(renderRow)}
            </StudioThreadGroupSection>
          ) : null}

          {visibleCount === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border/70 px-4 py-8 text-center">
              <p className="text-xs font-medium text-foreground">
                {studioThreads.length === 0 ? (
                  <T>No spawned threads yet</T>
                ) : (
                  <T>No matching threads</T>
                )}
              </p>
              <p className="max-w-56 text-2xs text-muted-foreground">
                {studioThreads.length === 0 ? (
                  <T>
                    Ask the main chat to tackle bigger work and it will spin up parallel threads
                    here, or start one yourself.
                  </T>
                ) : (
                  <T>Try clearing your search or switching filters.</T>
                )}
              </p>
            </div>
          ) : null}
        </div>
      </ScrollArea>
    </div>
  );
}
