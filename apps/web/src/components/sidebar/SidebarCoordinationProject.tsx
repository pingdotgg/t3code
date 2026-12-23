import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type ProjectId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT } from "gt-react";
import {
  ChevronDownIcon,
  FolderIcon,
  ClockIcon,
  EllipsisIcon,
  LayersIcon,
  MessageSquareIcon,
  MessagesSquareIcon,
  PinIcon,
  PinOffIcon,
} from "lucide-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  Menu,
  MenuTrigger,
  MenuItem,
  MenuPopup,
  MenuItemDetail,
  MenuSeparator,
  MenuSub,
  MenuSubTrigger,
  MenuSubPopup,
} from "../ui/menu";
import { useClientSettings } from "~/hooks/useSettings";
import { useCoordinationServerConfigs } from "~/state/entities";
import { projectEnvironment } from "~/state/projects";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { useEnvironmentScope } from "~/state/session";
import { requestCustomSnooze } from "../customSnoozeDialogStore";
import { pickSnoozePreset, resolveSnoozePresets } from "../Sidebar.snooze";
import { useSnoozeWakeClock } from "../Sidebar.logic";

interface Workspace {
  readonly id: ProjectId;
  readonly title: string;
  readonly tasks: readonly EnvironmentThreadShell[];
}

export interface SidebarCoordinationProjectModel {
  readonly id: string;
  readonly title: string;
  readonly coordinator: ScopedThreadRef;
  readonly workspaces: readonly Workspace[];
  readonly pinnedAt: string | null;
  readonly snoozedUntil: string | null;
  readonly supportsActions: boolean;
}

export function sidebarCoordinationProjects(
  configs: ReturnType<typeof useCoordinationServerConfigs>,
  projectByKey: ReadonlyMap<string, { readonly title: string }>,
  threads: readonly EnvironmentThreadShell[],
  scope: ReadonlySet<string> | null,
) {
  const entries: SidebarCoordinationProjectModel[] = [];
  const nestedThreads = new Set<string>();
  const tasksByCoordinator = new Map<string, Map<ProjectId, EnvironmentThreadShell[]>>();
  for (const [environmentId, config] of configs) {
    for (const effort of config.coordinationProjects ?? []) {
      const coordinator = scopeThreadRef(environmentId, effort.coordinatorThreadId);
      const coordinatorKey = scopedThreadKey(coordinator);
      const workspaces: Workspace[] = [];
      const groups = new Map<ProjectId, EnvironmentThreadShell[]>();
      for (const projectId of effort.workspaceProjectIds) {
        const key = `${environmentId}:${projectId}`;
        if (scope && !scope.has(key)) continue;
        const project = projectByKey.get(key);
        if (!project) continue;
        const tasks: EnvironmentThreadShell[] = [];
        groups.set(projectId, tasks);
        workspaces.push({ id: projectId, title: project.title, tasks });
      }
      if (scope && workspaces.length === 0) continue;
      entries.push({
        id: effort.id,
        title: effort.title,
        pinnedAt: effort.pinnedAt ?? null,
        snoozedUntil: effort.snoozedUntil ?? null,
        supportsActions: config.coordinationActions,
        coordinator,
        workspaces,
      });
      nestedThreads.add(coordinatorKey);
      tasksByCoordinator.set(coordinatorKey, groups);
    }
  }
  if (entries.length === 0) return { entries, nestedThreads };
  for (const thread of threads) {
    if (
      !thread.projectCoordinatorThreadId ||
      thread.archivedAt ||
      thread.handoff?.state === "departed"
    )
      continue;
    const key = scopedThreadKey(
      scopeThreadRef(thread.environmentId, thread.projectCoordinatorThreadId),
    );
    const tasks = tasksByCoordinator.get(key)?.get(thread.projectId);
    if (!tasks) continue;
    tasks.push(thread);
    nestedThreads.add(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)));
  }
  return { entries, nestedThreads };
}

const ROW =
  "flex h-8 min-w-0 w-full cursor-pointer items-center gap-2 rounded-(--control-radius) px-2 text-left text-sm hover:bg-sidebar-row-hover focus-visible:outline-2 focus-visible:outline-ring";

function WorkspaceRow(props: {
  workspace: Workspace;
  parentRow: string;
  onOpenTask: (task: ScopedThreadRef) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { workspace, parentRow, onOpenTask } = props;
  const rowId = `${parentRow}:workspace:${workspace.id}`;
  const contents = (
    <>
      <FolderIcon aria-hidden className="size-3.5 shrink-0 text-sidebar-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">{workspace.title}</span>
    </>
  );
  return (
    <li>
      {workspace.tasks.length > 0 ? (
        <button
          type="button"
          className={ROW}
          data-sidebar-row={rowId}
          data-sidebar-parent={parentRow}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {contents}
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0 text-sidebar-muted-foreground",
              !expanded && "-rotate-90",
            )}
          />
        </button>
      ) : (
        <div className="flex h-8 min-w-0 items-center gap-2 px-2 text-sm">{contents}</div>
      )}
      {expanded && workspace.tasks.length > 0 ? (
        <ul className="ml-3 border-l border-sidebar-border pl-1">
          {workspace.tasks.map((task) => {
            const ref = scopeThreadRef(task.environmentId, task.id);
            const key = scopedThreadKey(ref);
            return (
              <li key={key}>
                <button
                  type="button"
                  className={ROW}
                  data-sidebar-row={key}
                  data-sidebar-parent={rowId}
                  onClick={() => onOpenTask(ref)}
                >
                  <MessageSquareIcon
                    aria-hidden
                    className="size-3.5 shrink-0 text-sidebar-muted-foreground"
                  />
                  <span className="truncate">{task.title}</span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </li>
  );
}

interface OpenCoordinationProject {
  onOpen: (coordinator: ScopedThreadRef, task?: ScopedThreadRef) => void;
}

export function SidebarCoordinationProjects(
  props: OpenCoordinationProject & {
    efforts: readonly SidebarCoordinationProjectModel[];
    selectedKey: string | null;
  },
) {
  const [showSnoozed, setShowSnoozed] = useState(false);
  const now = useSnoozeWakeClock(props.efforts);
  const active: SidebarCoordinationProjectModel[] = [];
  const snoozed: SidebarCoordinationProjectModel[] = [];
  for (const effort of props.efforts) {
    (effort.snoozedUntil !== null && Date.parse(effort.snoozedUntil) > now ? snoozed : active).push(
      effort,
    );
  }
  active.sort((a, b) => (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? ""));
  function row(effort: SidebarCoordinationProjectModel, sleeping: boolean) {
    const key = scopedThreadKey(effort.coordinator);
    return (
      <SidebarCoordinationProject
        key={key}
        effort={effort}
        snoozed={sleeping}
        selected={key === props.selectedKey}
        onOpen={props.onOpen}
      />
    );
  }
  return (
    <>
      {active.map((effort) => row(effort, false))}
      {snoozed.length > 0 && (
        <li className="list-none">
          <button
            type="button"
            className={ROW}
            data-sidebar-row="snoozed-projects"
            aria-expanded={showSnoozed}
            onClick={() => setShowSnoozed(!showSnoozed)}
          >
            <ClockIcon className="size-3.5 text-sidebar-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1 truncate">
              <T>Snoozed projects</T>
            </span>
            <span className="text-xs text-sidebar-muted-foreground">{snoozed.length}</span>
            <ChevronDownIcon aria-hidden className={cn("size-3", !showSnoozed && "-rotate-90")} />
          </button>
          {showSnoozed && (
            <ul className="ml-3 border-l border-sidebar-border pl-1">
              {snoozed.map((effort) => row(effort, true))}
            </ul>
          )}
        </li>
      )}
    </>
  );
}

function SidebarCoordinationProject(
  props: OpenCoordinationProject & {
    effort: SidebarCoordinationProjectModel;
    selected: boolean;
    snoozed: boolean;
  },
) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(!props.snoozed);
  const [menuOpenedAt, setMenuOpenedAt] = useState<Date | null>(null);
  const setMenuOpen = (open: boolean) => setMenuOpenedAt(open ? new Date() : null);
  const { effort, selected, onOpen } = props;
  const rowId = `effort:${effort.coordinator.environmentId}:${effort.id}`;
  const name = effort.title;
  const environmentId = effort.coordinator.environmentId;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canManage = effort.supportsActions && canOperate;
  const update = useOrchestrationCommand(projectEnvironment.updateCoordinationProject);
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const presets = menuOpenedAt
    ? resolveSnoozePresets(menuOpenedAt, timestampFormat, environmentId)
    : [];
  const act = (
    operation:
      | { action: "snooze"; snoozedUntil: string }
      | { action: "pin" | "unpin" | "unsnooze" },
  ) => {
    void update({
      environmentId,
      input: { id: effort.id, occurredAt: new Date().toISOString(), ...operation },
    });
  };
  const openCoordinator = () => {
    setExpanded(true);
    onOpen(effort.coordinator);
  };
  return (
    <li className="list-none pb-1">
      <div className="flex items-center gap-1">
        <div className="relative flex h-8 min-w-0 flex-1 items-center gap-1 rounded-(--control-radius) px-2 hover:bg-sidebar-row-hover">
          <button
            type="button"
            className="flex min-w-0 cursor-pointer items-center gap-2 rounded-sm text-left text-sm font-semibold after:absolute after:inset-0 focus-visible:outline-2 focus-visible:outline-ring"
            data-sidebar-row={rowId}
            onClick={openCoordinator}
            data-sidebar-parent={props.snoozed ? "snoozed-projects" : undefined}
            onContextMenu={
              canManage
                ? (event) => {
                    event.preventDefault();
                    setMenuOpen(true);
                  }
                : undefined
            }
          >
            <LayersIcon aria-hidden className="size-4 shrink-0 text-primary" />
            <span className="truncate">{name}</span>
          </button>
          {effort.pinnedAt &&
            (canManage ? (
              <SharedTooltipTrigger
                render={
                  <button
                    type="button"
                    data-sidebar-action-for={rowId}
                    aria-label={gt`Unpin project`}
                    className="group/unpin relative inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground/65 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    onClick={() => act({ action: "unpin" })}
                  />
                }
                label={gt`Unpin project`}
              >
                <PinIcon
                  aria-hidden
                  className="size-3 shrink-0 group-hover/unpin:hidden group-focus-visible/unpin:hidden"
                />
                <PinOffIcon
                  aria-hidden
                  className="hidden size-3 shrink-0 group-hover/unpin:block group-focus-visible/unpin:block"
                />
              </SharedTooltipTrigger>
            ) : (
              <PinIcon
                aria-label={gt`Pinned`}
                role="img"
                className="size-3 shrink-0 text-muted-foreground/65"
              />
            ))}
        </div>
        {canManage && (
          <Menu open={menuOpenedAt !== null} onOpenChange={setMenuOpen}>
            <MenuTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Actions for ${{ name }}`}
                  data-sidebar-action-for={rowId}
                />
              }
            >
              <EllipsisIcon className="size-3.5" aria-hidden />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => act({ action: effort.pinnedAt ? "unpin" : "pin" })}>
                {effort.pinnedAt ? gt`Unpin project` : gt`Pin project`}
              </MenuItem>
              {props.snoozed ? (
                <MenuItem onClick={() => act({ action: "unsnooze" })}>
                  <T>Unsnooze project</T>
                </MenuItem>
              ) : (
                <MenuSub>
                  <MenuSubTrigger>
                    <T>Snooze project</T>
                  </MenuSubTrigger>
                  <MenuSubPopup>
                    {presets.map((preset) => (
                      <MenuItem
                        key={preset.id}
                        onClick={() => {
                          const picked = pickSnoozePreset(
                            presets,
                            preset.id,
                            timestampFormat,
                            environmentId,
                          );
                          if (picked) act({ action: "snooze", snoozedUntil: picked.snoozedUntil });
                        }}
                      >
                        {preset.label}
                        <MenuItemDetail>{preset.whenLabel}</MenuItemDetail>
                      </MenuItem>
                    ))}
                    {presets.length > 0 && <MenuSeparator />}
                    <MenuItem
                      onClick={async () => {
                        const choice = await requestCustomSnooze();
                        if (choice) act({ action: "snooze", snoozedUntil: choice.snoozedUntil });
                      }}
                    >
                      <T>Custom…</T>
                    </MenuItem>
                  </MenuSubPopup>
                </MenuSub>
              )}
            </MenuPopup>
          </Menu>
        )}
        <Button
          size="icon-xs"
          variant="ghost-muted"
          data-sidebar-action-for={rowId}
          data-sidebar-disclosure-for={rowId}
          aria-label={expanded ? gt`Collapse ${{ name }}` : gt`Expand ${{ name }}`}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <ChevronDownIcon aria-hidden className={cn("size-3", !expanded && "-rotate-90")} />
        </Button>
      </div>
      {expanded ? (
        <ul className="ml-3 border-l border-sidebar-border pl-1">
          <li>
            <button
              type="button"
              data-sidebar-row={scopedThreadKey(effort.coordinator)}
              data-sidebar-parent={rowId}
              aria-current={selected ? "page" : undefined}
              className={cn(
                ROW,
                "font-medium",
                selected && "bg-sidebar-row-active text-sidebar-foreground",
              )}
              onClick={openCoordinator}
            >
              <MessagesSquareIcon aria-hidden className="size-3.5 shrink-0 text-primary" />
              <span className="min-w-0 flex-1 truncate">
                <T>Coordinator</T>
              </span>
              <PinIcon aria-hidden className="size-3 shrink-0 text-sidebar-muted-foreground" />
            </button>
          </li>
          {effort.workspaces.map((workspace) => (
            <WorkspaceRow
              key={workspace.id}
              workspace={workspace}
              parentRow={rowId}
              onOpenTask={(task) => onOpen(effort.coordinator, task)}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}
