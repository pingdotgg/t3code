import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import {
  ArchiveIcon,
  CheckIcon,
  CircleCheckIcon,
  ClockIcon,
  CopyIcon,
  FolderIcon,
  FolderPlusIcon,
  GitBranchIcon,
  HashIcon,
  type LucideIcon,
  ListTreeIcon,
  UngroupIcon,
  MailOpenIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  MonitorUpIcon,
  PinIcon,
  PinOffIcon,
  RefreshCwIcon,
  SquareArrowDownLeftIcon,
  SquareArrowOutUpRightIcon,
  TimerIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";
import { msg, useMessages } from "gt-react";

import { useThreadActionMenu } from "../hooks/useThreadActionMenu";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import { THREAD_ACTION_SHORTCUTS, type ThreadActionMenuId } from "./threadActionMenu.logic";
import { stackedThreadToast, toastManager } from "./ui/toast";

const ICONS: Record<string, LucideIcon> = {
  "list-tree": ListTreeIcon,
  ungroup: UngroupIcon,
  archive: ArchiveIcon,
  "circle-check": CircleCheckIcon,
  clock: ClockIcon,
  copy: CopyIcon,
  folder: FolderIcon,
  "folder-plus": FolderPlusIcon,
  "git-branch": GitBranchIcon,
  hash: HashIcon,
  "mail-open": MailOpenIcon,
  "message-square": MessageSquareIcon,
  "message-square-plus": MessageSquarePlusIcon,
  "monitor-up": MonitorUpIcon,
  pin: PinIcon,
  "pin-off": PinOffIcon,
  "refresh-cw": RefreshCwIcon,
  "square-arrow-down-left": SquareArrowDownLeftIcon,
  "square-arrow-out-up-right": SquareArrowOutUpRightIcon,
  timer: TimerIcon,
  trash: Trash2Icon,
};

// The palette has its own rows for these, and no inline title editor for rename.
const SKIPPED: ReadonlySet<ThreadActionMenuId> = new Set([
  "rename",
  "project-settings",
  "copy-thread",
]);

const SEARCH_TERMS: Partial<Record<ThreadActionMenuId, ReadonlyArray<string>>> = {
  popout: ["popout", "pop out", "detach", "window", "new window", "main window"],
};

type ThreadMenuItem = ContextMenuItem<ThreadActionMenuId>;

/** The action as the menu offers it now, disabled when a submenu above it is. */
function findThreadMenuItem(
  items: ReadonlyArray<ThreadMenuItem>,
  id: ThreadActionMenuId,
): ThreadMenuItem | null {
  for (const item of items) {
    if (item.id === id) return item;
    const child = item.children ? findThreadMenuItem(item.children, id) : null;
    if (child) return item.disabled ? { ...child, disabled: true } : child;
  }
  return null;
}

/**
 * The open thread's menu actions (settle, pin, snooze, archive...) as palette rows, kept as they
 * were when the palette opened on the thread. The list highlights by position, so a run starting
 * or ending would otherwise put another action under the highlight or the pointer.
 */
export function useCommandPaletteThreadActions(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly projectCwd: string | null;
}): Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> {
  const m = useMessages();
  const { readMenu } = useThreadActionMenu({ ...input, canShareWithGuest: false });
  const threadKey = input.threadRef && scopedThreadKey(input.threadRef);
  const loaded = (menu: ReturnType<typeof readMenu>) =>
    threadKey !== null && menu?.isLoaded ? { threadKey, items: menu.items } : null;
  const [opened, setOpened] = useState(() => loaded(readMenu()));
  let items = opened?.threadKey === threadKey ? opened.items : null;
  if (items === null) {
    // Only a palette opened before the thread's menu loaded, or kept open across threads.
    const menu = readMenu();
    const next = loaded(menu);
    if (next || opened) setOpened(next);
    items = menu?.items ?? null;
  }
  if (items === null) return [];

  const run = async (held: ThreadMenuItem) => {
    const menu = readMenu();
    const live = menu && findThreadMenuItem(menu.items, held.id);
    if (!menu || !live || live.disabled || live.label !== held.label) {
      toastManager.add(
        stackedThreadToast({ type: "error", title: m(msg("Thread action unavailable")) }),
      );
      return;
    }
    await menu.run(held.id);
  };

  const toPaletteItem = (
    item: ThreadMenuItem,
  ): CommandPaletteActionItem | CommandPaletteSubmenuItem | null => {
    if (SKIPPED.has(item.id)) return null;
    const Icon = item.icon ? ICONS[item.icon] : undefined;
    const shared = {
      value: `thread-action:${item.id}`,
      searchTerms: [...(SEARCH_TERMS[item.id] ?? [])],
      title: item.label,
      icon: Icon ? <Icon className={ITEM_ICON_CLASS} /> : null,
      ...(item.detail ? { description: item.detail } : {}),
      ...(item.disabled ? { disabled: true } : {}),
    };
    if (item.children) {
      // Palette search lists children directly, so they inherit the parent's disabled state.
      const children = item.children.flatMap(
        (child) => toPaletteItem(item.disabled ? { ...child, disabled: true } : child) ?? [],
      );
      if (children.length === 0) return null;
      return {
        ...shared,
        kind: "submenu",
        addonIcon: Icon ? <Icon className={ADDON_ICON_CLASS} /> : null,
        groups: [{ value: shared.value, label: item.label, items: children }],
      };
    }
    const shortcutCommand = THREAD_ACTION_SHORTCUTS[item.id];
    return {
      ...shared,
      kind: "action",
      ...(shortcutCommand ? { shortcutCommand } : {}),
      ...(item.checked !== undefined ? { checked: item.checked } : {}),
      ...(item.checked
        ? {
            titleTrailingContent: (
              <CheckIcon className="ms-auto size-4 shrink-0 text-muted-foreground/70" />
            ),
          }
        : {}),
      run: () => run(item),
    };
  };

  return items.flatMap((item) => toPaletteItem(item) ?? []);
}
