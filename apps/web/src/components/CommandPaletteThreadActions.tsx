import type { ContextMenuItem, ScopedThreadRef } from "@t3tools/contracts";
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
  Link2Icon,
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
  Volume2Icon,
  VolumeXIcon,
} from "lucide-react";

import { useGT } from "gt-react";
import {
  useCanSetVoiceThreadState,
  useSetVoiceThreadState,
  useVoiceThreadState,
} from "../state/voiceUpdates";
import { useLinearMirrorTargets } from "../state/linearAgent";
import { useThreadActionMenu } from "../hooks/useThreadActionMenu";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import { THREAD_ACTION_SHORTCUTS, type ThreadActionMenuId } from "./threadActionMenu.logic";

const ICONS: Record<string, LucideIcon> = {
  "link-2": Link2Icon,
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

/** The open thread's menu actions (settle, pin, snooze, archive...) as palette rows. */
export function useCommandPaletteThreadActions(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly projectCwd: string | null;
}): Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> {
  const linearMirrorTargets = useLinearMirrorTargets(input.threadRef);
  const { readMenu } = useThreadActionMenu({
    ...input,
    canShareWithGuest: false,
    linearMirrorTargets,
  });
  const gt = useGT();
  const voiceState = useVoiceThreadState(
    input.threadRef?.environmentId ?? null,
    input.threadRef?.threadId ?? null,
  );
  const canSetVoice = useCanSetVoiceThreadState(input.threadRef?.environmentId ?? null);
  const setVoiceState = useSetVoiceThreadState();
  const menu = readMenu();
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

  const threadRef = input.threadRef;
  const voiceItems: Array<CommandPaletteActionItem> =
    threadRef && voiceState !== null && canSetVoice
      ? [
          {
            kind: "action",
            value: "thread-action:voice-updates",
            searchTerms: ["voice", "speak", "talk", "audio", "sound", "updates"],
            title:
              voiceState === "on"
                ? gt`Turn voice updates off for this chat`
                : gt`Turn voice updates on for this chat`,
            icon:
              voiceState === "on" ? (
                <VolumeXIcon className={ITEM_ICON_CLASS} />
              ) : (
                <Volume2Icon className={ITEM_ICON_CLASS} />
              ),
            run: async () => {
              await setVoiceState(
                threadRef.environmentId,
                threadRef.threadId,
                voiceState === "on" ? "off" : "on",
              );
            },
          },
        ]
      : [];
  return [...menu.items.flatMap((item) => toPaletteItem(item) ?? []), ...voiceItems];
}
