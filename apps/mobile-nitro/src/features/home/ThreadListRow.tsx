import { toServerClock } from "@t3tools/client-runtime/clock";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { canShareWithGuest } from "@t3tools/client-runtime/state/guest-share";
import {
  formatWorkingDurationLabel,
  resolveThreadWorkingStartedAt,
  threadRuntimeCanArchive,
} from "@t3tools/client-runtime/state/models";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  layoutThreadListV2RowMenuActions,
  resolveThreadListV2ProviderDrivers,
  resolveThreadListV2RowStatus,
  resolveThreadListV2SnoozeGateExpiryMs,
  resolveThreadListV2SnoozeMenuSelection,
  resolveThreadListV2SnoozePresets,
  resolveThreadListV2Status,
  resolveThreadListV2SwipeActions,
  threadHasUnseenCompletion,
  threadListV2ListItemsAreEqual,
  type ThreadListMenuAction,
  type ThreadListMenuGroup,
  type ThreadListV2Status,
  type ThreadListV2ThreadListItem,
} from "@t3tools/client-runtime/state/thread-list";
import type { ThreadListProvider } from "@t3tools/client-runtime/state/thread-list-environments";
import {
  providerInstanceNameLabel,
  type ThreadRowProviderInstance,
} from "@t3tools/client-runtime/state/thread-provider-instance";
import type { EnvironmentThreadSearchMatch } from "@t3tools/client-runtime/state/thread-search";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import {
  isDefaultSidebarRowLayout,
  MOBILE_DEFAULT_STORED_LAYOUT,
  type SidebarRowLayout,
} from "@t3tools/client-runtime/thread-row-layout";
import { type EnvironmentId, type EnvironmentMachineKind } from "@t3tools/contracts";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { findSearchTokenRanges, splitSearchText } from "@t3tools/shared/paletteSearch";
import { msg, type Msg } from "gt-i18n";
import { memo } from "react";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { useSecondClock } from "../../lib/useSecondClock.ts";
import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { selectSplitDetail, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { beginNewChat, updateNewChat } from "../../state/newChat.ts";
import { threadHandoffEnvironment } from "../../state/peerLinks.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentServerConfigsAtom, useNowAfter } from "../../state/threadList.ts";
import { warmThread } from "../../state/threads.ts";
import { type MenuEntry, ContextMenu } from "../../ui/ContextMenu.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type SwipeActionSpec, SwipeActions } from "../../ui/SwipeActions.tsx";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { alert, copyText } from "../../ui/uikit.ts";
import { ProviderIcon, ProviderInstanceIcon } from "../modelPicker/ProviderIcon.tsx";
import {
  ThreadHostPressureIcon,
  useThreadHostPressureNote,
} from "../thread/ThreadHostPressureIcon.tsx";
import * as Actions from "./threadListActions.ts";
import { threadPrBadge } from "./threadPrBadge.ts";
import { ThreadRowLines } from "./ThreadRowLines.tsx";

// apps/mobile's ThreadListV2Row (features/threads/thread-list-v2-items.tsx) and its metrics: body
// text 16/23, label text 13/17, a 20 pt project icon, 20/10 row padding.
const TITLE_LINE_HEIGHT = 23;
const PROJECT_ICON_SIZE = 20;
const TITLE_INSET = PROJECT_ICON_SIZE + 8;

const CARD_CONTAINER_LAYOUT = {
  paddingLeft: 20,
  paddingRight: 20,
  paddingTop: 10,
  paddingBottom: 10,
} as const;
const SLIM_CONTAINER_LAYOUT = {
  minHeight: 44,
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 8,
  paddingLeft: 20,
  paddingRight: 20,
  paddingTop: 8,
  paddingBottom: 8,
};
// apps/mobile's sidebar pane (thread-list-v2-row-appearance): rows are rounded cards inset 8 pt
// from the column edges with 12 pt of their own padding, and no dividers.
const SIDEBAR_ROW_RADIUS = Platform.OS === "android" ? 20 : 12;
const SIDEBAR_ROW_LAYOUT = { marginLeft: 8, marginRight: 8 } as const;
const SIDEBAR_CARD_CONTAINER_LAYOUT = {
  ...CARD_CONTAINER_LAYOUT,
  paddingLeft: 12,
  paddingRight: 12,
};
const SIDEBAR_SLIM_CONTAINER_LAYOUT = {
  ...SLIM_CONTAINER_LAYOUT,
  paddingLeft: 12,
  paddingRight: 12,
};
const TOP_ROW_LAYOUT = { flexDirection: "row" as const, alignItems: "flex-start" as const, gap: 8 };
const PROJECT_ICON_WRAP_LAYOUT = { height: TITLE_LINE_HEIGHT, justifyContent: "center" as const };
const FLEX_ONE_LAYOUT = { flex: 1 } as const;
const STATUS_CLUSTER_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 6,
  minHeight: TITLE_LINE_HEIGHT,
};
const ROW_CENTER_LAYOUT = { flexDirection: "row" as const, alignItems: "center" as const };
const PROVIDER_CLUSTER_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  marginLeft: 8,
};
const MARGIN_LEFT_4_LAYOUT = { marginLeft: 4 } as const;
const COLLAPSED_LAYOUT = { width: 0, height: 0 } as const;
const ENV_ROW_LAYOUT = {
  flex: 1,
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 4,
};
const FLEX_SHRINK_ONE_LAYOUT = { flexShrink: 1 } as const;
const PR_PRESSABLE_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 4,
  marginTop: -10,
  marginBottom: -10,
  marginRight: -10,
  marginLeft: -2,
  padding: 10,
};
const SUB_ROW_INSET_LAYOUT = {
  marginTop: 4,
  flexDirection: "row" as const,
  alignItems: "center" as const,
  paddingLeft: TITLE_INSET,
};
const SUB_ROW_FLUSH_LAYOUT = {
  marginTop: 4,
  flexDirection: "row" as const,
  alignItems: "center" as const,
  paddingLeft: 0,
};
const SEARCH_INSET_LAYOUT = { marginTop: 4, paddingLeft: TITLE_INSET } as const;
const SEARCH_FLUSH_LAYOUT = { marginTop: 4, paddingLeft: 0 } as const;
const HISTORY_ICON_LAYOUT = { marginRight: -4 } as const;
const PROVIDER_NAME_LAYOUT = { marginLeft: 6, maxWidth: 140 } as const;
const DIVIDER_LAYOUT = { height: 1, marginLeft: 20 } as const;
const OPACITY_FULL_STYLE = { opacity: 1 } as const;
const OPACITY_DIM_STYLE = { opacity: 0.55 } as const;
const RECEDE_OPACITY = 0.55;
const SLIM_ICON_OPACITY = 0.4;

/** The text and icon colors of a row on its surface; `status` replaces the status color. */
export interface ThreadRowTone {
  readonly foreground: string;
  readonly muted: string;
  readonly tertiary: string;
  readonly time: string;
  readonly status: string | null;
}

function buildThemeRowStyles(theme: Theme) {
  const screenTone: ThreadRowTone = {
    foreground: theme.foreground,
    muted: theme.muted,
    tertiary: theme.tertiary,
    time: theme.tertiary,
    status: null,
  };
  const sidebarTone: ThreadRowTone = {
    foreground: theme.drawerForeground,
    muted: theme.drawerForegroundMuted,
    tertiary: theme.drawerForegroundMuted,
    time: theme.drawerForegroundMuted,
    status: null,
  };
  const sidebarSelectedTone: ThreadRowTone = {
    foreground: theme.threadSelectedForeground,
    muted: theme.threadSelectedForegroundMuted,
    tertiary: theme.threadSelectedForegroundMuted,
    time: theme.threadSelectedForeground,
    status: theme.threadSelectedForeground,
  };
  return {
    screenBg: { background: theme.screen },
    selectedBg: { background: theme.splitSelection },
    dividerBg: { background: theme.borderSubtle },
    // A fill with a corner radius and no clipping, so a row costs no offscreen pass.
    sidebarBg: { background: theme.drawer, cornerRadius: SIDEBAR_ROW_RADIUS },
    sidebarSelectedBg: { background: theme.threadSelected, cornerRadius: SIDEBAR_ROW_RADIUS },
    // The swipe view clips only while a swipe is open; this rounds that clip.
    sidebarSwipe: { cornerRadius: SIDEBAR_ROW_RADIUS },
    screenTone,
    sidebarTone,
    sidebarSelectedTone,
  };
}

const themeRowStylesCache = new WeakMap<Theme, ReturnType<typeof buildThemeRowStyles>>();

export function themeRowStyles(theme: Theme) {
  let styles = themeRowStylesCache.get(theme);
  if (styles === undefined) {
    styles = buildThemeRowStyles(theme);
    themeRowStylesCache.set(theme, styles);
  }
  return styles;
}

/** What a row reads beyond its list item; rows re-render when any of it changes. */
export interface ThreadRowContext {
  readonly project: EnvironmentProject | null;
  readonly canOperate: boolean;
  readonly operateDenied: boolean;
  readonly environmentLabel: string | null;
  readonly machine: EnvironmentMachineKind | undefined;
  readonly providers: ReadonlyArray<ThreadListProvider> | undefined;
  /** The thread's provider instance, with its custom name and accent; null when unknown. */
  readonly providerInstance: ThreadRowProviderInstance | null;
  readonly settlementSupported: boolean;
  readonly snoozeSupported: boolean;
  readonly snoozePresets: ReadonlyArray<SnoozePresetSetting> | undefined;
  readonly pinningSupported: boolean;
  readonly autoSettleOptOutSupported: boolean;
  readonly titleRegenerationSupported: boolean;
  readonly reorderSupported: boolean;
  readonly searchMatch: EnvironmentThreadSearchMatch | undefined;
  readonly searchQuery: string;
  readonly rowLayout: SidebarRowLayout;
  readonly selected: boolean;
  /** The list is the sidebar of an expanded split view, on the drawer surface. */
  readonly sidebarPane: boolean;
}

function threadRowContextsEqual(left: ThreadRowContext, right: ThreadRowContext) {
  return (Object.keys(left) as Array<keyof ThreadRowContext>).every(
    (key) => left[key] === right[key],
  );
}

export const ENVIRONMENT_MACHINE_SYMBOLS: Record<EnvironmentMachineKind, string> = {
  server: "server.rack",
  cloud: "cloud",
  linux: "terminal",
  desktop: "desktopcomputer",
  laptop: "laptopcomputer",
  "mac-mini": "macmini",
  "mac-studio": "macstudio",
};

const TRIAGE_ACTION_IDS = new Set(["settle", "snooze", "unsettle", "unsnooze"]);

const defaultSnoozePresets: ReadonlyArray<SnoozePresetSetting> = [];
const snoozePresetsBySettings = new WeakMap<
  ReadonlyArray<SnoozePresetSetting>,
  {
    minute: string;
    resolve: MessageResolver;
    presets: ReturnType<typeof resolveThreadListV2SnoozePresets>;
    entries: MenuEntry[];
  }
>();

function rowSnoozeMenu(
  minute: string,
  settings: ReadonlyArray<SnoozePresetSetting> | undefined,
  resolve: MessageResolver,
) {
  const key = settings ?? defaultSnoozePresets;
  const cached = snoozePresetsBySettings.get(key);
  if (cached?.minute === minute && cached.resolve === resolve) return cached;
  const presets = resolveThreadListV2SnoozePresets(
    { secondary: "snooze", now: minute, presets: settings },
    resolve,
  );
  const entries: MenuEntry[] = presets.map((preset) => ({
    id: `snooze:${preset.id}`,
    title: preset.label,
    subtitle: preset.whenLabel,
  }));
  entries.push({
    id: "snooze:custom",
    title: resolve(msg({ context: "custom snooze time" })`Custom…`),
  });
  const result = { minute, resolve, presets, entries };
  snoozePresetsBySettings.set(key, result);
  return result;
}

type StatusEntry = {
  readonly label: string | Msg | null;
  readonly icon: string;
  readonly color: (theme: Theme) => string;
};

const STATUS_BY_STATUS: Partial<Record<ThreadListV2Status, StatusEntry>> = {
  approval: {
    label: msg({ context: "thread status, waiting for approval" })`Approval`,
    icon: "exclamationmark.shield",
    color: (theme) => theme.warningForeground,
  },
  input: {
    label: msg({ context: "thread status, waiting for user input" })`Input`,
    icon: "questionmark.bubble",
    color: (theme) => theme.input,
  },
  request: {
    label: msg({ context: "thread status, a guest request is waiting" })`Request`,
    icon: "person.crop.circle",
    color: (theme) => theme.request,
  },
  working: { label: null, icon: "circle.dashed", color: (theme) => theme.working },
  waiting: { label: null, icon: "circle.dashed.inset.filled", color: (theme) => theme.muted },
  failed: {
    label: msg({ context: "thread status" })`Failed`,
    icon: "exclamationmark.circle",
    color: (theme) => theme.danger,
  },
  limited: {
    label: msg({ context: "thread status, usage limit reached" })`Limited`,
    icon: "exclamationmark.circle",
    color: (theme) => theme.warningForeground,
  },
};
const DONE_STATUS: StatusEntry = {
  label: msg({ context: "thread status, turn finished" })`Done`,
  icon: "checkmark.circle",
  color: (theme) => theme.done,
};

function Duration(props: {
  readonly environmentId: EnvironmentId;
  readonly startedAt: string | null;
  readonly color: string;
  readonly style?: { readonly opacity: number };
}) {
  const m = useMessages();
  const startedAtMs = Date.parse(props.startedAt ?? "");
  const nowMs = useSecondClock(Number.isFinite(startedAtMs));
  if (!Number.isFinite(startedAtMs)) return null;
  return (
    <Text fontSize={13} fontWeight="bold" color={props.color} style={props.style}>
      {formatWorkingDurationLabel(toServerClock(props.environmentId, nowMs) - startedAtMs, m)}
    </Text>
  );
}

/** apps/mobile's ThreadSearchMatchExcerpt: who wrote it, then the snippet with matches bold. */
function SearchMatchExcerpt(props: {
  readonly match: EnvironmentThreadSearchMatch;
  readonly query: string;
  readonly fontSize: number;
  readonly style?: { readonly opacity: number };
}) {
  const theme = useTheme();
  const m = useMessages();
  const isUser = props.match.source === "user";
  const parts = splitSearchText(
    props.match.snippet,
    findSearchTokenRanges(props.match.snippet, props.query),
  );
  return (
    <View layout={{ flexDirection: "row", overflow: "hidden" }}>
      <Text
        fontSize={props.fontSize}
        fontWeight="medium"
        color={isUser ? theme.secondary : theme.online}
        numberOfLines={1}
        layout={{ flexShrink: 0 }}
        style={props.style}
      >
        {isUser
          ? m(msg({ context: "label before a search snippet the user wrote" })`You:`)
          : m(msg({ context: "label before a search snippet the agent wrote" })`Agent:`)}{" "}
      </Text>
      {parts.map((part) => (
        <Text
          key={part.start}
          fontSize={props.fontSize}
          fontWeight={part.highlighted ? "bold" : "regular"}
          color={part.highlighted ? theme.foreground : theme.muted}
          numberOfLines={1}
          layout={{ flexShrink: part.highlighted ? 0 : 1 }}
          style={props.style}
        >
          {part.text}
        </Text>
      ))}
    </View>
  );
}

type RowMenuAction = ThreadListMenuAction & {
  readonly subtitle?: string;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly on?: boolean;
  readonly subactions?: ReadonlyArray<RowMenuAction>;
};

function toMenuEntry(action: ThreadListMenuGroup<RowMenuAction>): MenuEntry {
  const children = action.subactions?.map(toMenuEntry);
  return {
    id: action.id ?? action.title,
    title: action.title,
    ...(action.image === undefined ? {} : { systemImage: action.image }),
    ...("subtitle" in action && action.subtitle !== undefined ? { subtitle: action.subtitle } : {}),
    ...("destructive" in action && action.destructive === true ? { destructive: true } : {}),
    ...("disabled" in action && action.disabled === true ? { disabled: true } : {}),
    ...("on" in action && action.on === true ? { on: true } : {}),
    ...(children === undefined ? {} : { children }),
  };
}

function filterMenu(entries: ReadonlyArray<MenuEntry>, keep: (id: string) => boolean) {
  return entries.filter((entry) => keep(entry.id));
}

export interface ThreadRowData {
  readonly item: ThreadListV2ThreadListItem;
  readonly context: ThreadRowContext;
}

export function threadRowsEqual(left: ThreadRowData, right: ThreadRowData): boolean {
  return (
    threadListV2ListItemsAreEqual(left.item, right.item) &&
    threadRowContextsEqual(left.context, right.context)
  );
}

function ThreadListRowView(props: ThreadRowData) {
  const theme = useTheme();
  const rowStyles = themeRowStyles(theme);
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const { item, context } = props;
  const { thread, variant } = item.item;
  const snoozedRow = item.item.snoozed;
  const project = context.project;
  const canOperate = context.canOperate;
  const denied = context.operateDenied;
  // Until the host answers, only settle, snooze and their undo are offered: they can queue.
  const triageOnly = !denied && !canOperate;

  const rawStatus = resolveThreadListV2Status(thread);
  const status = resolveThreadListV2RowStatus(thread);
  const isUnread = status === "ready" && threadHasUnseenCompletion(thread);
  const showsWoke = status === "ready" && item.item.wokeAt !== null;
  const baseStatus = STATUS_BY_STATUS[status];
  const statusEntry =
    (status === "working" && baseStatus !== undefined && thread.goal?.status === "active"
      ? { ...baseStatus, label: msg({ context: "thread status, working toward a goal" })`Goal` }
      : baseStatus) ?? (isUnread ? DONE_STATUS : undefined);
  const recede = status === "working" || status === "waiting";
  const regenerating = thread.titleRegeneration != null;

  // The snooze gate only changes at the queued-turn grace expiry, so wake just past it.
  const snoozeGateExpiryMs = context.snoozeSupported
    ? resolveThreadListV2SnoozeGateExpiryMs(thread, { now: thread.latestUserMessageAt ?? "" })
    : null;
  const snoozeGateNowMs = useNowAfter(snoozeGateExpiryMs === null ? null : snoozeGateExpiryMs + 1);
  const resolveSwipeActions = () => {
    const snoozeGateNow = new Date(snoozeGateNowMs).toISOString();
    return {
      snoozeGateNow,
      actions: resolveThreadListV2SwipeActions({
        variant,
        settlementSupported: context.settlementSupported,
        snoozeSupported: context.snoozeSupported,
        snoozable: canSnooze(thread, { now: snoozeGateNow }),
        snoozed: snoozedRow,
      }),
    };
  };
  const resolveSnoozeMenu = (
    swipeActions: ReturnType<typeof resolveThreadListV2SwipeActions>,
    snoozeGateNow: string,
  ) =>
    swipeActions.secondary === "snooze"
      ? rowSnoozeMenu(item.snoozePresetMinute ?? snoozeGateNow, context.snoozePresets, m)
      : null;

  const pr = variant === "card" ? threadPrBadge(thread) : null;
  const providerInstance = variant === "card" ? context.providerInstance : null;
  const providerIconUrl =
    providerInstance === null
      ? undefined
      : context.providers?.find(
          (provider) =>
            provider.instanceId ===
            (thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId),
        )?.iconUrl;
  const providerNameLabel =
    providerInstance === null
      ? null
      : providerInstanceNameLabel({
          provider: providerInstance.driverKind,
          iconUrl: providerIconUrl,
          displayName: providerInstance.displayName,
          showBadge: providerInstance.showBadge,
        });

  const handleAction = (id: string): void | Promise<boolean> => {
    switch (id) {
      case "new-thread-on-branch":
        beginNewChat();
        updateNewChat({
          environmentId: thread.environmentId,
          projectId: thread.projectId,
          workspaceMode: thread.worktreePath == null ? "local" : "worktree",
          baseBranch: thread.branch,
        });
        selectSplitDetail<DetailRoutes, "NewChat">(navigation, splitRole, "NewChat", undefined);
        return;
      case "copy-thread":
        copyText(
          threadChipCopyTarget(
            { environmentId: thread.environmentId, threadId: thread.id },
            thread.title,
            undefined,
            m,
          ).value,
        );
        return;
      case "copy-thread-id":
        copyText(thread.id);
        return;
      case "settle":
        return Actions.settleThread(thread);
      case "unsettle":
        return Actions.unsettleThread(thread);
      case "unsnooze":
        return Actions.unsnoozeThread(thread);
      case "archive":
        return Actions.archiveThread(thread);
      case "delete":
        return Actions.confirmDeleteThread(thread);
      case "pin":
        void Actions.pinThread(thread);
        return;
      case "unpin":
        void Actions.unpinThread(thread);
        return;
      case "auto-settle:enabled":
        void Actions.setThreadAutoSettle(thread, true);
        return;
      case "auto-settle:disabled":
        void Actions.setThreadAutoSettle(thread, false);
        return;
      case "move-up":
        void Actions.moveThread(thread, "up");
        return;
      case "move-down":
        void Actions.moveThread(thread, "down");
        return;
      case "arrange":
        navigation.push("ThreadArrangement", undefined);
        return;
      case "rename":
        void Actions.renameThread(thread);
        return;
      case "regenerate-title":
        void Actions.regenerateThreadTitle(thread);
        return;
      case "mark-unread":
        Actions.markThreadUnread(thread);
        return;
      case "share-guest":
        navigation.push("ThreadGuestShare", {
          environmentId: thread.environmentId,
          threadId: thread.id,
        });
        return;
      case "move-workspace":
        navigation.push("ThreadWorkspace", {
          environmentId: thread.environmentId,
          threadId: thread.id,
          mode: "project",
        });
        return;
      case "continue-elsewhere":
        navigation.push("ThreadHandoff", {
          environmentId: thread.environmentId,
          threadId: thread.id,
        });
        return;
      case "turn-into-project":
        void Actions.turnThreadIntoProject(thread);
        return;
      case "snooze:custom":
        return Actions.chooseCustomSnooze().then((snoozedUntil) =>
          snoozedUntil === undefined ? false : Actions.snoozeThread(thread, snoozedUntil),
        );
    }
    const { actions: swipeActions, snoozeGateNow } = resolveSwipeActions();
    const selection = resolveThreadListV2SnoozeMenuSelection({
      event: id,
      displayedPresets: resolveSnoozeMenu(swipeActions, snoozeGateNow)?.presets ?? [],
      now: new Date(),
      presets: context.snoozePresets,
      resolve: m,
    });
    if (selection._tag === "selected") {
      return Actions.snoozeThread(thread, selection.preset.snoozedUntil);
    }
    if (selection._tag === "expired") {
      alert(
        m(msg("Could not snooze thread")),
        m(msg("That snooze time has passed. Choose another time.")),
      );
      return Promise.resolve(false);
    }
  };

  const menuItems = () => {
    const { actions: swipeActions, snoozeGateNow } = resolveSwipeActions();
    const config = appAtomRegistry.get(environmentServerConfigsAtom).get(thread.environmentId);
    const sharePermitted = appAtomRegistry.get(
      serverEnvironment.createGuestShare.permissionAtom(thread.environmentId),
    );
    const handoffPermitted = appAtomRegistry.get(
      threadHandoffEnvironment.start.permissionAtom(thread.environmentId),
    );
    const moveWorkspacePermitted = appAtomRegistry.get(
      projectEnvironment.moveThreadWorkspace.permissionAtom(thread.environmentId),
    );
    const canMoveWorkspace =
      moveWorkspacePermitted &&
      config?.environment.capabilities.threadWorkspaceMoves === true &&
      thread.lineage.relationshipToParent !== "subagent" &&
      threadCanStartHandoff(thread.handoff) &&
      thread.archivedAt === null;
    const canContinueElsewhere =
      handoffPermitted &&
      offersLinkedEnvironments(config) &&
      thread.handoff?.state !== "departed" &&
      thread.handoff?.state !== "departing";
    const snoozeEntries = resolveSnoozeMenu(swipeActions, snoozeGateNow)?.entries ?? [];
    const menu = threadRowMenu({
      thread,
      variant,
      snoozed: snoozedRow,
      context,
      regenerating,
      snoozeSecondary: swipeActions.secondary === "snooze",
      snoozeEntries,
      canMoveUp: item.canMoveUp,
      canMoveDown: item.canMoveDown,
      canShareWithGuest: canShareWithGuest(sharePermitted, config),
      canMoveWorkspace,
      canContinueElsewhere,
      canTurnIntoProject:
        thread.worktreePath !== null &&
        project?.isScratch === true &&
        config?.environment.capabilities.threadProjectFromScratch === true,
      resolve: m,
    });
    return triageOnly ? filterMenu(menu, (id) => TRIAGE_ACTION_IDS.has(id)) : menu;
  };

  const canSwipe =
    canOperate || (triageOnly && TRIAGE_ACTION_IDS.has(resolveSwipeActions().actions.primary));
  const swipeActionSpecs = (): SwipeActionSpec[] => {
    const { actions: swipeActions, snoozeGateNow } = resolveSwipeActions();
    const primary = PRIMARY_SWIPE[swipeActions.primary];
    const snoozeEntries = resolveSnoozeMenu(swipeActions, snoozeGateNow)?.entries ?? [];
    return [
      {
        id: swipeActions.primary,
        title: m(primary.label),
        accessibilityLabel: m(primary.accessibilityLabel(thread.title)),
        systemImage: primary.icon,
        tone: "primary",
      },
      ...(swipeActions.secondary === "snooze"
        ? [
            {
              id: "snooze",
              title: m(msg({ context: "verb, thread action" })`Snooze`),
              accessibilityLabel: m(msg`Choose when to snooze ${{ title: thread.title }}`),
              systemImage: "clock",
              tone: "secondary" as const,
              menu: { title: m(msg("Snooze until")), items: snoozeEntries },
            },
          ]
        : []),
    ];
  };

  const hostPressure = useThreadHostPressureNote(thread.environmentId, thread.id);
  const sidebarPane = context.sidebarPane;
  const tone = !sidebarPane
    ? rowStyles.screenTone
    : context.selected
      ? rowStyles.sidebarSelectedTone
      : rowStyles.sidebarTone;
  const statusColor =
    tone.status ??
    (showsWoke
      ? theme.warningForeground
      : statusEntry === undefined
        ? tone.time
        : statusEntry.color(theme));
  const projectTitle = project?.title ?? "";
  const recedeOpacity = recede ? RECEDE_OPACITY : 1;
  const recedeStyle = recede ? OPACITY_DIM_STYLE : OPACITY_FULL_STYLE;
  const usesCustomLayout =
    variant === "card" &&
    !isDefaultSidebarRowLayout(context.rowLayout, MOBILE_DEFAULT_STORED_LAYOUT);
  const openPr =
    pr === null
      ? undefined
      : () => {
          if (pr.opensList) {
            navigation.push("ThreadPullRequests", {
              environmentId: thread.environmentId,
              threadId: thread.id,
            });
          } else {
            navigation.push("PullRequest", {
              environmentId: thread.environmentId,
              projectId: thread.projectId,
              host: pr.host,
              repository: pr.repository,
              number: pr.number,
              title: pr.title,
            });
          }
        };
  const customStatusNode =
    showsWoke || statusEntry !== undefined ? (
      <Pressable
        isUserInteractionEnabled={showsWoke}
        onPress={() => {
          if (showsWoke) Actions.acknowledgeWoke(thread, item.item.wokeAt ?? "");
        }}
        layout={ROW_CENTER_LAYOUT}
      >
        <Icon
          name={showsWoke ? "bell.badge" : statusEntry!.icon}
          size={13}
          color={statusColor}
          opacity={recedeOpacity}
        />
        {showsWoke || statusEntry!.label !== null ? (
          <Text
            fontSize={13}
            fontWeight="bold"
            color={statusColor}
            layout={MARGIN_LEFT_4_LAYOUT}
            style={recedeStyle}
          >
            {showsWoke
              ? m(msg({ context: "thread came back from snooze" })`Woke`)
              : m(statusEntry!.label!)}
          </Text>
        ) : null}
        {!showsWoke && (status === "working" || status === "waiting") ? (
          <View layout={MARGIN_LEFT_4_LAYOUT}>
            <Duration
              environmentId={thread.environmentId}
              startedAt={
                status === "working"
                  ? resolveThreadWorkingStartedAt(thread)
                  : (thread.latestRun?.completedAt ?? null)
              }
              color={statusColor}
              style={recedeStyle}
            />
          </View>
        ) : null}
      </Pressable>
    ) : undefined;
  const body =
    variant === "card" && usesCustomLayout ? (
      <View layout={sidebarPane ? SIDEBAR_CARD_CONTAINER_LAYOUT : CARD_CONTAINER_LAYOUT}>
        <ThreadRowLines
          layout={context.rowLayout}
          content={{
            tone,
            environmentId: thread.environmentId,
            title: thread.title,
            titleDimmed: regenerating,
            recede,
            project:
              project === null
                ? null
                : {
                    title: projectTitle,
                    workspaceRoot: project.workspaceRoot,
                    faviconPath: project.faviconPath,
                    projectIcon: project.projectIcon,
                  },
            branch: thread.branch,
            issues: thread.issues,
            pr:
              pr === null
                ? null
                : {
                    icon: pr.icon,
                    label: pr.label,
                    color: prColor(theme, pr),
                    ...(openPr ? { onPress: openPr } : {}),
                  },
            environmentLabel: context.environmentLabel,
            environmentMachine: context.machine,
            agents:
              providerInstance === null
                ? null
                : {
                    instance: providerInstance,
                    historyDrivers: resolveThreadListV2ProviderDrivers(
                      thread,
                      context.providers,
                    ).slice(0, -1),
                    iconUrl: providerIconUrl,
                    nameLabel: providerNameLabel,
                  },
            subagents: thread.pendingBackgroundTasks.filter((task) => task.kind === "subagent")
              .length,
            timeLabel: item.timeLabel,
          }}
          status={customStatusNode}
          topTrailing={
            item.hasQueuedMessages || item.item.pinned ? (
              <>
                {item.hasQueuedMessages ? (
                  <Icon
                    name="tray.and.arrow.up"
                    size={12}
                    color={tone.muted}
                    opacity={recedeOpacity}
                  />
                ) : null}
                {item.item.pinned ? (
                  <Icon name="pin" size={11} color={tone.muted} opacity={recedeOpacity} />
                ) : null}
              </>
            ) : undefined
          }
          error={
            (rawStatus === "failed" || rawStatus === "limited") && thread.runtime?.lastError
              ? {
                  text: thread.runtime.lastError,
                  color:
                    tone.status !== null
                      ? tone.muted
                      : status === "limited"
                        ? theme.warningForeground
                        : theme.danger,
                }
              : null
          }
          belowTitle={
            context.searchMatch === undefined ? undefined : (
              <View layout={project === null ? SEARCH_FLUSH_LAYOUT : SEARCH_INSET_LAYOUT}>
                <SearchMatchExcerpt
                  match={context.searchMatch}
                  query={context.searchQuery}
                  fontSize={13}
                  style={recedeStyle}
                />
              </View>
            )
          }
        />
      </View>
    ) : variant === "card" ? (
      <View layout={sidebarPane ? SIDEBAR_CARD_CONTAINER_LAYOUT : CARD_CONTAINER_LAYOUT}>
        <View layout={TOP_ROW_LAYOUT}>
          {project === null ? null : (
            <View layout={PROJECT_ICON_WRAP_LAYOUT}>
              <ProjectFavicon
                environmentId={thread.environmentId}
                projectTitle={projectTitle}
                workspaceRoot={project.workspaceRoot}
                faviconPath={project.faviconPath}
                projectIcon={project.projectIcon}
                size={PROJECT_ICON_SIZE}
                opacity={recedeOpacity}
              />
            </View>
          )}
          <Text
            fontSize={16}
            lineHeight={TITLE_LINE_HEIGHT}
            fontWeight={recede ? "regular" : "medium"}
            color={tone.foreground}
            numberOfLines={2}
            layout={FLEX_ONE_LAYOUT}
            style={recede || regenerating ? OPACITY_DIM_STYLE : OPACITY_FULL_STYLE}
          >
            {thread.title}
          </Text>
          <View layout={STATUS_CLUSTER_LAYOUT}>
            {item.hasQueuedMessages ? (
              <Icon name="tray.and.arrow.up" size={12} color={tone.muted} opacity={recedeOpacity} />
            ) : null}
            {item.item.pinned ? (
              <Icon name="pin" size={11} color={tone.muted} opacity={recedeOpacity} />
            ) : null}
            {hostPressure === null ? null : (
              <ThreadHostPressureIcon note={hostPressure} opacity={recedeOpacity} />
            )}
            <Pressable
              isUserInteractionEnabled={showsWoke}
              onPress={() => {
                if (showsWoke) Actions.acknowledgeWoke(thread, item.item.wokeAt ?? "");
              }}
              layout={ROW_CENTER_LAYOUT}
            >
              <Icon
                name={showsWoke ? "bell.badge" : statusEntry === undefined ? "" : statusEntry.icon}
                size={showsWoke || statusEntry !== undefined ? 13 : 0}
                color={statusColor}
                opacity={recedeOpacity}
              />
              {showsWoke || statusEntry === undefined || statusEntry.label !== null ? (
                <Text
                  fontSize={13}
                  fontWeight={showsWoke || statusEntry !== undefined ? "bold" : "regular"}
                  color={statusColor}
                  layout={showsWoke || statusEntry !== undefined ? MARGIN_LEFT_4_LAYOUT : undefined}
                  style={recedeStyle}
                >
                  {showsWoke
                    ? m(msg({ context: "thread came back from snooze" })`Woke`)
                    : statusEntry === undefined
                      ? item.timeLabel
                      : m(statusEntry.label!)}
                </Text>
              ) : null}
              {!showsWoke && (status === "working" || status === "waiting") ? (
                <View layout={MARGIN_LEFT_4_LAYOUT}>
                  <Duration
                    environmentId={thread.environmentId}
                    startedAt={
                      status === "working"
                        ? resolveThreadWorkingStartedAt(thread)
                        : (thread.latestRun?.completedAt ?? null)
                    }
                    color={statusColor}
                    style={recedeStyle}
                  />
                </View>
              ) : null}
            </Pressable>
          </View>
        </View>
        {context.searchMatch === undefined ? null : (
          <View layout={project === null ? SEARCH_FLUSH_LAYOUT : SEARCH_INSET_LAYOUT}>
            <SearchMatchExcerpt
              match={context.searchMatch}
              query={context.searchQuery}
              fontSize={13}
              style={recedeStyle}
            />
          </View>
        )}
        <View layout={project === null ? SUB_ROW_FLUSH_LAYOUT : SUB_ROW_INSET_LAYOUT}>
          {(rawStatus === "failed" || rawStatus === "limited") && thread.runtime?.lastError ? (
            <Text
              fontSize={13}
              color={
                tone.status !== null
                  ? tone.muted
                  : status === "limited"
                    ? theme.warningForeground
                    : theme.danger
              }
              numberOfLines={1}
              layout={FLEX_ONE_LAYOUT}
              style={recedeStyle}
            >
              {thread.runtime.lastError}
            </Text>
          ) : context.environmentLabel !== null ? (
            <View layout={ENV_ROW_LAYOUT}>
              {context.machine === undefined ? null : (
                <Icon
                  name={ENVIRONMENT_MACHINE_SYMBOLS[context.machine]}
                  size={13}
                  color={tone.tertiary}
                  opacity={recedeOpacity}
                />
              )}
              <Text
                fontSize={13}
                color={tone.tertiary}
                numberOfLines={1}
                layout={FLEX_SHRINK_ONE_LAYOUT}
                style={recedeStyle}
              >
                {context.environmentLabel}
              </Text>
            </View>
          ) : (
            <View layout={FLEX_ONE_LAYOUT} />
          )}
          <Pressable
            isUserInteractionEnabled={pr !== null}
            onPress={() => {
              if (pr === null) return;
              if (pr.opensList) {
                navigation.push("ThreadPullRequests", {
                  environmentId: thread.environmentId,
                  threadId: thread.id,
                });
              } else {
                navigation.push("PullRequest", {
                  environmentId: thread.environmentId,
                  projectId: thread.projectId,
                  host: pr.host,
                  repository: pr.repository,
                  number: pr.number,
                  title: pr.title,
                });
              }
            }}
            layout={pr === null ? COLLAPSED_LAYOUT : PR_PRESSABLE_LAYOUT}
          >
            <Icon
              name={pr === null ? "" : pr.icon}
              size={pr === null ? 0 : 12}
              color={pr === null ? theme.muted : prColor(theme, pr)}
              opacity={recedeOpacity}
            />
            <Text
              fontSize={13}
              color={pr === null ? theme.muted : prColor(theme, pr)}
              style={recedeStyle}
            >
              {pr === null ? "" : pr.label}
            </Text>
          </Pressable>
          {providerInstance === null ? null : (
            <View layout={PROVIDER_CLUSTER_LAYOUT}>
              {resolveThreadListV2ProviderDrivers(thread, context.providers)
                .slice(0, -1)
                .map((driver, index) => (
                  <View
                    // Provider history can repeat a driver; recycle slots in place by position.
                    // oxlint-disable-next-line react/no-array-index-key
                    key={index}
                    layout={HISTORY_ICON_LAYOUT}
                  >
                    <ProviderIcon driver={driver} size={12} opacity={0.3 * recedeOpacity} />
                  </View>
                ))}
              <ProviderInstanceIcon
                driver={providerInstance.driverKind}
                size={14}
                iconUrl={providerIconUrl}
                displayName={providerInstance.displayName}
                accentColor={providerInstance.accentColor}
                showBadge={providerInstance.showBadge}
                opacity={recedeOpacity}
              />
              {providerNameLabel === null ? null : (
                <Text
                  fontSize={12}
                  color={tone.tertiary}
                  numberOfLines={1}
                  ellipsizeMode="tail"
                  layout={PROVIDER_NAME_LAYOUT}
                  style={recedeStyle}
                >
                  {providerNameLabel}
                </Text>
              )}
            </View>
          )}
        </View>
      </View>
    ) : (
      <View layout={sidebarPane ? SIDEBAR_SLIM_CONTAINER_LAYOUT : SLIM_CONTAINER_LAYOUT}>
        {project === null ? null : (
          <ProjectFavicon
            environmentId={thread.environmentId}
            projectTitle={projectTitle}
            workspaceRoot={project.workspaceRoot}
            faviconPath={project.faviconPath}
            projectIcon={project.projectIcon}
            size={PROJECT_ICON_SIZE}
            opacity={SLIM_ICON_OPACITY}
          />
        )}
        <View layout={FLEX_ONE_LAYOUT}>
          <Text
            fontSize={16}
            lineHeight={TITLE_LINE_HEIGHT}
            color={tone.status ?? tone.muted}
            numberOfLines={1}
            style={regenerating ? OPACITY_DIM_STYLE : OPACITY_FULL_STYLE}
          >
            {thread.title}
          </Text>
          {context.searchMatch === undefined ? null : (
            <SearchMatchExcerpt
              match={context.searchMatch}
              query={context.searchQuery}
              fontSize={13}
            />
          )}
        </View>
        {item.hasQueuedMessages ? (
          <Icon name="tray.and.arrow.up" size={12} color={tone.muted} />
        ) : null}
        <Text fontSize={14} color={snoozedRow ? tone.muted : tone.tertiary}>
          {snoozedRow && item.snoozeWakeLabelText !== undefined
            ? item.snoozeWakeLabelText
            : item.timeLabel}
        </Text>
      </View>
    );

  const row = (
    <Pressable
      onPress={() => {
        const release = warmThread({ environmentId: thread.environmentId, threadId: thread.id });
        selectSplitDetail<DetailRoutes, "Thread">(navigation, splitRole, "Thread", {
          environmentId: thread.environmentId,
          threadId: thread.id,
          title: thread.title,
          subtitle: projectTitle,
        });
        // The thread screen's readers hold the subscription by then.
        setTimeout(release, 1000);
      }}
      style={
        sidebarPane
          ? context.selected
            ? rowStyles.sidebarSelectedBg
            : rowStyles.sidebarBg
          : context.selected
            ? rowStyles.selectedBg
            : rowStyles.screenBg
      }
    >
      {body}
      {variant === "card" && item.showTrailingDivider && !sidebarPane ? (
        <View layout={DIVIDER_LAYOUT} style={rowStyles.dividerBg} />
      ) : null}
    </Pressable>
  );

  const withMenu = (
    <ContextMenu
      items={menuItems}
      onSelect={(id) => void handleAction(id)}
      {...(sidebarPane && !canSwipe ? { layout: SIDEBAR_ROW_LAYOUT } : {})}
    >
      {row}
    </ContextMenu>
  );
  if (!canSwipe) return withMenu;
  return (
    <SwipeActions
      actions={swipeActionSpecs}
      hasActions={canSwipe}
      compact={variant === "slim"}
      resetKey={`${thread.environmentId}:${thread.id}:${variant}:${snoozedRow}:${thread.settledAt}:${thread.unsettledAt}:${thread.snoozedUntil}:${thread.pinnedAt}`}
      background={
        sidebarPane ? theme.drawer : context.selected ? theme.splitSelection : theme.screen
      }
      {...(sidebarPane ? { layout: SIDEBAR_ROW_LAYOUT, style: rowStyles.sidebarSwipe } : {})}
      onAction={handleAction}
    >
      {withMenu}
    </SwipeActions>
  );
}

export const ThreadListRow = memo(ThreadListRowView, threadRowsEqual);

const PRIMARY_SWIPE = {
  archive: {
    label: msg({ context: "verb, thread action" })`Archive`,
    icon: "archivebox",
    accessibilityLabel: (title: string) => msg`Archive ${{ title }}`,
  },
  unsnooze: {
    label: msg({ context: "verb, thread action" })`Wake`,
    icon: "clock",
    accessibilityLabel: (title: string) => msg`Wake ${{ title }} now`,
  },
  unsettle: {
    label: msg({ context: "verb, thread action" })`Un-settle`,
    icon: "arrow.uturn.backward",
    accessibilityLabel: (title: string) => msg`Un-settle ${{ title }}`,
  },
  settle: {
    label: msg({ context: "verb, thread action" })`Settle`,
    icon: "checkmark",
    accessibilityLabel: (title: string) => msg`Settle ${{ title }}`,
  },
} as const;

function prColor(theme: Theme, pr: NonNullable<ReturnType<typeof threadPrBadge>>) {
  if (pr.state === null || pr.isDraft) return theme.muted;
  return pr.state === "open" ? theme.online : pr.state === "closed" ? theme.closed : theme.merged;
}

/** apps/mobile's row menu, nested the way it nests it on iOS. */
function threadRowMenu(input: {
  readonly thread: EnvironmentThreadShell;
  readonly variant: "card" | "slim";
  readonly snoozed: boolean;
  readonly context: ThreadRowContext;
  readonly regenerating: boolean;
  readonly snoozeSecondary: boolean;
  readonly snoozeEntries: ReadonlyArray<MenuEntry>;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly canShareWithGuest: boolean;
  readonly canMoveWorkspace: boolean;
  readonly canContinueElsewhere: boolean;
  readonly canTurnIntoProject: boolean;
  readonly resolve: MessageResolver;
}): MenuEntry[] {
  const { thread, context, resolve: m } = input;
  const DELETE: RowMenuAction = {
    id: "delete",
    title: m(msg({ context: "verb, thread action" })`Delete`),
    image: "trash",
    destructive: true,
  };
  const ARCHIVE: RowMenuAction = {
    id: "archive",
    title: m(msg({ context: "verb, thread action" })`Archive`),
    image: "archivebox",
  };
  const direct: RowMenuAction[] = [
    ...(thread.branch
      ? [
          {
            id: "new-thread-on-branch",
            title: m(msg("New thread on branch")),
            image: "square.and.pencil",
          },
        ]
      : []),
    { id: "copy-thread", title: m(msg("Copy thread")), image: "text.bubble" },
    { id: "copy-thread-id", title: m(msg("Copy thread ID")), image: "doc.on.doc" },
    ...(input.canShareWithGuest
      ? [{ id: "share-guest", title: m(msg("Share with guest")), image: "person.badge.plus" }]
      : []),
    ...(input.canMoveWorkspace
      ? [
          {
            id: "move-workspace",
            title: m(msg("Move to project…")),
            image: "folder",
            disabled: !threadRuntimeCanArchive(thread.runtime),
          },
        ]
      : []),
    ...(input.canContinueElsewhere
      ? [
          {
            id: "continue-elsewhere",
            title: m(msg("Continue on another machine")),
            image: "arrow.up.right",
            disabled: !threadRuntimeCanArchive(thread.runtime),
          },
        ]
      : []),
  ];
  const arrangeAction: RowMenuAction = {
    id: "arrange",
    title: m(msg("Arrange threads")),
    image: "line.3.horizontal",
  };
  const reorder: RowMenuAction[] = context.reorderSupported
    ? [
        arrangeAction,
        { id: "move-up", title: m(msg("Move up")), image: "arrow.up", disabled: !input.canMoveUp },
        {
          id: "move-down",
          title: m(msg("Move down")),
          image: "arrow.down",
          disabled: !input.canMoveDown,
        },
      ]
    : context.pinningSupported
      ? [arrangeAction]
      : [];
  const pin: RowMenuAction[] = context.pinningSupported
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
  const autoSettle: RowMenuAction[] = context.autoSettleOptOutSupported
    ? [
        {
          id: "auto-settle",
          title: m(msg("Auto-settle behavior")),
          image: "timer",
          subactions: [
            {
              id: "auto-settle:enabled",
              title: m(msg("Follow settings")),
              on: thread.autoSettleDisabledAt == null,
            },
            {
              id: "auto-settle:disabled",
              title: m(msg({ context: "never auto-settle this thread" })`Never`),
              on: thread.autoSettleDisabledAt != null,
            },
          ],
        },
      ]
    : [];
  const title: RowMenuAction[] = [
    {
      id: "rename",
      title: m(msg({ context: "verb, thread action" })`Rename`),
      image: "square.and.pencil",
    },
    ...(context.titleRegenerationSupported
      ? [
          {
            id: "regenerate-title",
            title: input.regenerating ? m(msg("Regenerating…")) : m(msg("Regenerate title")),
            image: "arrow.clockwise",
            disabled: input.regenerating,
          },
        ]
      : []),
    ...(thread.latestRun?.completedAt != null && threadRuntimeCanArchive(thread.runtime)
      ? [{ id: "mark-unread", title: m(msg("Mark unread")), image: "envelope.badge" }]
      : []),
    ...(input.canTurnIntoProject
      ? [
          {
            id: "turn-into-project",
            title: m(msg("Turn into project")),
            image: "folder.badge.plus",
            disabled: !threadRuntimeCanArchive(thread.runtime),
          },
        ]
      : []),
  ];
  const layout = (
    parts: Omit<Parameters<typeof layoutThreadListV2RowMenuActions<RowMenuAction>>[0], "nested">,
  ) =>
    layoutThreadListV2RowMenuActions<RowMenuAction>({ nested: true, ...parts }, m).map(toMenuEntry);
  if (input.snoozed) {
    return layout({
      direct: [...direct, { id: "unsnooze", title: m(msg("Wake thread")), image: "clock" }],
      reorder: [],
      pin: [],
      secondary: [...title, ...autoSettle, ARCHIVE, DELETE],
    });
  }
  if (!context.settlementSupported) {
    return layout({ direct: [...direct, ARCHIVE], reorder, pin, secondary: [...title, DELETE] });
  }
  if (input.variant === "slim") {
    return layout({
      direct: [
        ...direct,
        {
          id: "unsettle",
          title: m(msg({ context: "verb, thread action" })`Un-settle`),
          image: "arrow.uturn.backward",
        },
      ],
      reorder: reorder.filter((action) => action.id !== "move-up" && action.id !== "move-down"),
      pin,
      secondary: [...title, ...autoSettle, ARCHIVE, DELETE],
    });
  }
  const snooze = input.snoozeSecondary
    ? [
        {
          id: "snooze",
          title: m(msg({ context: "verb, thread action" })`Snooze`),
          image: "clock",
        } satisfies RowMenuAction,
      ]
    : [];
  const entries = layout({
    direct: [
      ...direct,
      {
        id: "settle",
        title: m(msg({ context: "verb, thread action" })`Settle`),
        image: "checkmark",
      },
      ...snooze,
    ],
    reorder,
    pin,
    secondary: [...title, ...autoSettle, ARCHIVE, DELETE],
  });
  // The snooze submenu lists the same choices as the swipe's.
  return entries.map((entry) =>
    entry.id === "snooze" ? { ...entry, children: input.snoozeEntries } : entry,
  );
}
