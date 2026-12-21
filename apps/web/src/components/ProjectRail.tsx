import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import { LayoutGridIcon, PlusIcon, XIcon } from "lucide-react";
import { T, msg, part, plural, useGT, useMessages } from "gt-react";
import { memo, useRef, useState, type DragEvent } from "react";

import { cn } from "~/lib/utils";

import type { SidebarProjectSnapshot } from "../sidebarProjectGrouping";
import { ProjectFavicon } from "./ProjectFavicon";
import { EnvironmentMachineIcon } from "./EnvironmentMachineIcon";
import {
  reorderProjectRailKeys,
  rollupProjectRailActivity,
  type ProjectRailActivity,
  type ProjectRailActivityCounts,
  type ProjectRailActivitySummary,
  type ProjectRailEntry,
  type ProjectRailSelection,
} from "./ProjectRail.logic";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Input } from "./ui/input";
import { Popover, PopoverClose, PopoverPopup, PopoverTitle } from "./ui/popover";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

type RailEntry = ProjectRailEntry<SidebarProjectSnapshot>;

const RAIL_PROJECT_DRAG_MIME = "application/x-t3-rail-project";

const ACTIVITY_DOT_CLASS: Record<Exclude<ProjectRailActivity, null>, string> = {
  attention: "bg-warning",
  working: "bg-info",
  done: "bg-success",
};
const PROJECT_VISIBILITY_ROW_CLASS =
  "flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 hover:bg-accent";

const ACTIVITY_TOOLTIP: Record<Exclude<ProjectRailActivity, null>, string> = {
  attention: msg("Waiting on you"),
  working: msg("Working"),
  done: msg("Finished, not yet viewed"),
};

function formatActivityCounts(
  counts: ProjectRailActivityCounts,
  gt: ReturnType<typeof useGT>,
): string {
  const parts: string[] = [];
  if (counts.attention > 0) {
    parts.push(
      gt`${plural(
        { count: counts.attention },
        {
          one: part`${{ count: counts.attention }} waiting`,
          other: part`${{ count: counts.attention }} waiting`,
        },
      )}`,
    );
  }
  if (counts.working > 0) {
    parts.push(
      gt`${plural(
        { count: counts.working },
        {
          one: part`${{ count: counts.working }} working`,
          other: part`${{ count: counts.working }} working`,
        },
      )}`,
    );
  }
  if (counts.done > 0) {
    parts.push(
      gt`${plural(
        { count: counts.done },
        {
          one: part`${{ count: counts.done }} done`,
          other: part`${{ count: counts.done }} done`,
        },
      )}`,
    );
  }
  return parts.join(", ");
}

function railTooltip(
  entry: RailEntry,
  activitySummary: ProjectRailActivitySummary | null,
  gt: ReturnType<typeof useGT>,
): string {
  const parts = [entry.group.displayName];
  if (entry.environmentLabel) parts.push(entry.environmentLabel);
  if (entry.offline) parts.push(gt`offline`);
  else if (activitySummary) parts.push(formatActivityCounts(activitySummary.counts, gt));
  return parts.join(" · ");
}

function buildMachineTooltip(
  input: {
    readonly environmentLabel: string;
    readonly visibleCount: number;
    readonly hiddenCount: number;
    readonly selectedCount: number;
    readonly isCollapsed: boolean;
    readonly offline: boolean;
    readonly rolledUpActivity: ProjectRailActivitySummary | null;
  },
  gt: ReturnType<typeof useGT>,
): string {
  const actionHint =
    input.visibleCount === 0
      ? gt`Show/hide projects`
      : input.isCollapsed
        ? gt`Click to expand · Right-click to manage`
        : gt`Click to collapse · Right-click to manage`;
  const parts = [input.environmentLabel, actionHint];
  if (input.offline) parts.push(gt`offline`);
  if (input.isCollapsed) parts.push(gt`${{ count: input.visibleCount }} collapsed`);
  if (input.hiddenCount > 0) parts.push(gt`${{ count: input.hiddenCount }} hidden`);
  if (input.selectedCount > 0) parts.push(gt`${{ count: input.selectedCount }} selected`);
  if (input.rolledUpActivity) parts.push(formatActivityCounts(input.rolledUpActivity.counts, gt));
  return parts.join(" · ");
}

export interface ProjectRailProps {
  readonly entries: readonly RailEntry[];
  readonly machineByEnvironmentId?: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly visibleProjectKeys: ReadonlySet<string>;
  readonly collapsedEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly activityByProjectKey: ReadonlyMap<string, ProjectRailActivitySummary>;
  readonly selectionByProjectKey: ReadonlyMap<string, ProjectRailSelection>;
  readonly allProjectsSelected: boolean;
  readonly onOpenAllProjects: () => void;
  readonly onOpenGroup: (entry: RailEntry, additive: boolean) => void;
  readonly onGroupContextMenu: (entry: RailEntry, position: { x: number; y: number }) => void;
  readonly onVisibilityChange: (entries: readonly RailEntry[], visible: boolean) => void;
  readonly onToggleMachineCollapsed?: (environmentId: EnvironmentId) => void;
  readonly onReorderMachineProjects?: (
    environmentId: EnvironmentId,
    orderedProjectKeys: readonly string[],
  ) => void;
  readonly onAddProject: () => void;
}

function ActivityDot({
  activity,
  bordered = true,
}: {
  activity: ProjectRailActivity;
  bordered?: boolean;
}) {
  const resolve = useMessages();
  return activity ? (
    <span
      aria-label={resolve(ACTIVITY_TOOLTIP[activity])}
      role="img"
      className={cn(
        "block shrink-0 rounded-full",
        bordered ? "size-2.5 border-2 border-sidebar" : "size-2",
        ACTIVITY_DOT_CLASS[activity],
      )}
    />
  ) : null;
}

function ProjectRailVisibilityPopover(props: {
  readonly anchor: HTMLButtonElement | null;
  readonly entries: readonly RailEntry[];
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly offline: boolean;
  readonly label: string;
  readonly visibleProjectKeys: ReadonlySet<string>;
  readonly activityByProjectKey: ReadonlyMap<string, ProjectRailActivitySummary>;
  readonly hiddenCount: number;
  readonly visibleCount: number;
  readonly isCollapsed: boolean;
  readonly onVisibilityChange: (entries: readonly RailEntry[], visible: boolean) => void;
  readonly onToggleMachineCollapsed?: ((environmentId: EnvironmentId) => void) | undefined;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const allProjectsVisible = props.hiddenCount === 0;
  const someProjectsVisible = props.hiddenCount > 0 && props.hiddenCount < props.entries.length;
  const normalizedQuery = query.trim().toLowerCase();
  const filtered =
    normalizedQuery.length === 0
      ? props.entries
      : props.entries.filter((entry) =>
          `${entry.group.displayName} ${entry.group.workspaceRoot}`
            .toLowerCase()
            .includes(normalizedQuery),
        );

  return (
    <PopoverPopup
      anchor={props.anchor}
      side="right"
      align="start"
      width="md"
      padding="compact"
      aria-label={props.label}
    >
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0 space-y-1.5">
            <PopoverTitle>
              <T>Show in project rail</T>
            </PopoverTitle>
            <p className="truncate text-xs text-muted-foreground">
              {props.environmentLabel}
              {props.offline ? gt` · Offline` : ""}
            </p>
          </div>
          <PopoverClose
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={gt`Close project list`}
                title={gt`Close`}
              />
            }
          >
            <XIcon aria-hidden />
          </PopoverClose>
        </div>
        <Input
          aria-label={gt`Search projects on ${{ environmentLabel: props.environmentLabel }}`}
          placeholder={gt`Search projects…`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <div
          className="max-h-80 overflow-y-auto"
          role="group"
          aria-label={gt`Show in project rail`}
        >
          <div className="sticky top-0 z-10 border-b border-border bg-popover pb-1">
            <label className={PROJECT_VISIBILITY_ROW_CLASS}>
              <span className="min-w-0 flex-1 text-sm">
                <T>All projects</T>
              </span>
              <Checkbox
                aria-label={gt`Show all projects on ${{ environmentLabel: props.environmentLabel }}`}
                title={
                  allProjectsVisible
                    ? gt`Hide every project on this machine, regardless of the search`
                    : gt`Show every project on this machine, regardless of the search`
                }
                checked={allProjectsVisible}
                indeterminate={someProjectsVisible}
                onCheckedChange={() => props.onVisibilityChange(props.entries, !allProjectsVisible)}
              />
            </label>
          </div>
          {filtered.map((entry) => {
            const rowActivity = entry.offline
              ? null
              : (props.activityByProjectKey.get(entry.key)?.level ?? null);
            return (
              <label key={entry.group.projectKey} className={PROJECT_VISIBILITY_ROW_CLASS}>
                <ProjectFavicon
                  project={entry.group}
                  fallbackProjects={groupIconFallbacks(entry.group.memberProjects, entry.group)}
                  className="size-5 shrink-0"
                />
                <span className="min-w-0 flex-1 text-left">
                  <span className="block truncate text-sm">{entry.group.displayName}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {entry.group.workspaceRoot}
                    {entry.offline ? gt` · offline` : ""}
                  </span>
                </span>
                {rowActivity ? <ActivityDot activity={rowActivity} bordered={false} /> : null}
                <Checkbox
                  aria-label={gt`Show ${{ name: entry.group.displayName }} in project rail`}
                  checked={props.visibleProjectKeys.has(entry.key)}
                  onCheckedChange={(checked) => props.onVisibilityChange([entry], checked)}
                />
              </label>
            );
          })}
          {filtered.length === 0 ? (
            <p className="px-2 py-4 text-center text-sm text-muted-foreground">
              <T>No matching projects</T>
            </p>
          ) : null}
        </div>
        <div className="flex items-center justify-between gap-2 border-t border-border pt-2 text-xs text-muted-foreground">
          <span
            aria-label={gt`${{ shown: props.visibleCount }} of ${{ total: props.entries.length }} projects shown`}
          >
            {props.visibleCount} / {props.entries.length}
          </span>
          {props.visibleCount > 0 && props.onToggleMachineCollapsed ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => props.onToggleMachineCollapsed?.(props.environmentId)}
            >
              {props.isCollapsed ? <T>Expand in rail</T> : <T>Collapse in rail</T>}
            </Button>
          ) : null}
        </div>
      </div>
    </PopoverPopup>
  );
}

function ProjectRailItem(props: {
  readonly entry: RailEntry;
  readonly activitySummary: ProjectRailActivitySummary | null;
  readonly selection: ProjectRailSelection | undefined;
  readonly canReorder: boolean;
  readonly tooltipDisabled: boolean;
  readonly isDragging: boolean;
  readonly dropEdge: "before" | "after" | null;
  readonly onOpenGroup: (entry: RailEntry, additive: boolean) => void;
  readonly onGroupContextMenu: (entry: RailEntry, position: { x: number; y: number }) => void;
  readonly onDragStart: (entry: RailEntry, event: DragEvent<HTMLButtonElement>) => void;
  readonly onDragOver: (entry: RailEntry, event: DragEvent<HTMLButtonElement>) => void;
  readonly onDrop: (entry: RailEntry, event: DragEvent<HTMLButtonElement>) => void;
  readonly onDragEnd: (event: DragEvent<HTMLButtonElement>) => void;
}) {
  const gt = useGT();
  const { entry } = props;
  const activity = entry.offline ? null : (props.activitySummary?.level ?? null);
  const tooltipLabel = railTooltip(entry, entry.offline ? null : props.activitySummary, gt);
  const buttonClassName = cn(
    "relative flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-xl transition-colors hover:bg-sidebar-row-hover focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent",
    props.selection === "single" && "ring-2 ring-primary",
    props.selection === "multi" && "ring-2 ring-info",
    props.isDragging && "opacity-40",
  );
  const iconContent = (
    <>
      <ProjectFavicon
        project={entry.group}
        fallbackProjects={groupIconFallbacks(entry.group.memberProjects, entry.group)}
        className="size-5"
      />
      <span className="absolute -right-0.5 -bottom-0.5">
        <ActivityDot activity={activity} />
      </span>
    </>
  );

  if (entry.offline) {
    return (
      <SharedTooltipTrigger
        side="right"
        disabled={false}
        label={tooltipLabel}
        render={<span className="inline-flex" />}
      >
        <button
          type="button"
          aria-label={tooltipLabel}
          aria-pressed={props.selection !== undefined}
          disabled
          className={buttonClassName}
        >
          {iconContent}
        </button>
      </SharedTooltipTrigger>
    );
  }

  return (
    <SharedTooltipTrigger
      side="right"
      disabled={props.tooltipDisabled}
      label={tooltipLabel}
      render={
        <button
          type="button"
          draggable={props.canReorder}
          aria-label={tooltipLabel}
          aria-pressed={props.selection !== undefined}
          onClick={(event) =>
            props.onOpenGroup(entry, event.shiftKey || event.metaKey || event.ctrlKey)
          }
          onContextMenu={(event) => {
            event.preventDefault();
            props.onGroupContextMenu(entry, { x: event.clientX, y: event.clientY });
          }}
          onDragStart={(event) => props.onDragStart(entry, event)}
          onDragOver={(event) => props.onDragOver(entry, event)}
          onDrop={(event) => props.onDrop(entry, event)}
          onDragEnd={props.onDragEnd}
          className={buttonClassName}
        />
      }
    >
      {props.dropEdge ? (
        <span
          aria-hidden
          data-slot="project-rail-drop-indicator"
          className={cn(
            "pointer-events-none absolute left-1/2 h-0.5 w-7 -translate-x-1/2 rounded-full bg-primary",
            props.dropEdge === "before" ? "-top-1" : "-bottom-1",
          )}
        />
      ) : null}
      {iconContent}
    </SharedTooltipTrigger>
  );
}

interface ProjectRailMachineProps {
  readonly entries: readonly RailEntry[];
  readonly machineKind: EnvironmentMachineKind;
  readonly visibleProjectKeys: ReadonlySet<string>;
  readonly collapsed: boolean;
  readonly activityByProjectKey: ReadonlyMap<string, ProjectRailActivitySummary>;
  readonly selectionByProjectKey: ReadonlyMap<string, ProjectRailSelection>;
  readonly onOpenGroup: (entry: RailEntry, additive: boolean) => void;
  readonly onGroupContextMenu: (entry: RailEntry, position: { x: number; y: number }) => void;
  readonly onVisibilityChange: (entries: readonly RailEntry[], visible: boolean) => void;
  readonly onToggleMachineCollapsed?: ((environmentId: EnvironmentId) => void) | undefined;
  readonly onReorderMachineProjects?:
    | ((environmentId: EnvironmentId, orderedProjectKeys: readonly string[]) => void)
    | undefined;
}

function ProjectRailMachine(props: ProjectRailMachineProps) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [anchorElement, setAnchorElement] = useState<HTMLButtonElement | null>(null);
  const [dragProjectKey, setDragProjectKey] = useState<string | null>(null);
  const dragProjectKeyRef = useRef<string | null>(null);
  const suppressNextClickRef = useRef(false);
  const [dropTarget, setDropTarget] = useState<{
    readonly projectKey: string;
    readonly edge: "before" | "after";
  } | null>(null);

  const firstEntry = props.entries[0]!;
  const environmentId = firstEntry.environmentId;
  const environmentLabel = firstEntry.environmentLabel ?? gt`Machine`;
  const offline = firstEntry.offline;
  const visibleEntries = props.entries.filter((entry) => props.visibleProjectKeys.has(entry.key));
  const hidden = props.entries.filter((entry) => !props.visibleProjectKeys.has(entry.key));
  const isCollapsed = visibleEntries.length > 0 && props.collapsed;
  const nonRenderedEntries = isCollapsed ? props.entries : hidden;
  const rolledUpSelected = nonRenderedEntries.filter((entry) =>
    props.selectionByProjectKey.has(entry.key),
  );
  const rolledUpActivity = offline
    ? null
    : rollupProjectRailActivity(
        nonRenderedEntries.map((entry) => props.activityByProjectKey.get(entry.key)),
      );
  const moreLabel = gt`All projects on ${{ environmentLabel }}`;
  const machineTooltipLabel = buildMachineTooltip(
    {
      environmentLabel,
      visibleCount: visibleEntries.length,
      hiddenCount: hidden.length,
      selectedCount: rolledUpSelected.length,
      isCollapsed,
      offline,
      rolledUpActivity,
    },
    gt,
  );
  const canReorder =
    !offline && visibleEntries.length > 1 && props.onReorderMachineProjects !== undefined;
  const visibleProjectKeyOrder = visibleEntries.map((entry) => entry.group.projectKey);

  const resetDrag = () => {
    dragProjectKeyRef.current = null;
    setDragProjectKey(null);
    setDropTarget(null);
  };
  const handleItemDragStart = (entry: RailEntry, event: DragEvent<HTMLButtonElement>) => {
    if (!canReorder) return;
    event.stopPropagation();
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(RAIL_PROJECT_DRAG_MIME, entry.key);
    dragProjectKeyRef.current = entry.group.projectKey;
    setDragProjectKey(entry.group.projectKey);
  };
  const handleItemDragOver = (entry: RailEntry, event: DragEvent<HTMLButtonElement>) => {
    const activeDragKey = dragProjectKeyRef.current;
    if (!canReorder || activeDragKey === null) return;
    if (activeDragKey === entry.group.projectKey) {
      setDropTarget(null);
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const edge = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
    if (
      reorderProjectRailKeys(
        visibleProjectKeyOrder,
        activeDragKey,
        entry.group.projectKey,
        edge,
      ) === null
    ) {
      setDropTarget(null);
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    setDropTarget((current) =>
      current?.projectKey === entry.group.projectKey && current.edge === edge
        ? current
        : { projectKey: entry.group.projectKey, edge },
    );
  };
  const handleItemDrop = (entry: RailEntry, event: DragEvent<HTMLButtonElement>) => {
    const activeDragKey = dragProjectKeyRef.current;
    if (!canReorder || activeDragKey === null || activeDragKey === entry.group.projectKey) {
      resetDrag();
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const edge = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
    const visibleChanged =
      reorderProjectRailKeys(
        visibleProjectKeyOrder,
        activeDragKey,
        entry.group.projectKey,
        edge,
      ) !== null;
    const nextOrder = visibleChanged
      ? reorderProjectRailKeys(
          props.entries.map((candidate) => candidate.group.projectKey),
          activeDragKey,
          entry.group.projectKey,
          edge,
        )
      : null;
    event.preventDefault();
    event.stopPropagation();
    resetDrag();
    if (nextOrder) props.onReorderMachineProjects?.(environmentId, nextOrder);
  };
  const handleItemDragEnd = (event: DragEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    resetDrag();
  };

  return (
    <div
      role="group"
      aria-label={environmentLabel}
      className="flex w-full shrink-0 flex-col items-center gap-1"
      onDragLeave={(event) => {
        if (dragProjectKeyRef.current === null) return;
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setDropTarget(null);
      }}
    >
      {firstEntry.dividerBefore ? (
        <div className="my-1 w-6 border-t border-sidebar-border" aria-hidden />
      ) : null}
      <Popover open={open} onOpenChange={setOpen}>
        <SharedTooltipTrigger
          side="right"
          disabled={open || dragProjectKey !== null}
          label={machineTooltipLabel}
          render={
            <button
              ref={setAnchorElement}
              type="button"
              aria-label={moreLabel}
              aria-expanded={visibleEntries.length > 0 ? !isCollapsed : open}
              aria-pressed={rolledUpSelected.length > 0}
              onPointerDown={(event) => {
                // Base UI's outside-press dismisses on pointerdown before click fires; remember
                // the close so clicking the anchor doesn't immediately collapse or reopen.
                if (event.button === 0 && open) {
                  suppressNextClickRef.current = true;
                }
              }}
              onClick={() => {
                if (suppressNextClickRef.current) {
                  suppressNextClickRef.current = false;
                  return;
                }
                if (open) {
                  setOpen(false);
                  return;
                }
                if (visibleEntries.length === 0 || !props.onToggleMachineCollapsed) {
                  setOpen(true);
                  return;
                }
                props.onToggleMachineCollapsed(environmentId);
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                suppressNextClickRef.current = false;
                setOpen(true);
              }}
              className="group relative flex h-8 w-9 shrink-0 cursor-pointer items-center justify-center rounded-md focus-visible:outline-2 focus-visible:outline-ring"
            />
          }
        >
          <span
            className={cn(
              "flex h-6 w-8 items-center justify-center rounded-md border border-sidebar-border bg-sidebar-row-hover text-sidebar-muted-foreground group-hover:border-sidebar-muted-foreground/60 group-hover:text-sidebar-foreground",
              isCollapsed &&
                "border-sidebar-muted-foreground/50 text-sidebar-foreground ring-1 ring-sidebar-border",
              open && "border-sidebar-muted-foreground/60 text-sidebar-foreground",
              offline && "border-dashed opacity-50",
            )}
          >
            <EnvironmentMachineIcon kind={props.machineKind} className="size-4" aria-hidden />
          </span>
          {isCollapsed ? (
            <span
              aria-hidden
              data-slot="project-rail-collapsed-count"
              className="pointer-events-none absolute -top-0.5 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full border border-sidebar-border bg-sidebar px-0.5 text-3xs font-medium leading-none text-sidebar-foreground"
            >
              {visibleEntries.length}
            </span>
          ) : null}
          {rolledUpSelected.length > 0 ? (
            <span
              className="absolute bottom-0 left-1/2 h-0.5 w-3 -translate-x-1/2 rounded-full bg-info"
              aria-hidden
            />
          ) : null}
          {rolledUpActivity ? (
            <span className="absolute -right-0.5 -bottom-0.5">
              <ActivityDot activity={rolledUpActivity.level} />
            </span>
          ) : null}
        </SharedTooltipTrigger>
        {open ? (
          <ProjectRailVisibilityPopover
            anchor={anchorElement}
            entries={props.entries}
            environmentId={environmentId}
            environmentLabel={environmentLabel}
            offline={offline}
            label={moreLabel}
            visibleProjectKeys={props.visibleProjectKeys}
            activityByProjectKey={props.activityByProjectKey}
            hiddenCount={hidden.length}
            visibleCount={visibleEntries.length}
            isCollapsed={isCollapsed}
            onVisibilityChange={props.onVisibilityChange}
            onToggleMachineCollapsed={props.onToggleMachineCollapsed}
          />
        ) : null}
      </Popover>
      {!isCollapsed
        ? visibleEntries.map((entry) => (
            <ProjectRailItem
              key={entry.group.projectKey}
              entry={entry}
              activitySummary={props.activityByProjectKey.get(entry.key) ?? null}
              selection={props.selectionByProjectKey.get(entry.key)}
              canReorder={canReorder}
              tooltipDisabled={dragProjectKey !== null}
              isDragging={dragProjectKey === entry.group.projectKey}
              dropEdge={dropTarget?.projectKey === entry.group.projectKey ? dropTarget.edge : null}
              onOpenGroup={props.onOpenGroup}
              onGroupContextMenu={props.onGroupContextMenu}
              onDragStart={handleItemDragStart}
              onDragOver={handleItemDragOver}
              onDrop={handleItemDrop}
              onDragEnd={handleItemDragEnd}
            />
          ))
        : null}
    </div>
  );
}

export const ProjectRail = memo(function ProjectRail(input: ProjectRailProps) {
  const gt = useGT();
  const machines = new Map<EnvironmentId, RailEntry[]>();
  for (const entry of input.entries) {
    const entries = machines.get(entry.environmentId) ?? [];
    entries.push(entry);
    machines.set(entry.environmentId, entries);
  }
  return (
    <nav
      aria-label={gt`Projects`}
      data-slot="project-rail"
      className="flex w-[52px] shrink-0 flex-col items-center gap-1 overflow-y-auto border-r border-sidebar-border py-2 [scrollbar-width:none]"
    >
      <SharedTooltipTrigger
        side="right"
        label={gt`All projects`}
        render={
          <button
            type="button"
            aria-label={gt`All projects`}
            aria-pressed={input.allProjectsSelected}
            onClick={input.onOpenAllProjects}
            className={cn(
              "flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-xl text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-2 focus-visible:outline-ring",
              input.allProjectsSelected && "ring-2 ring-primary",
            )}
          />
        }
      >
        <LayoutGridIcon className="size-4" aria-hidden />
      </SharedTooltipTrigger>
      {[...machines].map(([environmentId, entries]) => (
        <ProjectRailMachine
          key={environmentId}
          entries={entries}
          machineKind={input.machineByEnvironmentId?.get(environmentId) ?? "desktop"}
          visibleProjectKeys={input.visibleProjectKeys}
          collapsed={input.collapsedEnvironmentIds?.has(environmentId) ?? false}
          activityByProjectKey={input.activityByProjectKey}
          selectionByProjectKey={input.selectionByProjectKey}
          onOpenGroup={input.onOpenGroup}
          onGroupContextMenu={input.onGroupContextMenu}
          onVisibilityChange={input.onVisibilityChange}
          onToggleMachineCollapsed={input.onToggleMachineCollapsed}
          onReorderMachineProjects={input.onReorderMachineProjects}
        />
      ))}
      <div className="flex-1" aria-hidden />
      <SharedTooltipTrigger
        side="right"
        label={gt`Add project`}
        render={
          <button
            type="button"
            aria-label={gt`Add project`}
            onClick={input.onAddProject}
            className="flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-dashed border-sidebar-border text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-2 focus-visible:outline-ring"
          />
        }
      >
        <PlusIcon className="size-4" aria-hidden />
      </SharedTooltipTrigger>
    </nav>
  );
});
