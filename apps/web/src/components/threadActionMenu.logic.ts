import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import type { KeybindingCommand } from "@t3tools/contracts/keybindings";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import { mSource, msg } from "gt-react";

import type { ContextMenuIcon } from "../contextMenuFallback";
import type { MessageResolver } from "../i18n/messages";
import type { SplitContextAction } from "./split/openInSplit";

export type ThreadActionMenuId =
  | "find"
  | "popout"
  | SplitContextAction
  | "new-thread-on-branch"
  | "turn-into-project"
  | "project-settings"
  | "pin"
  | "unpin"
  | "settle"
  | "unsettle"
  | "auto-settle"
  | "auto-settle:enabled"
  | "auto-settle:disabled"
  | "snooze"
  | `snooze:${string}`
  | "unsnooze"
  | GroupMenuId
  | "rename"
  | "regenerate-title"
  | "mark-unread"
  | "organize"
  | "share"
  | "share-guest"
  | "share-team-relay"
  | "move-workspace"
  | "continue-elsewhere"
  | "copy"
  | "copy-path"
  | "copy-branch"
  | "copy-thread"
  | "copy-thread-id"
  | "archive"
  | "delete";

/** `group` opens the dialog. `group:<id>` joins that group. `groups` is the submenu itself. */
export type GroupMenuId = "groups" | "group" | `group:${string}` | "ungroup";

export type DraftActionMenuId =
  | SplitContextAction
  | "copy"
  | "copy-path"
  | "copy-branch"
  | "project-settings"
  | "discard";

export function buildDraftActionMenuItems(
  options: {
    readonly hasPath: boolean;
    readonly hasBranch: boolean;
    readonly hasProject: boolean;
    readonly splitMenuItems?: ReadonlyArray<ContextMenuItem<SplitContextAction>>;
  },
  resolve: MessageResolver = mSource,
): ReadonlyArray<ContextMenuItem<DraftActionMenuId>> {
  const splitItems = options.splitMenuItems ?? [];
  return [
    ...splitItems,
    {
      id: "copy",
      label: resolve(msg({ context: "submenu of things to copy" })`Copy`),
      icon: "copy",
      disabled: !options.hasPath && !options.hasBranch,
      ...(splitItems.length > 0 ? { separatorBefore: true } : {}),
      children: [
        ...(options.hasPath
          ? [
              {
                id: "copy-path" as const,
                label: resolve(msg({ context: "copy the file path" })`Path`),
                icon: "folder",
              },
            ]
          : []),
        ...(options.hasBranch
          ? [
              {
                id: "copy-branch" as const,
                label: resolve(msg({ context: "copy the git branch name" })`Branch`),
                icon: "git-branch",
              },
            ]
          : []),
      ],
    },
    ...(options.hasProject
      ? [
          {
            id: "project-settings" as const,
            label: resolve(msg("Project settings")),
            icon: "settings",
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

export interface ThreadActionMenuState {
  readonly canOperate: boolean;
  /** Settle, snooze and their undo stay available until the host denies the operate scope. */
  readonly canTriage?: boolean;
  readonly canFind?: boolean;
  /** Labs pop-out windows are on, or the thread has a window to return from. */
  readonly canPopout?: boolean;
  readonly isPoppedOut?: boolean;
  /** Uniform split view actions for this thread (beside, below, replace, focus/close pane). */
  readonly splitMenuItems?: ReadonlyArray<ContextMenuItem<SplitContextAction>>;
  /** False where no inline title editor is rendered, such as sidebar search results. */
  readonly canRename?: boolean;
  readonly grouped?: boolean;
  /** The groups this thread can join. */
  readonly groups?: ReadonlyArray<ThreadGroup>;
  readonly branch: string | null;
  readonly isPinned: boolean;
  readonly isSettled: boolean;
  readonly autoSettleEnabled: boolean;
  readonly isSnoozed: boolean;
  readonly canSnoozeNow: boolean;
  readonly isRegeneratingTitle: boolean;
  /** Archive rejects attached providers, so disable it while running. */
  readonly isRunning: boolean;
  /** The server marks unread against the latest run's completion, so in-flight runs cannot be. */
  readonly hasCompletedRun: boolean;
  readonly supports: {
    readonly settlement: boolean;
    readonly autoSettleOptOut: boolean;
    readonly snooze: boolean;
    readonly pinning: boolean;
    readonly titleRegeneration: boolean;
  };
  readonly snoozePresets: ReadonlyArray<SnoozePreset>;
  /** Guest links need their own grant, so the caller checks it instead of `canOperate`. */
  readonly canShareWithGuest?: boolean;
  /** Team Relay is on for the thread's server and this client may change its sharing. */
  readonly canShareOnTeamRelay?: boolean;
  /** The thread's machine offers links, this client may move threads, and no move is under way. */
  readonly canContinueElsewhere?: boolean;
  readonly canMoveWorkspace?: boolean;
  /** A No project thread with its own folder, on a server that can promote it. */
  readonly canTurnIntoProject?: boolean;
  /** Delete asks first only while the confirm setting is on, so only then does it read Delete…. */
  readonly confirmsDelete: boolean;
  /** Only for the open thread: these shortcuts act on it, whichever thread's menu shows them. */
  readonly shortcutLabel?: (command: KeybindingCommand) => string | null;
}

/**
 * Local navigation, read markers, and copying remain available to read-only clients. Organize and
 * Share are only submenus; their children decide.
 */
export function threadActionRequiresOperate(action: ThreadActionMenuId): boolean {
  return ![
    "find",
    "organize",
    "share",
    "popout",
    "open-in-split",
    "open-in-split-below",
    "replace-focused-pane",
    "focus-split-pane",
    "close-split-pane",
    "new-thread-on-branch",
    "project-settings",
    "mark-unread",
    "share-guest",
    "share-team-relay",
    "copy",
    "copy-path",
    "copy-branch",
    "copy-thread",
    "copy-thread-id",
  ].includes(action);
}

/**
 * A stopped run and a scheduled check that said nothing have no result of their own to mark
 * unread, so the menus leave the action out after one.
 */
export function canMarkLatestRunUnread(
  run: { readonly status: string; readonly completedAt?: string | null } | null | undefined,
  source?: { readonly latestRunQuiet?: boolean | undefined } | undefined,
): boolean {
  return (
    run?.completedAt != null &&
    run.status !== "interrupted" &&
    run.status !== "cancelled" &&
    source?.latestRunQuiet !== true
  );
}

export function isThreadTriageAction(action: string): boolean {
  return (
    action === "settle" ||
    action === "unsettle" ||
    action === "snooze" ||
    action === "unsnooze" ||
    action.startsWith("snooze:")
  );
}

/** Lists the groups to join. With none to join, the entry opens the dialog for a new group. */
export function buildGroupMenuItems(
  state: {
    readonly grouped: boolean;
    readonly groups: ReadonlyArray<ThreadGroup>;
    readonly disabled?: boolean;
  },
  resolve: MessageResolver = mSource,
): ReadonlyArray<ContextMenuItem<GroupMenuId>> {
  const { grouped, groups } = state;
  const lock = state.disabled ? { disabled: true } : {};
  return [
    groups.length === 0
      ? {
          id: "group",
          label: grouped ? resolve(msg("Move to group…")) : resolve(msg("Add to group…")),
          icon: "list-tree",
          ...lock,
        }
      : {
          id: "groups",
          label: grouped ? resolve(msg("Move to group")) : resolve(msg("Add to group")),
          icon: "list-tree",
          ...lock,
          children: [
            ...groups.map((group) => ({
              id: `group:${group.id}` as const,
              label: group.name,
              ...lock,
            })),
            { id: "group", label: resolve(msg("New group…")), separatorBefore: true, ...lock },
          ],
        },
    ...(grouped
      ? [
          {
            id: "ungroup" as const,
            label: resolve(msg("Remove from group")),
            icon: "ungroup",
            ...lock,
          },
        ]
      : []),
  ];
}

/** Thread actions whose keyboard shortcut runs the same action on the open thread. */
export const THREAD_ACTION_SHORTCUTS: Partial<Record<ThreadActionMenuId, KeybindingCommand>> = {
  find: "chat.find",
  popout: "thread.popout",
  settle: "thread.settle",
  unsettle: "thread.settle",
  pin: "thread.pin",
  unpin: "thread.pin",
  "regenerate-title": "thread.regenerateTitle",
  "mark-unread": "thread.toggleRead",
  "copy-thread": "thread.copyReference",
};

export const THREAD_ACTION_ICONS = {
  find: "text-search",
  pin: "pin",
  unpin: "pin-off",
  snooze: "clock",
  unsnooze: "clock",
  settle: "circle-check",
  unsettle: "circle-check",
  "mark-unread": "mail-open",
  rename: "pencil",
  "regenerate-title": "refresh-cw",
  "auto-settle": "timer",
  organize: "folder-tree",
  "move-workspace": "folder",
  "turn-into-project": "folder-plus",
  "new-thread-on-branch": "message-square-plus",
  share: "share-2",
  "share-team-relay": "messages-square",
  "share-guest": "user-plus",
  "continue-elsewhere": "monitor-up",
  "copy-thread": "link",
  copy: "copy",
  "copy-thread-id": "hash",
  "copy-branch": "git-branch",
  "copy-path": "folder",
  "project-settings": "settings",
  archive: "archive",
  delete: "trash",
} as const satisfies Partial<Record<ThreadActionMenuId, ContextMenuIcon>>;

function withShortcutDetails(
  items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
  shortcutLabel: ThreadActionMenuState["shortcutLabel"],
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  if (!shortcutLabel) return items;
  return items.map((item) => {
    const command = THREAD_ACTION_SHORTCUTS[item.id];
    const label = command ? shortcutLabel(command) : null;
    return label ? { ...item, detail: label } : item;
  });
}

function snoozeChildren(
  presets: ReadonlyArray<SnoozePreset>,
  resolve: MessageResolver,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  return [
    ...presets.map((preset) => ({
      id: `snooze:${preset.id}` as const,
      label: preset.label,
      detail: preset.whenLabel,
    })),
    {
      id: "snooze:custom" as const,
      label: resolve(msg("Custom…")),
      separatorBefore: presets.length > 0,
    },
  ];
}

/** Thread identifiers first, then workspace details. */
function copyChildren(
  branch: string | null,
  resolve: MessageResolver,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  return [
    {
      id: "copy-thread-id",
      label: resolve(msg("Thread ID")),
      icon: THREAD_ACTION_ICONS["copy-thread-id"],
    },
    ...(branch
      ? [
          {
            id: "copy-branch" as const,
            label: resolve(msg({ context: "copy the git branch name" })`Branch`),
            icon: THREAD_ACTION_ICONS["copy-branch"],
            separatorBefore: true,
          },
        ]
      : []),
    {
      id: "copy-path",
      label: resolve(msg({ context: "copy the file path" })`Path`),
      icon: THREAD_ACTION_ICONS["copy-path"],
      separatorBefore: !branch,
    },
  ];
}

/** Joins groups of items with a separator before each group after the first non-empty one. */
export function joinMenuGroups<T extends string>(
  groups: ReadonlyArray<ReadonlyArray<ContextMenuItem<T>>>,
): ReadonlyArray<ContextMenuItem<T>> {
  return groups
    .filter((group) => group.length > 0)
    .flatMap((group, index) =>
      group.map((item, itemIndex) =>
        index > 0 && itemIndex === 0 ? { ...item, separatorBefore: true } : item,
      ),
    );
}

/** A submenu, or its only entry shown directly so a single choice needs no extra step. */
function submenuOrSingle(
  item: ContextMenuItem<ThreadActionMenuId>,
  children: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  if (children.length <= 1) return children;
  return [{ ...item, children }];
}

/** Without the operate scope, disable what needs it. A submenu is disabled when all its entries are. */
function lockForReadOnly(
  items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
  canTriage: boolean,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  return items.map((item) => {
    const locked =
      threadActionRequiresOperate(item.id) && !(canTriage && isThreadTriageAction(item.id));
    if (locked) {
      return {
        ...item,
        disabled: true,
        ...(item.children
          ? { children: item.children.map((child) => ({ ...child, disabled: true })) }
          : {}),
      };
    }
    if (!item.children) return item;
    const children = lockForReadOnly(item.children, canTriage);
    return children.every((child) => child.disabled)
      ? { ...item, disabled: true, children }
      : { ...item, children };
  });
}

/**
 * Every thread menu: the header's, a sidebar row's, and the command palette's rows. A surface
 * leaves an action out only by what it passes in, so labels, icons and order cannot drift apart.
 * Organize and Share are submenus to keep the menu short enough to scan.
 */
export function buildThreadActionMenuItems(
  state: ThreadActionMenuState,
  resolve: MessageResolver = mSource,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  const icons = THREAD_ACTION_ICONS;
  const view: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    // The way back leads a popped-out thread's menu.
    ...(state.canPopout && state.isPoppedOut
      ? [
          {
            id: "popout" as const,
            label: resolve(msg("Return to main window")),
            icon: "square-arrow-down-left" satisfies ContextMenuIcon,
          },
        ]
      : []),
    ...(state.canFind
      ? [{ id: "find" as const, label: resolve(msg("Find in thread")), icon: icons.find }]
      : []),
    ...(state.splitMenuItems ?? []),
    ...(state.canPopout && !state.isPoppedOut
      ? [
          {
            id: "popout" as const,
            label: resolve(msg("Pop out into window")),
            icon: "square-arrow-out-up-right" satisfies ContextMenuIcon,
          },
        ]
      : []),
  ];
  const status: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    ...(state.supports.pinning
      ? [
          state.isPinned
            ? {
                id: "unpin" as const,
                label: resolve(msg({ context: "verb, unpin the thread" })`Unpin`),
                icon: icons.unpin,
              }
            : {
                id: "pin" as const,
                label: resolve(msg({ context: "verb, pin the thread" })`Pin`),
                icon: icons.pin,
              },
        ]
      : []),
    ...(state.supports.snooze
      ? [
          state.isSnoozed
            ? {
                id: "unsnooze" as const,
                label: resolve(msg({ context: "verb, wake a snoozed thread" })`Wake`),
                icon: icons.unsnooze,
              }
            : {
                id: "snooze" as const,
                label: resolve(msg({ context: "verb, snooze the thread" })`Snooze`),
                icon: icons.snooze,
                disabled: !state.canSnoozeNow,
                children: snoozeChildren(state.snoozePresets, resolve),
              },
        ]
      : []),
    ...(state.supports.settlement
      ? [
          state.isSettled
            ? {
                id: "unsettle" as const,
                label: resolve(msg({ context: "verb, un-settle the thread" })`Un-settle`),
                icon: icons.unsettle,
              }
            : {
                id: "settle" as const,
                label: resolve(msg({ context: "verb, settle the thread" })`Settle`),
                icon: icons.settle,
              },
        ]
      : []),
    ...(state.hasCompletedRun && !state.isRunning
      ? [
          {
            id: "mark-unread" as const,
            label: resolve(msg("Mark unread")),
            icon: icons["mark-unread"],
          },
        ]
      : []),
  ];
  const organize: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    ...(state.grouped !== undefined
      ? buildGroupMenuItems({ grouped: state.grouped, groups: state.groups ?? [] }, resolve)
      : []),
    ...(state.canMoveWorkspace
      ? [
          {
            id: "move-workspace" as const,
            label: resolve(msg("Move to project…")),
            icon: icons["move-workspace"],
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.canTurnIntoProject
      ? [
          {
            id: "turn-into-project" as const,
            label: resolve(msg("Turn into project")),
            icon: icons["turn-into-project"],
            disabled: state.isRunning,
          },
        ]
      : []),
  ];
  const edit: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    {
      id: "rename",
      label: resolve(msg({ context: "verb, rename the thread" })`Rename`),
      icon: icons.rename,
      disabled: state.canRename === false,
    },
    ...(state.supports.titleRegeneration
      ? [
          {
            id: "regenerate-title" as const,
            label: state.isRegeneratingTitle
              ? resolve(msg("Regenerating…"))
              : resolve(msg("Regenerate title")),
            icon: icons["regenerate-title"],
            disabled: state.isRegeneratingTitle,
          },
        ]
      : []),
    ...submenuOrSingle(
      {
        id: "organize",
        label: resolve(msg({ context: "submenu, organize the thread" })`Organize`),
        icon: icons.organize,
      },
      organize,
    ),
    ...(state.supports.autoSettleOptOut
      ? [
          {
            id: "auto-settle" as const,
            label: resolve(msg("Auto-settle behavior")),
            icon: icons["auto-settle"],
            children: [
              {
                id: "auto-settle:enabled" as const,
                label: resolve(msg("Follow settings")),
                checked: state.autoSettleEnabled,
              },
              {
                id: "auto-settle:disabled" as const,
                label: resolve(msg({ context: "auto-settle never" })`Never`),
                checked: !state.autoSettleEnabled,
              },
            ],
          },
        ]
      : []),
  ];
  const handOff: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    ...(state.canShareOnTeamRelay
      ? [
          {
            id: "share-team-relay" as const,
            label: resolve(msg("Share in Ping…")),
            icon: icons["share-team-relay"],
          },
        ]
      : []),
    ...(state.canShareWithGuest
      ? [
          {
            id: "share-guest" as const,
            label: resolve(msg("Share with guest…")),
            icon: icons["share-guest"],
          },
        ]
      : []),
    ...(state.canContinueElsewhere
      ? [
          {
            id: "continue-elsewhere" as const,
            label: resolve(msg("Continue on another machine…")),
            icon: icons["continue-elsewhere"],
            // A move waits for nothing: the server refuses one while a turn runs.
            disabled: state.isRunning,
          },
        ]
      : []),
  ];
  const pass: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    ...submenuOrSingle(
      {
        id: "share",
        label: resolve(
          msg({ context: "submenu, share the thread or move it to another machine" })`Share`,
        ),
        icon: icons.share,
      },
      handOff,
    ),
    {
      id: "copy-thread",
      label: resolve(msg("Copy link")),
      icon: icons["copy-thread"],
    },
    {
      id: "copy",
      label: resolve(msg({ context: "submenu of other things to copy" })`Copy other`),
      icon: icons.copy,
      children: copyChildren(state.branch, resolve),
    },
    ...(state.branch
      ? [
          {
            id: "new-thread-on-branch" as const,
            label: resolve(msg`New thread on ${{ branch: state.branch }}`),
            icon: icons["new-thread-on-branch"],
          },
        ]
      : []),
    {
      id: "project-settings",
      label: resolve(msg("Project settings")),
      icon: icons["project-settings"],
    },
  ];
  const remove: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    {
      id: "archive",
      label: resolve(msg({ context: "verb, archive the thread" })`Archive`),
      icon: icons.archive,
      disabled: state.isRunning,
    },
    {
      id: "delete",
      label: state.confirmsDelete
        ? resolve(msg({ context: "verb, delete the thread" })`Delete…`)
        : resolve(msg({ context: "verb, delete the thread" })`Delete`),
      icon: icons.delete,
      destructive: true,
    },
  ];
  const items = withShortcutDetails(
    joinMenuGroups([view, status, edit, pass, remove]),
    state.shortcutLabel,
  );
  return state.canOperate ? items : lockForReadOnly(items, state.canTriage === true);
}
