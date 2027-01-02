import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { issueChoiceLabels } from "@t3tools/client-runtime/issue-presentation";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { canShareWithGuest } from "@t3tools/client-runtime/state/guest-share";
import {
  formatWorkingDurationLabel,
  resolveThreadWorkingStartedAt,
  threadRuntimeCanArchive,
  workingDurationShownMs,
} from "@t3tools/client-runtime/state/models";
import { threadCanChangeProject } from "@t3tools/client-runtime/state/peerLinks";
import { canMarkThreadUnread } from "@t3tools/client-runtime/state/thread-selection";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  canSettleSnoozedThread,
  layoutThreadListRowMenuActions,
  resolveThreadListProviderDrivers,
  resolveThreadListRowStatus,
  resolveThreadListSnoozeGateExpiryMs,
  resolveThreadListSnoozeMenuSelection,
  resolveThreadListSnoozePresets,
  resolveThreadListStatus,
  resolveThreadListSwipeActions,
  resolveThreadSwipeButtons,
  hasDefaultThreadSwipes,
  type ThreadSwipePreferences,
  threadHasUnseenCompletion,
  threadListMinute,
  threadListRowsAreEqual,
  type ThreadListMenuAction,
  type ThreadListMenuGroup,
  type ThreadListStatus,
  type ThreadListThreadRow,
  type ThreadListVariant,
} from "@t3tools/client-runtime/state/thread-list";
import {
  threadGroupRowLayout,
  type ThreadGroupRow,
} from "@t3tools/client-runtime/state/thread-groups";
import type { ThreadListProvider } from "@t3tools/client-runtime/state/thread-list-environments";
import {
  providerInstanceNameLabel,
  type ThreadRowProviderInstance,
} from "@t3tools/client-runtime/state/thread-provider-instance";
import type { EnvironmentThreadSearchMatch } from "@t3tools/client-runtime/state/thread-search";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import { shouldRecedeThreadListRow } from "@t3tools/client-runtime/state/thread-status";
import { requestThreadMessageJump } from "@t3tools/client-runtime/thread-message-jump";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import {
  captainAvatarRowLayout,
  isDefaultSidebarRowLayout,
  MOBILE_DEFAULT_STORED_LAYOUT,
  type SidebarRowLayout,
} from "@t3tools/client-runtime/thread-row-layout";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { findSearchTokenRanges, splitSearchText } from "@t3tools/shared/paletteSearch";
import { msg, type Msg } from "gt-i18n";
import { sameProjects } from "@t3tools/client-runtime/state/project-grouping";
import { memo, type ReactNode, useRef } from "react";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { ThreadJumpHintBadge } from "../keyboard/ThreadJumpHintBadge.tsx";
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
import {
  captainRequestThreadsAtom,
  environmentThreadShells,
  warmThread,
} from "../../state/threads.ts";
import { TABULAR_FONT } from "../../ui/fonts.ts";
import { type MenuEntry, ContextMenu } from "../../ui/ContextMenu.tsx";
import { Icon, preloadIcons } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { AccessibilityTitle, Pressable } from "../../ui/Pressable.tsx";
import { RelativeTimeText } from "../../ui/RelativeTimeText.tsx";
import { type SwipeActionSpec, SwipeActions } from "../../ui/SwipeActions.tsx";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { alert, chooseOption, copyText } from "../../ui/uikit.ts";
import { ProviderIcon, ProviderInstanceIcon } from "../modelPicker/ProviderIcon.tsx";
import { CaptainAvatar } from "../thread/CaptainAvatar.tsx";
import {
  ThreadHostPressureIcon,
  type ThreadHostPressureNote,
  useThreadHostPressureNote,
} from "../thread/ThreadHostPressureIcon.tsx";
import * as Actions from "./threadListActions.ts";
import {
  addThreadToNewGroup,
  joinThreadGroup,
  removeThreadFromGroup,
} from "./threadGroupActions.ts";
import {
  captainAvatarMenu,
  supportsCaptainAvatars,
  captainMenuState,
  captainMoveMenu,
  captainOfMenu,
  captainRowLine,
  captainRowStatus,
  captainsFor,
  linkedCaptainOf,
  captainWork,
  type CaptainWorker,
  withCaptainRequests,
} from "@t3tools/client-runtime/state/captain";
import {
  changeCaptainAvatar,
  moveThreadToCaptain,
  readCaptainClaims,
  setThreadCaptain,
} from "../thread/threadCaptainActions.ts";
import { threadPrBadge } from "./threadPrBadge.ts";
import { rememberActiveThreadSearch } from "./threadSearchHistory.ts";
import {
  HISTORY_ICON_LAYOUT,
  HighlightedTitle,
  renderThreadRowToken,
  searchTitleParts,
  ThreadRowLines,
  type ThreadRowItemContent,
  TITLE_TEXT_LAYOUT,
} from "./ThreadRowLines.tsx";

// apps/mobile's ThreadListRow (features/threads/thread-list-items.tsx) and its metrics: body
// text 16/23, label text 13/17, a 20 pt project icon, 20/10 row padding.
const TITLE_LINE_HEIGHT = 23;
const METADATA_LINE_HEIGHT = 17;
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
// apps/mobile's sidebar pane (thread-list-row-appearance): rows are rounded cards inset 8 pt
// from the column edges with 12 pt of their own padding, and no dividers.
const SIDEBAR_ROW_RADIUS = Platform.OS === "android" ? 20 : 12;
const SIDEBAR_ROW_LAYOUT = { marginLeft: 8, marginRight: 8 } as const;
const SIDEBAR_CARD_CONTAINER_LAYOUT = {
  ...CARD_CONTAINER_LAYOUT,
  paddingLeft: 12,
  paddingRight: 12,
};
const GROUP_ROW_MIN_HEIGHT = Platform.OS === "android" ? 48 : 44;
const GROUP_CARD_CONTAINER_LAYOUT = {
  ...CARD_CONTAINER_LAYOUT,
  minHeight: GROUP_ROW_MIN_HEIGHT,
  justifyContent: "center" as const,
};
const SIDEBAR_GROUP_CARD_CONTAINER_LAYOUT = {
  ...SIDEBAR_CARD_CONTAINER_LAYOUT,
  minHeight: GROUP_ROW_MIN_HEIGHT,
  justifyContent: "center" as const,
};
const GROUP_CONTENT_LAYOUT = { paddingLeft: TITLE_INSET } as const;
const GROUP_RAIL_ELBOW_WIDTH = 8;
const GROUP_RAIL_RADIUS = 4;
const GROUP_RAIL_STROKE = 1;
const GROUP_RAIL_SCREEN_LAYOUT = {
  position: "absolute" as const,
  left: CARD_CONTAINER_LAYOUT.paddingLeft + 6,
  top: 0,
  bottom: 0,
  width: GROUP_RAIL_ELBOW_WIDTH,
};
const GROUP_RAIL_SIDEBAR_LAYOUT = {
  position: "absolute" as const,
  left: SIDEBAR_CARD_CONTAINER_LAYOUT.paddingLeft + 6,
  top: 0,
  bottom: 0,
  width: GROUP_RAIL_ELBOW_WIDTH,
};
const GROUP_RAIL_CONTINUATION_LAYOUT = {
  position: "absolute" as const,
  left: 0,
  top: "50%" as const,
  marginTop: -GROUP_RAIL_RADIUS,
  bottom: 0,
  width: GROUP_RAIL_STROKE,
};
const GROUP_RAIL_ELBOW_CLIP_LAYOUT = {
  position: "absolute" as const,
  left: 0,
  top: 0,
  width: GROUP_RAIL_ELBOW_WIDTH,
  height: "50%" as const,
  overflow: "hidden" as const,
};
// Only the left edge, bottom edge and the corner between them show through the clipping parent.
const GROUP_RAIL_ELBOW_INNER_LAYOUT = {
  position: "absolute" as const,
  left: 0,
  bottom: 0,
  top: -(GROUP_RAIL_RADIUS + 2),
  right: -(GROUP_RAIL_RADIUS + 2),
  borderWidth: GROUP_RAIL_STROKE,
};
// apps/mobile pads slim rows and shelf headers there by 0.75 rem, which is 10.5 pt.
const SIDEBAR_SLIM_CONTAINER_LAYOUT = {
  ...SLIM_CONTAINER_LAYOUT,
  paddingLeft: 10.5,
  paddingRight: 10.5,
};
const FOLDER_ROW_LAYOUT = {
  ...SLIM_CONTAINER_LAYOUT,
  minHeight: 38,
  paddingTop: 6,
  paddingBottom: 6,
  paddingLeft: 48,
} as const;
const SIDEBAR_FOLDER_ROW_LAYOUT = {
  ...FOLDER_ROW_LAYOUT,
  paddingLeft: 38.5,
  paddingRight: 10.5,
} as const;
const TOP_ROW_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "flex-start" as const,
  gap: 8,
  minHeight: TITLE_LINE_HEIGHT * 2,
};
const PROJECT_ICON_WRAP_LAYOUT = { height: TITLE_LINE_HEIGHT, justifyContent: "center" as const };
const FLEX_ONE_LAYOUT = { flex: 1 } as const;
const CARD_TITLE_LAYOUT = { ...FLEX_ONE_LAYOUT, ...TITLE_TEXT_LAYOUT };
const STATUS_CLUSTER_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 6,
  minHeight: TITLE_LINE_HEIGHT,
  // apps/mobile's 17 pt label line sits 1 pt above the title line's center.
  paddingBottom: 2,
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
  minHeight: METADATA_LINE_HEIGHT,
  paddingLeft: TITLE_INSET,
};
const SUB_ROW_FLUSH_LAYOUT = {
  marginTop: 4,
  flexDirection: "row" as const,
  alignItems: "center" as const,
  minHeight: METADATA_LINE_HEIGHT,
  paddingLeft: 0,
};
const SEARCH_INSET_LAYOUT = { marginTop: 4, paddingLeft: TITLE_INSET } as const;
const SEARCH_FLUSH_LAYOUT = { marginTop: 4, paddingLeft: 0 } as const;
const CAPTAIN_INSET_LAYOUT = { ...SEARCH_INSET_LAYOUT, flexDirection: "row", gap: 8 } as const;
const CAPTAIN_INLINE_LAYOUT = { flexDirection: "row", gap: 8 } as const;
const CAPTAIN_FLUSH_LAYOUT = { ...SEARCH_FLUSH_LAYOUT, ...CAPTAIN_INLINE_LAYOUT } as const;
const PROVIDER_NAME_LAYOUT = { marginLeft: 6, maxWidth: 140 } as const;
const DIVIDER_LAYOUT = { height: 1, marginLeft: 20 } as const;
const SELECTION_WRAP_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "flex-start" as const,
  gap: 12,
};
const SELECTION_CHECKBOX_WRAP_LAYOUT = {
  height: TITLE_LINE_HEIGHT,
  justifyContent: "center" as const,
};
const SELECTION_CHECKBOX_LAYOUT = {
  width: 22,
  height: 22,
  borderWidth: 2,
  alignItems: "center" as const,
  justifyContent: "center" as const,
};
const SELECTION_ICON_CHECKBOX_LAYOUT = {
  width: PROJECT_ICON_SIZE,
  height: PROJECT_ICON_SIZE,
  borderWidth: 2,
  alignItems: "center" as const,
  justifyContent: "center" as const,
};
const OPACITY_FULL_STYLE = { opacity: 1 } as const;
const OPACITY_DIM_STYLE = { opacity: 0.55 } as const;
/** A row whose environment is checking in. */
const OPACITY_SYNC_STYLE = { opacity: 0.76 } as const;
const FADE_OPACITY = 0.55;
const SLIM_ICON_OPACITY = 0.4;
const SLIM_WAKE_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 4,
};

/** A row's text and icon colors on its surface. */
export interface ThreadRowTone {
  readonly foreground: string;
  readonly secondary: string;
  readonly muted: string;
  readonly tertiary: string;
  readonly time: string;
  /** Set on a selected sidebar row, where it replaces every status color. */
  readonly status: string | null;
}

function buildThemeRowStyles(theme: Theme) {
  const screenTone: ThreadRowTone = {
    foreground: theme.foreground,
    secondary: theme.secondary,
    muted: theme.muted,
    tertiary: theme.tertiary,
    time: theme.tertiary,
    status: null,
  };
  const sidebarTone: ThreadRowTone = {
    foreground: theme.drawerForeground,
    secondary: theme.drawerForegroundMuted,
    muted: theme.drawerForegroundMuted,
    tertiary: theme.drawerForegroundMuted,
    time: theme.drawerForegroundMuted,
    status: null,
  };
  const sidebarSelectedTone: ThreadRowTone = {
    foreground: theme.threadSelectedForeground,
    secondary: theme.threadSelectedForeground,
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
  readonly projectDisplayName: string | null;
  /** Projects whose icons the row tries, in order, when its own checkout has none. */
  readonly projectIconFallbacks: ReadonlyArray<EnvironmentProject> | undefined;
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
  /** The typed search, which titles bold at once; searchQuery lags it until messages answer. */
  readonly titleQuery: string;
  readonly rowLayout: SidebarRowLayout;
  readonly threadSwipes: ThreadSwipePreferences;
  readonly selected: boolean;
  readonly selectionMode: boolean;
  readonly multiSelected: boolean;
  readonly onStartMultiSelect: (thread: EnvironmentThreadShell) => void;
  readonly onToggleMultiSelect: (thread: EnvironmentThreadShell) => void;
  /** The list is the sidebar of an expanded split view, on the drawer surface. */
  readonly sidebarPane: boolean;
  /** The thread's environment is checking in, so the row can be out of date. */
  readonly syncing?: boolean;
}

/** A row listed for a message match opens its thread at that message, by tap or by shortcut. */
export function requestSearchMatchJump(match: EnvironmentThreadSearchMatch | undefined): void {
  if (!match?.messageId) return;
  // scopedThreadKey(match) would key by the project a match also names.
  const { environmentId, threadId } = match;
  requestThreadMessageJump(scopedThreadKey({ environmentId, threadId }), match.messageId);
}

function threadRowContextsEqual(left: ThreadRowContext, right: ThreadRowContext) {
  return (Object.keys(left) as Array<keyof ThreadRowContext>).every((key) =>
    // The fallback lists are rebuilt whenever any project changes; their projects are not.
    key === "projectIconFallbacks"
      ? sameProjects(left.projectIconFallbacks, right.projectIconFallbacks)
      : left[key] === right[key],
  );
}

const TRIAGE_ACTION_IDS = new Set(["select", "settle", "snooze", "unsettle", "unsnooze"]);

const defaultSnoozePresets: ReadonlyArray<SnoozePresetSetting> = [];
const snoozePresetsBySettings = new WeakMap<
  ReadonlyArray<SnoozePresetSetting>,
  {
    minute: string;
    resolve: MessageResolver;
    presets: ReturnType<typeof resolveThreadListSnoozePresets>;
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
  const presets = resolveThreadListSnoozePresets(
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

type RowSnoozePresets = ReturnType<typeof rowSnoozeMenu>["presets"];
const noSnoozePresets: RowSnoozePresets = [];

type StatusEntry = {
  readonly label: string | Msg;
  readonly icon: string;
  readonly color: (theme: Theme) => string;
};

const CONNECTION_STATUS = { icon: "wifi.slash", color: (theme: Theme) => theme.muted };

const STATUS_BY_STATUS: Partial<Record<ThreadListStatus, StatusEntry>> = {
  connecting: { ...CONNECTION_STATUS, label: msg({ context: "connection status" })`Connecting` },
  reconnecting: {
    ...CONNECTION_STATUS,
    label: msg({ context: "connection status" })`Reconnecting`,
  },
  offline: { ...CONNECTION_STATUS, label: msg({ context: "connection status" })`Offline` },
  approval: {
    label: msg({ context: "thread status, waiting for approval" })`Approval`,
    icon: "exclamationmark.shield.fill",
    color: (theme) => theme.warningForeground,
  },
  input: {
    label: msg({ context: "thread status, waiting for user input" })`Input`,
    icon: "questionmark.circle.fill",
    color: (theme) => theme.input,
  },
  action: {
    label: msg({
      context: "thread status, the agent waits until the user does something outside the thread",
    })`Needs you`,
    icon: "person.crop.circle.badge.exclamationmark.fill",
    color: (theme) => theme.input,
  },
  request: {
    label: msg({ context: "thread status, a guest request is waiting" })`Request`,
    icon: "person.fill",
    color: (theme) => theme.request,
  },
  preparing: {
    label: msg({ context: "thread status, its workspace is being set up" })`Setting up`,
    icon: "circle.dashed",
    color: (theme) => theme.working,
  },
  working: {
    label: msg({ context: "thread status" })`Working`,
    icon: "circle.dashed",
    color: (theme) => theme.working,
  },
  waiting: {
    label: msg({ context: "thread status" })`Waiting`,
    icon: "circle.dashed.inset.filled",
    color: (theme) => theme.muted,
  },
  failed: {
    label: msg({ context: "thread status" })`Failed`,
    icon: "exclamationmark.circle.fill",
    color: (theme) => theme.danger,
  },
  limited: {
    label: msg({ context: "thread status, usage limit reached" })`Limited`,
    icon: "exclamationmark.circle.fill",
    color: (theme) => theme.warningForeground,
  },
};
const GOAL_STATUS: StatusEntry = {
  label: msg({ context: "thread status, working toward a goal" })`Goal`,
  icon: "circle.dashed",
  color: (theme) => theme.working,
};
const DONE_STATUS: StatusEntry = {
  label: msg({ context: "thread status, turn finished" })`Done`,
  icon: "checkmark.circle.fill",
  color: (theme) => theme.done,
};

const preloadedTones = new WeakSet<ThreadRowTone>();

/** Draws every symbol a row can show in `tone` once, before a row needs one inside its bind. */
function preloadRowIcons(theme: Theme, tone: ThreadRowTone) {
  if (preloadedTones.has(tone)) return;
  preloadedTones.add(tone);
  const attention = tone.status ?? theme.warningForeground;
  preloadIcons([
    ...[...Object.values(STATUS_BY_STATUS), GOAL_STATUS, DONE_STATUS].map((entry) => ({
      name: entry.icon,
      size: 13,
      color: tone.status ?? entry.color(theme),
    })),
    { name: "alarm.fill", size: 13, color: tone.status ?? theme.working },
    { name: "alarm", size: 12, color: tone.status === null ? theme.working : tone.muted },
    { name: "exclamationmark.triangle", size: 11, color: attention },
    { name: "tray.and.arrow.up", size: 12, color: tone.muted },
    { name: "pin", size: 11, color: tone.muted },
    ...[theme.muted, theme.online, theme.closed, theme.merged].map((color) => ({
      name: "square.3.layers.3d",
      size: 12,
      color,
    })),
    ...Object.values(MACHINE_SYMBOLS).map((name) => ({
      name,
      size: 13,
      color: tone.tertiary,
    })),
  ]);
}

const NO_THREADS: ReadonlyArray<EnvironmentThreadShell> = [];
const NO_REQUEST_THREADS_ATOM = Atom.make(NO_THREADS);
const NO_CAPTAIN_WORKERS: ReadonlyArray<CaptainWorker> = [];
const NO_CAPTAIN_WORKERS_ATOM = Atom.make(NO_CAPTAIN_WORKERS);

type StatusThread = Parameters<typeof resolveThreadListRowStatus>[0] &
  Pick<
    EnvironmentThreadShell,
    "captain" | "goal" | "latestUserMessageAt" | "runtime" | "titleRegeneration"
  >;

/** What a card shows of its thread's state; the list row and the Thread rows preview share it. */
function threadCardStatus(
  thread: StatusThread,
  wokeAt: string | null,
  {
    selected,
    syncing = false,
    multiSelected,
    captainNeeds = NO_THREADS,
    captainWorkers = NO_CAPTAIN_WORKERS,
  }: CardContext,
) {
  const ownStatus = resolveThreadListRowStatus(withCaptainRequests(thread, captainNeeds));
  const { status, workingSince } = thread.captain
    ? captainRowStatus(ownStatus, thread, captainWork(captainWorkers, captainNeeds))
    : { status: ownStatus, workingSince: null };
  const isUnread = status === "ready" && threadHasUnseenCompletion(thread);
  const showsWoke = status === "ready" && wokeAt !== null;
  const busy = status === "preparing" || status === "working" || status === "waiting";
  // A captain's line is there to be read while its threads work.
  const recede =
    !thread.captain &&
    shouldRecedeThreadListRow({
      status,
      isUnread,
      isWoke: showsWoke,
      isActive: false,
      isSelected: selected,
    });
  return {
    status,
    showsWoke,
    entry:
      status === "working" && thread.goal?.status === "active"
        ? GOAL_STATUS
        : // A completion read from rows that are still checking in can be old news.
          (STATUS_BY_STATUS[status] ?? (isUnread && !syncing ? DONE_STATUS : undefined)),
    /** When the timer after the label started, or null for no timer. */
    timerStartedAt: !busy
      ? null
      : status === "waiting"
        ? (thread.latestRun?.completedAt ?? null)
        : (workingSince ?? resolveThreadWorkingStartedAt(thread)),
    showsTimer: busy,
    muteTitle:
      status === "ready" &&
      recede &&
      !multiSelected &&
      !syncing &&
      thread.titleRegeneration == null,
    // The card dims while its thread is busy.
    fade: busy && !selected && !thread.captain,
    // Busy rows already fade, and rows that ask for something stay clear.
    syncDimmed: syncing && status === "ready",
  };
}

function Duration(props: {
  readonly environmentId: EnvironmentId;
  readonly startedAt: string | null;
  readonly color: string;
  readonly style?: { readonly opacity: number };
}) {
  const m = useMessages();
  const startedAtMs = Date.parse(props.startedAt ?? "");
  const active = Number.isFinite(startedAtMs);
  const shownMs = useSecondClock(active, (nowMs) =>
    active ? workingDurationShownMs(toServerClock(props.environmentId, nowMs) - startedAtMs) : 0,
  );
  if (!active) return null;
  return (
    <Text
      font={TABULAR_FONT}
      fontSize={13}
      fontWeight="bold"
      color={props.color}
      style={props.style}
    >
      {formatWorkingDurationLabel(shownMs, m)}
    </Text>
  );
}

/** apps/mobile's ThreadSearchMatchExcerpt: who wrote it, then the snippet with matches bold. */
function SearchMatchExcerpt(props: {
  readonly match: EnvironmentThreadSearchMatch;
  readonly query: string;
  readonly fontSize: number;
  readonly tone: ThreadRowTone;
  readonly style?: { readonly opacity: number };
}) {
  const theme = useTheme();
  const m = useMessages();
  const { tone } = props;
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
        color={isUser ? tone.secondary : (tone.status ?? theme.online)}
        numberOfLines={1}
        // The segments of a snippet meet at spaces, and core-text gives a trailing space no width.
        iosRenderer="label"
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
          color={part.highlighted ? tone.foreground : (tone.status ?? tone.muted)}
          numberOfLines={1}
          iosRenderer="label"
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

type CardContext = Pick<
  ThreadRowContext,
  | "project"
  | "projectDisplayName"
  | "projectIconFallbacks"
  | "environmentLabel"
  | "machine"
  | "providers"
  | "providerInstance"
  | "searchMatch"
  | "searchQuery"
  | "titleQuery"
  | "rowLayout"
  | "selected"
  | "syncing"
> & {
  readonly multiSelected?: boolean;
  /** The threads a captain runs that need the user. */
  readonly captainNeeds?: ReadonlyArray<EnvironmentThreadShell>;
  /** The threads a captain has at work. */
  readonly captainWorkers?: ReadonlyArray<CaptainWorker>;
};

type ThreadPrBadge = NonNullable<ReturnType<typeof threadPrBadge>>;

/** What a listed card reads and does beyond drawing its thread. */
interface ThreadCardLive {
  readonly hostPressure: ThreadHostPressureNote | null;
  readonly onOpenPullRequest: (pr: ThreadPrBadge) => void;
  readonly onOpenIssues: (() => void) | undefined;
  readonly onAcknowledgeWoke: () => void;
}

interface ThreadCardProps {
  readonly thread: EnvironmentThreadShell;
  readonly wokeAt: string | null;
  readonly pinned: boolean;
  readonly hasQueuedMessages: boolean;
  readonly timeLabel: string;
  readonly context: CardContext;
  /** Set for a thread in a group: the row shows only what differs from its siblings. */
  readonly outline?: ThreadGroupRow | undefined;
  /** The card's colors on its surface; the screen's when omitted. */
  readonly tone?: ThreadRowTone;
  /** Omitted for a sample in the Thread rows preview: its badges and status do nothing. */
  readonly live?: ThreadCardLive;
  /** Replaces the project icon in place (multi-select checkbox without shifting titles). */
  readonly projectIconReplacement?: ReactNode;
}

function threadCardProvider(thread: EnvironmentThreadShell, context: CardContext) {
  const instance = context.providerInstance;
  if (instance === null) return null;
  const iconUrl = context.providers?.find(
    (provider) =>
      provider.instanceId ===
      (thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId),
  )?.iconUrl;
  return {
    instance,
    iconUrl,
    historyDrivers: resolveThreadListProviderDrivers(thread, context.providers).slice(0, -1),
    nameLabel: providerInstanceNameLabel({
      provider: instance.driverKind,
      iconUrl,
      displayName: instance.displayName,
      showBadge: instance.showBadge,
    }),
  };
}

const SLIM_ISSUES_TOKEN = { id: "issues", form: null, key: "issues" } as const;

function renderCaptainLine(
  { thread, context }: Pick<ThreadCardProps, "thread" | "context">,
  layout: typeof CAPTAIN_INLINE_LAYOUT,
  tone: ThreadRowTone,
  m: MessageResolver,
  fallback?: string,
) {
  const line =
    captainRowLine(thread, context.captainNeeds ?? NO_THREADS, m) ??
    (fallback ? { text: fallback, working: 0 } : null);
  if (line === null) return null;
  return (
    <View layout={layout}>
      <Text
        fontSize={13}
        color={tone.time}
        numberOfLines={1}
        iosRenderer="core-text"
        layout={FLEX_ONE_LAYOUT}
      >
        {line.text}
      </Text>
      {line.working > 0 ? (
        <View layout={ROW_CENTER_LAYOUT}>
          <Icon name="robot" size={12} color={tone.tertiary} />
          <Text fontSize={13} color={tone.tertiary} layout={MARGIN_LEFT_4_LAYOUT}>
            {String(line.working)}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/** Only the issue fields are read; a slim row draws everything else itself. */
function slimIssuesContent(
  thread: EnvironmentThreadShell,
  issueAction: (() => void) | undefined,
  tone: ThreadRowTone,
): ThreadRowItemContent {
  return {
    tone,
    environmentId: thread.environmentId,
    title: thread.title,
    project: null,
    projectDisplayName: null,
    branch: null,
    issues: thread.issues,
    issueAction,
    pr: null,
    environmentLabel: null,
    environmentMachine: undefined,
    agents: null,
    subagents: 0,
    timeLabel: "",
  };
}

function threadCardError(
  thread: EnvironmentThreadShell,
  status: ThreadListStatus,
  theme: Theme,
  tone: ThreadRowTone,
) {
  const rawStatus = resolveThreadListStatus(thread);
  const text = thread.runtime?.lastError;
  return (rawStatus === "failed" || rawStatus === "limited") && text
    ? {
        text,
        color:
          tone.status !== null
            ? tone.muted
            : status === "limited"
              ? theme.warningForeground
              : theme.danger,
      }
    : null;
}

/**
 * The card in a customized layout, as apps/mobile's ThreadRowLines draws every card. The Thread
 * rows preview draws its samples with it. A function, not a component: a row stays one fiber and
 * reads the theme and language once.
 */
export function threadCardLines(props: ThreadCardProps, theme: Theme, m: MessageResolver) {
  const { thread, context, live } = props;
  const card = threadCardStatus(thread, props.wokeAt, context);
  const pr = threadPrBadge(thread);
  const outline = props.outline;
  const provider = threadCardProvider(thread, context);
  const fadeOpacity = card.fade ? FADE_OPACITY : 1;
  const fadeStyle = card.fade ? OPACITY_DIM_STYLE : OPACITY_FULL_STYLE;
  const hostPressure = live?.hostPressure ?? null;
  const project = context.project;
  const tone = props.tone ?? themeRowStyles(theme).screenTone;
  const statusColor =
    tone.status ?? (card.showsWoke ? theme.working : (card.entry?.color(theme) ?? tone.time));
  const avatarId = props.projectIconReplacement ? undefined : thread.captain?.avatarAttachmentId;
  const avatarStatus = avatarId && !card.showsWoke ? card.entry : undefined;
  const cardLayout = outline
    ? threadGroupRowLayout(outline.differences, context.rowLayout)
    : context.rowLayout;
  const lines = (
    <ThreadRowLines
      layout={avatarId ? captainAvatarRowLayout(cardLayout) : cardLayout}
      inlineBelowTitle={Boolean(avatarId)}
      projectIconReplacement={props.projectIconReplacement}
      content={{
        tone,
        environmentId: thread.environmentId,
        title: thread.title,
        titleColor: card.muteTitle ? tone.muted : tone.foreground,
        titleDimmed: thread.titleRegeneration != null,
        searchQuery: context.titleQuery,
        fade: card.fade,
        project:
          project === null || avatarId
            ? null
            : {
                title: project.title,
                workspaceRoot: project.workspaceRoot,
                faviconPath: project.faviconPath,
                projectIcon: project.projectIcon,
              },
        projectDisplayName: context.projectDisplayName,
        projectIconFallbacks: context.projectIconFallbacks,
        branch: thread.branch,
        isWorktree: !project?.isScratch && Boolean(thread.worktreePath?.trim()),
        issues: thread.issues,
        issueAction: live?.onOpenIssues,
        pr:
          pr === null
            ? null
            : {
                icon: pr.icon,
                label: pr.label,
                color: prColor(theme, pr),
                ...(live ? { onPress: () => live.onOpenPullRequest(pr) } : {}),
              },
        environmentLabel: context.environmentLabel,
        environmentMachine: context.machine,
        agents: provider,
        // A captain's own line counts its threads.
        subagents: thread.captain ? 0 : (thread.runningSubagentCount ?? 0),
        timeLabel: props.timeLabel,
      }}
      status={
        avatarStatus ? (
          card.timerStartedAt ? (
            <Duration
              environmentId={thread.environmentId}
              startedAt={card.timerStartedAt}
              color={tone.time}
            />
          ) : (
            <RelativeTimeText
              timestamp={resolveThreadActivityTimestamp(thread) ?? thread.createdAt}
              fontSize={13}
              color={tone.time}
              numberOfLines={1}
            />
          )
        ) : card.showsWoke || card.entry !== undefined ? (
          <Pressable
            isUserInteractionEnabled={card.showsWoke && live !== undefined}
            onPress={() => {
              if (card.showsWoke) live?.onAcknowledgeWoke();
            }}
            layout={ROW_CENTER_LAYOUT}
          >
            <Icon
              name={card.showsWoke ? "alarm.fill" : card.entry!.icon}
              size={13}
              color={statusColor}
              opacity={fadeOpacity}
            />
            <Text
              fontSize={13}
              fontWeight="bold"
              color={statusColor}
              layout={MARGIN_LEFT_4_LAYOUT}
              style={fadeStyle}
            >
              {card.showsWoke
                ? m(msg({ context: "thread came back from snooze" })`Woke`)
                : m(card.entry!.label)}
            </Text>
            {card.showsTimer ? (
              <View layout={MARGIN_LEFT_4_LAYOUT}>
                <Duration
                  environmentId={thread.environmentId}
                  startedAt={card.timerStartedAt}
                  color={statusColor}
                  style={fadeStyle}
                />
              </View>
            ) : null}
          </Pressable>
        ) : undefined
      }
      topTrailing={
        props.hasQueuedMessages || props.pinned || hostPressure !== null ? (
          <>
            {props.hasQueuedMessages ? (
              <Icon name="tray.and.arrow.up" size={12} color={tone.muted} opacity={fadeOpacity} />
            ) : null}
            {props.pinned ? (
              <Icon name="pin" size={11} color={tone.muted} opacity={fadeOpacity} />
            ) : null}
            {hostPressure === null ? null : (
              <ThreadHostPressureIcon
                note={hostPressure}
                opacity={fadeOpacity}
                {...(tone.status === null ? {} : { color: tone.status })}
              />
            )}
          </>
        ) : undefined
      }
      error={
        avatarId && context.searchMatch ? null : threadCardError(thread, card.status, theme, tone)
      }
      belowTitle={
        context.searchMatch === undefined ? (
          renderCaptainLine(
            props,
            avatarId ? CAPTAIN_INLINE_LAYOUT : CAPTAIN_FLUSH_LAYOUT,
            tone,
            m,
            avatarId
              ? (context.projectDisplayName ?? project?.title ?? m(msg("Captain")))
              : undefined,
          )
        ) : (
          <View layout={avatarId ? undefined : SEARCH_FLUSH_LAYOUT}>
            <SearchMatchExcerpt
              match={context.searchMatch}
              query={context.searchQuery}
              fontSize={13}
              tone={tone}
              style={fadeStyle}
            />
          </View>
        )
      }
    />
  );
  return avatarId ? (
    <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
      <View>
        <CaptainAvatar
          environmentId={thread.environmentId}
          attachmentId={avatarId}
          size={TITLE_LINE_HEIGHT + 4 + METADATA_LINE_HEIGHT}
        />
        {avatarStatus ? (
          <View
            layout={{ position: "absolute", bottom: -4, right: -4, padding: 1 }}
            style={{ background: theme.screen, cornerRadius: 8 }}
          >
            <Icon name={avatarStatus.icon} size={13} color={avatarStatus.color(theme)} />
            <AccessibilityTitle title={m(avatarStatus.label)} />
          </View>
        ) : null}
      </View>
      <View layout={FLEX_ONE_LAYOUT}>{lines}</View>
    </View>
  ) : (
    lines
  );
}

function renderStatusControl(input: {
  readonly card: ReturnType<typeof threadCardStatus>;
  readonly environmentId: EnvironmentId;
  readonly timeLabel: string;
  readonly tone: ThreadRowTone;
  readonly theme: Theme;
  readonly m: MessageResolver;
  readonly onAcknowledgeWoke: () => void;
}) {
  const { card, theme, tone, m } = input;
  const hasStatus = card.showsWoke || card.entry !== undefined;
  const color =
    tone.status ?? (card.showsWoke ? theme.working : (card.entry?.color(theme) ?? tone.time));
  const fadeOpacity = card.fade ? FADE_OPACITY : 1;
  const fadeStyle = card.fade ? OPACITY_DIM_STYLE : OPACITY_FULL_STYLE;
  return (
    <Pressable
      isUserInteractionEnabled={card.showsWoke}
      onPress={() => {
        if (card.showsWoke) input.onAcknowledgeWoke();
      }}
      layout={ROW_CENTER_LAYOUT}
    >
      <Icon
        name={card.showsWoke ? "alarm.fill" : (card.entry?.icon ?? "")}
        size={hasStatus ? 13 : 0}
        color={color}
        opacity={fadeOpacity}
      />
      <Text
        fontSize={13}
        fontWeight={hasStatus ? "bold" : "regular"}
        color={color}
        layout={hasStatus ? MARGIN_LEFT_4_LAYOUT : undefined}
        style={fadeStyle}
      >
        {card.showsWoke
          ? m(msg({ context: "thread came back from snooze" })`Woke`)
          : card.entry === undefined
            ? input.timeLabel
            : m(card.entry.label)}
      </Text>
      {card.showsTimer ? (
        <View layout={MARGIN_LEFT_4_LAYOUT}>
          <Duration
            environmentId={input.environmentId}
            startedAt={card.timerStartedAt}
            color={color}
            style={fadeStyle}
          />
        </View>
      ) : null}
    </Pressable>
  );
}

/**
 * The card in the default layout, the one nearly every row draws: the same lines as
 * threadCardLines gives that layout, with views that stay mounted as the status changes.
 */
function defaultThreadCard(
  props: ThreadCardProps & { readonly live: ThreadCardLive },
  theme: Theme,
  m: MessageResolver,
) {
  const { thread, context, live } = props;
  const card = threadCardStatus(thread, props.wokeAt, context);
  const cardTitleParts = searchTitleParts(thread.title, context.titleQuery);
  const pr = threadPrBadge(thread);
  const provider = threadCardProvider(thread, context);
  const fadeOpacity = card.fade ? FADE_OPACITY : 1;
  const fadeStyle = card.fade ? OPACITY_DIM_STYLE : OPACITY_FULL_STYLE;
  const project = context.project;
  const tone = props.tone ?? themeRowStyles(theme).screenTone;
  const error = threadCardError(thread, card.status, theme, tone);
  return (
    <>
      <View layout={TOP_ROW_LAYOUT}>
        {project === null ? null : (
          <View layout={PROJECT_ICON_WRAP_LAYOUT}>
            {props.projectIconReplacement ?? (
              <ProjectFavicon
                environmentId={thread.environmentId}
                projectTitle={project.title}
                workspaceRoot={project.workspaceRoot}
                faviconPath={project.faviconPath}
                projectIcon={project.projectIcon}
                size={PROJECT_ICON_SIZE}
                opacity={fadeOpacity}
                {...(context.projectIconFallbacks === undefined
                  ? {}
                  : { fallbackProjects: context.projectIconFallbacks })}
              />
            )}
          </View>
        )}
        {cardTitleParts === null ? (
          <Text
            fontSize={16}
            lineHeight={TITLE_LINE_HEIGHT}
            color={card.muteTitle ? tone.muted : tone.foreground}
            numberOfLines={2}
            layout={CARD_TITLE_LAYOUT}
            style={
              card.fade || thread.titleRegeneration != null ? OPACITY_DIM_STYLE : OPACITY_FULL_STYLE
            }
          >
            {thread.title}
          </Text>
        ) : (
          <View layout={FLEX_ONE_LAYOUT}>
            <HighlightedTitle
              parts={cardTitleParts}
              color={card.muteTitle ? tone.muted : tone.foreground}
              style={
                card.fade || thread.titleRegeneration != null
                  ? OPACITY_DIM_STYLE
                  : OPACITY_FULL_STYLE
              }
            />
          </View>
        )}
        <View layout={STATUS_CLUSTER_LAYOUT}>
          {props.hasQueuedMessages ? (
            <Icon name="tray.and.arrow.up" size={12} color={tone.muted} opacity={fadeOpacity} />
          ) : null}
          {props.pinned ? (
            <Icon name="pin" size={11} color={tone.muted} opacity={fadeOpacity} />
          ) : null}
          {live.hostPressure === null ? null : (
            <ThreadHostPressureIcon
              note={live.hostPressure}
              opacity={fadeOpacity}
              {...(tone.status === null ? {} : { color: tone.status })}
            />
          )}
          {renderStatusControl({
            card,
            environmentId: thread.environmentId,
            timeLabel: props.timeLabel,
            tone,
            theme,
            m,
            onAcknowledgeWoke: live.onAcknowledgeWoke,
          })}
        </View>
      </View>
      {context.searchMatch === undefined ? (
        renderCaptainLine(
          props,
          project === null ? CAPTAIN_FLUSH_LAYOUT : CAPTAIN_INSET_LAYOUT,
          tone,
          m,
        )
      ) : (
        <View layout={project === null ? SEARCH_FLUSH_LAYOUT : SEARCH_INSET_LAYOUT}>
          <SearchMatchExcerpt
            match={context.searchMatch}
            query={context.searchQuery}
            fontSize={13}
            tone={tone}
            style={fadeStyle}
          />
        </View>
      )}
      <View layout={project === null ? SUB_ROW_FLUSH_LAYOUT : SUB_ROW_INSET_LAYOUT}>
        {error !== null ? (
          <Text
            fontSize={13}
            color={error.color}
            numberOfLines={1}
            iosRenderer="core-text"
            layout={FLEX_ONE_LAYOUT}
            style={fadeStyle}
          >
            {error.text}
          </Text>
        ) : context.environmentLabel !== null ? (
          <View layout={ENV_ROW_LAYOUT}>
            {context.machine === undefined ? null : (
              <Icon
                name={MACHINE_SYMBOLS[context.machine]}
                size={13}
                color={tone.tertiary}
                opacity={fadeOpacity}
              />
            )}
            <Text
              fontSize={13}
              color={tone.tertiary}
              numberOfLines={1}
              iosRenderer="core-text"
              layout={FLEX_SHRINK_ONE_LAYOUT}
              style={fadeStyle}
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
            if (pr !== null) live.onOpenPullRequest(pr);
          }}
          layout={pr === null ? COLLAPSED_LAYOUT : PR_PRESSABLE_LAYOUT}
        >
          <Icon
            name={pr === null ? "" : pr.icon}
            size={pr === null ? 0 : 12}
            color={pr === null ? theme.muted : prColor(theme, pr)}
            opacity={fadeOpacity}
          />
          <Text
            fontSize={13}
            color={pr === null ? theme.muted : prColor(theme, pr)}
            style={fadeStyle}
          >
            {pr === null ? "" : pr.label}
          </Text>
        </Pressable>
        {provider === null ? null : (
          <View layout={PROVIDER_CLUSTER_LAYOUT}>
            {provider.historyDrivers.map((driver, index) => (
              <View
                // Provider history can repeat a driver; recycle slots in place by position.
                // oxlint-disable-next-line react/no-array-index-key
                key={index}
                layout={HISTORY_ICON_LAYOUT}
              >
                <ProviderIcon driver={driver} size={12} opacity={0.3 * fadeOpacity} />
              </View>
            ))}
            <ProviderInstanceIcon
              driver={provider.instance.driverKind}
              size={14}
              iconUrl={provider.iconUrl}
              displayName={provider.instance.displayName}
              accentColor={provider.instance.accentColor}
              badgeText={provider.instance.initials}
              showBadge={provider.instance.showBadge}
              opacity={fadeOpacity}
            />
            {provider.nameLabel === null ? null : (
              <Text
                fontSize={12}
                color={tone.tertiary}
                numberOfLines={1}
                iosRenderer="core-text"
                ellipsizeMode="tail"
                layout={PROVIDER_NAME_LAYOUT}
                style={fadeStyle}
              >
                {provider.nameLabel}
              </Text>
            )}
          </View>
        )}
      </View>
    </>
  );
}

const GROUP_RAIL_OPACITY = { idle: 0.2, active: 0.4 } as const;
const GROUP_RAIL_ANDROID_LIGHT_OPACITY = { idle: 0.3, active: 0.5 } as const;

function ThreadGroupRail(props: {
  readonly end: boolean;
  readonly active: boolean;
  readonly sidebarPane: boolean;
  readonly theme: Theme;
}) {
  const { theme, sidebarPane, active, end } = props;
  const color = sidebarPane ? theme.drawerForeground : theme.foreground;
  const opacities =
    theme.appearance === "dark" || Platform.OS !== "android"
      ? GROUP_RAIL_OPACITY
      : GROUP_RAIL_ANDROID_LIGHT_OPACITY;
  const opacity = active ? opacities.active : opacities.idle;
  return (
    <View
      isUserInteractionEnabled={false}
      layout={sidebarPane ? GROUP_RAIL_SIDEBAR_LAYOUT : GROUP_RAIL_SCREEN_LAYOUT}
      style={{ opacity }}
    >
      {end ? null : <View layout={GROUP_RAIL_CONTINUATION_LAYOUT} style={{ background: color }} />}
      <View layout={GROUP_RAIL_ELBOW_CLIP_LAYOUT}>
        <View
          layout={GROUP_RAIL_ELBOW_INNER_LAYOUT}
          style={{ borderColor: color, cornerRadius: GROUP_RAIL_RADIUS }}
        />
      </View>
    </View>
  );
}

export interface ThreadRowData {
  readonly item: ThreadListThreadRow;
  readonly context: ThreadRowContext;
  /** The thread jump shortcut, while its modifier is held. */
  readonly jumpHint?: string | undefined;
}

export function threadRowsEqual(left: ThreadRowData, right: ThreadRowData): boolean {
  return (
    left.jumpHint === right.jumpHint &&
    threadListRowsAreEqual(left.item, right.item) &&
    threadRowContextsEqual(left.context, right.context)
  );
}

function ThreadListRowView(props: ThreadRowData) {
  const theme = useTheme();
  const rowStyles = themeRowStyles(theme);
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const { item } = props;
  const { thread, variant } = item.item;
  const captainNeeds = useAtomValue(
    thread.captain
      ? captainRequestThreadsAtom({ environmentId: thread.environmentId, threadId: thread.id })
      : NO_REQUEST_THREADS_ATOM,
  );
  const captainWorkers = useAtomValue(
    thread.captain
      ? environmentThreadShells.captainWorkersAtom({
          environmentId: thread.environmentId,
          threadId: thread.id,
        })
      : NO_CAPTAIN_WORKERS_ATOM,
  );
  const context = thread.captain
    ? { ...props.context, captainNeeds, captainWorkers }
    : props.context;
  const snoozedRow = item.item.snoozed;
  const project = context.project;
  const canOperate = context.canOperate;
  const denied = context.operateDenied;
  // Until the host answers, only settle, snooze and their undo are offered: they can queue.
  const triageOnly = !denied && !canOperate;

  const regenerating = thread.titleRegeneration != null;
  const folderTitleParts = searchTitleParts(thread.title, context.titleQuery);

  // The snooze gate only changes at the queued-turn grace expiry, so wake just past it.
  const snoozeGateExpiryMs = context.snoozeSupported
    ? resolveThreadListSnoozeGateExpiryMs(thread, { now: thread.latestUserMessageAt ?? "" })
    : null;
  const snoozeGateNowMs = useNowAfter(snoozeGateExpiryMs === null ? null : snoozeGateExpiryMs + 1);
  const resolveSwipeActions = () =>
    resolveThreadListSwipeActions({
      variant,
      settlementSupported: context.settlementSupported,
      snoozeSupported: context.snoozeSupported,
      snoozable: canSnooze(thread, { now: new Date(snoozeGateNowMs).toISOString() }),
      snoozed: snoozedRow,
    });
  const resolveSnoozeMenu = (swipeActions: ReturnType<typeof resolveThreadListSwipeActions>) =>
    swipeActions.secondary === "snooze"
      ? rowSnoozeMenu(threadListMinute(new Date().toISOString()), context.snoozePresets, m)
      : null;
  // A choice is read against the presets its menu showed, even after a minute tick or a rebuild.
  const rowKey = `${thread.environmentId}:${thread.id}`;
  const shownSnoozePresets = useRef({ rowKey, swipe: noSnoozePresets, menu: noSnoozePresets });
  const showSnoozeMenu = (path: "swipe" | "menu", menu: ReturnType<typeof resolveSnoozeMenu>) => {
    const shown = shownSnoozePresets.current;
    shownSnoozePresets.current = {
      ...(shown.rowKey === rowKey ? shown : { swipe: noSnoozePresets, menu: noSnoozePresets }),
      rowKey,
      [path]: menu?.presets ?? noSnoozePresets,
    };
    return menu?.entries ?? [];
  };
  const shownPresets = (path: "swipe" | "menu") =>
    shownSnoozePresets.current.rowKey === rowKey
      ? shownSnoozePresets.current[path]
      : noSnoozePresets;

  const outline = item.item.outline;

  const handleAction = (
    id: string,
    displayedPresets: RowSnoozePresets,
  ): void | Promise<boolean> => {
    switch (id) {
      case "select":
        context.onStartMultiSelect(thread);
        return;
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
      case "set-captain-avatar":
      case "clear-captain-avatar":
        void changeCaptainAvatar(
          { environmentId: thread.environmentId, threadId: thread.id },
          id === "clear-captain-avatar",
        );
        return;
      case "make-captain":
      case "end-captain":
        void setThreadCaptain(
          { environmentId: thread.environmentId, threadId: thread.id },
          id === "make-captain",
        );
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
      case "group:new":
        void addThreadToNewGroup(thread);
        return;
      case "group:remove":
        removeThreadFromGroup(thread);
        return;
      case "snooze": {
        const menu = resolveSnoozeMenu(resolveSwipeActions());
        if (!menu) return;
        void chooseOption(
          m(msg("Snooze until")),
          menu.entries.map((entry) => ({
            title: [entry.title, entry.subtitle].filter(Boolean).join(" · "),
            selected: false,
          })),
        ).then((index) => {
          const entry = menu.entries[index];
          if (entry) void handleAction(entry.id, menu.presets);
        });
        return;
      }
      case "snooze:custom":
        return Actions.chooseCustomSnooze().then((snoozedUntil) =>
          snoozedUntil === undefined ? false : Actions.snoozeThread(thread, snoozedUntil),
        );
    }
    const captain = captainOfMenu(
      id,
      appAtomRegistry.get(environmentThreadShells.listedCaptainsAtom),
    );
    if (captain) {
      void moveThreadToCaptain(
        { environmentId: thread.environmentId, threadId: thread.id },
        { to: { environmentId: captain.environmentId, threadId: captain.id } },
      );
      return;
    }
    if (id === "leave-captain") {
      const from = linkedCaptainOf(thread);
      if (from) {
        void moveThreadToCaptain(
          { environmentId: thread.environmentId, threadId: thread.id },
          { from },
        );
      }
      return;
    }
    if (id.startsWith("group:join:")) {
      const groupId = id.slice("group:join:".length);
      const group = appAtomRegistry
        .get(environmentThreadShells.listedThreadGroupsAtom)
        .find((candidate) => candidate.id === groupId);
      if (group) joinThreadGroup(thread, group);
      return;
    }
    const selection = resolveThreadListSnoozeMenuSelection({
      event: id,
      displayedPresets,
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
    const swipeActions = resolveSwipeActions();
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
      threadCanChangeProject(thread) &&
      thread.archivedAt === null;
    const canContinueElsewhere =
      handoffPermitted &&
      offersLinkedEnvironments(config) &&
      thread.handoff?.state !== "departed" &&
      thread.handoff?.state !== "departing";
    const canGroupThreads = canOperate && config?.settings.threadGroupsEnabled === true;
    const threadGroups = canGroupThreads
      ? appAtomRegistry.get(environmentThreadShells.listedThreadGroupsAtom)
      : [];
    const snoozeEntries = showSnoozeMenu("menu", resolveSnoozeMenu(swipeActions));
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
        thread.lineage.sideChat !== true &&
        thread.worktreePath !== null &&
        project?.isScratch === true &&
        config?.environment.capabilities.threadProjectFromScratch === true,
      canGroupThreads,
      captain: captainMenuState(thread, config?.settings.captainsEnabled === true),
      canEditCaptainAvatar: canOperate && supportsCaptainAvatars(config),
      captainMove:
        canOperate && config?.settings.captainsEnabled === true
          ? captainMoveMenu(
              captainsFor(
                [thread],
                appAtomRegistry.get(environmentThreadShells.listedCaptainsAtom),
                readCaptainClaims(),
              ),
              m,
            )
          : null,
      threadGroups,
      resolve: m,
    });
    return triageOnly ? filterMenu(menu, (id) => TRIAGE_ACTION_IDS.has(id)) : menu;
  };

  const customButtons = hasDefaultThreadSwipes(context.threadSwipes)
    ? null
    : resolveThreadSwipeButtons(
        resolveSwipeActions(),
        context.threadSwipes,
        thread,
        canOperate,
        context.pinningSupported,
      );
  const canSwipe =
    (customButtons?.primary !== null || customButtons.secondary !== null) &&
    (canOperate || (triageOnly && TRIAGE_ACTION_IDS.has(resolveSwipeActions().primary)));
  const swipeActionSpecs = (): SwipeActionSpec[] => {
    if (!canSwipe) return [];
    const defaults = resolveSwipeActions();
    const buttons = customButtons ?? defaults;
    const action = (
      id: keyof typeof SWIPE_BUTTONS,
      tone: SwipeActionSpec["tone"],
    ): SwipeActionSpec => {
      const spec = SWIPE_BUTTONS[id];
      const title = m(spec.label);
      return {
        id,
        title: "shortLabel" in spec ? m(spec.shortLabel) : title,
        tone,
        fullSwipe: tone === "secondary" ? "none" : id === "snooze" ? "close" : "dismiss",
        ...(id === "snooze" && tone === "secondary"
          ? {
              menu: {
                title: m(msg("Snooze until")),
                items: showSnoozeMenu("swipe", resolveSnoozeMenu(defaults)),
              },
            }
          : {}),
        accessibilityLabel:
          "accessibilityLabel" in spec
            ? m(spec.accessibilityLabel(thread.title))
            : `${title}, ${thread.title}`,
        systemImage: spec.icon,
      };
    };
    const actions: SwipeActionSpec[] = [];
    if (buttons.primary !== null) actions.push(action(buttons.primary, "primary"));
    if (buttons.secondary !== null) actions.push(action(buttons.secondary, "secondary"));
    return actions;
  };

  const selectionMode = context.selectionMode;
  const multiSelected = selectionMode && context.multiSelected;
  const renderSelectionCheckbox = (matchProjectIcon: boolean) =>
    selectionMode ? (
      <View
        layout={matchProjectIcon ? SELECTION_ICON_CHECKBOX_LAYOUT : SELECTION_CHECKBOX_LAYOUT}
        style={{
          cornerRadius: matchProjectIcon ? PROJECT_ICON_SIZE / 2 : 11,
          background: multiSelected ? theme.primary : undefined,
          borderColor: multiSelected ? theme.primary : themeColorWithAlpha(theme.foreground, 0.55),
        }}
      >
        {multiSelected ? <Icon name="checkmark" size={12} color={theme.primaryForeground} /> : null}
      </View>
    ) : null;

  const hostPressure = useThreadHostPressureNote(thread.environmentId, thread.id);
  const projectTitle = project?.title ?? "";
  const openThread = () => {
    requestSearchMatchJump(context.searchMatch);
    rememberActiveThreadSearch();
    const release = warmThread({ environmentId: thread.environmentId, threadId: thread.id });
    selectSplitDetail<DetailRoutes, "Thread">(navigation, splitRole, "Thread", {
      environmentId: thread.environmentId,
      threadId: thread.id,
      title: thread.title,
      subtitle: projectTitle,
    });
    // The thread screen's readers hold the subscription by then.
    setTimeout(release, 1000);
  };
  const firstIssue = thread.issues?.[0];
  const openIssue = (issue: NonNullable<typeof firstIssue>) =>
    navigation.push("Issue", {
      environmentId: thread.environmentId,
      projectId: issue.projectId,
      tracker: issue.tracker,
      host: issue.host,
      scope: issue.scope,
      issueKey: issue.key,
      title: issue.title,
      url: issue.url,
    });
  const openIssues =
    firstIssue === undefined
      ? undefined
      : () => {
          const issues = thread.issues ?? [];
          if (issues.length === 1) return openIssue(firstIssue);
          void chooseOption(
            thread.title,
            issueChoiceLabels(issues).map((title) => ({ title, selected: false })),
          ).then((index) => {
            const issue = issues[index];
            if (issue) openIssue(issue);
          });
        };
  const live: ThreadCardLive = {
    hostPressure,
    onOpenPullRequest: (pr) => {
      if (selectionMode) return;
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
    },
    onOpenIssues: selectionMode ? undefined : openIssues,
    onAcknowledgeWoke: () => {
      if (!selectionMode) Actions.acknowledgeWoke(thread, item.item.wokeAt ?? "");
    },
  };
  const sidebarPane = context.sidebarPane;
  const rowSelected = context.selected || multiSelected;
  const tone = !sidebarPane
    ? rowStyles.screenTone
    : rowSelected
      ? rowStyles.sidebarSelectedTone
      : rowStyles.sidebarTone;
  preloadRowIcons(theme, tone);
  const inFolder = variant === "folder";
  const folderCard = inFolder ? threadCardStatus(thread, item.item.wokeAt, context) : null;
  const syncDimmed =
    context.syncing === true &&
    (folderCard?.syncDimmed ?? resolveThreadListRowStatus(thread) === "ready");
  const syncStyle = syncDimmed ? OPACITY_SYNC_STYLE : OPACITY_FULL_STYLE;
  const usesCustomLayout =
    variant === "card" &&
    (thread.captain?.avatarAttachmentId !== undefined ||
      !isDefaultSidebarRowLayout(context.rowLayout, MOBILE_DEFAULT_STORED_LAYOUT));
  const showsSlimIssues =
    variant !== "card" &&
    firstIssue !== undefined &&
    !context.rowLayout.hidden.some((token) => token.id === "issues");
  const showsSlimProjectIcon = !context.rowLayout.hidden.some(
    (token) => token.id === "projectIcon",
  );
  const grouped = outline !== undefined;
  const replacesProjectIcon =
    selectionMode &&
    !grouped &&
    project !== null &&
    (variant === "card"
      ? !usesCustomLayout ||
        (["top", "middle", "bottom"] as const).some((line) =>
          context.rowLayout[line].some((token) => token.id === "projectIcon"),
        )
      : !inFolder);
  const selectionCheckbox = renderSelectionCheckbox(replacesProjectIcon);
  const cardLayout = grouped
    ? sidebarPane
      ? SIDEBAR_GROUP_CARD_CONTAINER_LAYOUT
      : GROUP_CARD_CONTAINER_LAYOUT
    : variant === "card"
      ? sidebarPane
        ? SIDEBAR_CARD_CONTAINER_LAYOUT
        : CARD_CONTAINER_LAYOUT
      : null;
  const body =
    cardLayout !== null ? (
      grouped ? (
        <View layout={GROUP_CONTENT_LAYOUT}>
          {threadCardLines(
            {
              thread,
              wokeAt: item.item.wokeAt,
              pinned: item.item.pinned,
              hasQueuedMessages: item.hasQueuedMessages,
              timeLabel: item.timeLabel,
              context,
              tone,
              live,
              outline,
            },
            theme,
            m,
          )}
          {snoozedRow && item.snoozeWakeLabelText ? (
            <Text fontSize={12} color={tone.muted}>
              {item.snoozeWakeLabelText}
            </Text>
          ) : null}
        </View>
      ) : (
        (usesCustomLayout ? threadCardLines : defaultThreadCard)(
          {
            thread,
            wokeAt: item.item.wokeAt,
            pinned: item.item.pinned,
            hasQueuedMessages: item.hasQueuedMessages,
            timeLabel: item.timeLabel,
            context,
            tone,
            live,
            ...(replacesProjectIcon ? { projectIconReplacement: selectionCheckbox } : {}),
          },
          theme,
          m,
        )
      )
    ) : (
      <View
        layout={
          inFolder
            ? sidebarPane
              ? SIDEBAR_FOLDER_ROW_LAYOUT
              : FOLDER_ROW_LAYOUT
            : sidebarPane
              ? SIDEBAR_SLIM_CONTAINER_LAYOUT
              : SLIM_CONTAINER_LAYOUT
        }
        style={syncStyle}
      >
        {thread.captain?.avatarAttachmentId && !selectionMode ? (
          <CaptainAvatar
            environmentId={thread.environmentId}
            attachmentId={thread.captain.avatarAttachmentId}
            size={PROJECT_ICON_SIZE}
          />
        ) : replacesProjectIcon ? (
          selectionCheckbox
        ) : (
          <>
            {selectionCheckbox}
            {inFolder || project === null || !showsSlimProjectIcon ? null : (
              <ProjectFavicon
                environmentId={thread.environmentId}
                projectTitle={projectTitle}
                workspaceRoot={project.workspaceRoot}
                faviconPath={project.faviconPath}
                projectIcon={project.projectIcon}
                size={PROJECT_ICON_SIZE}
                opacity={context.selected && snoozedRow ? 1 : SLIM_ICON_OPACITY}
                {...(context.projectIconFallbacks === undefined
                  ? {}
                  : { fallbackProjects: context.projectIconFallbacks })}
              />
            )}
          </>
        )}
        <View layout={FLEX_ONE_LAYOUT}>
          {folderTitleParts === null ? (
            <Text
              fontSize={16}
              lineHeight={TITLE_LINE_HEIGHT}
              color={
                tone.status ?? (inFolder && !folderCard?.muteTitle ? tone.foreground : tone.muted)
              }
              numberOfLines={1}
              iosRenderer="core-text"
              style={regenerating || folderCard?.fade ? OPACITY_DIM_STYLE : OPACITY_FULL_STYLE}
            >
              {thread.title}
            </Text>
          ) : (
            <HighlightedTitle
              parts={folderTitleParts}
              color={
                tone.status ?? (inFolder && !folderCard?.muteTitle ? tone.foreground : tone.muted)
              }
              style={regenerating || folderCard?.fade ? OPACITY_DIM_STYLE : OPACITY_FULL_STYLE}
            />
          )}
          {context.searchMatch === undefined ? null : (
            <SearchMatchExcerpt
              match={context.searchMatch}
              query={context.searchQuery}
              fontSize={13}
              tone={tone}
            />
          )}
        </View>
        {hostPressure === null ? null : (
          <ThreadHostPressureIcon
            note={hostPressure}
            {...(tone.status === null ? {} : { color: tone.status })}
          />
        )}
        {showsSlimIssues
          ? renderThreadRowToken(
              SLIM_ISSUES_TOKEN,
              slimIssuesContent(thread, openIssues, tone),
              theme,
            )
          : null}
        {item.hasQueuedMessages ? (
          <Icon name="tray.and.arrow.up" size={12} color={tone.muted} />
        ) : null}
        {folderCard !== null ? (
          renderStatusControl({
            card: folderCard,
            environmentId: thread.environmentId,
            timeLabel: item.timeLabel,
            tone,
            theme,
            m,
            onAcknowledgeWoke: live.onAcknowledgeWoke,
          })
        ) : snoozedRow && item.snoozeWakeLabelText !== undefined ? (
          <View layout={SLIM_WAKE_LAYOUT}>
            <Icon
              name="alarm"
              size={12}
              color={tone.status === null ? theme.working : tone.muted}
            />
            <Text fontSize={14} color={tone.status === null ? theme.working : tone.muted}>
              {item.snoozeWakeLabelText}
            </Text>
          </View>
        ) : (
          <Text fontSize={14} color={tone.tertiary}>
            {item.timeLabel}
          </Text>
        )}
      </View>
    );

  const bodyWithSelection =
    selectionMode && cardLayout && !replacesProjectIcon ? (
      <View layout={cardLayout} style={syncStyle}>
        <View layout={SELECTION_WRAP_LAYOUT}>
          <View layout={SELECTION_CHECKBOX_WRAP_LAYOUT}>{selectionCheckbox}</View>
          <View layout={FLEX_ONE_LAYOUT}>{body}</View>
        </View>
      </View>
    ) : cardLayout ? (
      <View layout={cardLayout} style={syncStyle}>
        {body}
      </View>
    ) : (
      body
    );

  const background = sidebarPane
    ? rowSelected
      ? rowStyles.sidebarSelectedBg
      : rowStyles.sidebarBg
    : rowSelected
      ? rowStyles.selectedBg
      : rowStyles.screenBg;
  const rowContent = (
    <>
      {grouped ? (
        <ThreadGroupRail
          end={item.item.groupEnd === true}
          active={item.item.groupActive === true}
          sidebarPane={sidebarPane}
          theme={theme}
        />
      ) : null}
      {bodyWithSelection}
      {((variant === "card" && !grouped) || item.item.groupEnd === true) &&
      item.showTrailingDivider &&
      !sidebarPane ? (
        <View layout={DIVIDER_LAYOUT} style={rowStyles.dividerBg} />
      ) : null}
      {props.jumpHint ? <ThreadJumpHintBadge label={props.jumpHint} /> : null}
    </>
  );
  if (selectionMode) {
    return (
      <View style={background} {...(sidebarPane ? { layout: SIDEBAR_ROW_LAYOUT } : {})}>
        <View isUserInteractionEnabled={false}>{rowContent}</View>
        <MenuOverlay
          items={[]}
          onSelect={() => {}}
          onPress={() => context.onToggleMultiSelect(thread)}
          accessibilityTitle={
            multiSelected
              ? m(msg`${{ title: thread.title }} (selected)`)
              : m(msg`${{ title: thread.title }} (not selected)`)
          }
        />
      </View>
    );
  }
  const row = (
    <Pressable onPress={openThread} style={background}>
      {rowContent}
    </Pressable>
  );

  // The swipe view stays mounted while the row cannot swipe: swiping becomes available once the
  // host answers, and a row whose root changed then would be built a second time.
  return (
    <SwipeActions
      actions={swipeActionSpecs}
      hasActions={canSwipe}
      compact={variant !== "card"}
      resetKey={`${thread.environmentId}:${thread.id}:${variant}:${snoozedRow}:${thread.settledAt}:${thread.unsettledAt}:${thread.snoozedUntil}:${thread.pinnedAt}:${canSwipe}:${customButtons?.primary}:${customButtons?.secondary}`}
      background={
        sidebarPane ? theme.drawer : context.selected ? theme.splitSelection : theme.screen
      }
      {...(sidebarPane ? { layout: SIDEBAR_ROW_LAYOUT, style: rowStyles.sidebarSwipe } : {})}
      onAction={(id) => {
        // A full swipe slides the row offscreen. Only the triage actions remove it.
        return handleAction(id, shownPresets("swipe")) ?? Promise.resolve(false);
      }}
    >
      <ContextMenu items={menuItems} onSelect={(id) => void handleAction(id, shownPresets("menu"))}>
        {row}
      </ContextMenu>
    </SwipeActions>
  );
}

export const ThreadListRow = memo(ThreadListRowView, threadRowsEqual);

const SWIPE_BUTTONS = {
  snooze: {
    label: msg({ context: "verb, thread action" })`Snooze`,
    icon: "clock",
    accessibilityLabel: (title: string) => msg`Choose when to snooze ${{ title }}`,
  },
  pin: { label: msg({ context: "verb, thread action" })`Pin`, icon: "pin" },
  unpin: { label: msg({ context: "verb, thread action" })`Unpin`, icon: "pin.slash" },
  "copy-thread": { label: msg("Copy thread"), shortLabel: msg("Copy"), icon: "text.bubble" },
  "mark-unread": {
    label: msg("Mark unread"),
    shortLabel: msg({ context: "short swipe button to mark a thread unread" })`Unread`,
    icon: "envelope.badge",
  },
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

export function prColor(theme: Theme, pr: NonNullable<ReturnType<typeof threadPrBadge>>) {
  if (pr.state === null || pr.isDraft) return theme.muted;
  return pr.state === "open" ? theme.online : pr.state === "closed" ? theme.closed : theme.merged;
}

/** apps/mobile's row menu, nested the way it nests it on iOS. */
function threadRowMenu(input: {
  readonly thread: EnvironmentThreadShell;
  readonly variant: ThreadListVariant;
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
  readonly canGroupThreads: boolean;
  /** True offers ending the role, false offers taking it. */
  readonly captain: boolean | undefined;
  readonly canEditCaptainAvatar: boolean;
  readonly captainMove: ReturnType<typeof captainMoveMenu>;
  readonly threadGroups: ReadonlyArray<ThreadGroup>;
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
  const quickTail: RowMenuAction[] = [
    {
      id: "select",
      title: m(msg({ context: "verb, enters multi-select mode for threads" })`Select`),
      image: "checkmark.circle",
    },
    {
      id: "rename",
      title: m(msg({ context: "verb, thread action" })`Rename`),
      image: "square.and.pencil",
    },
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
  const secondaryMeta: RowMenuAction[] = [
    ...(canMarkThreadUnread(thread)
      ? [{ id: "mark-unread", title: m(msg("Mark unread")), image: "envelope.badge" }]
      : []),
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
    ...(input.captainMove === null
      ? []
      : [
          {
            id: input.captainMove.id,
            title: input.captainMove.title,
            image: "square.stack.3d.up",
            ...(input.captainMove.choices.length === 0
              ? {}
              : { subactions: input.captainMove.choices }),
          },
        ]),
    // Listed here only when its captain on another machine is gone.
    ...(linkedCaptainOf(thread) === null
      ? []
      : [
          {
            id: "leave-captain",
            title: m(msg("Remove from captain")),
            image: "square.stack.3d.up",
          },
        ]),
    ...captainAvatarMenu(thread.captain, input.canEditCaptainAvatar, m).map((item) => ({
      ...item,
      image: item.id === "clear-captain-avatar" ? "trash" : "photo",
    })),
    ...(input.captain === undefined
      ? []
      : [
          {
            id: input.captain ? "end-captain" : "make-captain",
            title: input.captain ? m(msg("Stop being captain")) : m(msg("Make captain")),
            image: "square.stack.3d.up",
          },
        ]),
  ];
  const groupMenuItems: RowMenuAction[] = (() => {
    if (!input.canGroupThreads) return [];
    const joinable = input.threadGroups.filter((group) => group.id !== thread.group?.id);
    const grouped = thread.group != null;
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
  const groupsUnderMore = Platform.OS === "ios";
  const organizeBase: RowMenuAction[] = [
    ...(groupsUnderMore ? [] : groupMenuItems),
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
    ...(thread.branch
      ? [
          {
            id: "new-thread-on-branch",
            title: m(msg("New thread on branch")),
            image: "square.and.pencil",
          },
        ]
      : []),
  ];
  const handOff: RowMenuAction[] = [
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
    ...(input.canShareWithGuest
      ? [{ id: "share-guest", title: m(msg("Share with guest")), image: "person.badge.plus" }]
      : []),
  ];
  const copy: RowMenuAction[] = [
    { id: "copy-thread", title: m(msg("Copy thread")), image: "text.bubble" },
    { id: "copy-thread-id", title: m(msg("Copy thread ID")), image: "doc.on.doc" },
  ];
  const shared = {
    secondary: groupsUnderMore ? [...secondaryMeta, ...groupMenuItems] : secondaryMeta,
    handOff,
    destructive: [DELETE],
  };
  const trailingWithArchive = [...copy, ...autoSettle, ARCHIVE];
  const layout = (parts: Parameters<typeof layoutThreadListRowMenuActions<RowMenuAction>>[0]) =>
    layoutThreadListRowMenuActions<RowMenuAction>(parts, m).map(toMenuEntry);
  const settle: RowMenuAction = {
    id: "settle",
    title: m(msg({ context: "verb, thread action" })`Settle`),
    image: "checkmark",
  };
  if (input.snoozed) {
    return layout({
      ...shared,
      direct: [
        { id: "unsnooze", title: m(msg("Wake thread")), image: "clock" },
        ...(canSettleSnoozedThread({
          settledOverride: thread.settledOverride,
          settlementSupported: context.settlementSupported,
        })
          ? [settle]
          : []),
        ...quickTail,
      ],
      organize: organizeBase,
      trailing: trailingWithArchive,
    });
  }
  if (!context.settlementSupported) {
    return layout({
      ...shared,
      direct: [ARCHIVE, ...pin, ...quickTail],
      organize: [...organizeBase, ...reorder],
      trailing: copy,
    });
  }
  if (input.variant === "slim") {
    return layout({
      ...shared,
      direct: [
        {
          id: "unsettle",
          title: m(msg({ context: "verb, thread action" })`Un-settle`),
          image: "arrow.uturn.backward",
        },
        ...pin,
        ...quickTail,
      ],
      organize: [
        ...organizeBase,
        ...reorder.filter((action) => action.id !== "move-up" && action.id !== "move-down"),
      ],
      trailing: trailingWithArchive,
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
    ...shared,
    direct: [settle, ...snooze, ...pin, ...quickTail],
    organize: [...organizeBase, ...reorder],
    trailing: trailingWithArchive,
  });
  // The snooze submenu lists the same choices as the swipe's.
  return entries.map((entry) =>
    entry.id === "snooze" ? { ...entry, children: input.snoozeEntries } : entry,
  );
}
