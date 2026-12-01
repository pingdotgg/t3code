import type { ContextMenuItem } from "@t3tools/contracts";
import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";

export type ThreadActionMenuId =
  | "find"
  | "new-thread-on-branch"
  | "filter-by-project"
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
  | "rename"
  | "regenerate-title"
  | "mark-unread"
  | "share-guest"
  | "move-workspace"
  | "start-bot"
  | "remove-from-group"
  | "ungroup"
  | "continue-elsewhere"
  | "copy"
  | "copy-path"
  | "copy-branch"
  | "copy-thread"
  | "copy-thread-id"
  | "archive"
  | "delete";

export type DraftActionMenuId =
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
  },
  resolve: MessageResolver = m,
): ReadonlyArray<ContextMenuItem<DraftActionMenuId>> {
  return [
    {
      id: "copy",
      label: resolve(msg({ context: "submenu of things to copy" })`Copy`),
      icon: "copy",
      disabled: !options.hasPath && !options.hasBranch,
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
  /** False where no inline title editor is rendered, such as sidebar search results. */
  readonly canRename?: boolean;
  readonly branch: string | null;
  readonly projectFilter: {
    readonly label: string;
    readonly isActive: boolean;
  } | null;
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
  /** The thread's machine offers links, this client may move threads, and no move is under way. */
  readonly canContinueElsewhere?: boolean;
  readonly canMoveWorkspace?: boolean;
  /** A No project thread with its own folder, on a server that can promote it. */
  readonly canTurnIntoProject?: boolean;
  /** Absent for threads that cannot lead (subagents, side chats) or rows without grouping. */
  readonly grouping?:
    | {
        readonly isBot: boolean;
        readonly isGrouped: boolean;
        readonly hasWorkers: boolean;
      }
    | undefined;
}

/** Local navigation, read markers, and copying remain available to read-only clients. */
export function threadActionRequiresOperate(action: ThreadActionMenuId): boolean {
  return ![
    "find",
    "new-thread-on-branch",
    "project-settings",
    "mark-unread",
    "share-guest",
    "copy",
    "copy-path",
    "copy-branch",
    "copy-thread",
    "copy-thread-id",
  ].includes(action);
}

/**
 * The server marks unread against the latest run's completion, and a stopped run never reads as
 * unread, so only a run that finished on its own can be marked unread.
 */
export function canMarkLatestRunUnread(
  run: { readonly status: string; readonly completedAt?: string | null } | null | undefined,
): boolean {
  return run?.completedAt != null && run.status !== "interrupted" && run.status !== "cancelled";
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

/** A Bot lives at the top of the sidebar outside any project, so it keeps only what applies to it. */
function buildBotActionMenuItems(
  state: ThreadActionMenuState,
  resolve: MessageResolver,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  return [
    {
      id: "rename",
      label: resolve(msg("Rename Bot")),
      icon: "pencil",
      disabled: state.canRename === false,
    },
    ...(state.supports.pinning
      ? [
          state.isPinned
            ? { id: "unpin" as const, label: resolve(msg("Unpin Bot")), icon: "pin-off" }
            : { id: "pin" as const, label: resolve(msg("Pin Bot")), icon: "pin" },
        ]
      : []),
    ...(state.hasCompletedRun && !state.isRunning
      ? [{ id: "mark-unread" as const, label: resolve(msg("Mark unread")), icon: "mail-open" }]
      : []),
    ...(state.canContinueElsewhere
      ? [
          {
            id: "continue-elsewhere" as const,
            label: resolve(msg("Continue on another machine…")),
            icon: "monitor-up",
            disabled: state.isRunning,
          },
        ]
      : []),
    ...(state.grouping?.hasWorkers
      ? [{ id: "ungroup" as const, label: resolve(msg("Release workers")), icon: "layers" }]
      : []),
    {
      id: "copy",
      label: resolve(msg({ context: "submenu of things to copy" })`Copy`),
      icon: "copy",
      separatorBefore: true,
      children: [
        {
          id: "copy-thread",
          label: resolve(msg({ context: "copy the thread contents" })`Thread`),
          icon: "message-square",
        },
        { id: "copy-thread-id", label: resolve(msg("Thread ID")), icon: "hash" },
      ],
    },
    {
      id: "archive",
      label: resolve(msg("Archive Bot")),
      icon: "archive",
      disabled: state.isRunning,
      separatorBefore: true,
    },
    {
      id: "delete",
      label: resolve(msg({ context: "verb, delete the thread" })`Delete`),
      destructive: true,
      icon: "trash",
    },
  ];
}

export function buildThreadActionMenuItems(
  state: ThreadActionMenuState,
  resolve: MessageResolver = m,
): ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> {
  const items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = state.grouping?.isBot
    ? buildBotActionMenuItems(state, resolve)
    : [
        ...(state.canFind
          ? [{ id: "find" as const, label: resolve(msg("Find in thread")), icon: "text-search" }]
          : []),
        ...(state.branch
          ? [
              {
                id: "new-thread-on-branch" as const,
                label: resolve(msg`New thread on ${{ branch: state.branch }}`),
                icon: "message-square-plus",
              },
            ]
          : []),
        ...(state.supports.pinning
          ? [
              state.isPinned
                ? { id: "unpin" as const, label: resolve(msg("Unpin thread")), icon: "pin-off" }
                : { id: "pin" as const, label: resolve(msg("Pin thread")), icon: "pin" },
            ]
          : []),
        ...(state.supports.settlement
          ? [
              state.isSettled
                ? {
                    id: "unsettle" as const,
                    label: resolve(msg("Un-settle thread")),
                    icon: "circle-check",
                  }
                : {
                    id: "settle" as const,
                    label: resolve(msg("Settle thread")),
                    icon: "circle-check",
                  },
            ]
          : []),
        ...(state.supports.snooze
          ? [
              state.isSnoozed
                ? { id: "unsnooze" as const, label: resolve(msg("Wake thread")), icon: "clock" }
                : {
                    id: "snooze" as const,
                    label: resolve(msg({ context: "verb, snooze the thread" })`Snooze`),
                    icon: "clock",
                    disabled: !state.canSnoozeNow,
                    children: [
                      ...state.snoozePresets.map((preset) => ({
                        id: `snooze:${preset.id}` as const,
                        label: preset.label,
                        detail: preset.whenLabel,
                      })),
                      {
                        id: "snooze:custom" as const,
                        label: resolve(msg("Custom…")),
                        separatorBefore: state.snoozePresets.length > 0,
                      },
                    ],
                  },
            ]
          : []),
        {
          id: "rename",
          label: resolve(msg("Rename thread")),
          icon: "pencil",
          disabled: state.canRename === false,
          separatorBefore: true,
        },
        ...(state.supports.titleRegeneration
          ? [
              {
                id: "regenerate-title" as const,
                label: state.isRegeneratingTitle
                  ? resolve(msg("Regenerating…"))
                  : resolve(msg("Regenerate title")),
                icon: "refresh-cw",
                disabled: state.isRegeneratingTitle,
              },
            ]
          : []),
        ...(state.hasCompletedRun && !state.isRunning
          ? [{ id: "mark-unread" as const, label: resolve(msg("Mark unread")), icon: "mail-open" }]
          : []),
        ...(state.canShareWithGuest
          ? [
              {
                id: "share-guest" as const,
                label: resolve(msg("Share with guest")),
                icon: "user-plus",
              },
            ]
          : []),
        ...(state.canMoveWorkspace
          ? [
              {
                id: "move-workspace" as const,
                label: resolve(msg("Move to project…")),
                icon: "folder",
                disabled: state.isRunning,
              },
            ]
          : []),
        ...(state.canContinueElsewhere
          ? [
              {
                id: "continue-elsewhere" as const,
                label: resolve(msg("Continue on another machine…")),
                icon: "monitor-up",
                // A move waits for nothing: the server refuses one while a turn runs.
                disabled: state.isRunning,
              },
            ]
          : []),
        ...(state.grouping === undefined
          ? []
          : [
              // A worker already belongs to a group, and a Bot is one.
              ...(state.grouping.isBot || state.grouping.isGrouped
                ? []
                : [
                    {
                      id: "start-bot" as const,
                      label: resolve(msg("Start a Bot from this thread")),
                      icon: "bot",
                    },
                  ]),
              ...(state.grouping.isGrouped
                ? [
                    {
                      id: "remove-from-group" as const,
                      label: resolve(msg("Remove from group")),
                      icon: "layers",
                    },
                  ]
                : []),
              ...(state.grouping.hasWorkers
                ? [{ id: "ungroup" as const, label: resolve(msg("Ungroup")), icon: "layers" }]
                : []),
            ]),
        ...(state.projectFilter
          ? [
              {
                id: "filter-by-project" as const,
                label: state.projectFilter.isActive
                  ? resolve(msg("Show all projects"))
                  : resolve(msg`Filter by ${{ project: state.projectFilter.label }}`),
                icon: "folder-tree",
              },
            ]
          : []),
        ...(state.canTurnIntoProject
          ? [
              {
                id: "turn-into-project" as const,
                label: resolve(msg("Turn into project")),
                icon: "folder-plus",
                disabled: state.isRunning,
              },
            ]
          : []),
        ...(state.supports.autoSettleOptOut
          ? [
              {
                id: "auto-settle" as const,
                label: resolve(msg("Auto-settle behavior")),
                icon: "timer",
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
        {
          id: "copy",
          label: resolve(msg({ context: "submenu of things to copy" })`Copy`),
          icon: "copy",
          separatorBefore: true,
          children: [
            {
              id: "copy-path",
              label: resolve(msg({ context: "copy the file path" })`Path`),
              icon: "folder",
            },
            ...(state.branch
              ? [
                  {
                    id: "copy-branch" as const,
                    label: resolve(msg({ context: "copy the git branch name" })`Branch`),
                    icon: "git-branch",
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
          destructive: true,
          icon: "trash",
        },
      ];
  return state.canOperate
    ? items
    : items.map((item) =>
        threadActionRequiresOperate(item.id) &&
        !(state.canTriage === true && isThreadTriageAction(item.id))
          ? {
              ...item,
              disabled: true,
              ...(item.children
                ? { children: item.children.map((child) => ({ ...child, disabled: true })) }
                : {}),
            }
          : item,
      );
}
