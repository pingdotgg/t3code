import type { KeybindingCommand } from "@t3tools/contracts/keybindings";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import {
  resolveSnoozePresets,
  type SnoozePreset,
} from "@t3tools/client-runtime/state/thread-settled";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export const SidebarMenuIcon = Schema.Literals([
  "branch",
  "pin",
  "pin-off",
  "check",
  "clock",
  "pencil",
  "refresh",
  "mail",
  "folder",
  "folder-tree",
  "fork",
  "timer",
  "copy",
  "hash",
  "message-square",
  "settings",
  "archive",
  "trash",
  "plus",
  "user-plus",
  "folder-plus",
  /** apps/web's plain folder, for moving a thread's workspace. */
  "move-folder",
  "monitor-up",
  /** apps/web's thread group entries. */
  "list-tree",
  "ungroup",
]);
export type SidebarMenuIcon = typeof SidebarMenuIcon.Type;

const SidebarMenuEntry = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  icon: Schema.optionalKey(SidebarMenuIcon),
  detail: Schema.optionalKey(Schema.String),
  disabled: Schema.optionalKey(Schema.Boolean),
  destructive: Schema.optionalKey(Schema.Boolean),
  separatorBefore: Schema.optionalKey(Schema.Boolean),
  checked: Schema.optionalKey(Schema.Boolean),
});

/** A drawn menu's items, with their one level of submenus, for a menu drawn in a pop-out. */
export const SidebarMenuItems = Schema.Array(
  Schema.Struct({
    ...SidebarMenuEntry.fields,
    children: Schema.optionalKey(Schema.Array(SidebarMenuEntry)),
  }),
);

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
  readonly isPinned: boolean;
  readonly isSettled: boolean;
  readonly isSnoozed: boolean;
  readonly canSnoozeNow: boolean;
  readonly autoSettleEnabled: boolean;
  readonly isRegeneratingTitle: boolean;
  readonly isRunning: boolean;
  readonly hasCompletedRun: boolean;
  /** False when `thread.toggleRead` would mark read or refuse, so Mark unread shows no shortcut. */
  readonly canToggleUnread?: boolean;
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
  /** Only for the open thread's menu: elsewhere these shortcuts would act on another thread. */
  readonly shortcutLabel?: ((command: KeybindingCommand) => string | null) | undefined;
}

/** Thread actions whose keyboard shortcut runs the same action on the open thread. */
export const THREAD_ACTION_SHORTCUTS: Readonly<Record<string, KeybindingCommand>> = {
  settle: "thread.settle",
  unsettle: "thread.settle",
  pin: "thread.pin",
  unpin: "thread.pin",
  "regenerate-title": "thread.regenerateTitle",
  "mark-unread": "thread.toggleRead",
};

/** apps/web's withShortcutDetails: each action's shortcut as its detail. */
function withShortcutDetails(
  items: ReadonlyArray<SidebarMenuItem>,
  state: Pick<ThreadMenuState, "shortcutLabel" | "canToggleUnread">,
): ReadonlyArray<SidebarMenuItem> {
  const shortcutLabel = state.shortcutLabel;
  if (shortcutLabel === undefined) return items;
  return items.map((item) => {
    if (item.id === "mark-unread" && state.canToggleUnread === false) return item;
    const command = THREAD_ACTION_SHORTCUTS[item.id];
    const label = command === undefined ? null : shortcutLabel(command);
    return label === null ? item : { ...item, detail: label };
  });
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
  resolve: M = mSource,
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
      label: resolve(msg("Edit group")),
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

export function currentSnoozePresets(now: Date, resolve: M = mSource): ReadonlyArray<SnoozePreset> {
  return resolveSnoozePresets(now, {}, resolve);
}

/** apps/web's `threadActionRequiresOperate`: navigation, read markers and copying stay open. */
const READ_ONLY_ACTIONS: ReadonlySet<string> = new Set([
  "new-thread-on-branch",
  "popout",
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
  return items.map((item) => {
    if (READ_ONLY_ACTIONS.has(item.id)) return item;
    // apps/web's lockForReadOnly: a submenu stays open while any of its actions does.
    if (item.children && (item.id === "organize" || item.id === "hand-off")) {
      const children = readOnly(item.children);
      return children.every((child) => child.disabled)
        ? { ...item, disabled: true, children }
        : { ...item, children };
    }
    return {
      ...item,
      disabled: true,
      ...(item.children ? { children: readOnly(item.children) } : {}),
    };
  });
}

/** The thread context menu, in the order and wording of the web app's menu. */
export function buildThreadMenuItems(
  state: ThreadMenuState,
  resolve: M = mSource,
): ReadonlyArray<SidebarMenuItem> {
  const items = withShortcutDetails(threadMenuItems(state, resolve), state);
  return state.canOperate === false ? readOnly(items) : items;
}

/** apps/web's copyChildren: the thread's ids first, then where its work lives. */
function copyChildren(branch: string | null, resolve: M): ReadonlyArray<SidebarMenuItem> {
  return [
    { id: "copy-thread-id", label: resolve(msg("Thread ID")), icon: "hash" },
    ...(branch
      ? [
          {
            id: "copy-branch",
            label: resolve(msg({ context: "copy the git branch name" })`Branch`),
            icon: "branch" as const,
            separatorBefore: true,
          },
        ]
      : []),
    {
      id: "copy-path",
      label: resolve(msg({ context: "copy the file path" })`Path`),
      icon: "move-folder",
      separatorBefore: !branch,
    },
  ];
}

function snoozeChildren(
  presets: ReadonlyArray<SnoozePreset>,
  resolve: M,
): ReadonlyArray<SidebarMenuItem> {
  return [
    ...presets.map((preset) => ({
      id: `snooze:${preset.id}`,
      label: preset.label,
      detail: preset.whenLabel,
    })),
    { id: "snooze:custom", label: resolve(msg("Custom…")), separatorBefore: presets.length > 0 },
  ];
}

/** apps/web's joinMenuGroups: the non-empty groups, a separator before each after the first. */
function joinMenuGroups(
  groups: ReadonlyArray<ReadonlyArray<SidebarMenuItem>>,
): ReadonlyArray<SidebarMenuItem> {
  return groups
    .filter((group) => group.length > 0)
    .flatMap((group, index) =>
      group.map((item, itemIndex) =>
        index > 0 && itemIndex === 0 ? { ...item, separatorBefore: true } : item,
      ),
    );
}

/** A submenu for two or more actions; one stays a plain item. */
function submenuOrSingle(
  item: SidebarMenuItem,
  children: ReadonlyArray<SidebarMenuItem>,
): ReadonlyArray<SidebarMenuItem> {
  return children.length <= 1 ? children : [{ ...item, children }];
}

export interface SidebarThreadMenuState extends Omit<
  ThreadMenuState,
  "autoSettleEnabled" | "supportsAutoSettleOptOut"
> {
  /** The delete asks first, so its label ends in an ellipsis. */
  readonly confirmsDelete: boolean;
  /** Labs pop-out windows are on and this app can open one. */
  readonly canPopout?: boolean;
  readonly isPoppedOut?: boolean;
}

/** apps/web's buildSidebarThreadMenuItems: the sidebar's trimmed menu, in four groups. */
export function buildSidebarThreadMenuItems(
  state: SidebarThreadMenuState,
  resolve: M = mSource,
): ReadonlyArray<SidebarMenuItem> {
  const status: ReadonlyArray<SidebarMenuItem> = [
    state.isPinned
      ? { id: "unpin", label: resolve(msg({ context: "verb, unpin the thread" })`Unpin`) }
      : { id: "pin", label: resolve(msg({ context: "verb, pin the thread" })`Pin`) },
    state.isSnoozed
      ? { id: "unsnooze", label: resolve(msg({ context: "verb, wake a snoozed thread" })`Wake`) }
      : {
          id: "snooze",
          label: resolve(msg({ context: "verb, snooze the thread" })`Snooze`),
          disabled: !state.canSnoozeNow,
          children: snoozeChildren(state.snoozePresets, resolve),
        },
    state.isSettled
      ? {
          id: "unsettle",
          label: resolve(msg({ context: "verb, un-settle the thread" })`Un-settle`),
        }
      : { id: "settle", label: resolve(msg({ context: "verb, settle the thread" })`Settle`) },
    ...(state.hasCompletedRun && !state.isRunning
      ? [{ id: "mark-unread", label: resolve(msg("Mark unread")) }]
      : []),
  ];
  const organize: ReadonlyArray<SidebarMenuItem> = [
    ...(state.grouped !== undefined
      ? [
          {
            id: "group",
            label: state.grouped ? resolve(msg("Move to group…")) : resolve(msg("Add to group…")),
          },
          ...(state.grouped ? [{ id: "ungroup", label: resolve(msg("Remove from group")) }] : []),
        ]
      : []),
    ...(state.canMoveWorkspace
      ? [
          {
            id: "move-workspace",
            label: resolve(msg("Move to project…")),
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.canTurnIntoProject
      ? [
          {
            id: "turn-into-project",
            label: resolve(msg("Turn into project")),
            disabled: state.isRunning,
          },
        ]
      : []),
  ];
  const handOff: ReadonlyArray<SidebarMenuItem> = [
    ...(state.canContinueElsewhere
      ? [
          {
            id: "continue-elsewhere",
            label: resolve(msg("Continue on another machine…")),
            // A move waits for nothing: the server refuses one while a turn runs.
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.canShareWithGuest
      ? [{ id: "share-guest", label: resolve(msg("Share with guest…")) }]
      : []),
  ];
  const grouped = joinMenuGroups([
    status,
    [
      { id: "rename", label: resolve(msg("Rename…")), disabled: !state.canRename },
      {
        id: "regenerate-title",
        label: state.isRegeneratingTitle
          ? resolve(msg("Regenerating…"))
          : resolve(msg("Regenerate title")),
        disabled: state.isRegeneratingTitle,
      },
      ...submenuOrSingle(
        {
          id: "organize",
          label: resolve(msg({ context: "submenu, organize the thread" })`Organize`),
        },
        organize,
      ),
    ],
    [
      ...(state.branch
        ? [{ id: "new-thread-on-branch", label: newThreadOnBranchLabel(state.branch, resolve) }]
        : []),
      ...(state.canPopout
        ? [
            {
              id: "popout",
              label: state.isPoppedOut
                ? resolve(msg("Return to main window"))
                : resolve(msg("Pop out into window")),
            },
          ]
        : []),
      ...submenuOrSingle(
        {
          id: "hand-off",
          label: resolve(msg({ context: "submenu, move or share the thread" })`Hand off`),
        },
        handOff,
      ),
      { id: "copy-thread", label: resolve(msg("Copy link")) },
      {
        id: "copy",
        label: resolve(msg({ context: "submenu of other things to copy" })`Copy other`),
        children: copyChildren(state.branch, resolve).map(({ icon: _icon, ...child }) => child),
      },
    ],
    [
      {
        id: "archive",
        label: resolve(msg({ context: "verb, archive the thread" })`Archive`),
        disabled: state.isRunning,
      },
      {
        id: "delete",
        label: state.confirmsDelete
          ? resolve(msg({ context: "verb, delete the thread" })`Delete…`)
          : resolve(msg({ context: "verb, delete the thread" })`Delete`),
        destructive: true,
      },
    ],
  ]);
  const items = withShortcutDetails(grouped, state);
  return state.canOperate === false ? readOnly(items) : items;
}

const newThreadOnBranchLabel = (branch: string, resolve: M) =>
  resolve(msg`New thread on ${{ branch }}`);

function threadMenuItems(state: ThreadMenuState, resolve: M): ReadonlyArray<SidebarMenuItem> {
  return [
    ...(state.branch
      ? [
          {
            id: "new-thread-on-branch",
            label: newThreadOnBranchLabel(state.branch, resolve),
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
          children: snoozeChildren(state.snoozePresets, resolve),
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
      id: "copy-thread",
      label: resolve(msg("Copy link")),
      icon: "message-square",
      separatorBefore: true,
    },
    {
      id: "copy",
      label: resolve(msg({ context: "submenu of other things to copy" })`Copy other`),
      icon: "copy",
      children: copyChildren(state.branch, resolve),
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
  resolve: M = mSource,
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
  resolve: M = mSource,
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
  resolve: M = mSource,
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
