import {
  resolveSnoozePresets,
  type SnoozePreset,
} from "@t3tools/client-runtime/state/thread-settled";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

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
  | "fork"
  | "timer"
  | "copy"
  | "hash"
  | "settings"
  | "archive"
  | "trash"
  | "plus"
  | "user-plus"
  | "folder-plus";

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
  /** A scratch-project thread with its own folder, on a server that can promote it. */
  readonly canTurnIntoProject?: boolean;
  /** Servers without the opt-out ignore a per-thread auto-settle choice. */
  readonly supportsAutoSettleOptOut?: boolean;
}

export function currentSnoozePresets(
  now: Date,
  resolve: MFunctionType = mFallback,
): ReadonlyArray<SnoozePreset> {
  return resolveSnoozePresets(now, {}, resolve);
}

/** The thread context menu, in the order and wording of the web app's menu. */
export function buildThreadMenuItems(
  state: ThreadMenuState,
  resolve: MFunctionType = mFallback,
): ReadonlyArray<SidebarMenuItem> {
  return [
    ...(state.branch
      ? [
          {
            id: "new-thread-on-branch",
            label: resolve(msg("New thread on {branch}", { branch: state.branch })),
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
          label: resolve(msg("Snooze", { $context: "verb, snooze the thread" })),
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
    ...(state.projectFilter
      ? [
          {
            id: "filter-by-project",
            label: state.projectFilter.isActive
              ? resolve(msg("Show all projects"))
              : resolve(msg("Filter by {project}", { project: state.projectFilter.label })),
            icon: "folder" as const,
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
                label: resolve(msg("Never", { $context: "auto-settle never" })),
                checked: !state.autoSettleEnabled,
              },
            ],
          },
        ]
      : []),
    {
      id: "copy",
      label: resolve(msg("Copy", { $context: "submenu of things to copy" })),
      icon: "copy",
      separatorBefore: true,
      children: [
        {
          id: "copy-path",
          label: resolve(msg("Path", { $context: "copy the file path" })),
          icon: "folder",
        },
        ...(state.branch
          ? [
              {
                id: "copy-branch",
                label: resolve(msg("Branch", { $context: "copy the git branch name" })),
                icon: "branch" as const,
              },
            ]
          : []),
        {
          id: "copy-thread",
          label: resolve(msg("Thread", { $context: "copy the thread contents" })),
          icon: "copy",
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
      label: resolve(msg("Delete", { $context: "verb, delete the thread" })),
      icon: "trash",
      destructive: true,
    },
  ];
}

export function buildBulkMenuItems(
  input: {
    readonly count: number;
    readonly canSnooze: boolean;
    readonly pinnedCount: number;
    /** Selected threads whose server can regenerate titles, and those not already regenerating. */
    readonly titleRegeneration: { readonly supported: number; readonly actionable: number };
    readonly snoozePresets: ReadonlyArray<SnoozePreset>;
  },
  resolve: MFunctionType = mFallback,
): ReadonlyArray<SidebarMenuItem> {
  const { count, titleRegeneration } = input;
  return [
    ...(input.pinnedCount > 0
      ? [
          {
            id: "unpin",
            label: resolve(msg("Unpin ({count})", { count: input.pinnedCount })),
            icon: "pin-off" as const,
          },
        ]
      : []),
    { id: "settle", label: resolve(msg("Settle ({count})", { count })), icon: "check" },
    {
      id: "snooze",
      label: resolve(msg("Snooze ({count})", { count })),
      icon: "clock",
      disabled: !input.canSnooze,
      children: [
        ...input.snoozePresets.map((preset) => ({
          id: `snooze:${preset.id}`,
          label: preset.label,
          detail: preset.whenLabel,
        })),
        {
          id: "snooze:custom",
          label: resolve(msg("Custom…")),
          separatorBefore: input.snoozePresets.length > 0,
        },
      ],
    },
    ...(titleRegeneration.supported === 0
      ? []
      : titleRegeneration.actionable === 0
        ? [
            {
              id: "regenerate-title",
              label: resolve(
                msg("Regenerating… ({count})", { count: titleRegeneration.supported }),
              ),
              icon: "refresh" as const,
              disabled: true,
            },
          ]
        : [
            {
              id: "regenerate-title",
              label: resolve(
                msg("Regenerate titles ({count})", { count: titleRegeneration.actionable }),
              ),
              icon: "refresh" as const,
            },
          ]),
    { id: "mark-unread", label: resolve(msg("Mark unread ({count})", { count })), icon: "mail" },
    {
      id: "delete",
      label: resolve(msg("Delete ({count})", { count })),
      icon: "trash",
      destructive: true,
      separatorBefore: true,
    },
  ];
}

export function buildProjectMenuItems(
  input: {
    readonly pinned: boolean;
  },
  resolve: MFunctionType = mFallback,
): ReadonlyArray<SidebarMenuItem> {
  return [
    { id: "new-thread", label: resolve(msg("New thread")), icon: "plus" },
    { id: "rename", label: resolve(msg("Rename project")), icon: "pencil" },
    { id: "copy-path", label: resolve(msg("Copy path")), icon: "copy" },
    input.pinned
      ? { id: "unpin", label: resolve(msg("Unpin project")), icon: "pin-off" }
      : { id: "pin", label: resolve(msg("Pin project")), icon: "pin" },
    { id: "project-settings", label: resolve(msg("Project settings")), icon: "settings" },
    {
      id: "archive",
      label: resolve(msg("Archive project")),
      icon: "archive",
      separatorBefore: true,
    },
    { id: "remove", label: resolve(msg("Remove project")), icon: "trash", destructive: true },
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
