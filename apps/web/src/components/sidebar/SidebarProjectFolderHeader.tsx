import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ProjectThreadCount } from "@t3tools/client-runtime/state/threads";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ChevronDownIcon,
  CopyIcon,
  EllipsisIcon,
  PinIcon,
  PinOffIcon,
  SettingsIcon,
  SquarePenIcon,
  Trash2Icon,
} from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { memo, useState, type MouseEvent as ReactMouseEvent } from "react";

import { cn } from "~/lib/utils";
import { SIDEBAR_PROJECT_FOLDER_DRAG_TYPE } from "../../sidebarMetaProject.logic";
import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const FOLDER_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const FOLDER_DOT_LABEL = {
  attention: msg(", needs you", { $context: "project folder status, read after its name" }),
  failed: msg(", failed", { $context: "project folder status, read after its name" }),
  unread: msg(", done", { $context: "project folder status, read after its name" }),
  working: msg(", working", { $context: "project folder status, read after its name" }),
} as const;

/**
 * Actions for a folder's menu. A folder can hold one project's checkouts on several
 * environments: path, count, and removal name a checkout; pin and settings act on the project.
 */
export interface ProjectFolderMenuActions {
  /** The same count a removal confirm uses. */
  readonly readThreadCount: (member: SidebarProjectGroupMember) => ProjectThreadCount;
  readonly canPin: (group: SidebarProjectSnapshot) => boolean;
  readonly setPinned: (group: SidebarProjectSnapshot, pinned: boolean) => void;
  readonly copyPath: (path: string) => void;
  readonly openSettings: (group: SidebarProjectSnapshot) => void;
  readonly canRemove: (member: SidebarProjectGroupMember) => boolean;
  /** Confirms first; the folder on disk and its files are kept. */
  readonly remove: (group: SidebarProjectSnapshot, member: SidebarProjectGroupMember) => void;
}

type MenuAnchor = { readonly getBoundingClientRect: () => DOMRect } | null;

/** The folder's sidebar tree row; its thread rows name it as their parent. */
export function sidebarFolderRowId(projectKey: string) {
  return `folder:${projectKey}`;
}

/**
 * A project folder in the boring sidebar. It reads like a shelf header: a trailing
 * count and chevron, with the count and a status dot only while it is closed, so a
 * closed folder still says when a hidden thread needs you.
 */
export const SidebarProjectFolderHeader = memo(function SidebarProjectFolderHeader(props: {
  group: SidebarProjectSnapshot;
  collapsed: boolean;
  hiddenThreads: readonly EnvironmentThreadShell[];
  onToggle: (group: SidebarProjectSnapshot) => void;
  onNewThread: (group: SidebarProjectSnapshot) => void;
  drag?:
    | {
        effectAllowed: "copy" | "move" | "copyMove";
        onChange: (group: SidebarProjectSnapshot | null) => void;
      }
    | undefined;
  orderDrop?:
    | {
        canDrop: (target: SidebarProjectSnapshot) => boolean;
        drop: (target: SidebarProjectSnapshot) => void;
      }
    | undefined;
  menu: ProjectFolderMenuActions;
}) {
  const gt = useGT();
  const m = useMessages();
  const { group, collapsed, hiddenThreads } = props;
  const rowId = sidebarFolderRowId(group.projectKey);
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const dot = collapsed
    ? resolveSidebarFolderDot(
        hiddenThreads.map((thread) => ({
          ...thread,
          lastVisitedAt: resolveThreadLastVisitedAt(
            thread.lastVisitedAt,
            localLastVisitedAtById[
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
            ],
          ),
        })),
      )
    : null;
  const [menuOpen, setMenuOpen] = useState(false);
  const [orderDropTarget, setOrderDropTarget] = useState(false);
  // Null anchors the menu to its "…" button; a right-click anchors it at the pointer.
  const [menuAnchor, setMenuAnchor] = useState<MenuAnchor>(null);
  const handleContextMenu = (event: ReactMouseEvent) => {
    event.preventDefault();
    const { clientX: x, clientY: y } = event;
    // The context-menu key reports no pointer position.
    setMenuAnchor(
      x === 0 && y === 0
        ? null
        : { getBoundingClientRect: () => DOMRect.fromRect({ x, y, width: 0, height: 0 }) },
    );
    setMenuOpen(true);
  };
  return (
    <li
      data-testid="sidebar-project-folder"
      className="group/project-folder relative mt-2 list-none first:mt-0"
    >
      {/* Not a <button>: Firefox never starts a drag from one. */}
      <div
        role="button"
        tabIndex={0}
        data-sidebar-row={rowId}
        aria-expanded={!collapsed}
        draggable={props.drag !== undefined}
        onDragStart={(event) => {
          if (!props.drag) return;
          event.dataTransfer.effectAllowed = props.drag.effectAllowed;
          event.dataTransfer.setData(SIDEBAR_PROJECT_FOLDER_DRAG_TYPE, "project");
          props.drag.onChange(group);
        }}
        onDragEnd={() => props.drag?.onChange(null)}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes(SIDEBAR_PROJECT_FOLDER_DRAG_TYPE)) return;
          const allowed = props.orderDrop?.canDrop(group) === true;
          setOrderDropTarget(allowed);
          if (!allowed) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
        }}
        onDragLeave={(event) => {
          if (
            event.relatedTarget instanceof Node &&
            event.currentTarget.contains(event.relatedTarget)
          )
            return;
          setOrderDropTarget(false);
        }}
        onDrop={(event) => {
          setOrderDropTarget(false);
          if (!event.dataTransfer.types.includes(SIDEBAR_PROJECT_FOLDER_DRAG_TYPE)) return;
          if (!props.orderDrop?.canDrop(group)) return;
          event.preventDefault();
          props.orderDrop.drop(group);
        }}
        onClick={() => props.onToggle(group)}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          props.onToggle(group);
        }}
        onContextMenu={handleContextMenu}
        className={cn(
          "flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&[draggable=true]]:cursor-grab",
          orderDropTarget && "ring-2 ring-inset ring-ring",
        )}
      >
        <ProjectFavicon project={group} className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-sidebar-foreground/90">
          {group.displayName}
        </span>
        {dot ? (
          <span className={cn("size-1.5 shrink-0 rounded-full", FOLDER_DOT_CLASS_NAME[dot])}>
            <span className="sr-only">{m(FOLDER_DOT_LABEL[dot])}</span>
          </span>
        ) : null}
        {collapsed && hiddenThreads.length > 0 ? (
          <span className="shrink-0 text-xs tabular-nums text-sidebar-muted-foreground group-hover/project-folder:invisible group-has-[[data-sidebar-action-for]:focus]/project-folder:invisible pointer-coarse:invisible">
            {hiddenThreads.length}
          </span>
        ) : null}
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
            collapsed && "-rotate-90",
          )}
        />
      </div>
      {/* Sits over the count, which hides on hover or focus, and left of the chevron. */}
      <span
        className={cn(
          "absolute inset-y-0 right-6 flex items-center opacity-0 focus-within:opacity-100 group-hover/project-folder:opacity-100 pointer-coarse:opacity-100",
          menuOpen && "opacity-100",
        )}
      >
        <ProjectFolderMenu
          group={group}
          actionFor={rowId}
          actions={props.menu}
          open={menuOpen}
          anchor={menuAnchor}
          onOpenChange={(open) => {
            setMenuOpen(open);
            if (!open) setMenuAnchor(null);
          }}
          onNewThread={() => props.onNewThread(group)}
        />
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                data-sidebar-action-for={rowId}
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt("New thread in {project}", { project: group.displayName })}
                onClick={() => props.onNewThread(group)}
              />
            }
          >
            <SquarePenIcon aria-hidden />
          </TooltipTrigger>
          <TooltipPopup>
            <T>
              New thread in <Var>{group.displayName}</Var>
            </T>
          </TooltipPopup>
        </Tooltip>
      </span>
    </li>
  );
});

function ProjectFolderMenu(props: {
  group: SidebarProjectSnapshot;
  actionFor: string;
  actions: ProjectFolderMenuActions;
  open: boolean;
  anchor: MenuAnchor;
  onOpenChange: (open: boolean) => void;
  onNewThread: () => void;
}) {
  const gt = useGT();
  const { group, actions, open } = props;
  const members = group.memberProjects;
  const several = members.length > 1;
  const environmentName = (member: SidebarProjectGroupMember) =>
    member.environmentLabel ?? member.environmentId;
  // Read only while open; folders render far more often than the menu opens.
  const threadCounts = open ? members.map(actions.readThreadCount) : [];
  const canPin = open && actions.canPin(group);
  const removable = open ? members.filter(actions.canRemove) : [];
  return (
    <Menu open={open} onOpenChange={props.onOpenChange}>
      <MenuTrigger
        render={
          <Button
            data-sidebar-action-for={props.actionFor}
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt("Actions for {name}", { name: group.displayName })}
          />
        }
      >
        <EllipsisIcon aria-hidden />
      </MenuTrigger>
      <MenuPopup
        side="bottom"
        align={props.anchor === null ? "end" : "start"}
        {...(props.anchor === null ? {} : { anchor: props.anchor })}
        className="max-w-80"
      >
        <div className="flex flex-col gap-1 px-2 py-1.5 text-xs">
          <span className="truncate font-medium text-foreground">{group.displayName}</span>
          {members.map((member, index) => (
            <span key={member.physicalProjectKey} className="flex flex-col">
              <span className="text-muted-foreground">
                {threadCounts[index] === undefined || threadCounts[index].complete
                  ? gt("{count, plural, one {{count} thread} other {{count} threads}}", {
                      count: threadCounts[index]?.count ?? 0,
                    })
                  : gt(
                      "{count, plural, one {At least {count} thread} other {At least {count} threads}}",
                      { count: threadCounts[index].count },
                    )}
                {member.environmentLabel !== null ? ` · ${member.environmentLabel}` : null}
              </span>
              <span className="break-all font-mono text-2xs text-muted-foreground">
                {member.workspaceRoot}
              </span>
            </span>
          ))}
        </div>
        <MenuSeparator />
        <MenuItem onClick={props.onNewThread}>
          <SquarePenIcon />
          <T>New thread</T>
        </MenuItem>
        {members.map((member) => (
          <MenuItem
            key={member.physicalProjectKey}
            onClick={() => actions.copyPath(member.workspaceRoot)}
          >
            <CopyIcon />
            {several
              ? gt("Copy path on {environment}", { environment: environmentName(member) })
              : gt("Copy path")}
          </MenuItem>
        ))}
        {canPin ? (
          <MenuItem onClick={() => actions.setPinned(group, !group.pinned)}>
            {group.pinned ? <PinOffIcon /> : <PinIcon />}
            {group.pinned ? <T>Unpin project</T> : <T>Pin project</T>}
          </MenuItem>
        ) : null}
        <MenuItem onClick={() => actions.openSettings(group)}>
          <SettingsIcon />
          <T>Project settings</T>
        </MenuItem>
        {removable.length > 0 ? <MenuSeparator /> : null}
        {removable.map((member) => (
          <MenuItem
            key={member.physicalProjectKey}
            variant="destructive"
            onClick={() => actions.remove(group, member)}
          >
            <Trash2Icon />
            {several
              ? gt("Remove from T3 Code on {environment}…", {
                  environment: environmentName(member),
                })
              : gt("Remove from T3 Code…")}
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}
