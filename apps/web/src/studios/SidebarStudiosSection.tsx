import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { plainErrorSentence } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isStudioProject } from "@t3tools/contracts/orchestrationProject";
import type { ProjectIconOverride } from "@t3tools/contracts/project";
import { useRouter, useRouterState } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import {
  ArchiveIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleCheckIcon,
  EllipsisIcon,
  LayersIcon,
  PaletteIcon,
  PanelRightIcon,
  PlusIcon,
  RotateCcwIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  Undo2Icon,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useEffect,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { SidebarCompactTooltip } from "~/adaptiveSidebar/adaptiveSidebar";
import { ProjectFavicon } from "~/components/ProjectFavicon";
import { resolveThreadLastVisitedAt } from "~/components/Sidebar.logic";
import { Collapsible, CollapsiblePanel } from "~/components/ui/collapsible";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  useSidebar,
} from "~/components/ui/sidebar";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { cn } from "~/lib/utils";
import { readLocalApi } from "~/localApi";
import { claimSidebarThreads } from "~/product/sidebarThreadClaims";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  SIDEBAR_ACTION_BUTTON,
  SIDEBAR_ICON_SIZE,
  SIDEBAR_MENU_SCOPE,
  SIDEBAR_SECTION_GAP,
  SIDEBAR_SECTION_HEADER_GAP,
} from "~/sidebarMetrics/sidebarMetrics";
import { SidebarProjectRow } from "~/sidebarProjects/SidebarProjectRow";
import {
  SidebarSectionHeader,
  SidebarSectionHeaderAction,
} from "~/sidebarProjects/SidebarSectionHeader";
import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { projectEnvironment } from "~/state/projects";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { useUiStateStore } from "~/uiStateStore";
import { StudioSignalPill, StudioStatusGlyph } from "./StudioStatusIndicator";
import {
  collectClaimedStudioThreadKeys,
  isStudioChildThread,
  resolveStudioSummaryStatus,
  resolveStudioThreadStatusLabel,
  selectVisibleStudioSidebarThreads,
  sortStudioSidebarThreads,
  studioStatusDotClassName,
} from "./studioThreads";

const ProjectIconPickerDialog = lazy(() =>
  import("~/components/settings/ProjectIconPickerDialog").then((module) => ({
    default: module.ProjectIconPickerDialog,
  })),
);

const SIDEBAR_STUDIOS_OPEN_STORAGE_KEY = "cue:sidebar-studios-open";
const SIDEBAR_STUDIO_COLLAPSED_STORAGE_KEY = "cue:sidebar-studio-collapsed-ids";
const DEFAULT_VISIBLE_STUDIO_THREADS = 6;
const EMPTY_STRING_ARRAY: ReadonlyArray<string> = [];
const CollapsedStudioIdsSchema = Schema.Array(Schema.String);

function SidebarStudioChildRow({
  thread,
  isActive,
  linkedProjectTitle,
  lastVisitedAt,
  onOpen,
  onOpenInSidePanel,
  onToggleSettled,
  onArchive,
}: {
  readonly thread: EnvironmentThreadShell;
  readonly isActive: boolean;
  readonly linkedProjectTitle: string | undefined;
  readonly lastVisitedAt: string | undefined;
  readonly onOpen: () => void;
  readonly onOpenInSidePanel: () => void;
  readonly onToggleSettled: () => void;
  readonly onArchive: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [menuOpen, setMenuOpen] = useState(false);

  const statusLabel = resolveStudioThreadStatusLabel(thread, lastVisitedAt);
  const isSettled = thread.settledAt !== null;
  const isEmphasized = isActive || statusLabel !== null;

  const isRowEvent = (event: ReactMouseEvent | ReactKeyboardEvent) => {
    const target = event.target as Element;
    return event.currentTarget.contains(target) && target.closest("button") === null;
  };

  const statusText = statusLabel ? m(statusLabel.label) : undefined;
  const tooltipLines = [
    thread.title,
    [linkedProjectTitle, statusText].filter(Boolean).join(" · "),
  ].filter((line) => line.length > 0);

  return (
    <SidebarMenuSubItem>
      <Tooltip>
        <TooltipTrigger
          render={
            <SidebarMenuSubButton
              size="sm"
              isActive={isActive}
              render={
                <div
                  role="button"
                  tabIndex={0}
                  data-testid={`sidebar-studio-thread-${thread.id}`}
                  className={cn(
                    "group/sidebar-row",
                    menuOpen && !isActive && "bg-sidebar-row-hover",
                  )}
                />
              }
              onClick={(event) => {
                if (isRowEvent(event)) onOpen();
              }}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget) return;
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                onOpen();
              }}
              onContextMenu={(event) => {
                if (!event.currentTarget.contains(event.target as Element)) return;
                event.preventDefault();
                setMenuOpen(true);
              }}
            />
          }
        >
          <span className="flex size-3.5 shrink-0 items-center justify-center">
            {statusLabel !== null ? (
              <StudioStatusGlyph kind={statusLabel.kind} />
            ) : isSettled ? (
              <CircleCheckIcon
                aria-hidden
                className="size-3.5 shrink-0 text-sidebar-muted-foreground/55"
              />
            ) : (
              <span aria-hidden className="size-1.5 rounded-full bg-sidebar-muted-foreground/35" />
            )}
          </span>
          <span
            className={cn(
              "min-w-0 flex-1 truncate",
              isEmphasized
                ? "font-medium text-sidebar-foreground"
                : isSettled
                  ? "text-sidebar-muted-foreground/70"
                  : "text-sidebar-muted-foreground",
            )}
          >
            {thread.title}
          </span>
          <span
            className={cn(
              "items-center",
              menuOpen
                ? "flex"
                : "hidden group-focus-within/sidebar-row:flex group-any-hover/sidebar-row:flex",
            )}
          >
            <Menu open={menuOpen} onOpenChange={setMenuOpen}>
              <MenuTrigger
                render={
                  <button
                    type="button"
                    aria-label={gt`Actions for ${{ thread: thread.title }}`}
                    className={SIDEBAR_ACTION_BUTTON}
                  />
                }
              >
                <EllipsisIcon />
              </MenuTrigger>
              <MenuPopup side="bottom" align="end">
                <MenuItem onClick={onOpenInSidePanel}>
                  <PanelRightIcon className="size-4" />
                  <T>Open in side panel</T>
                </MenuItem>
                <MenuItem onClick={onToggleSettled}>
                  {isSettled ? (
                    <>
                      <RotateCcwIcon className="size-4" />
                      <T>Reopen thread</T>
                    </>
                  ) : (
                    <>
                      <CircleCheckIcon className="size-4" />
                      <T>Mark resolved</T>
                    </>
                  )}
                </MenuItem>
                <MenuItem onClick={onArchive}>
                  <ArchiveIcon className="size-4" />
                  <T>Archive thread</T>
                </MenuItem>
              </MenuPopup>
            </Menu>
          </span>
        </TooltipTrigger>
        <TooltipPopup side="right" className="max-w-64">
          <div className="flex flex-col gap-0.5">
            <span className="font-medium">{tooltipLines[0]}</span>
            {tooltipLines[1] ? (
              <span className="text-2xs text-muted-foreground">{tooltipLines[1]}</span>
            ) : null}
          </div>
        </TooltipPopup>
      </Tooltip>
    </SidebarMenuSubItem>
  );
}

export function SidebarStudiosSection({ loaded }: { readonly loaded: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const router = useRouter();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const { isMobile, setOpenMobile, state: sidebarState } = useSidebar();
  const handleNewThread = useNewThreadHandler();
  const updateProject = useAtomCommand(projectEnvironment.update);
  const deleteProject = useAtomCommand(projectEnvironment.delete, { reportFailure: false });
  const settleThread = useAtomCommand(threadEnvironment.settle);
  const unsettleThread = useAtomCommand(threadEnvironment.unsettle);
  const archiveThread = useAtomCommand(threadEnvironment.archive);
  const [open, setOpen] = useLocalStorage(SIDEBAR_STUDIOS_OPEN_STORAGE_KEY, true, Schema.Boolean);
  const [collapsedStudioIds, setCollapsedStudioIds] = useLocalStorage(
    SIDEBAR_STUDIO_COLLAPSED_STORAGE_KEY,
    EMPTY_STRING_ARRAY,
    CollapsedStudioIdsSchema,
  );
  const [showAllStudioKeys, setShowAllStudioKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [iconPickerStudio, setIconPickerStudio] = useState<{
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
    readonly title: string;
    readonly projectIcon: ProjectIconOverride | null;
  } | null>(null);
  const localLastVisitedAtById = useUiStateStore((store) => store.threadLastVisitedAtById);

  const projects = useProjects();
  const threads = useVisibleThreadShells();

  const studios = projects
    .filter((project) => project.archivedAt == null && isStudioProject(project))
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));

  const projectTitlesByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project.title] as const),
  );

  // Claim Studio threads (main chat + nested children, including archived Studios)
  // so they live under Studios instead of cluttering the flat Threads list below.
  const claimedStudioKeys = collectClaimedStudioThreadKeys(projects, threads);
  const claimedStudioSignature = claimedStudioKeys.join("\n");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers Studio threads in the external sidebar claim store while this section is mounted
  useEffect(() => {
    if (claimedStudioSignature.length === 0) return;
    return claimSidebarThreads("studios", claimedStudioSignature.split("\n"));
  }, [claimedStudioSignature]);

  const collapsedSet = new Set(collapsedStudioIds);
  const isCompactRail = !isMobile && sidebarState === "collapsed";

  const toggleStudioExpanded = (studioKey: string) => {
    setCollapsedStudioIds((current) =>
      current.includes(studioKey)
        ? current.filter((key) => key !== studioKey)
        : [...current, studioKey],
    );
  };

  const expandStudio = (studioKey: string) => {
    setCollapsedStudioIds((current) =>
      current.includes(studioKey) ? current.filter((key) => key !== studioKey) : current,
    );
  };

  const toggleStudioShowAll = (studioKey: string) => {
    setShowAllStudioKeys((current) => {
      const next = new Set(current);
      if (!next.delete(studioKey)) next.add(studioKey);
      return next;
    });
  };

  const openStudiosHome = (create = false) => {
    if (isMobile) setOpenMobile(false);
    void router.navigate({
      to: "/studios",
      search: create ? { create: true } : {},
    });
  };

  const openStudio = (
    environmentId: EnvironmentId,
    mainThreadId: ThreadId,
    tab?: "studio-threads" | "studio-context",
  ) => {
    if (isMobile) setOpenMobile(false);
    const ref = scopeThreadRef(environmentId, mainThreadId);
    useRightPanelStore.getState().openStudioWorkspace(ref, tab);
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(ref),
    });
  };

  const openStudioChildThread = (environmentId: EnvironmentId, threadId: ThreadId) => {
    if (isMobile) setOpenMobile(false);
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
  };

  const openStudioChildInSidePanel = (
    environmentId: EnvironmentId,
    mainThreadId: ThreadId,
    childThreadId: ThreadId,
  ) => {
    if (isMobile) setOpenMobile(false);
    const mainRef = scopeThreadRef(environmentId, mainThreadId);
    useRightPanelStore.getState().openThread(mainRef, childThreadId);
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(mainRef),
    });
  };

  const archiveStudio = (environmentId: EnvironmentId, projectId: ProjectId) => {
    void updateProject({
      environmentId,
      input: {
        projectId,
        archived: true,
      },
    });
  };

  const convertBackToProject = (environmentId: EnvironmentId, projectId: ProjectId) => {
    void updateProject({
      environmentId,
      input: {
        projectId,
        studioMainThreadId: null,
      },
    });
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Converted back to a regular project`,
        description: gt`All threads and files were kept.`,
      }),
    );
  };

  const handleDeleteStudio = async (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    title: string,
  ) => {
    const studioThreadCount = threads.filter(
      (thread) => thread.environmentId === environmentId && thread.projectId === projectId,
    ).length;
    const confirmText = [
      gt`Delete Studio "${{ title }}"?`,
      studioThreadCount > 0
        ? gt`This removes the Studio and its ${{ count: studioThreadCount }} threads from Cue. Files on disk are kept.`
        : gt`This removes the Studio from Cue. Files on disk are kept.`,
    ].join("\n");
    const api = readLocalApi();
    const confirmed = api
      ? await settlePromise(() => api.dialogs.confirm(confirmText, { variant: "destructive" }))
      : { _tag: "Success" as const, value: window.confirm(confirmText) };
    if (confirmed._tag === "Failure" || !confirmed.value) return;
    const result = await deleteProject({
      environmentId,
      input: { projectId },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not delete Studio`,
          description: plainErrorSentence(squashAtomCommandFailure(result)),
        }),
      );
    }
  };

  const activeThreadKey =
    threads
      .filter((thread) => pathname === `/${thread.environmentId}/${thread.id}`)
      .map((thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)))[0] ?? null;

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      data-testid="sidebar-studios-section"
      data-sidebar-section-open={open}
    >
      <div className={SIDEBAR_SECTION_GAP}>
        <SidebarSectionHeader
          title={gt`Studios`}
          open={open}
          onToggle={() => setOpen((current) => !current)}
          testId="sidebar-studios-toggle"
          action={
            <SidebarSectionHeaderAction
              label={gt`New Studio`}
              track="sidebar.studios.new"
              onClick={() => openStudiosHome(true)}
            >
              <PlusIcon />
            </SidebarSectionHeaderAction>
          }
        />
      </div>
      {!loaded ? null : (
        <CollapsiblePanel>
          <div className={cn(SIDEBAR_SECTION_HEADER_GAP, SIDEBAR_MENU_SCOPE)}>
            <SidebarMenu>
              {studios.length > 0 ? (
                <SidebarMenuItem>
                  <SidebarCompactTooltip label={gt`All studios`}>
                    <SidebarMenuButton
                      isActive={pathname === "/studios"}
                      onClick={() => openStudiosHome(false)}
                    >
                      <LayersIcon className="text-muted-foreground" />
                      <span className="flex-1 truncate">
                        <T>All studios</T>
                      </span>
                    </SidebarMenuButton>
                  </SidebarCompactTooltip>
                </SidebarMenuItem>
              ) : null}

              {studios.map((studio) => {
                const mainThreadId = studio.studioMainThreadId;
                if (mainThreadId == null) return null;
                const studioKey = `${studio.environmentId}:${studio.id}`;
                const resolveVisitedAt = (thread: EnvironmentThreadShell) =>
                  resolveThreadLastVisitedAt(
                    thread.lastVisitedAt,
                    localLastVisitedAtById[
                      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
                    ],
                  );
                const mainThread = threads.find(
                  (thread) =>
                    thread.environmentId === studio.environmentId && thread.id === mainThreadId,
                );
                const childThreads = sortStudioSidebarThreads(
                  threads.filter((thread) =>
                    isStudioChildThread(thread, {
                      environmentId: studio.environmentId,
                      projectId: studio.id,
                      mainThreadId,
                    }),
                  ),
                  resolveVisitedAt,
                );
                const allStudioThreads = mainThread ? [mainThread, ...childThreads] : childThreads;
                const studioSummary = resolveStudioSummaryStatus(
                  allStudioThreads,
                  resolveVisitedAt,
                );
                const mainStatus = mainThread
                  ? resolveStudioThreadStatusLabel(mainThread, resolveVisitedAt(mainThread))
                  : null;

                const isOnMainChat = pathname === `/${studio.environmentId}/${mainThreadId}`;
                const isOnChildThread = childThreads.some(
                  (thread) => pathname === `/${thread.environmentId}/${thread.id}`,
                );
                const hasChildren = childThreads.length > 0;
                const isExpanded = hasChildren && !collapsedSet.has(studioKey);
                const isParentActive =
                  isOnMainChat || (isOnChildThread && (!isExpanded || isCompactRail));

                const rowStatus =
                  !isExpanded || isCompactRail ? studioSummary.topStatus : mainStatus;
                const rowStatusCount =
                  !isExpanded || isCompactRail
                    ? rowStatus?.kind === "done"
                      ? studioSummary.completedCount
                      : rowStatus?.kind === "failed" || rowStatus?.kind === "limited"
                        ? studioSummary.failedCount
                        : rowStatus?.kind === "working" ||
                            rowStatus?.kind === "preparing" ||
                            rowStatus?.kind === "waiting"
                          ? studioSummary.activeCount
                          : rowStatus !== null
                            ? studioSummary.needsYouCount
                            : undefined
                    : undefined;

                const icon = (
                  <span
                    className={cn(
                      "relative flex shrink-0 items-center justify-center",
                      SIDEBAR_ICON_SIZE,
                    )}
                  >
                    {studio.projectIcon || studio.faviconPath ? (
                      <ProjectFavicon project={studio} className={SIDEBAR_ICON_SIZE} />
                    ) : (
                      <LayersIcon className="size-4 text-muted-foreground" />
                    )}
                    {isCompactRail && rowStatus !== null ? (
                      <span
                        aria-label={m(rowStatus.label)}
                        className={cn(
                          "absolute -top-0.5 -right-0.5 size-1.75 rounded-full ring-1 ring-sidebar",
                          studioStatusDotClassName(rowStatus.kind),
                        )}
                      />
                    ) : null}
                  </span>
                );

                const disclosure = hasChildren ? (
                  <button
                    type="button"
                    aria-expanded={isExpanded}
                    aria-label={
                      isExpanded
                        ? gt`Collapse threads in ${{ studio: studio.title }}`
                        : gt`Expand threads in ${{ studio: studio.title }}`
                    }
                    data-testid={`sidebar-studio-toggle-${studio.id}`}
                    onClick={() => toggleStudioExpanded(studioKey)}
                    className="inline-flex h-5 shrink-0 cursor-pointer items-center gap-0.5 rounded-md px-1 text-2xs text-sidebar-muted-foreground/75 transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    {!isExpanded ? (
                      <span className="tabular-nums">{childThreads.length}</span>
                    ) : null}
                    {isExpanded ? (
                      <ChevronDownIcon aria-hidden className="size-3.5" />
                    ) : (
                      <ChevronRightIcon aria-hidden className="size-3.5" />
                    )}
                  </button>
                ) : undefined;

                const expandedAll = showAllStudioKeys.has(studioKey);
                const { visible: visibleChildren, hiddenCount } = selectVisibleStudioSidebarThreads(
                  childThreads,
                  {
                    expandedAll,
                    activeThreadKey,
                    defaultLimit: DEFAULT_VISIBLE_STUDIO_THREADS,
                    resolveLastVisitedAt: resolveVisitedAt,
                  },
                );

                return (
                  <SidebarMenuItem key={studioKey}>
                    <SidebarProjectRow
                      label={studio.title}
                      tooltipLabel={
                        rowStatus ? `${studio.title} · ${m(rowStatus.label)}` : studio.title
                      }
                      icon={icon}
                      isActive={isParentActive}
                      status={
                        rowStatus ? (
                          <StudioSignalPill status={rowStatus} count={rowStatusCount} />
                        ) : undefined
                      }
                      newChatLabel={gt`New thread in ${{ studio: studio.title }}`}
                      onSelect={() => openStudio(studio.environmentId, mainThreadId)}
                      onNewChat={() => {
                        if (isMobile) setOpenMobile(false);
                        expandStudio(studioKey);
                        void handleNewThread(scopeProjectRef(studio.environmentId, studio.id));
                      }}
                      disclosure={disclosure}
                      menuLabel={gt`Actions for ${{ studio: studio.title }}`}
                      menuItems={
                        <>
                          <MenuItem
                            onClick={() =>
                              openStudio(studio.environmentId, mainThreadId, "studio-context")
                            }
                          >
                            <SlidersHorizontalIcon className="size-4" />
                            <T>Context &amp; instructions</T>
                          </MenuItem>
                          <MenuItem
                            onClick={() =>
                              setIconPickerStudio({
                                environmentId: studio.environmentId,
                                id: studio.id,
                                title: studio.title,
                                projectIcon: studio.projectIcon ?? null,
                              })
                            }
                          >
                            <PaletteIcon className="size-4" />
                            <T>Change icon</T>
                          </MenuItem>
                          <MenuItem
                            onClick={() => convertBackToProject(studio.environmentId, studio.id)}
                          >
                            <Undo2Icon className="size-4" />
                            <T>Convert to project</T>
                          </MenuItem>
                          <MenuItem onClick={() => archiveStudio(studio.environmentId, studio.id)}>
                            <ArchiveIcon className="size-4" />
                            <T>Archive Studio</T>
                          </MenuItem>
                          <MenuItem
                            variant="destructive"
                            onClick={() =>
                              void handleDeleteStudio(studio.environmentId, studio.id, studio.title)
                            }
                          >
                            <Trash2Icon className="size-4" />
                            <T>Delete Studio</T>
                          </MenuItem>
                        </>
                      }
                    />
                    {isExpanded ? (
                      <SidebarMenuSub data-testid={`sidebar-studio-threads-${studio.id}`}>
                        {visibleChildren.map((thread) => {
                          const threadKey = scopedThreadKey(
                            scopeThreadRef(thread.environmentId, thread.id),
                          );
                          const linkedProjectTitle =
                            thread.projectId !== studio.id
                              ? projectTitlesByKey.get(
                                  `${thread.environmentId}:${thread.projectId}`,
                                )
                              : undefined;
                          const lastVisitedAt = resolveThreadLastVisitedAt(
                            thread.lastVisitedAt,
                            localLastVisitedAtById[threadKey],
                          );
                          return (
                            <SidebarStudioChildRow
                              key={threadKey}
                              thread={thread}
                              isActive={pathname === `/${thread.environmentId}/${thread.id}`}
                              linkedProjectTitle={linkedProjectTitle}
                              lastVisitedAt={lastVisitedAt}
                              onOpen={() => openStudioChildThread(thread.environmentId, thread.id)}
                              onOpenInSidePanel={() =>
                                openStudioChildInSidePanel(
                                  studio.environmentId,
                                  mainThreadId,
                                  thread.id,
                                )
                              }
                              onToggleSettled={() => {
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
                              }}
                              onArchive={() => {
                                void archiveThread({
                                  environmentId: thread.environmentId,
                                  input: { threadId: thread.id },
                                });
                              }}
                            />
                          );
                        })}
                        {hiddenCount > 0 ||
                        (expandedAll && childThreads.length > DEFAULT_VISIBLE_STUDIO_THREADS) ? (
                          <SidebarMenuSubItem>
                            <button
                              type="button"
                              onClick={() => toggleStudioShowAll(studioKey)}
                              className="flex h-6 w-full cursor-pointer items-center rounded-md px-2 text-left text-2xs text-sidebar-muted-foreground/75 transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                            >
                              {hiddenCount > 0
                                ? gt`Show ${{ count: hiddenCount }} more`
                                : gt`Show less`}
                            </button>
                          </SidebarMenuSubItem>
                        ) : null}
                      </SidebarMenuSub>
                    ) : null}
                  </SidebarMenuItem>
                );
              })}

              {studios.length === 0 ? (
                <SidebarMenuItem>
                  <SidebarCompactTooltip label={gt`New Studio`}>
                    <SidebarMenuButton
                      isActive={pathname === "/studios"}
                      onClick={() => openStudiosHome(true)}
                    >
                      <PlusIcon className="text-muted-foreground" />
                      <span className="flex-1 truncate text-muted-foreground">
                        <T>New Studio</T>
                      </span>
                    </SidebarMenuButton>
                  </SidebarCompactTooltip>
                </SidebarMenuItem>
              ) : null}
            </SidebarMenu>
          </div>
        </CollapsiblePanel>
      )}
      {iconPickerStudio ? (
        <Suspense fallback={null}>
          <ProjectIconPickerDialog
            current={iconPickerStudio.projectIcon}
            projectName={iconPickerStudio.title}
            title={gt`Choose Studio icon`}
            open
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setIconPickerStudio(null);
            }}
            onSelect={(icon) => {
              void updateProject({
                environmentId: iconPickerStudio.environmentId,
                input: {
                  projectId: iconPickerStudio.id,
                  faviconPath: null,
                  projectIcon: icon,
                },
              });
            }}
          />
        </Suspense>
      ) : null}
    </Collapsible>
  );
}
