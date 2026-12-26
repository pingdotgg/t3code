import {
  scopeProjectRef,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useRouter } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  GitBranchIcon,
  ListFilterIcon,
  PlusIcon,
  RotateCcwIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { resolveThreadLastVisitedAt } from "~/components/Sidebar.logic";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "~/components/ui/menu";
import { ScrollArea } from "~/components/ui/scroll-area";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useUiStateStore } from "~/uiStateStore";
import { StudioSignalPill, StudioStatusGlyph } from "./StudioStatusIndicator";
import {
  isStudioChildThread,
  resolveStudioThreadStatusLabel,
  sortStudioSidebarThreads,
  studioThreadBucket,
} from "./studioThreads";

type StudioThreadFilter = "all" | "needs-you" | "active" | "resolved";

function StudioThreadGroupSection({
  title,
  count,
  showEmptyPlaceholder = false,
  defaultOpen = true,
  children,
}: {
  readonly title: string;
  readonly count: number;
  readonly showEmptyPlaceholder?: boolean;
  readonly defaultOpen?: boolean;
  readonly children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  if (count === 0 && !showEmptyPlaceholder) return null;
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  return (
    <section className="flex flex-col gap-1.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex cursor-pointer items-center gap-1 self-start px-1 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
      >
        <span>{title}</span>
        <span aria-hidden>·</span>
        <span className="tabular-nums">{count}</span>
        <Chevron className="size-3 shrink-0" />
      </button>
      {open ? (
        count > 0 ? (
          <div className="flex flex-col gap-0.5">{children}</div>
        ) : showEmptyPlaceholder ? (
          <div className="rounded-xl border border-dashed border-border/75 px-4 py-6 text-center text-xs text-muted-foreground">
            <T>No threads yet</T>
          </div>
        ) : null
      ) : null}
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
  const allProjects = useProjects();
  const localLastVisitedAtById = useUiStateStore((store) => store.threadLastVisitedAtById);
  const resolveVisitedAt = (thread: EnvironmentThreadShell) =>
    resolveThreadLastVisitedAt(
      thread.lastVisitedAt,
      localLastVisitedAtById[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
    );
  const projectTitlesById = new Map(
    allProjects
      .filter((project) => project.environmentId === environmentId)
      .map((project) => [project.id, project.title] as const),
  );
  const studioThreads = sortStudioSidebarThreads(
    allThreads.filter(
      (thread) =>
        projectId !== null &&
        isStudioChildThread(thread, {
          environmentId,
          projectId,
          mainThreadId: threadRef.threadId,
        }),
    ),
    resolveVisitedAt,
  );

  const normalizedQuery = query.trim().toLowerCase();
  const searched = normalizedQuery
    ? studioThreads.filter(
        (thread) =>
          thread.title.toLowerCase().includes(normalizedQuery) ||
          (thread.branch?.toLowerCase().includes(normalizedQuery) ?? false),
      )
    : studioThreads;

  const needsYou = searched.filter((thread) => studioThreadBucket(thread) === "needs-you");
  const active = searched.filter((thread) => studioThreadBucket(thread) === "active");
  const idle = searched.filter((thread) => studioThreadBucket(thread) === "idle");
  const resolved = searched.filter((thread) => studioThreadBucket(thread) === "resolved");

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
    const bucket = studioThreadBucket(thread);
    const isOpenInPane = openSideThreadIds.has(thread.id);
    const lastVisitedAt = resolveVisitedAt(thread);
    const statusLabel = resolveStudioThreadStatusLabel(thread, lastVisitedAt);
    const linkedProjectTitle =
      projectId !== null && thread.projectId !== projectId
        ? projectTitlesById.get(thread.projectId)
        : undefined;
    return (
      <div
        key={thread.id}
        className={cn(
          "group flex items-center gap-2 rounded-lg px-2 py-2 transition-colors hover:bg-muted/50",
          isOpenInPane && "bg-muted/65",
        )}
      >
        <button
          type="button"
          onClick={() => openInSideTab(thread)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left"
        >
          <span className="flex size-4 shrink-0 items-center justify-center">
            {statusLabel !== null ? (
              <StudioStatusGlyph kind={statusLabel.kind} />
            ) : bucket === "resolved" ? (
              <CheckCircle2Icon className="size-3.5 text-muted-foreground" />
            ) : (
              <GitBranchIcon className="size-3.5 text-muted-foreground" />
            )}
          </span>
          <span className="min-w-0 flex-1 truncate text-sm text-foreground">{thread.title}</span>
          {linkedProjectTitle ? (
            <span className="max-w-24 shrink-0 truncate rounded-md bg-muted px-1.5 py-0.5 text-3xs font-medium text-muted-foreground">
              {linkedProjectTitle}
            </span>
          ) : null}
          {statusLabel ? <StudioSignalPill status={statusLabel} /> : null}
        </button>

        <span className="shrink-0 text-xs text-muted-foreground tabular-nums group-hover:hidden">
          <RelativeTime timestamp={thread.updatedAt} />
        </span>

        <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex focus-within:flex">
          {bucket !== "active" ? (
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
  const showActive = filter === "all" || filter === "active";
  const showIdle = filter === "all";
  const showResolved = filter === "all" || filter === "resolved";
  const isFilteredEmpty =
    (normalizedQuery.length > 0 || filter !== "all") &&
    (showNeedsYou ? needsYou.length : 0) +
      (showActive ? active.length : 0) +
      (showIdle ? idle.length : 0) +
      (showResolved ? resolved.length : 0) ===
      0;

  return (
    <div data-testid="studio-threads-panel" className="flex h-full min-h-0 flex-col bg-background">
      {/* Sleek single-row search + filter + new thread bar */}
      <div className="flex items-center gap-1.5 px-3 pt-2.5 pb-2">
        <div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg bg-muted/50 px-2.5 py-1.5">
          <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            type="text"
            placeholder={gt`Search threads`}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="w-full bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
          />
          {query ? (
            <button
              type="button"
              aria-label={gt`Clear search`}
              onClick={() => setQuery("")}
              className="cursor-pointer text-muted-foreground hover:text-foreground"
            >
              <XIcon className="size-3.5" />
            </button>
          ) : null}
        </div>

        <Menu>
          <MenuTrigger
            render={
              <button
                type="button"
                aria-label={gt`Filter threads`}
                className={cn(
                  "relative flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
                  filter !== "all" && "text-foreground",
                )}
              />
            }
          >
            <ListFilterIcon className="size-3.5" />
            {filter !== "all" ? (
              <span className="absolute top-1 right-1 size-1.5 rounded-full bg-primary" />
            ) : null}
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuRadioGroup
              value={filter}
              onValueChange={(value) => setFilter(value as StudioThreadFilter)}
            >
              <MenuRadioItem value="all">
                <T>All threads</T>
              </MenuRadioItem>
              <MenuRadioItem value="needs-you">
                <T>Needs you</T>
              </MenuRadioItem>
              <MenuRadioItem value="active">
                <T>Active</T>
              </MenuRadioItem>
              <MenuRadioItem value="resolved">
                <T>Resolved</T>
              </MenuRadioItem>
            </MenuRadioGroup>
          </MenuPopup>
        </Menu>

        {projectId ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={gt`New Studio thread`}
                  onClick={() => void handleNewThread(scopeProjectRef(environmentId, projectId))}
                  className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                />
              }
            >
              <PlusIcon className="size-4" />
            </TooltipTrigger>
            <TooltipPopup side="bottom">
              <T>New thread</T>
            </TooltipPopup>
          </Tooltip>
        ) : null}
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-5 px-3 py-2">
          {showNeedsYou ? (
            <StudioThreadGroupSection title={gt`Needs you`} count={needsYou.length}>
              {needsYou.map(renderRow)}
            </StudioThreadGroupSection>
          ) : null}

          {showActive ? (
            <StudioThreadGroupSection title={gt`Active`} count={active.length}>
              {active.map(renderRow)}
            </StudioThreadGroupSection>
          ) : null}

          {showIdle ? (
            <StudioThreadGroupSection
              title={gt`Idle`}
              count={idle.length}
              showEmptyPlaceholder={
                needsYou.length === 0 && active.length === 0 && !isFilteredEmpty
              }
            >
              {idle.map(renderRow)}
            </StudioThreadGroupSection>
          ) : null}

          {showResolved ? (
            <StudioThreadGroupSection title={gt`Resolved`} count={resolved.length}>
              {resolved.map(renderRow)}
            </StudioThreadGroupSection>
          ) : null}

          {isFilteredEmpty ? (
            <div className="rounded-xl border border-dashed border-border/75 px-4 py-6 text-center text-xs text-muted-foreground">
              <T>No matching threads</T>
            </div>
          ) : null}
        </div>
      </ScrollArea>
    </div>
  );
}
