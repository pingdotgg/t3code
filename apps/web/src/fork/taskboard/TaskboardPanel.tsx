import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  AuthFilesystemReadScope,
  type AnytaskState,
  type AnytaskSummary,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { ChevronRightIcon, ListTodoIcon, RefreshCwIcon } from "lucide-react";
import { use, useState } from "react";

import { AssistantSelectionToolbar } from "../../components/chat/AssistantSelectionToolbar";
import { HiddenThreadContext } from "../../components/chat/backgroundThread";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { CollapsibleSectionHeader } from "../../components/ui/collapsible-section-header";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../../components/ui/empty";
import { Spinner } from "../../components/ui/spinner";
import {
  Tooltip,
  TooltipPopup,
  TooltipProvider,
  TooltipScrollDismissArea,
  TooltipTrigger,
} from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import {
  anytaskBoardAtom,
  anytaskTaskDetailAtom,
  collectAnytaskProjects,
  EMPTY_ANYTASK_INPUT,
  formatRelativeAge,
  groupAnytaskSections,
  SECTION_DEFAULT_OPEN,
  useTaskboardUiStore,
  type AnytaskSectionGroup,
} from "./anytaskState";
import {
  type CiteAssistantText,
  releaseTaskboardCitationViewport,
  taskboardCitationSourceProps,
} from "../dashboard/dashboardCitation";
import { TaskboardMarkdown } from "./taskboardMarkdown";

const EMPTY_RECORD: Readonly<Record<string, true>> = {};
const EMPTY_SECTION_MAP: Readonly<Partial<Record<AnytaskState, boolean>>> = {};

function TaskBodyDetail(props: {
  readonly task: AnytaskSummary;
  readonly threadRef: ScopedThreadRef;
  readonly visible: boolean;
}) {
  const { task, threadRef, visible } = props;
  const detailQuery = useEnvironmentQuery(
    visible
      ? anytaskTaskDetailAtom({
          environmentId: threadRef.environmentId,
          input: { id: task.id },
        })
      : null,
  );

  if (detailQuery.isPending && detailQuery.data === null) {
    return (
      <div className="flex items-center gap-1.5 py-1 text-muted-foreground text-xs">
        <Spinner className="size-3.5" />
        <span>Loading details...</span>
      </div>
    );
  }

  if (detailQuery.error !== null) {
    return (
      <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/25 bg-destructive/8 px-2.5 py-1.5 text-xs">
        <span className="min-w-0 truncate text-destructive-foreground">{detailQuery.error}</span>
        <Button
          size="xs"
          variant="outline"
          disabled={detailQuery.isPending}
          onClick={detailQuery.refresh}
        >
          Retry
        </Button>
      </div>
    );
  }

  const result = detailQuery.data;
  if (result === null) return null;

  if (result.status === "not_found") {
    return <p className="text-muted-foreground text-xs">Task is no longer available.</p>;
  }

  if (result.status === "error" || result.detail === null) {
    return (
      <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/25 bg-destructive/8 px-2.5 py-1.5 text-xs">
        <span className="min-w-0 truncate text-destructive-foreground">
          {result.message ?? "Could not load task details."}
        </span>
        <Button
          size="xs"
          variant="outline"
          disabled={detailQuery.isPending}
          onClick={detailQuery.refresh}
        >
          Retry
        </Button>
      </div>
    );
  }

  if (result.detail.body.trim().length === 0) return null;

  return (
    <div className="min-w-0 border-border/50 border-t pt-2">
      <TaskboardMarkdown text={result.detail.body} threadRef={threadRef} />
    </div>
  );
}

function taskOverview(task: AnytaskSummary): string | null {
  return task.overview !== null && task.overview.trim().length > 0 ? task.overview : null;
}

function TaskHoverPreview(props: { readonly task: AnytaskSummary }) {
  const { task } = props;
  const age = formatRelativeAge(task.updatedAt);
  const showAsk = task.state === "blocked" && Boolean(task.ask);
  const overview = taskOverview(task);
  const metaParts = [task.id, ...task.projects, ...(age ? [age] : [])];

  return (
    <div className="flex flex-col gap-1">
      <div className="font-medium text-foreground [overflow-wrap:anywhere]">{task.title}</div>
      {overview ? (
        <div className="line-clamp-3 text-foreground/90 [overflow-wrap:anywhere]">{overview}</div>
      ) : null}
      {showAsk ? (
        <div className="text-foreground">
          <span className="font-medium text-warning-foreground">Ask: </span>
          <span>{task.ask}</span>
        </div>
      ) : null}
      {task.status ? (
        <div className="text-foreground/90">{task.status}</div>
      ) : !showAsk ? (
        <div className="text-muted-foreground">No status update yet.</div>
      ) : null}
      <div className="text-2xs text-muted-foreground">{metaParts.join(" · ")}</div>
    </div>
  );
}

function TaskRow(props: {
  readonly task: AnytaskSummary;
  readonly expanded: boolean;
  readonly visible: boolean;
  readonly selectedProject: string | null;
  readonly threadRef: ScopedThreadRef;
  readonly onToggle: () => void;
  readonly onSelectProject: (project: string | null) => void;
}) {
  const { task, expanded, visible, selectedProject, threadRef, onToggle, onSelectProject } = props;

  const rowButton = (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      className={cn(
        "group flex w-full cursor-pointer gap-1.5 rounded-md px-2 py-1.5 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
        expanded
          ? "items-start bg-accent/60 font-medium text-foreground"
          : "items-center text-foreground/90 hover:bg-accent/50",
      )}
    >
      <ChevronRightIcon
        aria-hidden="true"
        className={cn(
          "size-3 shrink-0 text-muted-foreground transition-transform",
          expanded && "mt-0.5 rotate-90 text-foreground",
        )}
      />
      {task.state === "blocked" ? (
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 shrink-0 rounded-full bg-warning-foreground",
            expanded && "mt-1.5",
          )}
        />
      ) : null}
      <span
        className={cn(
          "min-w-0 flex-1",
          expanded ? "whitespace-normal [overflow-wrap:anywhere]" : "truncate",
        )}
      >
        {task.title}
      </span>
    </button>
  );

  return (
    <div
      data-slot="anytask-row"
      data-task-id={task.id}
      className={cn(
        "min-w-0 rounded-md transition-colors",
        expanded && "border border-border/70 bg-card/50",
      )}
    >
      <Tooltip disabled={expanded}>
        <TooltipTrigger render={rowButton} />
        {expanded ? null : (
          <TooltipPopup side="left" align="start" sideOffset={8}>
            <TaskHoverPreview task={task} />
          </TooltipPopup>
        )}
      </Tooltip>
      {expanded ? (
        <TaskRowDetails
          task={task}
          visible={visible}
          selectedProject={selectedProject}
          threadRef={threadRef}
          onSelectProject={onSelectProject}
        />
      ) : null}
    </div>
  );
}

function TaskRowDetails(props: {
  readonly task: AnytaskSummary;
  readonly visible: boolean;
  readonly selectedProject: string | null;
  readonly threadRef: ScopedThreadRef;
  readonly onSelectProject: (project: string | null) => void;
}) {
  const { task, visible, selectedProject, threadRef, onSelectProject } = props;
  const detailsExpanded = useTaskboardUiStore(
    (state) => state.detailsExpandedTaskIdsByEnv[threadRef.environmentId]?.[task.id] === true,
  );
  const toggleTaskDetailsExpanded = useTaskboardUiStore((state) => state.toggleTaskDetailsExpanded);
  const age = formatRelativeAge(task.updatedAt);
  const showAsk = task.state === "blocked" && Boolean(task.ask);
  const overview = taskOverview(task);

  return (
    <div
      className="flex flex-col gap-2 px-3 pt-1.5 pb-2.5 text-xs"
      {...taskboardCitationSourceProps(threadRef, task.id)}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge size="sm" variant="outline">
          {task.id}
        </Badge>
        {task.projects.map((project) => (
          <Badge
            key={project}
            size="sm"
            variant={selectedProject === project ? "default" : "secondary"}
            render={
              <button
                type="button"
                onClick={() => onSelectProject(selectedProject === project ? null : project)}
              />
            }
          >
            {project}
          </Badge>
        ))}
        {age ? <span className="ml-auto text-2xs text-muted-foreground">{age}</span> : null}
      </div>
      {showAsk ? (
        <div className="rounded-md border border-warning/30 bg-warning/8 px-2.5 py-2 text-xs">
          <div className="mb-0.5 font-medium text-2xs text-warning-foreground">Ask</div>
          <div className="whitespace-pre-wrap text-foreground">{task.ask}</div>
        </div>
      ) : null}
      {task.status ? (
        <div className="text-muted-foreground">
          <span className="font-medium text-foreground/80">Status: </span>
          <span>{task.status}</span>
        </div>
      ) : null}
      {overview ? (
        <div className="whitespace-pre-wrap text-foreground/90 [overflow-wrap:anywhere]">
          {overview}
        </div>
      ) : null}
      {task.hasBody ? (
        overview ? (
          <div className="flex flex-col gap-1">
            <button
              type="button"
              aria-expanded={detailsExpanded}
              onClick={() => toggleTaskDetailsExpanded(threadRef.environmentId, task.id)}
              className="flex w-fit cursor-pointer items-center gap-1 rounded-sm text-2xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
            >
              <ChevronRightIcon
                aria-hidden="true"
                className={cn("size-3 transition-transform", detailsExpanded && "rotate-90")}
              />
              Details
            </button>
            {detailsExpanded ? (
              <TaskBodyDetail task={task} threadRef={threadRef} visible={visible} />
            ) : null}
          </div>
        ) : (
          <TaskBodyDetail task={task} threadRef={threadRef} visible={visible} />
        )
      ) : !overview && !task.status && !showAsk ? (
        <p className="text-muted-foreground text-xs">No additional details.</p>
      ) : null}
    </div>
  );
}

function TaskSection(props: {
  readonly group: AnytaskSectionGroup;
  readonly expanded: boolean;
  readonly visible: boolean;
  readonly expandedTaskIds: Readonly<Record<string, true>>;
  readonly selectedProject: string | null;
  readonly threadRef: ScopedThreadRef;
  readonly onToggleSection: () => void;
  readonly onToggleTask: (taskId: string) => void;
  readonly onSelectProject: (project: string | null) => void;
}) {
  const {
    group,
    expanded,
    visible,
    expandedTaskIds,
    selectedProject,
    threadRef,
    onToggleSection,
    onToggleTask,
    onSelectProject,
  } = props;

  if (group.items.length === 0) return null;

  const totalSuffix = group.totalCountAtLeast ? "+" : "";
  const countLabel =
    group.state === "done" && (group.totalCount > group.items.length || group.totalCountAtLeast)
      ? `${group.items.length} / ${group.totalCount}${totalSuffix}`
      : String(group.totalCount);

  return (
    <section className="flex flex-col gap-0.5" aria-label={group.label}>
      <CollapsibleSectionHeader
        expanded={expanded}
        variant="panel"
        tone={group.state === "blocked" ? "emphasized" : "muted"}
        onClick={onToggleSection}
        accessory={
          <span className="shrink-0 font-mono text-2xs text-muted-foreground">{countLabel}</span>
        }
      >
        {group.label}
      </CollapsibleSectionHeader>
      {expanded ? (
        <div className="flex flex-col gap-1 px-1 pb-1.5">
          {group.items.map((task) => (
            <TaskRow
              key={task.id}
              task={task}
              expanded={expandedTaskIds[task.id] === true}
              visible={visible}
              selectedProject={selectedProject}
              threadRef={threadRef}
              onToggle={() => onToggleTask(task.id)}
              onSelectProject={onSelectProject}
            />
          ))}
        </div>
      ) : null}
    </section>
  );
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
  const selectedProject = useTaskboardUiStore(
    (state) => state.selectedProjectByEnv[threadRef.environmentId] ?? null,
  );
  const expandedTaskIds = useTaskboardUiStore(
    (state) => state.expandedTaskIdsByEnv[threadRef.environmentId] ?? EMPTY_RECORD,
  );
  const sectionOverrides = useTaskboardUiStore(
    (state) => state.sectionOpenByEnv[threadRef.environmentId] ?? EMPTY_SECTION_MAP,
  );
  const setSelectedProjectForEnv = useTaskboardUiStore((state) => state.setSelectedProject);
  const toggleTaskExpandedForEnv = useTaskboardUiStore((state) => state.toggleTaskExpanded);
  const toggleSectionOpenForEnv = useTaskboardUiStore((state) => state.toggleSectionOpen);

  const setSelectedProject = (project: string | null) => {
    setSelectedProjectForEnv(threadRef.environmentId, project);
  };

  const handleRefresh = () => {
    if (!canReadFilesystem || !panelVisible || boardQuery.isPending) return;
    boardQuery.refresh();
  };

  const toggleSection = (state: AnytaskState) => {
    toggleSectionOpenForEnv(threadRef.environmentId, state);
  };

  const toggleTask = (taskId: string) => {
    toggleTaskExpandedForEnv(threadRef.environmentId, taskId);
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

  const snapshot = boardQuery.data;
  const tasks = snapshot?.tasks ?? [];
  const availableProjects = collectAnytaskProjects(tasks, selectedProject);
  const sections = groupAnytaskSections(tasks, snapshot?.totalDoneCount ?? null, selectedProject);
  const visibleTaskCount = sections.reduce((sum, group) => sum + group.items.length, 0);
  const blockedCount = tasks.filter((task) => task.state === "blocked").length;
  const activeCount = tasks.filter((task) => task.state !== "done").length;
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

  return (
    <TooltipProvider delay={250}>
      <div className="flex h-full min-h-0 flex-col bg-background">
        <div className="flex shrink-0 items-center justify-between gap-2 border-border/60 border-b px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="font-medium text-foreground text-xs">anytask</span>
            {snapshot?.status === "ready" ? (
              <div className="flex items-center gap-1.5">
                {blockedCount > 0 ? (
                  <Badge size="sm" variant="warning">
                    {blockedCount} blocked
                  </Badge>
                ) : null}
                <span className="text-2xs text-muted-foreground">{activeCount} active</span>
              </div>
            ) : null}
          </div>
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

        {availableProjects.length > 0 ? (
          <div
            aria-label="Filter by project"
            className="flex max-h-24 shrink-0 flex-wrap items-center gap-1 overflow-y-auto border-border/50 border-b px-3 py-1.5"
          >
            <Badge
              size="sm"
              variant={selectedProject === null ? "default" : "outline"}
              render={
                <button
                  type="button"
                  aria-pressed={selectedProject === null}
                  onClick={() => setSelectedProject(null)}
                />
              }
            >
              All
            </Badge>
            {availableProjects.map((project) => {
              const active = selectedProject === project;
              return (
                <Badge
                  key={project}
                  size="sm"
                  variant={active ? "default" : "outline"}
                  render={
                    <button
                      type="button"
                      aria-pressed={active}
                      onClick={() => setSelectedProject(active ? null : project)}
                    />
                  }
                >
                  {project}
                </Badge>
              );
            })}
          </div>
        ) : null}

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
            <div className="flex flex-col gap-1.5 px-2 py-2">
              {sections.map((group) => (
                <TaskSection
                  key={group.state}
                  group={group}
                  expanded={sectionOverrides[group.state] ?? SECTION_DEFAULT_OPEN[group.state]}
                  visible={panelVisible}
                  expandedTaskIds={expandedTaskIds}
                  selectedProject={selectedProject}
                  threadRef={threadRef}
                  onToggleSection={() => toggleSection(group.state)}
                  onToggleTask={toggleTask}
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
      </div>
    </TooltipProvider>
  );
}
