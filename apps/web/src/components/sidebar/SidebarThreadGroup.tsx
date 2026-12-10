import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  groupDifferences,
  threadGroups,
  type GroupDifferences,
} from "@t3tools/client-runtime/state/thread-groups";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import * as Schema from "effect/Schema";
import { useLayoutEffect, useState } from "react";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import {
  pickSnoozePreset,
  resolveSnoozePresets,
  snoozeWakeLabel,
  type SnoozePreset,
} from "../Sidebar.snooze";
import { requestCustomSnooze } from "../customSnoozeDialogStore";
import type { ScopedProjectRef, ThreadGroup } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import {
  AlarmClockOffIcon,
  ClockIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  EllipsisIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  SquarePenIcon,
  Undo2Icon,
  UngroupIcon,
} from "lucide-react";
import { cn } from "~/lib/utils";
import {
  animateSidebarLayoutChanges,
  resolveSidebarFolderDot,
  type SidebarSection,
  type ThreadGroupDestination,
} from "../Sidebar.logic";
import {
  SIDEBAR_GROUP_DRAG_OFFSET,
  SIDEBAR_SORTABLE_DRAG_DISABLED,
  SIDEBAR_SORTABLE_DRAG_ENABLED,
} from "./SidebarThreadRow";
import { Button } from "../ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
  MenuSub,
  MenuSubTrigger,
  MenuSubPopup,
  MenuItemDetail,
} from "../ui/menu";

type Thread = EnvironmentThreadShell;
interface Outline {
  readonly id: string;
  readonly group: ThreadGroup;
  readonly members: readonly Thread[];
  /** The Settled page lists only some of the group's loaded settled threads. */
  readonly partial: boolean;
  readonly section: SidebarSection;
  readonly differences: GroupDifferences;
  readonly active: boolean;
  readonly collapsed: boolean;
  readonly sharedWakeAt: string | null;
}

/** The group of a heading's row id. Undefined for a thread row. */
export const outlineGroupId = (rowId: string) => /^group:[a-z]+:(.+)$/.exec(rowId)?.[1];
/** The section a heading's row id lists in. */
export const outlineSection = (rowId: string) => /^group:([a-z]+):/.exec(rowId)?.[1];

// Pinned and Active cannot list the same group together, so sharing the bare group id
// preserves collapse state across pin/unpin and keeps existing saved entries working.
// Parked shelves (Snoozed, Settled) keep section-scoped keys so toggling there never
// collapses or expands the same group above the viewport.
function collapseKey(section: SidebarSection, groupId: string) {
  return section === "pinned" || section === "active" ? groupId : `group:${section}:${groupId}`;
}

// One outline for each group in each section. `collapsed` holds collapse keys.
function sidebarOutlines(
  sections: ReadonlyArray<readonly [SidebarSection, readonly Thread[]]>,
  collapsed: ReadonlySet<string>,
  activeKey: string | null,
  projects: ReadonlyMap<string, string>,
  settledThreads: readonly Thread[],
) {
  const result = new Map<string, Outline>();
  const settledGroups = threadGroups(settledThreads);
  const projectKey = (t: Thread) => {
    const key = `${t.environmentId}:${t.projectId}`;
    return projects.get(key) ?? key;
  };
  for (const [section, threads] of sections) {
    for (const [groupId, members] of threadGroups(threads)) {
      const keys = members.map((t) => scopedThreadKey(scopeThreadRef(t.environmentId, t.id)));
      const id = `group:${section}:${groupId}`;
      const outline = {
        id,
        group: members[0]!.group!,
        section,
        members,
        partial:
          section === "settled" && (settledGroups.get(groupId)?.length ?? 0) > members.length,
        active: activeKey !== null && keys.includes(activeKey),
        collapsed: collapsed.has(collapseKey(section, groupId)),
        differences: groupDifferences(members, projectKey),
        sharedWakeAt:
          section === "snoozed" && members.every((t) => t.snoozedUntil === members[0]!.snoozedUntil)
            ? (members[0]!.snoozedUntil ?? null)
            : null,
      };
      for (const key of keys) result.set(key, outline);
    }
  }
  return result;
}

const COLLAPSED_GROUPS_KEY = "t3code:sidebar:collapsed-groups";
const CollapsedGroupIds = Schema.Array(Schema.String);
const MAX_COLLAPSED_GROUPS = 200;
const NO_COLLAPSED_GROUPS: ReadonlyArray<string> = [];

/**
 * The sidebar's group outlines and the collapse state they depend on. This is a hook so that
 * its maps are frozen for the sidebar: a map built in the sidebar's render and read on both
 * sides of a hook call stops the compiler from caching the drag callbacks.
 */
export function useSidebarOutlines(input: {
  readonly sections: ReadonlyArray<readonly [SidebarSection, readonly Thread[]]>;
  /** Project folders list active threads too, with their own group headings. */
  readonly folders?: ReadonlyArray<readonly [folderKey: string, threads: readonly Thread[]]>;
  /** Every active thread, to tell a folder heading that shows only part of a group. */
  readonly fullActiveThreads?: readonly Thread[];
  readonly routeKey: string | null;
  /** Every thread key the sections list, in order. */
  readonly threadKeys: readonly string[];
  /** The logical project of each `environmentId:projectId`. */
  readonly projects: ReadonlyMap<string, string>;
  /** Every loaded settled thread, to tell a group the Settled page shows in part. */
  readonly settledThreads: readonly Thread[];
}) {
  const { routeKey, threadKeys } = input;
  const [stored, setStored] = useLocalStorage(
    COLLAPSED_GROUPS_KEY,
    NO_COLLAPSED_GROUPS,
    CollapsedGroupIds,
  );
  const collapsed = new Set(stored);
  const toggleGroup = (section: SidebarSection, groupId: string) => {
    const key = collapseKey(section, groupId);
    // The list can hide a group's threads, so ids it does not show stay saved. The cap bounds storage.
    setStored((ids) =>
      ids.includes(key)
        ? ids.filter((id) => id !== key)
        : [...ids, key].slice(-MAX_COLLAPSED_GROUPS),
    );
  };
  const outlines = sidebarOutlines(
    input.sections,
    collapsed,
    routeKey,
    input.projects,
    input.settledThreads,
  );
  const fullActiveGroups = threadGroups(input.fullActiveThreads ?? []);
  const folderOutlines = new Map<string, Map<string, Outline>>();
  for (const [folderKey, threads] of input.folders ?? []) {
    const byThread = sidebarOutlines(
      [["active", threads]],
      collapsed,
      routeKey,
      input.projects,
      input.settledThreads,
    );
    for (const [threadKey, outline] of byThread) {
      const loadedMembers = fullActiveGroups.get(outline.group.id)?.length ?? 0;
      if (loadedMembers > outline.members.length) {
        byThread.set(threadKey, { ...outline, partial: true });
      }
    }
    folderOutlines.set(folderKey, byThread);
  }
  return {
    /** By thread key. */
    outlines,
    /** Group headings inside each project folder, by folder key and thread key. */
    folderOutlines,
    /** By heading row id. */
    groupOutlines: new Map([...outlines.values()].map((outline) => [outline.id, outline])),
    /** By group id. A group with rows in two sections has two outlines; either names it. */
    groupOutlinesByGroup: new Map(
      [...outlines.values()].map((outline) => [outline.group.id, outline]),
    ),
    toggleGroup,
    orderedThreadKeys:
      collapsed.size === 0
        ? threadKeys
        : // A collapsed group still shows the open thread's row, so settling it finds the thread after it.
          threadKeys.filter((key) => key === routeKey || !outlines.get(key)?.collapsed),
  };
}

export function SidebarThreadGroup(props: {
  outline: Outline;
  canEdit: boolean;
  canSettle: boolean;
  canPin: boolean;
  /** Pins the threads under the heading, or in Pinned unpins every pinned thread of the group. */
  onPin: (outlineId: string) => void;
  /** Dragging the heading moves the group. */
  draggable: boolean;
  /** The drag left the list, so the heading stays in place. */
  contextDrag: boolean;
  /** The heading sits inside a project folder, so it lines up with the folder's rows. */
  inFolder?: boolean;
  onToggle: () => void;
  onSettle: () => void;
  timestampFormat: TimestampFormat;
  snoozeNow: string;
  onSnooze: (choice: Pick<SnoozePreset, "snoozedUntil">) => void;
  onWake: () => void;
  onEdit: (action: "rename" | "dissolve") => void;
  /** Read when the menu opens: the projects and machines a new thread in the group can start in. */
  newThreadDestinations: () => readonly ThreadGroupDestination[];
  onNewThread: (projectRef: ScopedProjectRef) => void;
}) {
  const gt = useGT();
  const { group, active, collapsed, members, id, section } = props.outline;
  const settled = section === "settled";
  const snoozed = section === "snoozed";
  // Pinning promotes snoozed and settled threads, so those sections do not offer it.
  const pinnable = !settled && !snoozed;
  const m = useMessages();
  const [presets, setPresets] = useState<readonly SnoozePreset[]>([]);
  const [destinations, setDestinations] = useState<readonly ThreadGroupDestination[]>([]);
  const { environmentId } = members[0]!;
  const [menuOpen, setMenuOpen] = useState(false);
  // Right click opens the menu at the pointer; the ⋯ button opens it under the button.
  const [menuPoint, setMenuPoint] = useState<{ x: number; y: number } | null>(null);
  const prepareMenu = () => {
    setDestinations(props.newThreadDestinations());
    if (!snoozed)
      setPresets(resolveSnoozePresets(new Date(), props.timestampFormat, environmentId, m));
  };
  const sharedWake = props.outline.sharedWakeAt
    ? snoozeWakeLabel(props.outline.sharedWakeAt, { now: props.snoozeNow }, m)
    : null;
  const dot = collapsed ? resolveSidebarFolderDot(members) : null;
  const { listeners, node, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled: props.draggable ? SIDEBAR_SORTABLE_DRAG_ENABLED : SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  const dragging = isDragging && !props.contextDrag;
  const offset = dragging ? (transform?.y ?? 0) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the lifted heading's offset to its member rows, so they move in the same frame
  useLayoutEffect(() => {
    const keys = new Set(
      members.map((t) => scopedThreadKey(scopeThreadRef(t.environmentId, t.id))),
    );
    for (
      let row = node.current?.nextElementSibling;
      row instanceof HTMLElement && keys.has(row.dataset.threadItem ?? "");
      row = row.nextElementSibling
    ) {
      if (offset === null) row.style.removeProperty(SIDEBAR_GROUP_DRAG_OFFSET);
      else row.style.setProperty(SIDEBAR_GROUP_DRAG_OFFSET, `${offset}px`);
    }
  }, [members, node, offset]);
  return (
    <li
      ref={setNodeRef}
      // The gap above is padding: the drag preview sums row heights and ignores margins.
      className={cn(
        "flex h-9 shrink-0 list-none items-center gap-1 pt-1",
        props.inFolder && "ps-5",
        dragging && "relative z-20 rounded-md bg-sidebar shadow-lg",
      )}
      style={{
        transform: props.contextDrag ? undefined : CSS.Translate.toString(transform),
        transition,
        visibility: !dragging && transform?.scaleY === 0 ? "hidden" : undefined,
      }}
      // React bubbles events from the portaled menu here; only the heading's own DOM counts.
      onPointerDown={(event) => {
        if (event.currentTarget.contains(event.target as Node)) listeners?.onPointerDown?.(event);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        if (!event.currentTarget.contains(event.target as Node)) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        // The keyboard menu key reports no pointer position.
        setMenuPoint(
          event.clientX === 0 && event.clientY === 0
            ? { x: bounds.left, y: bounds.bottom }
            : { x: event.clientX, y: event.clientY },
        );
        prepareMenu();
        setMenuOpen(true);
      }}
    >
      <button
        type="button"
        data-sidebar-row={id}
        data-sidebar-parent={
          section === "active" || section === "pinned" ? undefined : `shelf:${section}`
        }
        aria-expanded={!collapsed}
        onClick={props.onToggle}
        className={cn(
          "flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1.5 text-left text-sm font-medium outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          active
            ? "text-sidebar-foreground"
            : "text-sidebar-foreground/75 hover:text-sidebar-foreground",
        )}
      >
        <ChevronDownIcon
          className={cn("size-3 shrink-0 text-icon-muted", collapsed && "-rotate-90")}
        />
        <span className="min-w-0 flex-1 truncate">{group.name}</span>
        {dot ? (
          <span
            className={cn(
              "size-1.5 rounded-full",
              dot === "attention"
                ? "bg-warning"
                : dot === "failed"
                  ? "bg-error"
                  : dot === "unread"
                    ? "bg-success"
                    : "bg-info",
            )}
          />
        ) : null}
        {sharedWake ? (
          <span className="flex shrink-0 items-center gap-1 text-xs font-normal text-info-foreground">
            <ClockIcon className="size-3" />
            {sharedWake}
          </span>
        ) : null}
        <span className="text-xs font-normal text-secondary-label tabular-nums">
          {members.length}
          {props.outline.partial ? "+" : null}
        </span>
      </button>
      <Menu
        open={menuOpen}
        onOpenChange={(open) => {
          if (open) {
            setMenuPoint(null);
            prepareMenu();
          }
          setMenuOpen(open);
        }}
      >
        <MenuTrigger
          render={
            <Button
              data-sidebar-action-for={id}
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Group actions for ${{ name: group.name }}`}
            />
          }
        >
          <EllipsisIcon />
        </MenuTrigger>
        <MenuPopup
          align={menuPoint ? "start" : "end"}
          {...(menuPoint
            ? {
                sideOffset: 0,
                anchor: {
                  getBoundingClientRect: () =>
                    DOMRect.fromRect({ x: menuPoint.x, y: menuPoint.y, width: 0, height: 0 }),
                },
              }
            : {})}
        >
          {destinations.length > 1 ? (
            <MenuSub>
              <MenuSubTrigger>
                <SquarePenIcon />
                <T>New thread in group</T>
              </MenuSubTrigger>
              <MenuSubPopup>
                {destinations.map(({ projectRef, projectLabel, environmentLabel }) => (
                  <MenuItem
                    key={`${projectRef.environmentId}:${projectRef.projectId}`}
                    onClick={() => props.onNewThread(projectRef)}
                  >
                    {projectLabel}
                    {environmentLabel ? <MenuItemDetail>{environmentLabel}</MenuItemDetail> : null}
                  </MenuItem>
                ))}
              </MenuSubPopup>
            </MenuSub>
          ) : (
            <MenuItem
              disabled={destinations.length === 0}
              onClick={() => {
                const [destination] = destinations;
                if (destination) props.onNewThread(destination.projectRef);
              }}
            >
              <SquarePenIcon />
              <T>New thread in group</T>
            </MenuItem>
          )}
          <MenuSeparator />
          {pinnable ? (
            <MenuItem disabled={!props.canPin} onClick={() => props.onPin(id)}>
              {section === "pinned" ? <PinOffIcon /> : <PinIcon />}
              {section === "pinned" ? <T>Unpin group</T> : <T>Pin group</T>}
            </MenuItem>
          ) : null}
          <MenuItem disabled={!props.canSettle} onClick={props.onSettle}>
            {settled ? <Undo2Icon /> : <CircleCheckIcon />}
            {settled ? <T>Reopen group</T> : <T>Settle group</T>}
          </MenuItem>
          {snoozed ? (
            <MenuItem disabled={!props.canSettle} onClick={props.onWake}>
              <AlarmClockOffIcon />
              <T>Wake group</T>
            </MenuItem>
          ) : (
            <MenuSub>
              <MenuSubTrigger
                disabled={
                  !props.canSettle || !members.every((t) => canSnooze(t, { now: props.snoozeNow }))
                }
              >
                <ClockIcon />
                <T>Snooze group</T>
              </MenuSubTrigger>
              <MenuSubPopup>
                {presets.map((preset) => (
                  <MenuItem
                    key={preset.id}
                    onClick={() => {
                      const choice = pickSnoozePreset(
                        presets,
                        preset.id,
                        props.timestampFormat,
                        environmentId,
                        m,
                      );
                      if (choice) props.onSnooze(choice);
                    }}
                  >
                    {preset.label}
                    <MenuItemDetail>{preset.whenLabel}</MenuItemDetail>
                  </MenuItem>
                ))}
                {presets.length ? <MenuSeparator /> : null}
                <MenuItem
                  onClick={async () => {
                    const choice = await requestCustomSnooze();
                    if (choice) props.onSnooze(choice);
                  }}
                >
                  <T>Custom…</T>
                </MenuItem>
              </MenuSubPopup>
            </MenuSub>
          )}
          <MenuSeparator />
          <MenuItem disabled={!props.canEdit} onClick={() => props.onEdit("rename")}>
            <PencilIcon />
            <T>Rename group</T>
          </MenuItem>
          <MenuItem disabled={!props.canEdit} onClick={() => props.onEdit("dissolve")}>
            <UngroupIcon />
            <T>Ungroup threads</T>
          </MenuItem>
        </MenuPopup>
      </Menu>
    </li>
  );
}
