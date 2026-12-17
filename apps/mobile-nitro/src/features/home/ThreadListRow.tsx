import { toServerClock } from "@t3tools/client-runtime/clock";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { canShareWithGuest } from "@t3tools/client-runtime/state/guest-share";
import {
  formatWorkingDurationLabel,
  resolveThreadWorkingStartedAt,
  threadRuntimeCanArchive,
  workingDurationShownMs,
} from "@t3tools/client-runtime/state/models";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import {
  countFinishedPipelineSegments,
  mergePipelineParentStatus,
  pipelineStepLabelWithoutAttempt,
  type PipelineProgressStatus,
} from "@t3tools/client-runtime/state/pipeline-nesting";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  layoutThreadListV2RowMenuActions,
  resolveThreadListV2ProviderDrivers,
  resolveThreadListV2SnoozeGateExpiryMs,
  resolveThreadListV2SnoozeMenuSelection,
  resolveThreadListV2SnoozePresets,
  resolveThreadListV2Status,
  resolveThreadListV2SwipeActions,
  resolveThreadSwipeButtons,
  hasDefaultThreadSwipes,
  type ThreadSwipePreferences,
  threadHasUnseenCompletion,
  type ThreadListMenuAction,
  type ThreadListMenuGroup,
  type ThreadListV2Variant,
} from "@t3tools/client-runtime/state/thread-list";
import {
  listedThreadGroups,
  type ThreadGroupRow,
} from "@t3tools/client-runtime/state/thread-groups";
import type { ThreadListProvider } from "@t3tools/client-runtime/state/thread-list-environments";
import {
  providerInstanceNameLabel,
  type ThreadRowProviderInstance,
} from "@t3tools/client-runtime/state/thread-provider-instance";
import type { EnvironmentThreadSearchMatch } from "@t3tools/client-runtime/state/thread-search";
import { canSnooze } from "@t3tools/client-runtime/state/thread-settled";
import { shouldRecedeThreadListRow } from "@t3tools/client-runtime/state/thread-status";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import {
  isDefaultSidebarRowLayout,
  MOBILE_DEFAULT_STORED_LAYOUT,
  type SidebarRowLayout,
} from "@t3tools/client-runtime/thread-row-layout";
import {
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ThreadGroup,
} from "@t3tools/contracts";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { findSearchTokenRanges, splitSearchText } from "@t3tools/shared/paletteSearch";
import { msg, part, plural, type Msg } from "gt-i18n";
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
import { LinearAgentBadge } from "../linearAgent/LinearAgentIndicator.tsx";
import { useLinearAgentLink } from "../../state/linearAgent.ts";
import { JiraAgentBadge } from "../jiraAgent/JiraAgentIndicator.tsx";
import { useJiraAgentLink } from "../../state/jiraAgent.ts";
import { environmentThreadShells, warmThread } from "../../state/threads.ts";
import { type MenuEntry, ContextMenu } from "../../ui/ContextMenu.tsx";
import { Icon, preloadIcons } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { type SwipeActionSpec, SwipeActions } from "../../ui/SwipeActions.tsx";
import { ProjectFavicon } from "../../ui/ProjectFavicon.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { alert, chooseOption, copyText } from "../../ui/uikit.ts";
import { ProviderIcon, ProviderInstanceIcon } from "../modelPicker/ProviderIcon.tsx";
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
  pipelineThreadRowsAreEqual,
  resolvePipelineRowStatus,
  type PipelineSegment,
  type PipelineThreadListItem,
  type PipelineThreadRowListItem,
  type ThreadRowStatus,
} from "./threadListPipelines.ts";
import { threadPrBadge } from "./threadPrBadge.ts";
import { rememberActiveThreadSearch } from "./threadSearchHistory.ts";
import {
  renderThreadRowToken,
  ThreadRowLines,
  type ThreadRowItemContent,
  TITLE_TEXT_LAYOUT,
} from "./ThreadRowLines.tsx";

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
const TOP_ROW_LAYOUT = { flexDirection: "row" as const, alignItems: "flex-start" as const, gap: 8 };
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
const ATTENTION_LABEL_LAYOUT = { marginLeft: 4, flexShrink: 1, maxWidth: 120 } as const;
// Padding cancelled by negative margin grows the touch target without moving the bar.
const PIPELINE_PROGRESS_LAYOUT = {
  flexDirection: "row" as const,
  alignItems: "center" as const,
  gap: 6,
  marginTop: -6,
  marginBottom: -6,
  paddingTop: 6,
  paddingBottom: 6,
};
const PIPELINE_SEGMENTS_LAYOUT = { flex: 1, flexDirection: "row" as const, gap: 2 };
const PIPELINE_SEGMENT_LAYOUT = { flex: 1, height: 4 } as const;
const PIPELINE_CARD_PROGRESS_INSET_LAYOUT = { marginTop: 8, paddingLeft: TITLE_INSET } as const;
const PIPELINE_CARD_PROGRESS_FLUSH_LAYOUT = { marginTop: 8 } as const;
const PIPELINE_SLIM_PROGRESS_LAYOUT = { marginTop: 4 } as const;
const STEP_TITLE_ROW_LAYOUT = { flexDirection: "row" as const } as const;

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
  readonly rowLayout: SidebarRowLayout;
  readonly threadSwipes: ThreadSwipePreferences;
  readonly selected: boolean;
  readonly selectionMode: boolean;
  readonly multiSelected: boolean;
  readonly onStartMultiSelect: (thread: EnvironmentThreadShell) => void;
  readonly onToggleMultiSelect: (thread: EnvironmentThreadShell) => void;
  /** Shows or hides a pipeline's steps (`environmentId:threadId`) or its earlier attempts (`…#earlier`). */
  readonly onTogglePipeline: (key: string) => void;
  /** The list is the sidebar of an expanded split view, on the drawer surface. */
  readonly sidebarPane: boolean;
  /** The thread's environment is checking in, so the row can be out of date. */
  readonly syncing?: boolean;
}

export function sameProjects(
  left: ReadonlyArray<EnvironmentProject> | undefined,
  right: ReadonlyArray<EnvironmentProject> | undefined,
) {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  return left.every((project, index) => project === right[index]);
}

function threadRowContextsEqual(left: ThreadRowContext, right: ThreadRowContext) {
  return (Object.keys(left) as Array<keyof ThreadRowContext>).every((key) =>
    // The fallback lists are rebuilt whenever any project changes; their projects are not.
    key === "projectIconFallbacks"
      ? sameProjects(left.projectIconFallbacks, right.projectIconFallbacks)
      : left[key] === right[key],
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

const TRIAGE_ACTION_IDS = new Set(["select", "settle", "snooze", "unsettle", "unsnooze"]);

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
  readonly label: string | Msg;
  readonly icon: string;
  readonly color: (theme: Theme) => string;
};

const CONNECTION_STATUS = { icon: "wifi.slash", color: (theme: Theme) => theme.muted };

const STATUS_BY_STATUS: Partial<Record<ThreadRowStatus, StatusEntry>> = {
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
  queued: {
    label: msg({ context: "thread status" })`Queued`,
    icon: "clock",
    color: (theme) => theme.muted,
  },
  waiting: {
    label: msg({ context: "thread status" })`Waiting`,
    icon: "circle.dashed.inset.filled",
    color: (theme) => theme.muted,
  },
  stuck: {
    label: msg({ context: "thread status" })`Possibly stuck`,
    icon: "exclamationmark.circle",
    color: (theme) => theme.warningForeground,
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
    ...Object.values(ENVIRONMENT_MACHINE_SYMBOLS).map((name) => ({
      name,
      size: 13,
      color: tone.tertiary,
    })),
  ]);
}

type StatusThread = Parameters<typeof resolvePipelineRowStatus>[0] &
  Pick<EnvironmentThreadShell, "goal" | "runtime" | "titleRegeneration">;

/** What a list row adds to its thread's own state: a pipeline's steps, or stalled background work. */
type RowPipelineState = Pick<
  PipelineThreadListItem,
  "possiblyStuck" | "stepStatus" | "suppressUnseenDone"
>;

function resolveRowStatus(thread: StatusThread, pipeline: RowPipelineState | undefined) {
  return mergePipelineParentStatus(
    resolvePipelineRowStatus(thread, pipeline?.possiblyStuck === true),
    pipeline?.stepStatus ?? null,
  );
}

/** What a card shows of its thread's state; the list row and the Thread rows preview share it. */
function threadCardStatus(
  thread: StatusThread,
  wokeAt: string | null,
  { selected, syncing = false, multiSelected }: CardContext,
  pipeline?: RowPipelineState,
) {
  const status = resolveRowStatus(thread, pipeline);
  const isUnread =
    status === "ready" &&
    pipeline?.suppressUnseenDone !== true &&
    threadHasUnseenCompletion(thread);
  const showsWoke = status === "ready" && wokeAt !== null;
  const busy = status === "preparing" || status === "working" || status === "waiting";
  // A stuck row asks for a look, so it never recedes.
  const recede =
    status !== "stuck" &&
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
        : resolveThreadWorkingStartedAt(thread),
    showsTimer: busy,
    recede,
    muteTitle:
      status === "ready" &&
      recede &&
      !multiSelected &&
      !syncing &&
      thread.titleRegeneration == null,
    // The card dims while its thread is busy.
    fade: busy && !selected,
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
    <Text fontSize={13} fontWeight="bold" color={props.color} style={props.style}>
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
  | "projectIconFallbacks"
  | "environmentLabel"
  | "machine"
  | "providers"
  | "providerInstance"
  | "searchMatch"
  | "searchQuery"
  | "rowLayout"
  | "selected"
  | "syncing"
> & { readonly multiSelected?: boolean };

type ThreadPrBadge = NonNullable<ReturnType<typeof threadPrBadge>>;

/** What a listed card reads and does beyond drawing its thread. */
interface ThreadCardLive {
  readonly hostPressure: ThreadHostPressureNote | null;
  readonly linearLink: ReturnType<typeof useLinearAgentLink>;
  readonly jiraLink: ReturnType<typeof useJiraAgentLink>;
  readonly onOpenPullRequest: (pr: ThreadPrBadge) => void;
  readonly onOpenIssues: (() => void) | undefined;
  readonly onAcknowledgeWoke: () => void;
  /** On a pipeline's parent whose status is a step's: the badge opens that step. */
  readonly attention: RowAttention | null;
}

interface RowAttention {
  /** The step's name, shown after the status; unset when no step has a thread yet. */
  readonly label: string | undefined;
  readonly onPress: () => void;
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
  readonly pipeline?: RowPipelineState;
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
    historyDrivers: resolveThreadListV2ProviderDrivers(thread, context.providers).slice(0, -1),
    nameLabel: providerInstanceNameLabel({
      provider: instance.driverKind,
      iconUrl,
      displayName: instance.displayName,
      showBadge: instance.showBadge,
    }),
  };
}

const SLIM_ISSUES_TOKEN = { id: "issues", form: null, key: "issues" } as const;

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
  status: ThreadRowStatus,
  theme: Theme,
  tone: ThreadRowTone,
) {
  const rawStatus = resolveThreadListV2Status(thread);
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
  const card = threadCardStatus(thread, props.wokeAt, context, props.pipeline);
  const attention = live?.attention ?? null;
  const pr = threadPrBadge(thread);
  const outline = props.outline;
  const provider = threadCardProvider(thread, context);
  const fadeOpacity = card.fade ? FADE_OPACITY : 1;
  const fadeStyle = card.fade ? OPACITY_DIM_STYLE : OPACITY_FULL_STYLE;
  const hostPressure = live?.hostPressure ?? null;
  const linearLink = live?.linearLink ?? null;
  const jiraLink = live?.jiraLink ?? null;
  const project = context.project;
  const tone = props.tone ?? themeRowStyles(theme).screenTone;
  const statusColor =
    tone.status ?? (card.showsWoke ? theme.working : (card.entry?.color(theme) ?? tone.time));
  return (
    <ThreadRowLines
      layout={outline?.differences.layout ?? context.rowLayout}
      content={{
        tone,
        environmentId: thread.environmentId,
        title: thread.title,
        titleColor: card.muteTitle ? tone.muted : tone.foreground,
        titleDimmed: thread.titleRegeneration != null,
        recede: card.recede,
        fade: card.fade,
        project:
          project === null
            ? null
            : {
                title: project.title,
                workspaceRoot: project.workspaceRoot,
                faviconPath: project.faviconPath,
                projectIcon: project.projectIcon,
              },
        projectIconFallbacks: context.projectIconFallbacks,
        branch: thread.branch,
        isWorktree: Boolean(thread.worktreePath?.trim()),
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
        agents: provider && outline ? { ...provider, historyDrivers: [] } : provider,
        subagents: thread.runningSubagentCount ?? 0,
        timeLabel: props.timeLabel,
      }}
      status={
        card.showsWoke || card.entry !== undefined ? (
          <Pressable
            isUserInteractionEnabled={(card.showsWoke || attention !== null) && live !== undefined}
            onPress={() => {
              if (card.showsWoke) live?.onAcknowledgeWoke();
              else attention?.onPress();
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
            {attentionStepLabel(attention, tone)}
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
        props.hasQueuedMessages ||
        props.pinned ||
        hostPressure !== null ||
        linearLink !== null ||
        jiraLink !== null ? (
          <>
            {linearLink === null ? null : <LinearAgentBadge link={linearLink} />}
            {jiraLink === null ? null : <JiraAgentBadge link={jiraLink} />}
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
      error={threadCardError(thread, card.status, theme, tone)}
      belowTitle={
        context.searchMatch === undefined ? undefined : (
          <View layout={project === null ? SEARCH_FLUSH_LAYOUT : SEARCH_INSET_LAYOUT}>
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
}

/** Names the step a pipeline's attention badge opens, after its status. */
function attentionStepLabel(attention: RowAttention | null, tone: ThreadRowTone) {
  if (attention?.label === undefined) return null;
  return (
    <Text
      fontSize={13}
      color={tone.status ?? tone.muted}
      numberOfLines={1}
      iosRenderer="core-text"
      layout={ATTENTION_LABEL_LAYOUT}
    >
      {`· ${attention.label}`}
    </Text>
  );
}

function pipelineSegmentColor(theme: Theme, status: PipelineProgressStatus): string {
  switch (status) {
    case "completed":
      return theme.done;
    case "running":
      return theme.working;
    case "attention":
      return theme.input;
    case "failed":
      return theme.danger;
    case "stopped":
      return theme.muted;
    case "skipped":
      return themeColorWithAlpha(theme.muted, 0.35);
    case "pending":
      return themeColorWithAlpha(theme.muted, 0.15);
  }
}

/** A pipeline parent's static progress: one segment per step and a done count. Tapping it shows or hides the steps. */
function PipelineProgressLine(props: {
  readonly segments: ReadonlyArray<PipelineSegment>;
  /** Unset while no step has a row to show. */
  readonly expanded: boolean | undefined;
  readonly onToggle: () => void;
  readonly tone: ThreadRowTone;
  readonly theme: Theme;
}) {
  const { theme, tone, expanded } = props;
  return (
    <Pressable
      isUserInteractionEnabled={expanded !== undefined}
      onPress={props.onToggle}
      layout={PIPELINE_PROGRESS_LAYOUT}
    >
      {expanded === undefined ? null : (
        <Icon name={expanded ? "chevron.down" : "chevron.right"} size={10} color={tone.tertiary} />
      )}
      <View layout={PIPELINE_SEGMENTS_LAYOUT}>
        {props.segments.map((segment) => (
          <View
            key={segment.stepId}
            layout={PIPELINE_SEGMENT_LAYOUT}
            style={{ background: pipelineSegmentColor(theme, segment.status), cornerRadius: 2 }}
          />
        ))}
      </View>
      <Text fontSize={11} color={tone.tertiary}>
        {`${countFinishedPipelineSegments(props.segments)}/${props.segments.length}`}
      </Text>
    </Pressable>
  );
}

/** A quiet rail under the parent's icon with a tick into each step; the last one closes it. */
function PipelineStepConnector(props: {
  readonly left: number;
  readonly last: boolean;
  readonly color: string;
}) {
  const background = { background: props.color };
  return (
    <>
      <View
        isUserInteractionEnabled={false}
        layout={{
          position: "absolute",
          top: 0,
          left: props.left,
          width: 1,
          ...(props.last ? { height: "50%" as const } : { bottom: 0 }),
        }}
        style={background}
      />
      <View
        isUserInteractionEnabled={false}
        layout={{ position: "absolute", top: "50%", left: props.left, width: 10, height: 1 }}
        style={background}
      />
    </>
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
  readonly attention: RowAttention | null;
}) {
  const { card, theme, tone, m, attention } = input;
  const hasStatus = card.showsWoke || card.entry !== undefined;
  const color =
    tone.status ?? (card.showsWoke ? theme.working : (card.entry?.color(theme) ?? tone.time));
  const fadeOpacity = card.fade ? FADE_OPACITY : 1;
  const fadeStyle = card.fade ? OPACITY_DIM_STYLE : OPACITY_FULL_STYLE;
  return (
    <Pressable
      isUserInteractionEnabled={card.showsWoke || attention !== null}
      onPress={() => {
        if (card.showsWoke) input.onAcknowledgeWoke();
        else attention?.onPress();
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
      {attentionStepLabel(attention, tone)}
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
  const card = threadCardStatus(thread, props.wokeAt, context, props.pipeline);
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
          </View>
        )}
        <Text
          fontSize={16}
          lineHeight={TITLE_LINE_HEIGHT}
          fontWeight={card.recede ? "regular" : "medium"}
          color={card.muteTitle ? tone.muted : tone.foreground}
          numberOfLines={2}
          layout={CARD_TITLE_LAYOUT}
          style={
            card.fade || thread.titleRegeneration != null ? OPACITY_DIM_STYLE : OPACITY_FULL_STYLE
          }
        >
          {thread.title}
        </Text>
        <View layout={STATUS_CLUSTER_LAYOUT}>
          {live.linearLink === null ? null : <LinearAgentBadge link={live.linearLink} />}
          {live.jiraLink === null ? null : <JiraAgentBadge link={live.jiraLink} />}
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
            attention: live.attention,
          })}
        </View>
      </View>
      {context.searchMatch === undefined ? null : (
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
                name={ENVIRONMENT_MACHINE_SYMBOLS[context.machine]}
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
  readonly item: PipelineThreadRowListItem;
  readonly context: ThreadRowContext;
}

export function threadRowsEqual(left: ThreadRowData, right: ThreadRowData): boolean {
  return (
    pipelineThreadRowsAreEqual(left.item, right.item) &&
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
  const pipelineRow = item.item;
  // Steps follow their parent's shelf, so they offer none of the shelf actions.
  const nested = pipelineRow.nested === true;
  const snoozedRow = item.item.snoozed;
  const project = context.project;
  const canOperate = context.canOperate;
  const denied = context.operateDenied;
  // Until the host answers, only settle, snooze and their undo are offered: they can queue.
  const triageOnly = !denied && !canOperate;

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

  const outline = item.item.outline;

  const handleAction = (id: string): void | Promise<boolean> => {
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
        const { actions, snoozeGateNow } = resolveSwipeActions();
        const menu = resolveSnoozeMenu(actions, snoozeGateNow);
        if (!menu) return;
        void chooseOption(
          m(msg("Snooze until")),
          menu.entries.map((entry) => ({
            title: [entry.title, entry.subtitle].filter(Boolean).join(" · "),
            selected: false,
          })),
        ).then((index) => {
          const entry = menu.entries[index];
          if (entry) void handleAction(entry.id);
        });
        return;
      }
      case "snooze:custom":
        return Actions.chooseCustomSnooze().then((snoozedUntil) =>
          snoozedUntil === undefined ? false : Actions.snoozeThread(thread, snoozedUntil),
        );
    }
    if (id.startsWith("group:join:")) {
      const groupId = id.slice("group:join:".length);
      const group = listedThreadGroups(
        appAtomRegistry.get(environmentThreadShells.threadShellsAtom),
      ).find((candidate) => candidate.id === groupId);
      if (group) joinThreadGroup(thread, group);
      return;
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
    const canGroupThreads = canOperate && config?.settings.threadGroupsEnabled === true;
    const threadGroups = canGroupThreads
      ? listedThreadGroups(appAtomRegistry.get(environmentThreadShells.threadShellsAtom))
      : [];
    const snoozeEntries = resolveSnoozeMenu(swipeActions, snoozeGateNow)?.entries ?? [];
    if (nested) return triageOnly ? [] : nestedStepMenu(thread, context, regenerating, m);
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
      canGroupThreads,
      threadGroups,
      resolve: m,
    });
    return triageOnly ? filterMenu(menu, (id) => TRIAGE_ACTION_IDS.has(id)) : menu;
  };

  const customButtons = hasDefaultThreadSwipes(context.threadSwipes)
    ? null
    : resolveThreadSwipeButtons(
        resolveSwipeActions().actions,
        context.threadSwipes,
        thread,
        canOperate,
        context.pinningSupported,
      );
  const canSwipe =
    !nested &&
    (customButtons?.primary !== null || customButtons.secondary !== null) &&
    (canOperate || (triageOnly && TRIAGE_ACTION_IDS.has(resolveSwipeActions().actions.primary)));
  const swipeActionSpecs = (): SwipeActionSpec[] => {
    if (!canSwipe) return [];
    const { actions: defaults, snoozeGateNow } = resolveSwipeActions();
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
                items: resolveSnoozeMenu(defaults, snoozeGateNow)?.entries ?? [],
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
  const selectionCheckbox = selectionMode ? (
    <View
      layout={SELECTION_CHECKBOX_LAYOUT}
      style={{
        cornerRadius: 11,
        background: multiSelected ? theme.primary : undefined,
        borderColor: multiSelected ? theme.primary : theme.variables["--color-secondary-border"],
      }}
    >
      {multiSelected ? <Icon name="checkmark" size={12} color={theme.primaryForeground} /> : null}
    </View>
  ) : null;

  const hostPressure = useThreadHostPressureNote(thread.environmentId, thread.id);
  const linearLink = useLinearAgentLink(
    thread.environmentId,
    thread.id,
    thread.pipeline?.stepId === null ? (thread.pipeline?.runId ?? null) : null,
  );
  const jiraLink = useJiraAgentLink(
    thread.environmentId,
    thread.id,
    thread.pipeline?.stepId === null ? (thread.pipeline?.runId ?? null) : null,
  );
  const projectTitle = project?.title ?? "";
  const openThreadShell = (target: EnvironmentThreadShell) => {
    rememberActiveThreadSearch();
    const release = warmThread({ environmentId: target.environmentId, threadId: target.id });
    selectSplitDetail<DetailRoutes, "Thread">(navigation, splitRole, "Thread", {
      environmentId: target.environmentId,
      threadId: target.id,
      title: target.title,
      subtitle: projectTitle,
    });
    // The thread screen's readers hold the subscription by then.
    setTimeout(release, 1000);
  };
  const openThread = () => openThreadShell(thread);
  const firstIssue = thread.issues?.[0];
  // One linked issue opens it; several open the thread, which lists them.
  const openIssues =
    firstIssue === undefined
      ? undefined
      : () => {
          if (thread.issues?.length !== 1) return openThread();
          navigation.push("Issue", {
            environmentId: thread.environmentId,
            projectId: firstIssue.projectId,
            tracker: firstIssue.tracker,
            host: firstIssue.host,
            scope: firstIssue.scope,
            issueKey: firstIssue.key,
            title: firstIssue.title,
          });
        };
  const live: ThreadCardLive = {
    hostPressure,
    linearLink,
    jiraLink,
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
    attention: rowAttention(pipelineRow, resolveRowStatus(thread, pipelineRow), () => {
      if (!selectionMode) openThreadShell(pipelineRow.attentionTarget ?? thread);
    }),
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
  const folderCard = inFolder
    ? threadCardStatus(thread, item.item.wokeAt, context, pipelineRow)
    : null;
  const syncDimmed =
    context.syncing === true &&
    (folderCard?.syncDimmed ?? resolveRowStatus(thread, pipelineRow) === "ready");
  const syncStyle = syncDimmed ? OPACITY_SYNC_STYLE : OPACITY_FULL_STYLE;
  const usesCustomLayout =
    variant === "card" &&
    !isDefaultSidebarRowLayout(context.rowLayout, MOBILE_DEFAULT_STORED_LAYOUT);
  const showsSlimIssues =
    variant !== "card" &&
    firstIssue !== undefined &&
    !context.rowLayout.hidden.some((token) => token.id === "issues");
  const grouped = outline !== undefined;
  const cardLayout = grouped
    ? sidebarPane
      ? SIDEBAR_GROUP_CARD_CONTAINER_LAYOUT
      : GROUP_CARD_CONTAINER_LAYOUT
    : variant === "card"
      ? sidebarPane
        ? SIDEBAR_CARD_CONTAINER_LAYOUT
        : CARD_CONTAINER_LAYOUT
      : null;
  const progress =
    pipelineRow.pipelineProgress === undefined ? null : (
      <PipelineProgressLine
        segments={pipelineRow.pipelineProgress}
        expanded={pipelineRow.pipelineExpanded}
        onToggle={() => context.onTogglePipeline(`${thread.environmentId}:${thread.id}`)}
        tone={tone}
        theme={theme}
      />
    );
  const statusCard =
    folderCard ?? (nested ? threadCardStatus(thread, null, context, pipelineRow) : null);
  const slimLayout = sidebarPane ? SIDEBAR_SLIM_CONTAINER_LAYOUT : SLIM_CONTAINER_LAYOUT;
  const stepInset = slimLayout.paddingLeft;
  const slimRowLayout = inFolder
    ? sidebarPane
      ? SIDEBAR_FOLDER_ROW_LAYOUT
      : FOLDER_ROW_LAYOUT
    : nested
      ? // Steps start where the parent's title does, with a rail under its icon.
        { ...slimLayout, paddingLeft: stepInset + TITLE_INSET }
      : slimLayout;
  const earlierAttemptLabel =
    pipelineRow.earlierAttempt === undefined
      ? null
      : pipelineStepLabelWithoutAttempt(pipelineRow.stepLabel ?? thread.title);
  const slimTitle = (text: string, shrinks = false) => (
    <Text
      fontSize={16}
      lineHeight={TITLE_LINE_HEIGHT}
      fontWeight={inFolder && !folderCard?.recede ? "medium" : "regular"}
      color={tone.status ?? (inFolder && !folderCard?.muteTitle ? tone.foreground : tone.muted)}
      numberOfLines={1}
      iosRenderer="core-text"
      {...(shrinks ? { layout: FLEX_SHRINK_ONE_LAYOUT } : {})}
      style={regenerating || folderCard?.fade ? OPACITY_DIM_STYLE : OPACITY_FULL_STYLE}
    >
      {text}
    </Text>
  );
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
              pipeline: pipelineRow,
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
            pipeline: pipelineRow,
          },
          theme,
          m,
        )
      )
    ) : (
      <View
        layout={slimRowLayout}
        style={pipelineRow.earlierAttempt === undefined ? syncStyle : OPACITY_DIM_STYLE}
      >
        {nested ? (
          <PipelineStepConnector
            left={stepInset + PROJECT_ICON_SIZE / 2}
            last={pipelineRow.isLastStep === true}
            color={sidebarPane ? theme.drawerBorder : theme.border}
          />
        ) : null}
        {selectionCheckbox}
        {nested || inFolder || project === null ? null : (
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
        <View layout={FLEX_ONE_LAYOUT}>
          {earlierAttemptLabel === null ? (
            slimTitle(nested ? (pipelineRow.stepLabel ?? thread.title) : thread.title)
          ) : (
            // The step name truncates first so the attempt number stays readable.
            <View layout={STEP_TITLE_ROW_LAYOUT}>
              {slimTitle(earlierAttemptLabel, true)}
              {slimTitle(` · ${m(msg`attempt ${{ attempt: pipelineRow.earlierAttempt }}`)}`)}
            </View>
          )}
          {progress === null ? null : (
            <View layout={PIPELINE_SLIM_PROGRESS_LAYOUT}>{progress}</View>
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
        {statusCard !== null ? (
          renderStatusControl({
            card: statusCard,
            environmentId: thread.environmentId,
            timeLabel: item.timeLabel,
            tone,
            theme,
            m,
            onAcknowledgeWoke: live.onAcknowledgeWoke,
            attention: folderCard === null ? null : live.attention,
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

  const cardProgress =
    progress === null ? null : (
      <View
        layout={
          project === null && !grouped
            ? PIPELINE_CARD_PROGRESS_FLUSH_LAYOUT
            : PIPELINE_CARD_PROGRESS_INSET_LAYOUT
        }
      >
        {progress}
      </View>
    );
  const bodyWithSelection =
    selectionMode && cardLayout ? (
      <View layout={cardLayout} style={syncStyle}>
        <View layout={SELECTION_WRAP_LAYOUT}>
          <View layout={SELECTION_CHECKBOX_WRAP_LAYOUT}>{selectionCheckbox}</View>
          <View layout={FLEX_ONE_LAYOUT}>
            {body}
            {cardProgress}
          </View>
        </View>
      </View>
    ) : cardLayout ? (
      <View layout={cardLayout} style={syncStyle}>
        {body}
        {cardProgress}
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
        return handleAction(id) ?? Promise.resolve(false);
      }}
    >
      <ContextMenu items={menuItems} onSelect={(id) => void handleAction(id)}>
        {row}
      </ContextMenu>
    </SwipeActions>
  );
}

/** The muted row ending a run's steps: how many earlier attempts there are, and a way to show them. */
function EarlierAttemptsRow(props: {
  readonly fold: NonNullable<PipelineThreadListItem["earlierFold"]>;
  readonly isLastStep: boolean;
  readonly context: ThreadRowContext;
}) {
  const theme = useTheme();
  const m = useMessages();
  const rowStyles = themeRowStyles(theme);
  const { fold, context } = props;
  const sidebarPane = context.sidebarPane;
  const tone = sidebarPane ? rowStyles.sidebarTone : rowStyles.screenTone;
  const slimLayout = sidebarPane ? SIDEBAR_SLIM_CONTAINER_LAYOUT : SLIM_CONTAINER_LAYOUT;
  const count = fold.count;
  return (
    <Pressable
      onPress={() => context.onTogglePipeline(fold.foldKey)}
      style={sidebarPane ? rowStyles.sidebarBg : rowStyles.screenBg}
      {...(sidebarPane ? { layout: SIDEBAR_ROW_LAYOUT } : {})}
    >
      <View layout={{ ...slimLayout, gap: 6, paddingLeft: slimLayout.paddingLeft + TITLE_INSET }}>
        <PipelineStepConnector
          left={slimLayout.paddingLeft + PROJECT_ICON_SIZE / 2}
          last={props.isLastStep}
          color={sidebarPane ? theme.drawerBorder : theme.border}
        />
        <Icon
          name={fold.expanded ? "chevron.down" : "chevron.right"}
          size={10}
          color={tone.tertiary}
        />
        <Text fontSize={14} color={tone.tertiary} numberOfLines={1} iosRenderer="core-text">
          {m(
            msg`${plural({ count }, { one: part`${{ count }} earlier attempt`, other: part`${{ count }} earlier attempts` })}`,
          )}
        </Text>
      </View>
    </Pressable>
  );
}

function ThreadListRowOrFold(props: ThreadRowData) {
  const fold = props.item.item.earlierFold;
  return fold === undefined ? (
    <ThreadListRowView {...props} />
  ) : (
    <EarlierAttemptsRow
      fold={fold}
      isLastStep={props.item.item.isLastStep === true}
      context={props.context}
    />
  );
}

export const ThreadListRow = memo(ThreadListRowOrFold, threadRowsEqual);

/** On a pipeline's parent whose status is a step's, the status opens the step that needs the user. */
function rowAttention(
  row: PipelineThreadListItem,
  status: ThreadRowStatus,
  onPress: () => void,
): RowAttention | null {
  const badge =
    row.nested !== true &&
    row.attentionTarget !== undefined &&
    row.stepStatus != null &&
    row.stepStatus !== "working" &&
    status === row.stepStatus;
  return badge ? { label: row.attentionLabel, onPress } : null;
}

/** A step is part of its run: no archive, delete, settle, snooze or pin of its own. */
function nestedStepMenu(
  thread: EnvironmentThreadShell,
  context: ThreadRowContext,
  regenerating: boolean,
  m: MessageResolver,
): MenuEntry[] {
  const actions: RowMenuAction[] = [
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
    ...(thread.latestRun?.completedAt != null && threadRuntimeCanArchive(thread.runtime)
      ? [{ id: "mark-unread", title: m(msg("Mark unread")), image: "envelope.badge" }]
      : []),
    ...(context.titleRegenerationSupported
      ? [
          {
            id: "regenerate-title",
            title: regenerating ? m(msg("Regenerating…")) : m(msg("Regenerate title")),
            image: "arrow.clockwise",
            disabled: regenerating,
          },
        ]
      : []),
  ];
  return actions.map(toMenuEntry);
}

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

function prColor(theme: Theme, pr: NonNullable<ReturnType<typeof threadPrBadge>>) {
  if (pr.state === null || pr.isDraft) return theme.muted;
  return pr.state === "open" ? theme.online : pr.state === "closed" ? theme.closed : theme.merged;
}

/** apps/mobile's row menu, nested the way it nests it on iOS. */
function threadRowMenu(input: {
  readonly thread: EnvironmentThreadShell;
  readonly variant: ThreadListV2Variant;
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
    ...(thread.latestRun?.completedAt != null && threadRuntimeCanArchive(thread.runtime)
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
  const layout = (parts: Parameters<typeof layoutThreadListV2RowMenuActions<RowMenuAction>>[0]) =>
    layoutThreadListV2RowMenuActions<RowMenuAction>(parts, m).map(toMenuEntry);
  if (input.snoozed) {
    return layout({
      ...shared,
      direct: [{ id: "unsnooze", title: m(msg("Wake thread")), image: "clock" }, ...quickTail],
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
    direct: [
      {
        id: "settle",
        title: m(msg({ context: "verb, thread action" })`Settle`),
        image: "checkmark",
      },
      ...snooze,
      ...pin,
      ...quickTail,
    ],
    organize: [...organizeBase, ...reorder],
    trailing: trailingWithArchive,
  });
  // The snooze submenu lists the same choices as the swipe's.
  return entries.map((entry) =>
    entry.id === "snooze" ? { ...entry, children: input.snoozeEntries } : entry,
  );
}
