import type { AnytaskSummary, ScopedThreadRef } from "@t3tools/contracts";
import { ChevronRightIcon, XIcon } from "lucide-react";

import { Button } from "../../components/ui/button";
import { Spinner } from "../../components/ui/spinner";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { taskboardCitationSourceProps } from "../dashboard/dashboardCitation";
import { anytaskTaskDetailAtom, formatRelativeAge, useTaskboardUiStore } from "./anytaskState";
import {
  PROJECT_COLOR_VAR_CLASS,
  projectColorStyle,
  type ResolvedProjectColors,
} from "./taskboardColors";
import { TaskboardMarkdown } from "./taskboardMarkdown";

export function taskOverview(task: AnytaskSummary): string | null {
  return task.overview !== null && task.overview.trim().length > 0 ? task.overview : null;
}

/** A tiny dot in the project's color, gray when the project has no hue. */
export function ProjectDot(props: {
  readonly projectColors: ResolvedProjectColors;
  readonly project: string;
}) {
  return (
    <span
      aria-hidden="true"
      style={projectColorStyle(props.projectColors.get(props.project))}
      className={cn("size-1.5 shrink-0 rounded-full bg-(--tb-proj)", PROJECT_COLOR_VAR_CLASS)}
    />
  );
}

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

/**
 * The open task's details, inserted as a full-width flex item right after the last pill on the
 * selected pill's row. `open` false plays the close transition before the section drops it.
 */
export function TaskDetailTray(props: {
  readonly task: AnytaskSummary;
  readonly open: boolean;
  readonly animateOpen: boolean;
  readonly visible: boolean;
  readonly blocked: boolean;
  readonly selectedProject: string | null;
  readonly projectColors: ResolvedProjectColors;
  readonly threadRef: ScopedThreadRef;
  readonly onSelectProject: (project: string | null) => void;
  readonly onClose: () => void;
}) {
  const {
    task,
    open,
    animateOpen,
    visible,
    blocked,
    selectedProject,
    projectColors,
    threadRef,
    onSelectProject,
    onClose,
  } = props;
  const detailsExpanded = useTaskboardUiStore(
    (state) => state.detailsExpandedTaskIdsByEnv[threadRef.environmentId]?.[task.id] === true,
  );
  const toggleTaskDetailsExpanded = useTaskboardUiStore((state) => state.toggleTaskDetailsExpanded);
  const age = formatRelativeAge(task.updatedAt);
  const showAsk = task.state === "blocked" && Boolean(task.ask);
  const overview = taskOverview(task);

  return (
    <div
      data-slot="anytask-detail"
      data-task-id={task.id}
      data-state={open ? "open" : "closed"}
      inert={!open}
      className={cn(
        "grid w-full basis-full transition-[grid-template-rows,opacity,visibility] duration-140 ease-drawer motion-reduce:transition-none",
        open ? "grid-rows-[1fr] opacity-100" : "invisible grid-rows-[0fr] opacity-0",
        animateOpen && "starting:grid-rows-[0fr] starting:opacity-0",
      )}
    >
      <div className="min-h-0 overflow-hidden">
        <div
          className={cn(
            "my-0.5 flex flex-col gap-2 rounded-md border px-2.5 py-2 text-xs leading-relaxed",
            blocked ? "border-warning/30 bg-warning-surface" : "border-border bg-muted/30",
          )}
          {...taskboardCitationSourceProps(threadRef, task.id)}
        >
          <div className="flex min-w-0 items-center gap-2 text-2xs text-muted-foreground">
            <span className="shrink-0 font-mono">{task.id}</span>
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
              {task.projects.map((project) => (
                <button
                  key={project}
                  type="button"
                  aria-pressed={selectedProject === project}
                  onClick={() => onSelectProject(selectedProject === project ? null : project)}
                  className={cn(
                    "flex cursor-pointer items-center gap-1 rounded-sm transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset",
                    selectedProject === project && "text-foreground",
                  )}
                >
                  <ProjectDot projectColors={projectColors} project={project} />
                  {project}
                </button>
              ))}
            </div>
            {age ? <span className="ml-auto shrink-0">{age}</span> : null}
            <button
              type="button"
              aria-label="Close task details"
              onClick={onClose}
              className={cn(
                "flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset",
                !age && "ml-auto",
              )}
            >
              <XIcon aria-hidden="true" className="size-3" />
            </button>
          </div>
          {showAsk ? (
            <div className="whitespace-pre-wrap rounded-md border border-warning/35 border-l-2 border-l-warning bg-warning/8 px-2.5 py-1.5 text-foreground [overflow-wrap:anywhere]">
              {task.ask}
            </div>
          ) : null}
          {overview ? (
            <div className="whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
              {overview}
            </div>
          ) : null}
          {task.status ? (
            <div className="border-border border-l-2 pl-2 text-muted-foreground [overflow-wrap:anywhere]">
              {task.status}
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
                    className={cn(
                      "size-3 transition-transform duration-120 motion-reduce:transition-none",
                      detailsExpanded && "rotate-90",
                    )}
                  />
                  Details
                </button>
                {detailsExpanded ? (
                  <div className="transition-[opacity,translate] duration-120 ease-out starting:-translate-y-0.5 starting:opacity-0 motion-reduce:transition-none">
                    <TaskBodyDetail task={task} threadRef={threadRef} visible={visible} />
                  </div>
                ) : null}
              </div>
            ) : (
              <TaskBodyDetail task={task} threadRef={threadRef} visible={visible} />
            )
          ) : !overview && !task.status && !showAsk ? (
            <p className="text-muted-foreground">No additional details.</p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
