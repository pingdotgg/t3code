import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  AuthFilesystemReadScope,
  type AnytaskSnapshot,
  type AnytaskState,
  type AnytaskSummary,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { CheckCheckIcon, ListTodoIcon, RefreshCwIcon } from "lucide-react";
import {
  use,
  useEffect,
  useEffectEvent,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";

import { AssistantSelectionToolbar } from "../../components/chat/AssistantSelectionToolbar";
import { HiddenThreadContext } from "../../components/chat/backgroundThread";
import { Button } from "../../components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../../components/ui/empty";
import { Spinner } from "../../components/ui/spinner";
import { TooltipProvider, TooltipScrollDismissArea } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import {
  type CiteAssistantText,
  releaseTaskboardCitationViewport,
} from "../dashboard/dashboardCitation";
import {
  anytaskBoardAtom,
  collectAnytaskProjects,
  EMPTY_ANYTASK_INPUT,
  groupAnytaskSections,
  SECTION_DEFAULT_OPEN,
  useTaskboardUiStore,
} from "./anytaskState";
import { ProjectColorPicker } from "./ProjectColorPicker";
import {
  assignProjectColor,
  reconcileAutoProjectColors,
  resolveProjectColors,
  useAutoProjectColors,
  useProjectColorOverrides,
  type ProjectColorOverrides,
} from "./taskboardColors";
import {
  isTaskUnread,
  markTasksSeen,
  reconcileSeenState,
  useTaskboardSeenState,
} from "./taskboardUnread";
import { ProjectDot } from "./TaskDetailTray";
import { TaskSectionCard } from "./TaskSectionCard";

const EMPTY_SECTION_MAP: Readonly<Partial<Record<AnytaskState, boolean>>> = {};
/** Long enough for the tray's open transition; afterwards a remount (poll, tab switch) is static. */
const OPEN_ANIMATION_MS = 200;

interface ColorPickerTarget {
  readonly environmentId: ScopedThreadRef["environmentId"];
  readonly project: string;
  readonly chip: HTMLElement;
  readonly portalContainer: HTMLElement | null;
  readonly x: number;
  readonly y: number;
}

export function TaskboardPanel(props: {
  readonly threadRef: ScopedThreadRef;
  readonly visible?: boolean;
  readonly onCiteAssistantText?: CiteAssistantText;
}) {
  const { threadRef, visible = true, onCiteAssistantText } = props;
  const threadHidden = use(HiddenThreadContext);
  const panelVisible = visible && !threadHidden;
  const rightPanelMaximized = useRightPanelStore(
    (state) => state.byThreadKey[scopedThreadKey(threadRef)]?.maximized === true,
  );
  const canReadFilesystem = useEnvironmentScope(threadRef.environmentId, AuthFilesystemReadScope);
  const [viewportState, setViewportState] = useState<{
    readonly element: HTMLDivElement | null;
    readonly inDialog: boolean;
  }>({ element: null, inDialog: false });
  const attachViewport = (element: HTMLDivElement) => {
    setViewportState({ element, inDialog: element.closest('[role="dialog"]') !== null });
    return () => {
      setViewportState({ element: null, inDialog: false });
      releaseTaskboardCitationViewport(element);
    };
  };
  const canCite =
    onCiteAssistantText !== undefined &&
    panelVisible &&
    !viewportState.inDialog &&
    !rightPanelMaximized;
  const boardQuery = useEnvironmentQuery(
    canReadFilesystem && panelVisible
      ? anytaskBoardAtom({
          environmentId: threadRef.environmentId,
          input: EMPTY_ANYTASK_INPUT,
        })
      : null,
  );
  const environmentId = threadRef.environmentId;
  const selectedProject = useTaskboardUiStore(
    (state) => state.selectedProjectByEnv[environmentId] ?? null,
  );
  const expandedTaskId = useTaskboardUiStore(
    (state) => state.expandedTaskIdByEnv[environmentId] ?? null,
  );
  const sectionOverrides = useTaskboardUiStore(
    (state) => state.sectionOpenByEnv[environmentId] ?? EMPTY_SECTION_MAP,
  );
  const setSelectedProjectForEnv = useTaskboardUiStore((state) => state.setSelectedProject);
  const toggleTaskExpandedForEnv = useTaskboardUiStore((state) => state.toggleTaskExpanded);
  const collapseTaskForEnv = useTaskboardUiStore((state) => state.collapseTask);
  const toggleSectionOpenForEnv = useTaskboardUiStore((state) => state.toggleSectionOpen);
  const [seen, setSeen] = useTaskboardSeenState(environmentId);
  const [colorOverrides, setColorOverrides] = useProjectColorOverrides(environmentId);
  const [storedAutoColors, setAutoColors] = useAutoProjectColors(environmentId);
  const [colorPicker, setColorPicker] = useState<ColorPickerTarget | null>(null);
  const [animateOpenTaskId, setAnimateOpenTaskId] = useState<string | null>(null);

  const snapshot = boardQuery.data;
  const tasks = snapshot?.tasks ?? [];
  const sections = groupAnytaskSections(tasks, snapshot?.totalDoneCount ?? null, selectedProject);
  const isSectionOpen = (state: AnytaskState) =>
    sectionOverrides[state] ?? SECTION_DEFAULT_OPEN[state];
  const openTaskOnScreen =
    panelVisible &&
    expandedTaskId !== null &&
    sections.some(
      (group) =>
        isSectionOpen(group.state) && group.items.some((task) => task.id === expandedTaskId),
    );
  const seenOpenTaskId = openTaskOnScreen ? expandedTaskId : null;
  // Derived during render so a fresh mount shows automatic hues at once, with no gray frame.
  const autoColors =
    snapshot?.status === "ready"
      ? reconcileAutoProjectColors(snapshot.tasks, colorOverrides, storedAutoColors, {
          doneOmitted: snapshot.totalDoneCount === null,
        })
      : storedAutoColors;
  const projectColors = resolveProjectColors(tasks, colorOverrides, autoColors);

  const pickerValid =
    colorPicker !== null &&
    panelVisible &&
    colorPicker.environmentId === environmentId &&
    projectColors.has(colorPicker.project);
  if (colorPicker !== null && !pickerValid) {
    setColorPicker(null);
  }
  const activeColorPicker = pickerValid ? colorPicker : null;

  const syncSeenForSnapshot = useEffectEvent(
    (
      _envId: ScopedThreadRef["environmentId"],
      readyTasks: ReadonlyArray<AnytaskSummary>,
      openTaskId: string | null,
    ) => {
      const next = reconcileSeenState(seen, readyTasks, openTaskId);
      if (next !== seen) setSeen(next);
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconciles seen state in localStorage only when this tab's snapshot or open task changes, never on another tab's storage event
  useEffect(() => {
    if (snapshot?.status !== "ready") return;
    syncSeenForSnapshot(environmentId, snapshot.tasks, seenOpenTaskId);
  }, [environmentId, snapshot, seenOpenTaskId]);

  const syncAutoColorsForSnapshot = useEffectEvent(
    (
      _envId: ScopedThreadRef["environmentId"],
      readySnapshot: AnytaskSnapshot,
      overrides: ProjectColorOverrides,
    ) => {
      const next = reconcileAutoProjectColors(readySnapshot.tasks, overrides, storedAutoColors, {
        doneOmitted: readySnapshot.totalDoneCount === null,
      });
      if (next !== storedAutoColors) setAutoColors(next);
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves automatic hues only when this tab's snapshot or manual picks change, never on another tab's storage event
  useEffect(() => {
    if (snapshot?.status !== "ready") return;
    syncAutoColorsForSnapshot(environmentId, snapshot, colorOverrides);
  }, [environmentId, snapshot, colorOverrides]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends the one-shot open animation so later tray remounts stay static
  useEffect(() => {
    if (animateOpenTaskId === null) return;
    const handle = setTimeout(() => setAnimateOpenTaskId(null), OPEN_ANIMATION_MS);
    return () => clearTimeout(handle);
  }, [animateOpenTaskId]);

  const setSelectedProject = (project: string | null) => {
    setSelectedProjectForEnv(environmentId, project);
  };

  const handleRefresh = () => {
    if (!canReadFilesystem || !panelVisible || boardQuery.isPending) return;
    boardQuery.refresh();
  };

  const toggleTask = (task: AnytaskSummary) => {
    const opening = expandedTaskId !== task.id;
    toggleTaskExpandedForEnv(environmentId, task.id);
    if (!opening) return;
    setAnimateOpenTaskId(task.id);
    if (seen.seenUpdatedAt[task.id] !== task.updatedAt) {
      setSeen((current) => markTasksSeen(current, [task]));
    }
  };

  const closeTask = () => {
    const viewport = viewportState.element;
    const focused = document.activeElement;
    // Focus inside the tray would be lost when it turns inert, so hand it back to the pill.
    if (expandedTaskId !== null && focused?.closest('[data-slot="anytask-detail"]')) {
      viewport
        ?.querySelector<HTMLElement>(
          `[data-slot="anytask-row"][data-task-id="${CSS.escape(expandedTaskId)}"]`,
        )
        ?.focus();
    }
    collapseTaskForEnv(environmentId);
  };

  // A pick or Escape returns focus to the chip; an outside press or scroll leaves it where it went.
  const closeColorPicker = (restoreFocus: boolean) => {
    if (restoreFocus) activeColorPicker?.chip.focus({ preventScroll: true });
    setColorPicker(null);
  };

  // The color picker handles its own Escape and stops it before it reaches this panel.
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented || !openTaskOnScreen) return;
    closeTask();
    event.stopPropagation();
  };

  const openColorPicker = (project: string, event: MouseEvent<HTMLButtonElement>) => {
    if (!projectColors.has(project)) return;
    event.preventDefault();
    // A keyboard-opened context menu has no pointer position; anchor under the chip instead.
    const rect = event.currentTarget.getBoundingClientRect();
    const fromKeyboard = event.clientX === 0 && event.clientY === 0;
    setColorPicker({
      environmentId,
      project,
      chip: event.currentTarget,
      portalContainer: event.currentTarget.closest<HTMLElement>("[data-base-ui-portal]"),
      x: fromKeyboard ? rect.left : event.clientX,
      y: fromKeyboard ? rect.bottom + 4 : event.clientY,
    });
  };

  if (!canReadFilesystem) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-background">
        <Empty size="compact">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ListTodoIcon />
            </EmptyMedia>
            <EmptyTitle>Tasks unavailable</EmptyTitle>
            <EmptyDescription>
              Viewing host tasks requires the filesystem:read permission on this environment.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }

  const availableProjects = collectAnytaskProjects(tasks, selectedProject);
  const visibleTaskCount = sections.reduce((sum, group) => sum + group.items.length, 0);
  const hasUnread = tasks.some((task) => isTaskUnread(seen, task));
  const bannerErrorMessage =
    boardQuery.error !== null && snapshot !== null
      ? boardQuery.error
      : snapshot?.status === "error" && tasks.length > 0
        ? (snapshot.message ?? "Failed to refresh tasks.")
        : null;
  const readyNotice =
    snapshot?.status === "ready" &&
    snapshot.message !== null &&
    (visibleTaskCount > 0 || selectedProject !== null)
      ? snapshot.message
      : null;
  const filterChipClassName = (active: boolean) =>
    cn(
      "flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 text-2xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset",
      active
        ? "bg-accent font-medium text-foreground"
        : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
    );

  return (
    <TooltipProvider delay={250}>
      <div className="flex h-full min-h-0 flex-col bg-background" onKeyDown={handleKeyDown}>
        <div className="flex shrink-0 items-center gap-2 border-border/60 border-b px-3 py-1.5">
          <div
            aria-label="Filter by project"
            className="flex max-h-24 min-w-0 flex-1 flex-wrap items-center gap-1 overflow-y-auto"
          >
            {availableProjects.length > 0 ? (
              <>
                <button
                  type="button"
                  aria-pressed={selectedProject === null}
                  onClick={() => setSelectedProject(null)}
                  className={filterChipClassName(selectedProject === null)}
                >
                  All
                </button>
                {availableProjects.map(({ project, activeCount }) => {
                  const active = selectedProject === project;
                  return (
                    <button
                      key={project}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setSelectedProject(active ? null : project)}
                      onContextMenu={(event) => openColorPicker(project, event)}
                      className={filterChipClassName(active)}
                    >
                      <ProjectDot projectColors={projectColors} project={project} />
                      {project}
                      <span className="font-mono text-muted-foreground tabular-nums">
                        {activeCount}
                      </span>
                    </button>
                  );
                })}
              </>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Mark all read"
              disabled={!hasUnread}
              onClick={() => setSeen((current) => markTasksSeen(current, tasks))}
            >
              <CheckCheckIcon className="size-3.5" />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Refresh tasks"
              disabled={boardQuery.isPending}
              onClick={handleRefresh}
            >
              <RefreshCwIcon className="size-3.5" />
            </Button>
          </div>
        </div>

        {bannerErrorMessage !== null ? (
          <div className="flex shrink-0 items-center justify-between gap-2 border-destructive/20 border-b bg-destructive/10 px-3 py-1.5 text-xs">
            <span className="min-w-0 truncate text-destructive-foreground">
              {bannerErrorMessage}
            </span>
            <Button
              size="xs"
              variant="outline"
              disabled={boardQuery.isPending}
              onClick={handleRefresh}
            >
              Retry
            </Button>
          </div>
        ) : null}

        {readyNotice !== null ? (
          <div className="shrink-0 border-border/50 border-b bg-muted/40 px-3 py-1.5 text-2xs text-muted-foreground">
            {readyNotice}
          </div>
        ) : null}

        <TooltipScrollDismissArea
          ref={attachViewport}
          data-assistant-citation-viewport="true"
          className="min-h-0 flex-1 overflow-y-auto"
        >
          {snapshot === null && boardQuery.isPending ? (
            <div className="flex h-full items-center justify-center">
              <Spinner />
            </div>
          ) : boardQuery.error !== null && snapshot === null ? (
            <Empty size="compact">
              <EmptyHeader>
                <EmptyTitle>Could not load tasks</EmptyTitle>
                <EmptyDescription>{boardQuery.error}</EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={boardQuery.isPending}
                  onClick={handleRefresh}
                >
                  Retry
                </Button>
              </EmptyContent>
            </Empty>
          ) : snapshot?.status === "unavailable" ? (
            <Empty size="compact">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ListTodoIcon />
                </EmptyMedia>
                <EmptyTitle>anytask is not available</EmptyTitle>
                <EmptyDescription>
                  {snapshot.message ??
                    "Install anytask and ensure it is on PATH to view tasks on this host."}
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={boardQuery.isPending}
                  onClick={handleRefresh}
                >
                  Check again
                </Button>
              </EmptyContent>
            </Empty>
          ) : snapshot?.status === "error" && tasks.length === 0 ? (
            <Empty size="compact">
              <EmptyHeader>
                <EmptyTitle>Could not read tasks</EmptyTitle>
                <EmptyDescription>
                  {snapshot.message ?? "anytask returned an error."}
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={boardQuery.isPending}
                  onClick={handleRefresh}
                >
                  Retry
                </Button>
              </EmptyContent>
            </Empty>
          ) : visibleTaskCount === 0 ? (
            <Empty size="compact">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ListTodoIcon />
                </EmptyMedia>
                <EmptyTitle>
                  {selectedProject !== null
                    ? `No tasks in ${selectedProject}`
                    : snapshot?.message !== null && snapshot?.message !== undefined
                      ? "No active tasks"
                      : "No tasks yet"}
                </EmptyTitle>
                <EmptyDescription>
                  {selectedProject !== null
                    ? "Switch back to all projects to view other tasks."
                    : (snapshot?.message ??
                      "Tasks created with anytask appear here automatically.")}
                </EmptyDescription>
              </EmptyHeader>
              {selectedProject !== null ? (
                <EmptyContent>
                  <Button size="sm" variant="outline" onClick={() => setSelectedProject(null)}>
                    Show all projects
                  </Button>
                </EmptyContent>
              ) : null}
            </Empty>
          ) : (
            <div className="flex flex-col gap-2.5 px-3 py-2.5">
              {sections.map((group) => (
                <TaskSectionCard
                  key={`${environmentId}:${group.state}`}
                  group={group}
                  open={isSectionOpen(group.state)}
                  visible={panelVisible}
                  expandedTaskId={expandedTaskId}
                  animateOpenTaskId={animateOpenTaskId}
                  seen={seen}
                  projectColors={projectColors}
                  tooltipsSuppressed={activeColorPicker !== null}
                  selectedProject={selectedProject}
                  threadRef={threadRef}
                  onToggleSection={() => toggleSectionOpenForEnv(environmentId, group.state)}
                  onToggleTask={toggleTask}
                  onCloseTask={closeTask}
                  onSelectProject={setSelectedProject}
                />
              ))}
            </div>
          )}
        </TooltipScrollDismissArea>

        {canCite ? (
          <AssistantSelectionToolbar
            key={`${threadRef.environmentId}:${threadRef.threadId}`}
            viewport={viewportState.element}
            threadRef={threadRef}
            onCite={onCiteAssistantText}
          />
        ) : null}

        {activeColorPicker !== null ? (
          <ProjectColorPicker
            key={`${activeColorPicker.environmentId}:${activeColorPicker.project}`}
            project={activeColorPicker.project}
            x={activeColorPicker.x}
            y={activeColorPicker.y}
            activeSlot={projectColors.get(activeColorPicker.project) ?? null}
            container={activeColorPicker.portalContainer}
            onPick={(slot) => {
              const next = assignProjectColor(activeColorPicker.project, slot, projectColors, {
                overrides: colorOverrides,
                autoColors,
              });
              setColorOverrides(next.overrides);
              setAutoColors(next.autoColors);
              closeColorPicker(true);
            }}
            onDismiss={(reason) => closeColorPicker(reason === "escape")}
          />
        ) : null}
      </div>
    </TooltipProvider>
  );
}
