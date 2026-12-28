import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  threadGroupPinnable,
  threadGroups,
  type ThreadGroupDestination,
} from "@t3tools/client-runtime/state/thread-groups";
import {
  canSnooze,
  hasQueuedTurnStart,
  QUEUED_TURN_START_GRACE_MS,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import * as Schema from "effect/Schema";
import { useLayoutEffect, useState } from "react";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { observeResize } from "~/lib/observeResize";
import { useUiStateStore } from "../../uiStateStore";
import { pickSnoozePreset, resolveSnoozePresets, type SnoozePreset } from "../Sidebar.snooze";
import { requestCustomSnooze } from "../customSnoozeDialogStore";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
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
import { SIDEBAR_MOTION } from "../Sidebar.fold";
import { textDirection } from "~/textDirection";
import { ThreadGroupIcon } from "../ProjectFavicon";
import {
  projectIconTintClassName,
  projectIconTintStyle,
  type IconTint,
} from "../../projectIconColors";
import {
  animateSidebarLayoutChanges,
  resolveThreadLastVisitedAt,
  type SidebarDropVerb,
  type SidebarSection,
} from "../Sidebar.logic";
import {
  SIDEBAR_GROUP_DRAG_OFFSET,
  SIDEBAR_SORTABLE_DRAG_DISABLED,
  SIDEBAR_SORTABLE_DRAG_ENABLED,
  SnoozeWake,
  TopStatusIcon,
  dropVerbBadge,
  resolveThreadStatusPresentation,
} from "./SidebarThreadRow";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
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
  readonly active: boolean;
  readonly collapsed: boolean;
  readonly sharedWakeAt: string | null;
}

// Lower is more urgent. A status left out, like offline, leaves the heading its count.
const HEADING_STATUS_RANK: Partial<Record<ThreadListStatus, number>> = {
  input: 0,
  approval: 1,
  action: 2,
  request: 2,
  limited: 2,
  failed: 3,
  preparing: 4,
  working: 4,
  waiting: 5,
};
const UNREAD_DONE_RANK = 6;

/** The status of the member whose row status is most urgent, or null when none has one. */
function resolveHeadingStatus(
  members: readonly Thread[],
  localLastVisitedAtById: Readonly<Record<string, string>>,
) {
  let best: { status: ThreadListStatus; unread: boolean; goal: boolean; rank: number } | null =
    null;
  for (const thread of members) {
    const lastVisitedAt = resolveThreadLastVisitedAt(
      thread.lastVisitedAt,
      localLastVisitedAtById[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
    );
    const row = { ...thread, lastVisitedAt };
    const status = resolveThreadListRowStatus(row);
    const unread = status === "ready" && hasUnseenCompletion(row);
    const rank =
      status === "ready" ? (unread ? UNREAD_DONE_RANK : undefined) : HEADING_STATUS_RANK[status];
    if (rank !== undefined && (best === null || rank < best.rank)) {
      best = { status, unread, goal: thread.goal?.status === "active", rank };
    }
  }
  return best;
}

/** The group of a heading's row id. Undefined for a thread row. */
export const outlineGroupId = (rowId: string) => /^group:[a-z]+:(.+)$/.exec(rowId)?.[1];
/** The section a heading's row id lists in. */
export const outlineSection = (rowId: string) => /^group:([a-z]+):/.exec(rowId)?.[1];

// Snoozed and Settled hold threads set aside, so their groups start collapsed.
const startsCollapsed = (section: SidebarSection) => section === "snoozed" || section === "settled";

// A saved key is a group toggled away from how its section starts. Pinned and Active cannot
// list the same group together, so sharing the bare group id preserves the state across
// pin/unpin and keeps existing saved entries working. Parked shelves keep section-scoped keys
// so toggling there never collapses or expands the same group above the viewport.
function collapseKey(section: SidebarSection, groupId: string) {
  return startsCollapsed(section) ? `${section}:${groupId}` : groupId;
}

// One outline for each group in each section. `toggled` holds collapse keys.
function sidebarOutlines(
  sections: ReadonlyArray<readonly [SidebarSection, readonly Thread[]]>,
  toggled: ReadonlySet<string>,
  activeKey: string | null,
  settledThreads: readonly Thread[],
  loadedThreads: readonly Thread[],
) {
  const result = new Map<string, Outline>();
  const settledGroups = threadGroups(settledThreads);
  // A group's icon lives on its members; the first that has one shows in every section.
  const groupIcons = new Map<string, NonNullable<ThreadGroup["icon"]>>();
  for (const thread of loadedThreads) {
    if (thread.group?.icon && !groupIcons.has(thread.group.id))
      groupIcons.set(thread.group.id, thread.group.icon);
  }
  for (const [section, threads] of sections) {
    for (const [groupId, members] of threadGroups(threads)) {
      const keys = members.map((t) => scopedThreadKey(scopeThreadRef(t.environmentId, t.id)));
      const id = `group:${section}:${groupId}`;
      const group = members[0]!.group!;
      const icon = groupIcons.get(groupId);
      const outline = {
        id,
        group: icon ? { ...group, icon } : group,
        section,
        members,
        partial:
          section === "settled" && (settledGroups.get(groupId)?.length ?? 0) > members.length,
        active: activeKey !== null && keys.includes(activeKey),
        collapsed: toggled.has(collapseKey(section, groupId)) !== startsCollapsed(section),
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
  readonly routeKey: string | null;
  /** Every thread key the sections list, in order. */
  readonly threadKeys: readonly string[];
  /** Every loaded settled thread, to tell a group the Settled page shows in part. */
  readonly settledThreads: readonly Thread[];
  /** Every loaded thread, so a heading finds its group's icon in a closed section. */
  readonly loadedThreads: readonly Thread[];
}) {
  const { routeKey, threadKeys } = input;
  const [stored, setStored] = useLocalStorage(
    COLLAPSED_GROUPS_KEY,
    NO_COLLAPSED_GROUPS,
    CollapsedGroupIds,
  );
  const toggleGroup = (section: SidebarSection, groupId: string) => {
    const key = collapseKey(section, groupId);
    // The list can hide a group's threads, so ids it does not show stay saved. The cap bounds storage.
    setStored((ids) =>
      ids.includes(key)
        ? ids.filter((id) => id !== key)
        : [...ids, key].slice(-MAX_COLLAPSED_GROUPS),
    );
  };
  /** Keeps a group open or closed as it was when it moves to another section. */
  const setGroupCollapsed = (section: SidebarSection, groupId: string, collapsed: boolean) => {
    const key = collapseKey(section, groupId);
    const shouldStore = collapsed !== startsCollapsed(section);
    setStored((ids) => {
      if (ids.includes(key) === shouldStore) return ids;
      return shouldStore
        ? [...ids, key].slice(-MAX_COLLAPSED_GROUPS)
        : ids.filter((id) => id !== key);
    });
  };
  const outlines = sidebarOutlines(
    input.sections,
    new Set(stored),
    routeKey,
    input.settledThreads,
    input.loadedThreads,
  );
  return {
    /** By thread key. */
    outlines,
    /** By heading row id. */
    groupOutlines: new Map([...outlines.values()].map((outline) => [outline.id, outline])),
    /** By group id. A group with rows in two sections has two outlines; either names it. */
    groupOutlinesByGroup: new Map(
      [...outlines.values()].map((outline) => [outline.group.id, outline]),
    ),
    /** Stable key of the collapsed group set; changes only when a group expands or collapses. */
    collapsedGroupsKey: JSON.stringify(stored),
    toggleGroup,
    setGroupCollapsed,
    // A collapsed group still shows the open thread's row, so settling it finds the thread after it.
    orderedThreadKeys: threadKeys.filter(
      (key) => key === routeKey || !outlines.get(key)?.collapsed,
    ),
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
  /** Dropping the dragged threads now adds them to this group. */
  isDropTarget: boolean;
  /** What dropping the dragged heading here does, besides moving it. */
  dropVerb: SidebarDropVerb | null;
  /** The drag left the list, so the heading stays in place. */
  contextDrag: boolean;
  onToggle: () => void;
  onSettle: () => void;
  timestampFormat: TimestampFormat;
  onSnooze: (choice: Pick<SnoozePreset, "snoozedUntil">) => void;
  onWake: () => void;
  onEdit: (action: "rename" | "dissolve") => void;
  /** Read when the menu opens: the projects and machines a new thread in the group can start in. */
  newThreadDestinations: () => readonly ThreadGroupDestination[];
  onNewThread: (projectRef: ScopedProjectRef) => void;
  tint: IconTint | undefined;
}) {
  const gt = useGT();
  const { group, active, collapsed, members, id, section } = props.outline;
  const settled = section === "settled";
  const snoozed = section === "snoozed";
  const m = useMessages();
  const [presets, setPresets] = useState<readonly SnoozePreset[]>([]);
  const [destinations, setDestinations] = useState<readonly ThreadGroupDestination[]>([]);
  const { environmentId } = members[0]!;
  const [menuOpen, setMenuOpen] = useState(false);
  // Right click opens the menu at the pointer; the ⋯ button opens it under the button.
  const [menuPoint, setMenuPoint] = useState<{ x: number; y: number } | null>(null);
  // Read when the menu opens and advanced only at the edges of a member's
  // queued-turn grace, the one clock input to whether the group may snooze. The
  // grace spans both sides of the message time, so a message dated ahead by
  // another device's clock enters it later.
  const [snoozeGateNowMs, setSnoozeGateNowMs] = useState(0);
  const snoozeGateNow = new Date(snoozeGateNowMs).toISOString();
  let snoozeGateEdgeAt: number | null = null;
  if (menuOpen && !snoozed) {
    for (const member of members) {
      const messageAt = Date.parse(member.latestUserMessageAt ?? "");
      if (Number.isNaN(messageAt)) continue;
      if (!hasQueuedTurnStart(member, { now: member.latestUserMessageAt ?? "" })) continue;
      // The grace holds through its last millisecond, so it ends one after.
      for (const edgeAt of [
        messageAt - QUEUED_TURN_START_GRACE_MS,
        messageAt + QUEUED_TURN_START_GRACE_MS + 1,
      ]) {
        if (edgeAt <= snoozeGateNowMs) continue;
        if (snoozeGateEdgeAt === null || edgeAt < snoozeGateEdgeAt) snoozeGateEdgeAt = edgeAt;
      }
    }
  }
  const snoozeGateEdgePassed = useDeadlinePassed(snoozeGateEdgeAt);
  if (snoozeGateEdgePassed && snoozeGateEdgeAt !== null) {
    const edgeAt = snoozeGateEdgeAt;
    // Reading the clock in the updater moves past every edge that passed meanwhile
    // (e.g. across a laptop sleep) in one step.
    setSnoozeGateNowMs(() => Math.max(Date.now(), edgeAt));
  }
  const prepareMenu = () => {
    const now = new Date();
    setSnoozeGateNowMs(now.getTime());
    setDestinations(props.newThreadDestinations());
    if (!snoozed) setPresets(resolveSnoozePresets(now, props.timestampFormat, environmentId, m));
  };
  const sharedWake = props.outline.sharedWakeAt;
  const localLastVisitedAtById = useUiStateStore((state) =>
    collapsed ? state.threadLastVisitedAtById : null,
  );
  const headingStatus = localLastVisitedAtById
    ? resolveHeadingStatus(members, localLastVisitedAtById)
    : null;
  const status = headingStatus
    ? resolveThreadStatusPresentation(gt, { ...headingStatus, woke: false })
    : null;
  const { listeners, node, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled: props.draggable ? SIDEBAR_SORTABLE_DRAG_ENABLED : SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
    transition: SIDEBAR_MOTION,
  });
  const [cutOffName, setCutOffName] = useState<string | null>(null);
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
      data-thread-group-heading={id}
      data-lifted={dragging ? "" : undefined}
      // The gap above is padding: the drag preview sums row heights and ignores margins.
      className={cn(
        "relative flex h-9 shrink-0 list-none items-center pt-1",
        props.tint &&
          cn(
            "isolate before:absolute before:inset-x-0 before:top-1 before:bottom-0 before:-z-10 before:rounded-t-md",
            collapsed && "before:rounded-b-md",
            projectIconTintClassName(props.tint),
          ),
        dragging && "z-20 rounded-md bg-(--sidebar-backdrop,var(--color-sidebar)) shadow-lg",
      )}
      style={{
        ...projectIconTintStyle(props.tint),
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
      {/* The heading's surface, without the li's top padding: hovering it swaps the count for the
          ⋯ button, so the swap and the highlight cover the same area. */}
      <div className="group/thread-group relative flex h-full min-w-0 flex-1 items-center">
        <button
          type="button"
          data-sidebar-row={id}
          data-sidebar-parent={
            section === "active" || section === "pinned" ? undefined : `shelf:${section}`
          }
          aria-expanded={!collapsed}
          onClick={props.onToggle}
          className={cn(
            // Ends where a card's content does, so the count lines up with the threads' times.
            "flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md ps-1.5 pe-(--sidebar-row-content-inset) text-left text-sm font-medium outline-none group-any-hover/thread-group:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            (props.isDropTarget || menuOpen) && "bg-sidebar-row-hover",
            active || props.isDropTarget
              ? "text-sidebar-foreground"
              : "text-sidebar-foreground/75 hover:text-sidebar-foreground",
          )}
        >
          <ChevronDownIcon
            className={cn(
              "size-3 shrink-0 text-icon-muted transition-transform duration-200 ease-drawer motion-reduce:transition-none",
              collapsed && "-rotate-90",
            )}
          />
          {group.icon ? <ThreadGroupIcon group={group} className="size-4 shrink-0" /> : null}
          <SharedTooltipTrigger
            render={
              <span
                ref={(name) => {
                  if (name === null) return;
                  return observeResize(name, () =>
                    setCutOffName(name.scrollWidth > name.clientWidth ? group.name : null),
                  );
                }}
                className="min-w-0 flex-1 truncate"
                dir={textDirection(group.name)}
              />
            }
            label={group.name}
            align="start"
            disabled={cutOffName !== group.name || isDragging || menuOpen}
          >
            {group.name}
          </SharedTooltipTrigger>
          {props.dropVerb ? (
            <span
              role="status"
              className="flex shrink-0 items-center gap-1 text-xs text-sidebar-foreground"
            >
              {dropVerbBadge[props.dropVerb]}
            </span>
          ) : null}
          {sharedWake && !props.dropVerb ? (
            <SnoozeWake snoozedUntil={sharedWake} className="font-normal" />
          ) : null}
          {/* The status slot of a thread row: the ⋯ button takes its place on hover or focus. Always
            as wide as the button's icon, so nothing shifts when they swap. */}
          <span
            className={cn(
              "flex min-w-4 shrink-0 justify-end text-xs font-normal text-secondary-label tabular-nums",
              // Swapped instantly, behind real hover, as a thread card swaps its time for controls.
              "group-any-hover/thread-group:invisible group-has-[[data-sidebar-action-for]:focus-visible]/thread-group:invisible pointer-coarse:invisible",
              menuOpen && "invisible",
            )}
          >
            {/* Collapsed, the most urgent member's status stands in for the count. */}
            {status ? (
              <>
                <TopStatusIcon
                  icon={status.icon}
                  className={status.icon === "waiting" ? "text-info-foreground" : status.className}
                />
                <span className="sr-only">{status.label}</span>
              </>
            ) : (
              <>
                {members.length}
                {props.outline.partial ? "+" : null}
              </>
            )}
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
          {/* Over the count, outside the toggle button, so a click opens the menu and never folds the
            group. The heading stays lit under it, so moving onto the button changes nothing else. */}
          <span
            className={cn(
              // Clicks around the button reach the heading; only the button takes its own.
              "pointer-events-none absolute inset-y-0 end-1 flex items-center opacity-0",
              "group-any-hover/thread-group:opacity-100 has-[:focus-visible]:opacity-100 pointer-coarse:opacity-100",
              menuOpen && "opacity-100",
            )}
          >
            <MenuTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  data-sidebar-action-for={id}
                  aria-label={gt`Group actions for ${{ name: group.name }}`}
                  className="pointer-events-auto"
                />
              }
            >
              <EllipsisIcon aria-hidden className="size-4" />
            </MenuTrigger>
          </span>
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
                      {environmentLabel ? (
                        <MenuItemDetail>{environmentLabel}</MenuItemDetail>
                      ) : null}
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
            {threadGroupPinnable(section) ? (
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
                    !props.canSettle || !members.every((t) => canSnooze(t, { now: snoozeGateNow }))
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
              <T>Edit group</T>
            </MenuItem>
            <MenuItem disabled={!props.canEdit} onClick={() => props.onEdit("dissolve")}>
              <UngroupIcon />
              <T>Ungroup threads</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>
    </li>
  );
}
