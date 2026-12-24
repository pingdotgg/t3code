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

import { useThreadActionMenu } from "../hooks/useThreadActionMenu";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import { THREAD_ACTION_SHORTCUTS, type ThreadActionMenuId } from "./threadActionMenu.logic";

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

type ThreadMenu = NonNullable<ReturnType<ReturnType<typeof useThreadActionMenu>["readMenu"]>>;

function createThreadMenuHold() {
  let held: { readonly key: string; readonly menu: ThreadMenu } | null = null;
  return {
    read(key: string | null, readMenu: () => ThreadMenu | null): ThreadMenu | null {
      if (held !== null && held.key === key) return held.menu;
      const menu = readMenu();
      held = key !== null && menu?.isLoaded ? { key, menu } : null;
      return menu;
    },
  };
}

/** The open thread's menu actions (settle, pin, snooze, archive...) as palette rows. */
export function useCommandPaletteThreadActions(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly projectCwd: string | null;
  readonly query: string;
}): Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> {
  const { threadRef, projectCwd, query } = input;
  const { readMenu } = useThreadActionMenu({ threadRef, projectCwd, canShareWithGuest: false });
  const [menuHold] = useState(createThreadMenuHold);
  // The list highlights by position, so a run that starts or ends while the user is choosing would
  // put another action under the highlight. A new query clears the highlight, so it reads again.
  const menu = menuHold.read(threadRef && `${scopedThreadKey(threadRef)}:${query}`, readMenu);
  if (!menu) return [];

  const toPaletteItem = (
    item: ContextMenuItem<ThreadActionMenuId>,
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
      run: () => menu.run(item.id),
    };
  };

  return menu.items.flatMap((item) => toPaletteItem(item) ?? []);
}
