import type { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import type { AnytaskSummary, ScopedThreadRef } from "@t3tools/contracts";
import { ChevronRightIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { observeResize } from "~/lib/observeResize";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import { computeRowEndIndex, formatRelativeAge, type AnytaskSectionGroup } from "./anytaskState";
import {
  PROJECT_COLOR_VAR_CLASS,
  projectColorStyle,
  type ProjectColorSlot,
  type ResolvedProjectColors,
} from "./taskboardColors";
import { isTaskUnread, type TaskboardSeenState } from "./taskboardUnread";
import { ProjectDot, TaskDetailTray, taskOverview } from "./TaskDetailTray";

/** Matches the tray's close transition so the closed tray leaves the DOM once it has collapsed. */
const TRAY_CLOSE_MS = 160;

function TaskHoverPreview(props: {
  readonly task: AnytaskSummary;
  readonly projectColors: ResolvedProjectColors;
}) {
  const { task, projectColors } = props;
  const age = formatRelativeAge(task.updatedAt);
  const showAsk = task.state === "blocked" && Boolean(task.ask);
  const overview = taskOverview(task);

  return (
    <div className="flex flex-col gap-1">
      <div className="font-medium text-foreground [overflow-wrap:anywhere]">{task.title}</div>
      {overview ? (
        <div className="line-clamp-3 text-foreground/90 [overflow-wrap:anywhere]">{overview}</div>
      ) : null}
      {showAsk ? (
        <div className="border-warning border-l-2 pl-1.5 text-foreground [overflow-wrap:anywhere]">
          {task.ask}
        </div>
      ) : null}
      {task.status ? (
        <div className="text-muted-foreground [overflow-wrap:anywhere]">{task.status}</div>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-muted-foreground">
        <span className="font-mono">{task.id}</span>
        {task.projects.map((project) => (
          <span key={project} className="flex items-center gap-1">
            <ProjectDot projectColors={projectColors} project={project} />
            {project}
          </span>
        ))}
        {age ? <span>{age}</span> : null}
      </div>
    </div>
  );
}

function pillClassName(slot: ProjectColorSlot | undefined, selected: boolean, done: boolean) {
  const base =
    "relative inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-full border px-2.5 py-0.75 text-left text-xs leading-snug transition-[background-color,border-color,box-shadow] duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset motion-reduce:transition-none";
  if (slot === null || slot === undefined) {
    return cn(
      base,
      selected
        ? "border-foreground/40 bg-accent font-medium text-foreground"
        : "border-border bg-muted/40 hover:border-foreground/20 hover:bg-accent",
      !selected && (done ? "text-muted-foreground" : "text-foreground"),
    );
  }
  // Tints mix the project hue into theme tokens, so a theme switch recolors pills at once.
  return cn(
    base,
    PROJECT_COLOR_VAR_CLASS,
    "border-(--tb-pill-border) bg-(--tb-pill-bg)",
    selected
      ? "font-medium text-foreground ring-1 ring-(--tb-pill-ring) [--tb-pill-bg:color-mix(in_srgb,var(--tb-proj)_22%,var(--card))] [--tb-pill-border:var(--tb-proj)] [--tb-pill-ring:color-mix(in_srgb,var(--tb-proj)_45%,transparent)]"
      : done
        ? "text-muted-foreground [--tb-pill-bg:color-mix(in_srgb,var(--tb-proj)_5%,transparent)] [--tb-pill-border:color-mix(in_srgb,var(--tb-proj)_18%,var(--border))] hover:[--tb-pill-bg:color-mix(in_srgb,var(--tb-proj)_12%,var(--card))]"
        : "text-foreground [--tb-pill-bg:color-mix(in_srgb,var(--tb-proj)_11%,var(--card))] [--tb-pill-border:color-mix(in_srgb,var(--tb-proj)_28%,var(--border))] hover:[--tb-pill-bg:color-mix(in_srgb,var(--tb-proj)_18%,var(--card))] hover:[--tb-pill-border:color-mix(in_srgb,var(--tb-proj)_45%,var(--border))]",
  );
}

function TaskPill(props: {
  readonly task: AnytaskSummary;
  readonly selected: boolean;
  readonly unread: boolean;
  readonly tooltipDisabled: boolean;
  readonly projectColors: ResolvedProjectColors;
  readonly onToggle: () => void;
}) {
  const { task, selected, unread, tooltipDisabled, projectColors, onToggle } = props;
  const tooltipActionsRef = useRef<TooltipPrimitive.Root.Actions | null>(null);
  const slot = task.projects[0] === undefined ? null : projectColors.get(task.projects[0]);

  const pill = (
    <button
      type="button"
      data-slot="anytask-row"
      data-task-id={task.id}
      data-unread={unread ? "true" : undefined}
      aria-expanded={selected}
      onClick={onToggle}
      onContextMenu={() => tooltipActionsRef.current?.close()}
      style={projectColorStyle(slot)}
      className={pillClassName(slot, selected, task.state === "done")}
    >
      <span
        className={cn(
          "min-w-0",
          selected ? "whitespace-normal [overflow-wrap:anywhere]" : "truncate",
        )}
      >
        {task.title}
      </span>
      {unread ? (
        <span
          aria-hidden="true"
          data-slot="anytask-unread"
          className="pointer-events-none absolute -top-0.5 right-px size-[7px] rounded-full bg-success ring-2 ring-(--tb-card)"
        />
      ) : null}
    </button>
  );

  return (
    <Tooltip disabled={tooltipDisabled} actionsRef={tooltipActionsRef}>
      <TooltipTrigger render={pill} />
      {tooltipDisabled ? null : (
        <TooltipPopup side="left" align="start" sideOffset={8}>
          <TaskHoverPreview task={task} projectColors={projectColors} />
        </TooltipPopup>
      )}
    </Tooltip>
  );
}

/**
 * The index of the last pill on the tray task's wrapped row, measured before paint and kept in
 * step with pill and container resizes. Falls back to the tray task itself until measured.
 */
function useTrayRowEnd(
  wall: HTMLElement | null,
  trayIndex: number,
  items: ReadonlyArray<AnytaskSummary>,
): number {
  const [measured, setMeasured] = useState(-1);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures wrapped pill rows to place the tray under its row
  useLayoutEffect(() => {
    if (wall === null || trayIndex < 0) return;
    const pills = items.flatMap((task) => {
      const pill = wall.querySelector<HTMLElement>(
        `[data-slot="anytask-row"][data-task-id="${CSS.escape(task.id)}"]`,
      );
      return pill === null ? [] : [pill];
    });
    const measure = () => {
      const style = getComputedStyle(wall);
      const contentWidth =
        wall.getBoundingClientRect().width -
        (Number.parseFloat(style.paddingLeft) || 0) -
        (Number.parseFloat(style.paddingRight) || 0);
      setMeasured(
        computeRowEndIndex(
          pills.map((pill) => pill.getBoundingClientRect().width),
          Number.parseFloat(style.columnGap) || 0,
          contentWidth,
          trayIndex,
        ),
      );
    };
    measure();
    return observeResize([wall, ...pills], measure);
  }, [wall, trayIndex, items]);
  return measured >= trayIndex ? measured : trayIndex;
}

export function TaskSectionCard(props: {
  readonly group: AnytaskSectionGroup;
  readonly open: boolean;
  readonly visible: boolean;
  readonly expandedTaskId: string | null;
  readonly animateOpenTaskId: string | null;
  readonly seen: TaskboardSeenState;
  readonly projectColors: ResolvedProjectColors;
  readonly tooltipsSuppressed: boolean;
  readonly selectedProject: string | null;
  readonly threadRef: ScopedThreadRef;
  readonly onToggleSection: () => void;
  readonly onToggleTask: (task: AnytaskSummary) => void;
  readonly onCloseTask: () => void;
  readonly onSelectProject: (project: string | null) => void;
}) {
  const {
    group,
    open,
    visible,
    expandedTaskId,
    animateOpenTaskId,
    seen,
    projectColors,
    tooltipsSuppressed,
    selectedProject,
    threadRef,
    onToggleSection,
    onToggleTask,
    onCloseTask,
    onSelectProject,
  } = props;
  const [wall, setWall] = useState<HTMLDivElement | null>(null);

  // The tray keeps its task while it plays the close transition after the task is deselected.
  const selectedTaskId =
    expandedTaskId !== null && group.items.some((task) => task.id === expandedTaskId)
      ? expandedTaskId
      : null;
  const [trayTaskId, setTrayTaskId] = useState(selectedTaskId);
  if (selectedTaskId !== null && selectedTaskId !== trayTaskId) {
    setTrayTaskId(selectedTaskId);
  }
  const trayOpen = trayTaskId !== null && trayTaskId === selectedTaskId;
  const trayClosing = trayTaskId !== null && !trayOpen;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops the closed tray after its close transition
  useEffect(() => {
    if (!trayClosing) return;
    const handle = setTimeout(() => setTrayTaskId(null), TRAY_CLOSE_MS);
    return () => clearTimeout(handle);
  }, [trayClosing]);

  const trayIndex =
    trayTaskId === null ? -1 : group.items.findIndex((task) => task.id === trayTaskId);
  const trayTask = trayIndex < 0 ? undefined : group.items[trayIndex];
  const rowEnd = useTrayRowEnd(wall, trayIndex, group.items);

  if (group.items.length === 0) return null;

  const blocked = group.state === "blocked";
  const totalSuffix = group.totalCountAtLeast ? "+" : "";
  const countLabel =
    group.state === "done" && (group.totalCount > group.items.length || group.totalCountAtLeast)
      ? `${group.items.length} / ${group.totalCount}${totalSuffix}`
      : String(group.totalCount);
  const latestAge = formatRelativeAge(group.items[0]!.updatedAt);
  const hasUnread = group.items.some((task) => isTaskUnread(seen, task));

  const wallChildren: Array<ReactNode> = [];
  const trayInsertIndex = Math.min(group.items.length - 1, Math.max(0, rowEnd));
  for (let index = 0; index < group.items.length; index += 1) {
    const task = group.items[index]!;
    wallChildren.push(
      <TaskPill
        key={task.id}
        task={task}
        selected={task.id === selectedTaskId}
        unread={isTaskUnread(seen, task)}
        tooltipDisabled={task.id === selectedTaskId || tooltipsSuppressed}
        projectColors={projectColors}
        onToggle={() => onToggleTask(task)}
      />,
    );
    if (trayTask !== undefined && index === trayInsertIndex) {
      wallChildren.push(
        <TaskDetailTray
          key={`tray:${trayTask.id}`}
          task={trayTask}
          open={trayOpen}
          animateOpen={animateOpenTaskId === trayTask.id}
          visible={visible && open}
          blocked={blocked}
          selectedProject={selectedProject}
          projectColors={projectColors}
          threadRef={threadRef}
          onSelectProject={onSelectProject}
          onClose={onCloseTask}
        />,
      );
    }
  }

  return (
    <section
      aria-label={group.label}
      className={cn(
        "rounded-lg border bg-(--tb-card) px-2.5 py-2",
        blocked
          ? "border-warning/30 [--tb-card:color-mix(in_srgb,var(--warning)_5%,var(--card))]"
          : "border-border [--tb-card:var(--card)]",
      )}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggleSection}
        className="flex w-full cursor-pointer items-center gap-1.5 rounded-sm text-left text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-inset"
      >
        <ChevronRightIcon
          aria-hidden="true"
          className={cn(
            "size-3 shrink-0 text-muted-foreground transition-transform duration-150 ease-drawer motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
        <span
          className={cn("font-medium", blocked ? "text-warning-foreground" : "text-foreground")}
        >
          {group.label}
        </span>
        <span className="font-mono text-2xs text-muted-foreground">{countLabel}</span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground">
          {latestAge}
          {!open && hasUnread ? (
            <span
              aria-hidden="true"
              data-slot="anytask-section-unread"
              className="size-1.5 rounded-full bg-success"
            />
          ) : null}
        </span>
      </button>
      <div
        data-slot="anytask-section-body"
        data-state={open ? "open" : "closed"}
        inert={!open}
        className={cn(
          "grid transition-[grid-template-rows,opacity,visibility] duration-150 ease-drawer motion-reduce:transition-none",
          open ? "grid-rows-[1fr] opacity-100" : "invisible grid-rows-[0fr] opacity-0",
        )}
      >
        {/* The inset keeps unread pips and focus rings clear of the clipping edge. */}
        <div className="-mx-1 min-h-0 overflow-hidden px-1">
          <div ref={setWall} className="flex flex-wrap items-start gap-1.5 pt-1.5 pb-0.5">
            {wallChildren}
          </div>
        </div>
      </div>
    </section>
  );
}
