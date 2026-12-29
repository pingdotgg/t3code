import type { MenuAction } from "@react-native-menu/menu";
import { useNavigation } from "@react-navigation/native";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  canSettleSnoozedThread,
  layoutThreadListRowMenuActions,
  resolveThreadListSnoozeMenuSelection,
  type ThreadListVariant,
} from "@t3tools/client-runtime/state/thread-list";
import { canMarkThreadUnread } from "@t3tools/client-runtime/state/thread-selection";
import type { SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { type M, msg, type Msg, useMessages } from "gt-react-native";
import { Platform } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { copyThreadReference } from "../../lib/copyThreadReference";
import { uuidv4 } from "../../lib/uuid";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { threadCanArchive } from "../home/threadArchive";
import { getThreadListNewBranchMenuTitle } from "./thread-list-row-appearance";
import { buildThreadTitleRegenerationMenuItems } from "./thread-title-regeneration-menu";
import { addThreadToNewGroup, joinThreadGroup, removeThreadFromGroup } from "./threadGroupActions";
import { canTurnThreadIntoProject, turnThreadIntoProject } from "./turnThreadIntoProject";

/** A menu action as a table holds it: its `title` is a `msg()` message until the menu opens. */
export type UnresolvedMenuAction = Omit<MenuAction, "title"> & { readonly title: string | Msg };

const CARD_MENU_ACTIONS: UnresolvedMenuAction[] = [
  { id: "settle", title: msg({ context: "verb, thread action" })`Settle`, image: "checkmark" },
  {
    id: "delete",
    title: msg({ context: "verb, thread action" })`Delete`,
    image: "trash",
    attributes: { destructive: true },
  },
];

const SLIM_MENU_ACTIONS: UnresolvedMenuAction[] = [
  {
    id: "unsettle",
    title: msg({ context: "verb, thread action" })`Un-settle`,
    image: "arrow.uturn.backward",
  },
  {
    id: "delete",
    title: msg({ context: "verb, thread action" })`Delete`,
    image: "trash",
    attributes: { destructive: true },
  },
];

const SNOOZED_MENU_ACTIONS: UnresolvedMenuAction[] = [
  { id: "unsnooze", title: msg("Wake thread"), image: "clock" },
  {
    id: "delete",
    title: msg({ context: "verb, thread action" })`Delete`,
    image: "trash",
    attributes: { destructive: true },
  },
];

const LEGACY_MENU_ACTIONS: UnresolvedMenuAction[] = [
  {
    id: "archive",
    title: msg({ context: "verb, thread action" })`Archive`,
    image: "archivebox",
  },
  {
    id: "delete",
    title: msg({ context: "verb, thread action" })`Delete`,
    image: "trash",
    attributes: { destructive: true },
  },
];

/** All that is offered until the host answers: these can queue. */
export const TRIAGE_MENU_ACTION_IDS = new Set([
  "select",
  "settle",
  "snooze",
  "unsettle",
  "unsnooze",
]);

/** What the thread's machine supports and this connection may do. */
export interface ThreadMenuSupport {
  readonly settlementSupported: boolean;
  readonly pinningSupported: boolean;
  readonly autoSettleOptOutSupported: boolean;
  readonly titleRegenerationSupported: boolean;
  readonly triageOnly: boolean;
  readonly canShareWithGuest: boolean;
  readonly canMoveThreads: boolean;
  /** The thread's machine has Thread groups on and this connection may change its threads. */
  readonly canGroupThreads?: boolean;
  /** The listed groups by name, for Add to group. */
  readonly threadGroups?: ReadonlyArray<ThreadGroup>;
}

export interface ThreadMenuHandlers {
  readonly onDeleteThread: (thread: EnvironmentThreadShell) => void;
  readonly onNewThreadOnBranch: (thread: EnvironmentThreadShell) => void;
  readonly onRenameThread: (thread: EnvironmentThreadShell) => void;
  readonly onRegenerateThreadTitle: (thread: EnvironmentThreadShell) => void;
  readonly onSettleThread: (thread: EnvironmentThreadShell) => Promise<boolean>;
  readonly onSnoozeThread: (thread: EnvironmentThreadShell, snoozedUntil: string) => void;
  readonly onUnsnoozeThread: (thread: EnvironmentThreadShell) => void;
  readonly onUnsettleThread: (thread: EnvironmentThreadShell) => void;
  readonly onArchiveThread: (thread: EnvironmentThreadShell) => void;
  readonly onPinThread: (thread: EnvironmentThreadShell) => void;
  readonly onUnpinThread: (thread: EnvironmentThreadShell) => void;
  readonly onSetThreadAutoSettle: (thread: EnvironmentThreadShell, enabled: boolean) => void;
}

export function threadSnoozeMenuItems(presets: ReadonlyArray<SnoozePreset>, m: M) {
  return [
    ...presets.map((preset) => ({
      id: `snooze:${preset.id}`,
      title: preset.label,
      subtitle: preset.whenLabel,
    })),
    {
      id: "snooze:custom",
      title: m(msg({ context: "custom snooze time" })`Custom…`),
      subtitle: "",
    },
  ];
}

/** The menu of one thread, on its list row and on its title. */
export function threadMenuActions(
  input: ThreadMenuSupport & {
    readonly thread: EnvironmentThreadShell;
    readonly variant: ThreadListVariant;
    readonly snoozed: boolean;
    /** The times Snooze offers, or null while the thread can't be snoozed. */
    readonly snoozePresets: ReadonlyArray<SnoozePreset> | null;
    readonly canMoveWorkspace: boolean;
    /** The list's own entries, which its rows handle. */
    readonly selectMenuItems?: readonly MenuAction[];
    readonly reorderMenuItems?: readonly MenuAction[];
  },
  m: M,
): MenuAction[] {
  const actions = threadMenuLayout(input, m);
  return input.triageOnly
    ? actions.filter((action) => TRIAGE_MENU_ACTION_IDS.has(action.id ?? ""))
    : actions;
}

function threadMenuLayout(input: Parameters<typeof threadMenuActions>[0], m: M): MenuAction[] {
  const { thread } = input;
  const pinMenuItems: MenuAction[] = input.pinningSupported
    ? [
        thread.pinnedAt != null
          ? {
              id: "unpin",
              title: m(msg({ context: "verb, thread action" })`Unpin`),
              image: "pin.slash",
            }
          : { id: "pin", title: m(msg({ context: "verb, thread action" })`Pin`), image: "pin" },
      ]
    : [];
  const autoSettleMenuItems: MenuAction[] = input.autoSettleOptOutSupported
    ? [
        {
          id: "auto-settle",
          title: m(msg("Auto-settle behavior")),
          image: "timer",
          subactions: [
            {
              id: "auto-settle:enabled",
              title: m(msg("Follow settings")),
              state: thread.autoSettleDisabledAt == null ? "on" : "off",
            },
            {
              id: "auto-settle:disabled",
              title: m(msg({ context: "never auto-settle this thread" })`Never`),
              state: thread.autoSettleDisabledAt == null ? "off" : "on",
            },
          ],
        } satisfies MenuAction,
      ]
    : [];
  const groupMenuItems = ((): MenuAction[] => {
    if (input.canGroupThreads !== true) return [];
    const joinable = (input.threadGroups ?? []).filter((group) => group.id !== thread.group?.id);
    const grouped = thread.group != null;
    // iOS menus hold three levels, so a grouped thread's moves and removal share one submenu.
    if (grouped && Platform.OS === "ios") {
      return [
        {
          id: "group-menu",
          title: m(msg({ context: "submenu, a thread's group actions" })`Group`),
          image: "list.bullet.indent",
          subactions: [
            ...joinable.map((group) => ({ id: `group:join:${group.id}`, title: group.name })),
            { id: "group:new", title: m(msg("New group…")), image: "plus" },
            { id: "group:remove", title: m(msg("Remove from group")), image: "minus" },
          ],
        },
      ];
    }
    const title = grouped
      ? m(msg({ context: "submenu, moves a thread into another thread group" })`Move to group`)
      : m(msg({ context: "submenu, adds a thread to a thread group" })`Add to group`);
    return [
      joinable.length === 0
        ? { id: "group:new", title: `${title}…`, image: "list.bullet.indent" }
        : {
            id: "group-menu",
            title,
            image: "list.bullet.indent",
            subactions: [
              ...joinable.map((group) => ({ id: `group:join:${group.id}`, title: group.name })),
              { id: "group:new", title: m(msg("New group…")), image: "plus" },
            ],
          },
      ...(grouped
        ? [{ id: "group:remove", title: m(msg("Remove from group")), image: "minus" }]
        : []),
    ];
  })();
  const secondaryMetaItems: MenuAction[] = [
    ...(canMarkThreadUnread(thread)
      ? [{ id: "mark-unread", title: m(msg("Mark unread")), image: "envelope.badge" }]
      : []),
    ...buildThreadTitleRegenerationMenuItems(
      {
        supported: input.titleRegenerationSupported,
        isRegenerating: thread.titleRegeneration != null,
      },
      m,
    ),
  ];
  const localized = (action: UnresolvedMenuAction): MenuAction => ({
    ...action,
    title: m(action.title),
  });
  const quickTail: MenuAction[] = [
    ...(input.selectMenuItems ?? []),
    {
      id: "rename",
      title: m(msg({ context: "verb, thread action" })`Rename`),
      image: "square.and.pencil",
    },
  ];
  // iOS MenuView encodes only three menu levels, so More > Organize > group
  // submenu would lose its children there.
  const groupsUnderMore = Platform.OS === "ios";
  const organizeBase: MenuAction[] = [
    ...(groupsUnderMore ? [] : groupMenuItems),
    ...(input.canMoveWorkspace
      ? [
          {
            id: "move-workspace",
            title: m(msg("Move to project…")),
            image: "folder",
            attributes: { disabled: !threadCanArchive(thread.runtime) },
          } satisfies MenuAction,
        ]
      : []),
    ...(canTurnThreadIntoProject(thread)
      ? [
          {
            id: "turn-into-project",
            title: m(msg("Turn into project")),
            image: "folder.badge.plus",
            attributes: { disabled: !threadCanArchive(thread.runtime) },
          } satisfies MenuAction,
        ]
      : []),
    ...(thread.branch
      ? [
          {
            id: "new-thread-on-branch",
            title: getThreadListNewBranchMenuTitle(thread.branch, m),
            image: "square.and.pencil",
          },
        ]
      : []),
  ];
  const handOffActions: MenuAction[] = [
    ...(input.canMoveThreads && threadCanStartHandoff(thread.handoff)
      ? [
          {
            id: "continue-elsewhere",
            title: m(msg("Continue on another machine")),
            image: "arrow.up.right",
            // The server refuses a move while a turn runs.
            attributes: { disabled: !threadCanArchive(thread.runtime) },
          } satisfies MenuAction,
        ]
      : []),
    ...(input.canShareWithGuest
      ? [{ id: "share-guest", title: m(msg("Share with guest")), image: "person.badge.plus" }]
      : []),
  ];
  const copyActions: MenuAction[] = [
    { id: "copy-thread", title: m(msg("Copy thread")), image: "text.bubble" },
    { id: "copy-thread-id", title: m(msg("Copy thread ID")), image: "doc.on.doc" },
  ];
  const archiveAction = localized(LEGACY_MENU_ACTIONS[0]!);
  const shared = {
    secondary: groupsUnderMore ? [...secondaryMetaItems, ...groupMenuItems] : secondaryMetaItems,
    handOff: handOffActions,
  };
  const trailingWithArchive = [...copyActions, ...autoSettleMenuItems, archiveAction];
  if (input.snoozed) {
    return layoutThreadListRowMenuActions(
      {
        ...shared,
        direct: [
          localized(SNOOZED_MENU_ACTIONS[0]!),
          ...(canSettleSnoozedThread({
            settledOverride: thread.settledOverride,
            settlementSupported: input.settlementSupported,
          })
            ? [localized(CARD_MENU_ACTIONS[0]!)]
            : []),
          ...quickTail,
        ],
        organize: organizeBase,
        trailing: trailingWithArchive,
        destructive: [localized(SNOOZED_MENU_ACTIONS[1]!)],
      },
      m,
    );
  }
  if (!input.settlementSupported) {
    return layoutThreadListRowMenuActions(
      {
        ...shared,
        direct: [archiveAction, ...pinMenuItems, ...quickTail],
        organize: [...organizeBase, ...(input.reorderMenuItems ?? [])],
        trailing: copyActions,
        destructive: [localized(LEGACY_MENU_ACTIONS[1]!)],
      },
      m,
    );
  }
  if (input.variant === "slim") {
    return layoutThreadListRowMenuActions(
      {
        ...shared,
        direct: [localized(SLIM_MENU_ACTIONS[0]!), ...pinMenuItems, ...quickTail],
        organize: [...organizeBase, ...(input.reorderMenuItems ?? [])],
        trailing: trailingWithArchive,
        destructive: [localized(SLIM_MENU_ACTIONS[1]!)],
      },
      m,
    );
  }
  return layoutThreadListRowMenuActions(
    {
      ...shared,
      direct: [
        localized(CARD_MENU_ACTIONS[0]!),
        ...(input.snoozePresets !== null
          ? [
              {
                id: "snooze",
                title: m(msg({ context: "verb, thread action" })`Snooze`),
                image: "clock",
                subactions: threadSnoozeMenuItems(input.snoozePresets, m),
              },
            ]
          : []),
        ...pinMenuItems,
        ...quickTail,
      ],
      organize: [...organizeBase, ...(input.reorderMenuItems ?? [])],
      trailing: trailingWithArchive,
      destructive: [localized(CARD_MENU_ACTIONS[1]!)],
    },
    m,
  );
}

/** The draft that New thread on branch opens. */
export function newThreadOnBranchParams(thread: EnvironmentThreadShell) {
  return {
    draft: {
      requestId: uuidv4(),
      environmentId: String(thread.environmentId),
      projectId: String(thread.projectId),
      branch: thread.branch,
      worktreePath: thread.worktreePath,
    },
  };
}

/** Runs a choice from `threadMenuActions`; `shownPresets` are the snooze times its menu showed. */
export function useThreadMenuHandler(handlers: ThreadMenuHandlers) {
  const m = useMessages();
  const navigation = useNavigation();
  const markThreadUnread = useAtomCommand(threadEnvironment.markUnread, { reportFailure: false });
  return (
    thread: EnvironmentThreadShell,
    id: string,
    shownPresets: ReadonlyArray<SnoozePreset>,
    presetSettings: ReadonlyArray<SnoozePresetSetting> | undefined,
  ) => {
    const ref = { environmentId: thread.environmentId, threadId: thread.id };
    switch (id) {
      case "new-thread-on-branch":
        return handlers.onNewThreadOnBranch(thread);
      case "settle":
        return void handlers.onSettleThread(thread);
      case "unsettle":
        return handlers.onUnsettleThread(thread);
      case "unsnooze":
        return handlers.onUnsnoozeThread(thread);
      case "pin":
        return handlers.onPinThread(thread);
      case "unpin":
        return handlers.onUnpinThread(thread);
      case "auto-settle:enabled":
        return handlers.onSetThreadAutoSettle(thread, true);
      case "auto-settle:disabled":
        return handlers.onSetThreadAutoSettle(thread, false);
      case "archive":
        return handlers.onArchiveThread(thread);
      case "delete":
        return handlers.onDeleteThread(thread);
      case "rename":
        return handlers.onRenameThread(thread);
      case "regenerate-title":
        return handlers.onRegenerateThreadTitle(thread);
      case "turn-into-project":
        return void turnThreadIntoProject(thread);
      case "group:new":
        return void addThreadToNewGroup(thread, m);
      case "group:remove":
        return void removeThreadFromGroup(thread, m);
      case "mark-unread":
        void markThreadUnread({
          environmentId: thread.environmentId,
          input: { threadId: thread.id },
        }).then((result) => {
          if (result._tag === "Success") return;
          const error = squashAtomCommandFailure(result);
          Dialog.alert(
            m(msg("Could not mark thread unread")),
            (error instanceof Error ? errorDisplayMessage(error, m) : null) ??
              m(msg("The thread could not be marked unread.")),
          );
        });
        return;
      case "copy-thread": {
        const target = threadChipCopyTarget(ref, thread.title, undefined, m);
        void copyThreadReference(target).then((didCopy) => {
          if (!didCopy) {
            Dialog.alert(target.failureTitle, m(msg("Try copying this thread again.")));
          }
        });
        return;
      }
      case "copy-thread-id":
        return void copyTextWithHaptic(thread.id, { target: "thread-id" });
      case "share-guest":
        return navigation.navigate("ThreadGuestShare", ref);
      case "move-workspace":
        return navigation.navigate("ThreadWorkspace", { ...ref, mode: "project" });
      case "continue-elsewhere":
        return navigation.navigate("ThreadHandoff", ref);
    }
    if (id.startsWith("group:join:")) {
      void joinThreadGroup(thread, id.slice("group:join:".length), m);
      return;
    }
    const snooze = resolveThreadListSnoozeMenuSelection({
      event: id,
      displayedPresets: shownPresets,
      now: new Date(),
      presets: presetSettings,
      resolve: m,
    });
    if (snooze._tag === "selected") {
      handlers.onSnoozeThread(thread, snooze.preset.snoozedUntil);
    } else if (snooze._tag === "expired") {
      Dialog.alert(
        m(msg("Could not snooze thread")),
        m(msg("That snooze time has passed. Choose another time.")),
      );
    }
  };
}
