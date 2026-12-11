import type { ThreadGroup } from "@t3tools/contracts";
import {
  resolveSnoozePresets,
  type SnoozePreset,
} from "@t3tools/client-runtime/state/thread-settled";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export type SidebarMenuIcon =
  | "branch"
  | "pin"
  | "pin-off"
  | "check"
  | "clock"
  | "pencil"
  | "refresh"
  | "mail"
  | "folder"
  | "folder-tree"
  | "fork"
  | "timer"
  | "copy"
  | "hash"
  | "message-square"
  | "settings"
  | "archive"
  | "trash"
  | "plus"
  | "user-plus"
  | "folder-plus"
  /** apps/web's plain folder, for moving a thread's workspace. */
  | "move-folder"
  | "monitor-up"
  /** apps/web's thread group entries. */
  | "list-tree"
  | "ungroup";

export interface SidebarMenuItem {
  readonly id: string;
  readonly label: string;
  readonly icon?: SidebarMenuIcon;
  readonly detail?: string;
  readonly disabled?: boolean;
  readonly destructive?: boolean;
  readonly separatorBefore?: boolean;
  readonly checked?: boolean;
  readonly children?: ReadonlyArray<SidebarMenuItem>;
}

export interface ThreadMenuState {
  /** False when the thread's host answered without the operate scope. */
  readonly canOperate?: boolean;
  readonly branch: string | null;
  readonly projectFilter: { readonly label: string; readonly isActive: boolean } | null;
  readonly isPinned: boolean;
  readonly isSettled: boolean;
  readonly isSnoozed: boolean;
  readonly canSnoozeNow: boolean;
  readonly autoSettleEnabled: boolean;
  readonly isRegeneratingTitle: boolean;
  readonly isRunning: boolean;
  readonly hasCompletedRun: boolean;
  readonly canRename: boolean;
  readonly snoozePresets: ReadonlyArray<SnoozePreset>;
  /** Guest links need their own server setting, so the caller checks it. */
  readonly canShareWithGuest?: boolean;
  /** The server moves workspaces, this session may ask it to, and no machine move is under way. */
  readonly canMoveWorkspace?: boolean;
  /** The machine offers links, this session may move threads, and no move is under way. */
  readonly canContinueElsewhere?: boolean;
  /** A scratch-project thread with its own folder, on a server that can promote it. */
  readonly canTurnIntoProject?: boolean;
  /** Servers without the opt-out ignore a per-thread auto-settle choice. */
  readonly supportsAutoSettleOptOut?: boolean;
  /** Whether the thread is in a group; undefined while its machine has Thread groups off. */
  readonly grouped?: boolean;
  /** The groups the palette lists to join; the sidebar opens the group dialog instead. */
  readonly groups?: ReadonlyArray<ThreadGroup>;
}

/**
 * apps/web's buildGroupMenuItems: the groups to join, or with none listed the entry that opens
 * the dialog for a new group, and Remove from group for a grouped thread.
 */
function groupMenuItems(state: ThreadMenuState, resolve: M): ReadonlyArray<SidebarMenuItem> {
  if (state.grouped === undefined) return [];
  const groups = state.groups ?? [];
  return [
    groups.length === 0
      ? {
          id: "group",
          label: state.grouped ? resolve(msg("Move to group…")) : resolve(msg("Add to group…")),
          icon: "list-tree",
        }
      : {
          id: "groups",
          label: state.grouped ? resolve(msg("Move to group")) : resolve(msg("Add to group")),
          icon: "list-tree",
          children: [
            ...groups.map((group) => ({ id: `group:${group.id}`, label: group.name })),
            { id: "group", label: resolve(msg("New group…")), separatorBefore: true },
          ],
        },
    ...(state.grouped
      ? [{ id: "ungroup", label: resolve(msg("Remove from group")), icon: "ungroup" as const }]
      : []),
  ];
}

/** apps/web's SidebarThreadGroup heading menu. */
export function buildGroupHeadingMenuItems(
  state: {
    readonly section: "pinned" | "active" | "working" | "snoozed" | "settled";
    /** The projects a new thread in the group can start in, by `projectKey`. */
    readonly destinations: ReadonlyArray<{
      readonly key: string;
      readonly label: string;
      readonly detail: string | null;
    }>;
    readonly canEdit: boolean;
    readonly canSettle: boolean;
    readonly canPin: boolean;
    readonly canSnooze: boolean;
    readonly snoozePresets: ReadonlyArray<SnoozePreset>;
  },
  resolve: M = mFallback,
): ReadonlyArray<SidebarMenuItem> {
  const { section, destinations } = state;
  const settled = section === "settled";
  const snoozed = section === "snoozed";
  const label = resolve(msg("New thread in group"));
  const only = destinations.length === 1 ? destinations[0] : undefined;
  return [
    destinations.length > 1
      ? {
          id: "new-thread",
          label,
          icon: "plus",
          children: destinations.map((destination) => ({
            id: `new-thread:${destination.key}`,
            label: destination.label,
            ...(destination.detail === null ? {} : { detail: destination.detail }),
          })),
        }
      : {
          id: only === undefined ? "new-thread" : `new-thread:${only.key}`,
          label,
          icon: "plus",
          disabled: only === undefined,
        },
    // Pinning promotes snoozed and settled threads, so those sections do not offer it.
    ...(settled || snoozed
      ? []
      : [
          section === "pinned"
            ? {
                id: "unpin-group",
                label: resolve(msg("Unpin group")),
                icon: "pin-off" as const,
                disabled: !state.canPin,
                separatorBefore: true,
              }
            : {
                id: "pin-group",
                label: resolve(msg("Pin group")),
                icon: "pin" as const,
                disabled: !state.canPin,
                separatorBefore: true,
              },
        ]),
    {
      id: settled ? "reopen-group" : "settle-group",
      label: settled ? resolve(msg("Reopen group")) : resolve(msg("Settle group")),
      icon: "check",
      disabled: !state.canSettle,
      separatorBefore: settled || snoozed,
    },
    snoozed
      ? {
          id: "wake-group",
          label: resolve(msg("Wake group")),
          icon: "clock",
          disabled: !state.canSettle,
        }
      : {
          id: "snooze-group",
          label: resolve(msg("Snooze group")),
          icon: "clock",
          disabled: !state.canSettle || !state.canSnooze,
          children: [
            ...state.snoozePresets.map((preset) => ({
              id: `snooze:${preset.id}`,
              label: preset.label,
              detail: preset.whenLabel,
            })),
            {
              id: "snooze:custom",
              label: resolve(msg("Custom…")),
              separatorBefore: state.snoozePresets.length > 0,
            },
          ],
        },
    {
      id: "rename-group",
      label: resolve(msg("Rename group")),
      icon: "pencil",
      disabled: !state.canEdit,
      separatorBefore: true,
    },
    {
      id: "ungroup-group",
      label: resolve(msg("Ungroup threads")),
      icon: "ungroup",
      disabled: !state.canEdit,
    },
  ];
}

export function currentSnoozePresets(
  now: Date,
  resolve: M = mFallback,
): ReadonlyArray<SnoozePreset> {
  return resolveSnoozePresets(now, {}, resolve);
}

/** apps/web's `threadActionRequiresOperate`: navigation, read markers and copying stay open. */
const READ_ONLY_ACTIONS: ReadonlySet<string> = new Set([
  "new-thread-on-branch",
  "project-settings",
  "mark-unread",
  "share-guest",
  "copy",
  "copy-path",
  "copy-branch",
  "copy-thread",
  "copy-thread-id",
]);

/** `items` with every action a read-only session can't run disabled, submenus included. */
function readOnly(items: ReadonlyArray<SidebarMenuItem>): ReadonlyArray<SidebarMenuItem> {
  return items.map((item) =>
    READ_ONLY_ACTIONS.has(item.id)
      ? item
      : {
          ...item,
          disabled: true,
          ...(item.children ? { children: readOnly(item.children) } : {}),
        },
  );
}

/** The thread context menu, in the order and wording of the web app's menu. */
export function buildThreadMenuItems(
  state: ThreadMenuState,
  resolve: M = mFallback,
): ReadonlyArray<SidebarMenuItem> {
  const items = threadMenuItems(state, resolve);
  return state.canOperate === false ? readOnly(items) : items;
}

function threadMenuItems(state: ThreadMenuState, resolve: M): ReadonlyArray<SidebarMenuItem> {
  return [
    ...(state.branch
      ? [
          {
            id: "new-thread-on-branch",
            label: resolve(msg`New thread on ${{ branch: state.branch }}`),
            icon: "plus" as const,
          },
        ]
      : []),
    state.isPinned
      ? { id: "unpin", label: resolve(msg("Unpin thread")), icon: "pin-off" }
      : { id: "pin", label: resolve(msg("Pin thread")), icon: "pin" },
    state.isSettled
      ? { id: "unsettle", label: resolve(msg("Un-settle thread")), icon: "check" }
      : { id: "settle", label: resolve(msg("Settle thread")), icon: "check" },
    state.isSnoozed
      ? { id: "unsnooze", label: resolve(msg("Wake thread")), icon: "clock" }
      : {
          id: "snooze",
          label: resolve(msg({ context: "verb, snooze the thread" })`Snooze`),
          icon: "clock",
          disabled: !state.canSnoozeNow,
          children: [
            ...state.snoozePresets.map((preset) => ({
              id: `snooze:${preset.id}`,
              label: preset.label,
              detail: preset.whenLabel,
            })),
            {
              id: "snooze:custom",
              label: resolve(msg("Custom…")),
              separatorBefore: state.snoozePresets.length > 0,
            },
          ],
        },
    {
      id: "rename",
      label: resolve(msg("Rename thread")),
      icon: "pencil",
      disabled: !state.canRename,
      separatorBefore: true,
    },
    {
      id: "regenerate-title",
      label: state.isRegeneratingTitle
        ? resolve(msg("Regenerating…"))
        : resolve(msg("Regenerate title")),
      icon: "refresh",
      disabled: state.isRegeneratingTitle,
    },
    ...(state.hasCompletedRun && !state.isRunning
      ? [{ id: "mark-unread", label: resolve(msg("Mark unread")), icon: "mail" as const }]
      : []),
    ...(state.canShareWithGuest
      ? [{ id: "share-guest", label: resolve(msg("Share with guest")), icon: "user-plus" as const }]
      : []),
    ...groupMenuItems(state, resolve),
    ...(state.canMoveWorkspace
      ? [
          {
            id: "move-workspace",
            label: resolve(msg("Move to project…")),
            icon: "move-folder" as const,
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.canContinueElsewhere
      ? [
          {
            id: "continue-elsewhere",
            label: resolve(msg("Continue on another machine…")),
            icon: "monitor-up" as const,
            // A move waits for nothing: the server refuses one while a turn runs.
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.projectFilter
      ? [
          {
            id: "filter-by-project",
            label: state.projectFilter.isActive
              ? resolve(msg("Show all projects"))
              : resolve(msg`Filter by ${{ project: state.projectFilter.label }}`),
            icon: "folder-tree" as const,
          },
        ]
      : []),
    ...(state.canTurnIntoProject
      ? [
          {
            id: "turn-into-project",
            label: resolve(msg("Turn into project")),
            icon: "folder-plus" as const,
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.supportsAutoSettleOptOut !== false
      ? [
          {
            id: "auto-settle",
            label: resolve(msg("Auto-settle behavior")),
            icon: "timer" as const,
            children: [
              {
                id: "auto-settle:enabled",
                label: resolve(msg("Follow settings")),
                checked: state.autoSettleEnabled,
              },
              {
                id: "auto-settle:disabled",
                label: resolve(msg({ context: "auto-settle never" })`Never`),
                checked: !state.autoSettleEnabled,
              },
            ],
          },
        ]
      : []),
    {
      id: "copy",
      label: resolve(msg({ context: "submenu of things to copy" })`Copy`),
      icon: "copy",
      separatorBefore: true,
      children: [
        {
          id: "copy-path",
          label: resolve(msg({ context: "copy the file path" })`Path`),
          icon: "move-folder",
        },
        ...(state.branch
          ? [
              {
                id: "copy-branch",
                label: resolve(msg({ context: "copy the git branch name" })`Branch`),
                icon: "branch" as const,
              },
            ]
          : []),
        {
          id: "copy-thread",
          label: resolve(msg({ context: "copy the thread contents" })`Thread`),
          icon: "message-square",
        },
        { id: "copy-thread-id", label: resolve(msg("Thread ID")), icon: "hash" },
      ],
    },
    { id: "project-settings", label: resolve(msg("Project settings")), icon: "settings" },
    {
      id: "archive",
      label: resolve(msg("Archive thread")),
      icon: "archive",
      disabled: state.isRunning,
      separatorBefore: true,
    },
    {
      id: "delete",
      label: resolve(msg({ context: "verb, delete the thread" })`Delete`),
      icon: "trash",
      destructive: true,
    },
  ];
}

/** apps/web's selection menu: each count is the threads that action would change. */
export function buildBulkMenuItems(
  input: {
    readonly count: number;
    /** Selected threads not yet settled. */
    readonly settleCount: number;
    /** Every selected thread can snooze now. */
    readonly canSnooze: boolean;
    readonly pinnedCount: number;
    /** Selected threads whose latest run finished, which can be marked unread. */
    readonly markUnreadCount: number;
    /** False when a selected thread's host answered without the operate scope. */
    readonly canOperate: boolean;
    /** Selected threads whose server can regenerate titles, and those not already regenerating. */
    readonly titleRegeneration: { readonly supported: number; readonly actionable: number };
    readonly snoozePresets: ReadonlyArray<SnoozePreset>;
  },
  resolve: M = mFallback,
): ReadonlyArray<SidebarMenuItem> {
  const { count, titleRegeneration, canOperate } = input;
  return [
    ...(input.pinnedCount > 0
      ? [
          {
            id: "unpin",
            label: resolve(msg`Unpin (${{ count: input.pinnedCount }})`),
            icon: "pin-off" as const,
            disabled: !canOperate,
          },
        ]
      : []),
    {
      id: "settle",
      label: resolve(msg`Settle (${{ count: input.settleCount }})`),
      icon: "check",
      disabled: input.settleCount === 0 || !canOperate,
    },
    ...(input.canSnooze
      ? [
          {
            id: "snooze",
            label: resolve(msg`Snooze (${{ count }})`),
            icon: "clock" as const,
            disabled: !canOperate,
            children: [
              ...input.snoozePresets.map((preset) => ({
                id: `snooze:${preset.id}`,
                label: preset.label,
                detail: preset.whenLabel,
                disabled: !canOperate,
              })),
              {
                id: "snooze:custom",
                label: resolve(msg("Custom…")),
                separatorBefore: input.snoozePresets.length > 0,
                disabled: !canOperate,
              },
            ],
          },
        ]
      : []),
    ...(titleRegeneration.supported === 0
      ? []
      : titleRegeneration.actionable === 0
        ? [
            {
              id: "regenerate-title",
              label: resolve(msg`Regenerating… (${{ count: titleRegeneration.supported }})`),
              icon: "refresh" as const,
              disabled: true,
            },
          ]
        : [
            {
              id: "regenerate-title",
              label: resolve(msg`Regenerate titles (${{ count: titleRegeneration.actionable }})`),
              icon: "refresh" as const,
              disabled: !canOperate,
            },
          ]),
    ...(input.markUnreadCount > 0
      ? [
          {
            id: "mark-unread",
            label: resolve(msg`Mark unread (${{ count: input.markUnreadCount }})`),
            icon: "mail" as const,
          },
        ]
      : []),
    {
      id: "delete",
      label: resolve(msg`Delete (${{ count }})`),
      icon: "trash",
      destructive: true,
      disabled: !canOperate,
    },
  ];
}

/** apps/web's project folder menu. */
export function buildProjectMenuItems(
  input: {
    readonly pinned: boolean;
    readonly canPin: boolean;
  },
  resolve: M = mFallback,
): ReadonlyArray<SidebarMenuItem> {
  return [
    { id: "new-thread", label: resolve(msg("New thread")), icon: "plus" },
    { id: "copy-path", label: resolve(msg("Copy path")), icon: "copy" },
    ...(input.canPin
      ? [
          input.pinned
            ? { id: "unpin", label: resolve(msg("Unpin project")), icon: "pin-off" as const }
            : { id: "pin", label: resolve(msg("Pin project")), icon: "pin" as const },
        ]
      : []),
    { id: "project-settings", label: resolve(msg("Project settings")), icon: "settings" },
  ];
}

/** apps/web's unsent draft menu. */
export function buildDraftMenuItems(
  input: {
    readonly hasPath: boolean;
    readonly hasBranch: boolean;
    readonly hasProject: boolean;
  },
  resolve: M = mFallback,
): ReadonlyArray<SidebarMenuItem> {
  return [
    {
      id: "copy",
      label: resolve(msg({ context: "submenu of things to copy" })`Copy`),
      icon: "copy",
      disabled: !input.hasPath && !input.hasBranch,
      children: [
        ...(input.hasPath
          ? [
              {
                id: "copy-path",
                label: resolve(msg({ context: "copy the file path" })`Path`),
                icon: "folder" as const,
              },
            ]
          : []),
        ...(input.hasBranch
          ? [
              {
                id: "copy-branch",
                label: resolve(msg({ context: "copy the git branch name" })`Branch`),
                icon: "branch" as const,
              },
            ]
          : []),
      ],
    },
    ...(input.hasProject
      ? [
          {
            id: "project-settings",
            label: resolve(msg("Project settings")),
            icon: "settings" as const,
          },
        ]
      : []),
    {
      id: "discard",
      label: resolve(msg("Discard draft")),
      icon: "trash",
      destructive: true,
      separatorBefore: true,
    },
  ];
}

export function findMenuItem(
  items: ReadonlyArray<SidebarMenuItem>,
  id: string,
): SidebarMenuItem | undefined {
  for (const item of items) {
    if (item.id === id) return item;
    const child = item.children ? findMenuItem(item.children, id) : undefined;
    if (child) return child;
  }
  return undefined;
}
