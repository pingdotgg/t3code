import type { ContextMenuItem, ScopedThreadRef } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT } from "gt-react";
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
  MailOpenIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  PinIcon,
  PinOffIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  TimerIcon,
  Trash2Icon,
} from "lucide-react";

import { toastManager } from "./ui/toast";
import { useThreadActionMenu } from "../hooks/useThreadActionMenu";
import { serverEnvironment } from "../state/server";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import { THREAD_ACTION_SHORTCUTS, type ThreadActionMenuId } from "./threadActionMenu.logic";

const ICONS: Record<string, LucideIcon> = {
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
  pin: PinIcon,
  "pin-off": PinOffIcon,
  "refresh-cw": RefreshCwIcon,
  timer: TimerIcon,
  trash: Trash2Icon,
};

// The palette has its own rows for these, and no inline title editor for rename.
const SKIPPED: ReadonlySet<ThreadActionMenuId> = new Set([
  "rename",
  "project-settings",
  "copy-thread",
]);

/** The open thread's menu actions (settle, pin, snooze, archive...) as palette rows. */
export function useCommandPaletteThreadActions(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly projectCwd: string | null;
}): Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> {
  const { readMenu } = useThreadActionMenu({ ...input, canShareWithGuest: false });
  const menu = readMenu();
  if (!menu) return [];

  const toPaletteItem = (
    item: ContextMenuItem<ThreadActionMenuId>,
  ): CommandPaletteActionItem | CommandPaletteSubmenuItem | null => {
    if (SKIPPED.has(item.id)) return null;
    const Icon = item.icon ? ICONS[item.icon] : undefined;
    const shared = {
      value: `thread-action:${item.id}`,
      searchTerms: [],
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

export function useRestartAgentSessionPaletteAction(input: {
  readonly activeThread: EnvironmentThreadShell | null;
  readonly projectWorkspaceRoot: string | null;
}): CommandPaletteActionItem | null {
  const { activeThread, projectWorkspaceRoot } = input;
  const gt = useGT();
  const stopThreadSession = useAtomCommand(threadEnvironment.stopSession, { reportFailure: false });
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  if (!activeThread) return null;
  const thread = activeThread;
  return {
    kind: "action",
    value: "action:restart-agent-session",
    searchTerms: ["restart", "reset", "reload", "agent", "session", "skills", "plugins", "mcp"],
    title: gt("Restart agent session"),
    icon: <RotateCcwIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      const { environmentId } = thread;
      if (thread.runtime !== null) {
        const stopped = await stopThreadSession({ environmentId, input: { threadId: thread.id } });
        if (stopped._tag === "Failure") throw squashAtomCommandFailure(stopped);
      }
      toastManager.add({
        type: "success",
        title: gt("Agent session will restart"),
        description: gt("Your next message restarts the agent. This conversation is kept."),
      });
      if (!projectWorkspaceRoot) return;
      const refreshed = await refreshProviders({
        environmentId,
        input: {
          instanceId: thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId,
          cwd: thread.worktreePath ?? projectWorkspaceRoot,
          fresh: true,
        },
      });
      if (refreshed._tag === "Failure") throw squashAtomCommandFailure(refreshed);
    },
  };
}
