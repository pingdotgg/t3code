import type { ThreadGroupRow } from "@t3tools/client-runtime/state/thread-groups";
import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  resolveThreadAutoMergeMenuState,
  type ThreadAutoMergeTarget,
} from "@t3tools/client-runtime/thread-pull-request-compatibility";
import { AsyncResult } from "effect/reactivity";
import * as Haptics from "expo-haptics";
import * as Dialog from "../../components/ui/Dialog";
import type { ThreadRowProviderInstance } from "./thread-provider-instance";
import {
  THREAD_LIST_FOLDER_ROW_CONTENT_CLASS_NAME,
  THREAD_LIST_GROUP_INSETS,
  THREAD_LIST_GROUP_RAIL_LIGHT_OPACITY,
  THREAD_LIST_ROW_CONTENT_CLASS_NAME,
  THREAD_LIST_ROW_CONTENT_STYLE,
  THREAD_LIST_ROW_DIVIDER_CLASS_NAME,
  THREAD_LIST_ROW_DURATION_FONT_WEIGHT,
  THREAD_LIST_ROW_STATUS_FONT_CLASS_NAME,
  THREAD_LIST_SIDEBAR_FOLDER_ROW_CONTENT_CLASS_NAME,
  THREAD_LIST_SIDEBAR_ROW_STYLE,
  THREAD_LIST_SLIM_ROW_CONTENT_STYLE,
  selectedThreadRowColors,
  getThreadListNewBranchMenuTitle,
  getThreadListRowAppearance,
  getThreadListRowIconSizing,
} from "./thread-list-row-appearance";
import { RowPressable } from "../../components/ui/RowPressable";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadArrangementOpenAtom } from "../../state/thread-order";
import { staleThreadRowEnvironmentIdsAtom, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AuthSourceControlWriteScope,
  DEFAULT_BOT_NAME,
  effectiveBotName,
} from "@t3tools/contracts";
import { hasArmedAutoMergePullRequest } from "@t3tools/shared/threadPullRequests";
import {
  botNativeIosSfSymbol,
  buildMobileBotSupervisionPatch,
  isMobileBotSupervisionEligible,
  isMobileThreadSupervisedByBot,
} from "../bot/bot.logic";

function useBotSupervisionState(
  environmentId: EnvironmentId | null,
  thread: Pick<
    EnvironmentThreadShell,
    "id" | "archivedAt" | "lineage" | "handoff" | "settledOverride" | "settledAt"
  >,
): "supervised" | "paused" | null {
  return useAtomValue(environmentServerConfigsAtom, (configs) => {
    if (environmentId === null) return null;
    const settings = configs.get(environmentId)?.settings;
    if (!settings || !isMobileBotSupervisionEligible(thread, settings)) {
      return null;
    }
    return isMobileThreadSupervisedByBot(thread.id, settings) ? "supervised" : "paused";
  });
}

function useBotDisplayName(environmentId: EnvironmentId | null): string {
  return useAtomValue(environmentServerConfigsAtom, (configs) => {
    if (environmentId === null) return DEFAULT_BOT_NAME;
    const settings = configs.get(environmentId)?.settings;
    return effectiveBotName(settings?.botName);
  });
}

function useBotMenuIcon(environmentId: EnvironmentId | null): string {
  return useAtomValue(environmentServerConfigsAtom, (configs) => {
    if (environmentId === null) return "cat";
    const settings = configs.get(environmentId)?.settings;
    return botNativeIosSfSymbol(settings?.botIcon);
  });
}
import { useVisibleSecondClock } from "./use-visible-second-clock";
import type { ThreadMoveDestination } from "./threadOrder";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentThreadSearchMatch } from "@t3tools/client-runtime/state/thread-search";
import {
  formatWorkingDurationLabel,
  resolveThreadProviderStack,
  resolveThreadWorkingStartedAt,
  workingDurationShownMs,
} from "@t3tools/client-runtime/state/models";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ThreadGroup,
} from "@t3tools/contracts";
import { toServerClock } from "@t3tools/client-runtime/clock";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { canSnooze, type SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import { shouldRecedeThreadListRow } from "@t3tools/client-runtime/state/thread-status";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import type { MenuAction } from "@react-native-menu/menu";
import { StackActions, useNavigation } from "@react-navigation/native";
import { msg, useGT, useMessages, plural, part, type Msg } from "gt-react-native";
import {
  memo,
  useCallback,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  Platform,
  Pressable,
  Text as RNText,
  useWindowDimensions,
  View,
  type GestureResponderEvent,
  type TextLayoutEvent,
} from "react-native";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";

import type { ThreadListProvider } from "../../state/thread-list-environments";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { projectDisplayKind } from "@t3tools/shared/projectPresentation";
import { useProjectPresentation } from "../../lib/useProjectPresentation";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import {
  resolveThreadSwipeButtons,
  type ProjectFolderDot,
  type ThreadListGroupHeading,
  type ThreadListProjectFolderListItem,
  type ThreadListProjectFolderMoreListItem,
  type ThreadListVariant,
  type ThreadSwipePreferences,
} from "@t3tools/client-runtime/state/thread-list";
import type { HomeProjectScope } from "../home/homeThreadList";
import { ProviderInstanceIcon, providerInstanceNameLabel } from "../../components/ProviderIcon";
import { useNowAfter } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { copyThreadReference } from "../../lib/copyThreadReference";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { flattenThemeColor, themeColorWithAlpha } from "../../lib/mobileTheme";
import { useControlTheme } from "../../components/ui/useControlTheme";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import {
  pendingDraftBranchNeedsRefs,
  resolvePendingDraftBranch,
} from "../../state/pending-new-tasks-model";
import { useBranches } from "../../state/queries";
import { useNewTaskProjectDefaults } from "./use-new-task-project-defaults";
import {
  presentThreadLinkedPullRequests,
  resolveThreadPrBadgeAction,
  type ThreadPrPresentation,
} from "../../state/thread-pr-presentation";
import { useThreadPr } from "../../state/use-thread-pr";
import { useSwipeRowDormant } from "../home/swipe-row-activation";
import { ThreadSwipeable } from "../home/thread-swipe-actions";
import { buildThreadTitleRegenerationMenuItems } from "./thread-title-regeneration-menu";
import { useCanMoveThreadWorkspace } from "./useThreadWorkspace";
import { canTurnThreadIntoProject, turnThreadIntoProject } from "./turnThreadIntoProject";
import {
  addThreadToNewGroup,
  joinThreadGroup,
  removeThreadFromGroup,
  renameThreadGroup,
  runThreadGroupHeadingAction,
  ungroupThreadGroup,
  type ThreadGroupHeadingChoice,
} from "./threadGroupActions";
import type { BulkThreadListHandlers } from "./ThreadListSelectionBar";
import { threadGroupPinnable } from "@t3tools/client-runtime/state/thread-groups";
import { threadCanArchive } from "../home/threadArchive";
import {
  threadCanChangeProject,
  threadCanStartHandoff,
} from "@t3tools/client-runtime/state/peerLinks";
import { useThreadContextMenuLayout } from "./thread-context-menu-layout";
import type { ThreadContextMenuItemId } from "./threadContextMenuLayout";
import {
  THREAD_LIST_SETTLED_PAGE_COUNT,
  threadListShowMoreAccessibilityLabel,
  resolveThreadListSnoozeGateExpiryMs,
  resolveThreadListSnoozeMenuSelection,
  resolveThreadListSnoozePresets,
  threadHasUnseenCompletion,
  resolveThreadListRowStatus,
  resolveThreadListStatus,
  resolveThreadListSwipeActions,
  filterThreadListRowMenuActions,
  layoutThreadListRowMenuActions,
  threadListRowAccessibilityLabel,
  type ThreadListStatus,
} from "./threadList";
import { QueuedMessageIcon } from "./queued-message-icon";
import { shouldFadeThreadRow } from "./thread-row-emphasis";
import { ThreadSearchMatchExcerpt } from "./thread-search-match";
import {
  ThreadHostPressureIcon,
  showThreadHostPressureNote,
  useThreadHostPressureNote,
} from "./ThreadHostPressureIcon";
import { useScaledTextRole } from "../settings/appearance/useScaledTextRole";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { pullRequestStatus } from "../pull-requests/pullRequestStatus";
import {
  resolveFolderSidebarRowLayout,
  resolveSidebarRowLines,
  type SidebarRowLayout,
  type SidebarRowToken,
} from "@t3tools/client-runtime/thread-row-layout";

interface StatusLabel {
  // Null when the icon and timer carry the status on their own.
  readonly label: string | Msg | null;
  readonly icon: AppSymbolName;
  readonly className: string;
  readonly iconTintClassName: string;
}
const STATUS_LABEL_BY_STATUS: Partial<Record<ThreadListStatus, StatusLabel>> = {
  connecting: {
    label: msg({ context: "connection status" })`Connecting`,
    icon: "wifi.slash",
    className: "text-foreground-muted",
    iconTintClassName: "accent-foreground-muted",
  },
  reconnecting: {
    label: msg({ context: "connection status" })`Reconnecting`,
    icon: "wifi.slash",
    className: "text-foreground-muted",
    iconTintClassName: "accent-foreground-muted",
  },
  offline: {
    label: msg({ context: "connection status" })`Offline`,
    icon: "wifi.slash",
    className: "text-foreground-muted",
    iconTintClassName: "accent-foreground-muted",
  },
  approval: {
    label: msg({ context: "thread status, waiting for approval" })`Approval`,
    icon: "exclamationmark.shield.fill",
    className: "text-warning-foreground",
    iconTintClassName: "accent-warning-foreground",
  },
  input: {
    label: msg({ context: "thread status, waiting for user input" })`Input`,
    icon: "questionmark.circle.fill",
    className: "text-adaptive-indigo-600-300",
    iconTintClassName: "accent-adaptive-indigo-600-300",
  },
  action: {
    label: msg({
      context: "thread status, the agent waits until the user does something outside the thread",
    })`Needs you`,
    icon: "person.crop.circle.badge.exclamationmark.fill",
    className: "text-adaptive-indigo-600-300",
    iconTintClassName: "accent-adaptive-indigo-600-300",
  },
  request: {
    label: msg({ context: "thread status, a guest request is waiting" })`Request`,
    icon: "person.fill",
    className: "text-adaptive-fuchsia-600-300",
    iconTintClassName: "accent-adaptive-fuchsia-600-300",
  },
  preparing: {
    label: msg({ context: "thread status, its workspace is being set up" })`Setting up`,
    icon: "circle.dashed",
    className: "text-adaptive-sky-600-400",
    iconTintClassName: "accent-adaptive-sky-600-400",
  },
  working: {
    label: msg({ context: "thread status" })`Working`,
    icon: "circle.dashed",
    className: "text-adaptive-sky-600-400",
    iconTintClassName: "accent-adaptive-sky-600-400",
  },
  waiting: {
    label: msg({ context: "thread status" })`Waiting`,
    icon: "circle.dashed.inset.filled",
    className: "text-foreground-muted",
    iconTintClassName: "accent-foreground-muted",
  },
  failed: {
    label: msg({ context: "thread status" })`Failed`,
    icon: "exclamationmark.circle.fill",
    className: "text-danger-foreground",
    iconTintClassName: "accent-danger-foreground",
  },
  limited: {
    label: msg({ context: "thread status, usage limit reached" })`Limited`,
    icon: "exclamationmark.circle.fill",
    className: "text-warning-foreground",
    iconTintClassName: "accent-warning-foreground",
  },
};
// Android's Tabler glyphs fill 20 of their 24 units (the filled alarm only 18), so Android draws a
// size up to match SF Symbols.
const STATUS_ICON_SIZE = Platform.OS === "android" ? (13 * 24) / 20 : 13;
const WOKE_ICON_SIZE = Platform.OS === "android" ? (13 * 24) / 18 : 13;
/** A row whose environment is checking in, so its content can be out of date. */
const SYNC_DIMMED_STYLE = { opacity: 0.76 } as const;
const FADED_CARD_STYLE = { opacity: 0.55 } as const;
const DONE_STATUS_LABEL: StatusLabel = {
  label: msg({ context: "thread status, turn finished" })`Done`,
  icon: "checkmark.circle.fill",
  className: "text-adaptive-emerald-700-300",
  iconTintClassName: "accent-adaptive-emerald-700-300",
};
const AUTO_MERGE_STATUS_LABEL: StatusLabel = {
  label: msg("Auto-merge"),
  icon: PullRequestGlyph.merged,
  className: "text-adaptive-violet-600-400",
  iconTintClassName: "accent-adaptive-violet-600-400",
};

// DM Sans has no tabular figures, so a ticking timer in it reflows the row every second.
const TABULAR_DURATION_STYLE = {
  fontFamily: Platform.OS === "ios" ? "System" : "sans-serif",
  fontWeight: THREAD_LIST_ROW_DURATION_FONT_WEIGHT,
  fontVariant: ["tabular-nums"],
} as const;

// The surrounding text line owns the height. The button extends into the row padding.
const THREAD_ROW_ACTION_CLASS_NAME = cn(
  "flex-row items-center gap-1",
  Platform.OS === "android"
    ? "-mx-2 -my-[24px] min-h-[48px] min-w-[48px] justify-center px-2"
    : "-m-2.5 p-2.5",
);

function ThreadListDuration(props: {
  readonly environmentId: EnvironmentId;
  readonly startedAt: string | null;
  readonly leadingSpace: boolean;
}) {
  const messages = useMessages();
  const startedAtMs = Date.parse(props.startedAt ?? "");
  const active = Number.isFinite(startedAtMs);
  const shownMs = useVisibleSecondClock(active, (nowMs) =>
    active ? workingDurationShownMs(toServerClock(props.environmentId, nowMs) - startedAtMs) : 0,
  );
  if (!active) return null;
  return (
    <>
      {props.leadingSpace ? " " : null}
      <RNText style={TABULAR_DURATION_STYLE}>
        {formatWorkingDurationLabel(shownMs, messages)}
      </RNText>
    </>
  );
}

/** The status a row with `status` shows, or undefined when it shows none. */
export function threadRowStatusLabel(
  status: ThreadListStatus,
  options: {
    readonly goalActive: boolean;
    readonly unread: boolean;
    readonly autoMerge?: boolean | undefined;
  },
): StatusLabel | undefined {
  if (status === "waiting" && options.autoMerge) {
    return AUTO_MERGE_STATUS_LABEL;
  }
  const label = STATUS_LABEL_BY_STATUS[status];
  if (label && status === "working" && options.goalActive) {
    return { ...label, label: msg({ context: "thread status, working toward a goal" })`Goal` };
  }
  return label ?? (options.unread ? DONE_STATUS_LABEL : undefined);
}

export type ThreadRowStatusValue =
  | { readonly kind: "woke"; readonly onDismiss: () => void }
  | {
      readonly kind: "run";
      readonly label: StatusLabel;
      /** When the timer after the label started, or null for no timer. */
      readonly timerStartedAt: string | null;
    };

/** A thread row's run status, shared by the thread list and the Thread rows preview. */
export function ThreadRowStatus(props: {
  readonly environmentId: EnvironmentId;
  readonly selected: boolean;
  readonly value: ThreadRowStatusValue;
  readonly iconSize?: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const { selected, value } = props;
  const statusIconSize = props.iconSize ?? STATUS_ICON_SIZE;
  const wokeIconSize =
    props.iconSize !== undefined
      ? Platform.OS === "android"
        ? (props.iconSize * 20) / 18
        : props.iconSize
      : WOKE_ICON_SIZE;
  if (value.kind === "woke") {
    return (
      <Pressable
        className={THREAD_ROW_ACTION_CLASS_NAME}
        accessibilityRole="button"
        accessibilityLabel={gt`Dismiss Woke notification`}
        onPress={value.onDismiss}
        onLongPress={() => undefined}
        style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
      >
        <SymbolView
          name="alarm.fill"
          size={wokeIconSize}
          tintColorClassName={
            selected ? selectedThreadRowColors.iconTintClassName : "accent-adaptive-sky-600-400"
          }
          type="monochrome"
          weight="semibold"
        />
        <Text
          className={cn(
            "text-xs",
            THREAD_LIST_ROW_STATUS_FONT_CLASS_NAME,
            selected ? selectedThreadRowColors.foregroundClassName : "text-adaptive-sky-600-400",
          )}
        >
          {gt({ context: "thread came back from snooze" })`Woke`}
        </Text>
      </Pressable>
    );
  }
  const { label } = value;
  return (
    <View className="flex-row items-center gap-1">
      <SymbolView
        name={label.icon}
        size={statusIconSize}
        tintColorClassName={
          selected ? selectedThreadRowColors.iconTintClassName : label.iconTintClassName
        }
        type="monochrome"
        weight="semibold"
      />
      <Text
        className={cn(
          "text-xs",
          THREAD_LIST_ROW_STATUS_FONT_CLASS_NAME,
          selected ? selectedThreadRowColors.foregroundClassName : label.className,
        )}
      >
        {label.label === null ? null : m(label.label)}
        {value.timerStartedAt === null ? null : (
          <ThreadListDuration
            environmentId={props.environmentId}
            startedAt={value.timerStartedAt}
            leadingSpace={label.label !== null}
          />
        )}
      </Text>
    </View>
  );
}

/** A menu action as a table holds it: its `title` is a `msg()` message until the menu opens. */
type UnresolvedMenuAction = Omit<MenuAction, "title"> & { readonly title: string | Msg };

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

function ThreadListSection(props: {
  readonly label: string;
  readonly pane?: "screen" | "sidebar";
}) {
  const sidebarPane = props.pane === "sidebar";
  const className = cn(
    "mb-1.5 mt-4 flex-row items-center gap-2.5",
    Platform.OS !== "android" && (sidebarPane ? "px-3" : "px-5"),
  );
  const sectionStyle = Platform.OS === "android" ? { paddingHorizontal: 16 } : undefined;
  return (
    <View className={className} style={sectionStyle}>
      <Text
        className={cn(
          "text-xs font-t3-medium",
          sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-tertiary",
        )}
      >
        {props.label}
      </Text>
      <View className={cn("h-px flex-1", sidebarPane ? "bg-drawer-border" : "bg-border")} />
    </View>
  );
}

const ThreadListSectionDivider = memo(function ThreadListSectionDivider(props: {
  readonly label: string;
  readonly pane?: "screen" | "sidebar";
}) {
  return <ThreadListSection {...props} />;
});

type ThreadListShelfHeaderProps = {
  readonly count: number;
  readonly disabled?: boolean;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly pane?: "screen" | "sidebar";
};

const TRIAGE_MENU_ACTION_IDS = new Set(["select", "settle", "snooze", "unsettle", "unsnooze"]);

const SHELF_COPY = {
  working: {
    label: msg({ context: "thread list section" })`Working`,
    count: ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} working thread`,
          other: part`${{ count }} working threads`,
        },
      )}`,
    collapse: msg("Collapses the working threads."),
    expand: msg("Expands the working threads."),
  },
  snoozed: {
    label: msg({ context: "thread list section" })`Snoozed`,
    count: ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} snoozed thread`,
          other: part`${{ count }} snoozed threads`,
        },
      )}`,
    collapse: msg("Collapses the snoozed threads."),
    expand: msg("Expands the snoozed threads."),
  },
  settled: {
    label: msg({ context: "thread list section" })`Settled`,
    count: ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} settled thread`,
          other: part`${{ count }} settled threads`,
        },
      )}`,
    collapse: msg("Collapses the settled threads."),
    expand: msg("Expands the settled threads."),
  },
} as const;

function ThreadListShelfHeader(
  props: ThreadListShelfHeaderProps & { readonly kind: keyof typeof SHELF_COPY },
) {
  const m = useMessages();
  const copy = SHELF_COPY[props.kind];
  const sidebarPane = props.pane === "sidebar";
  const textToneClassName = sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-muted";
  return (
    <Pressable
      accessibilityHint={m(props.expanded ? copy.collapse : copy.expand)}
      accessibilityLabel={m(copy.count({ count: props.count }))}
      accessibilityRole="button"
      accessibilityState={{
        disabled: props.disabled,
        expanded: props.expanded,
      }}
      className={cn("min-h-8 flex-row items-center gap-2", sidebarPane ? "px-3" : "px-5")}
      disabled={props.disabled}
      onPress={props.onToggle}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <Text
        className={cn("min-w-0 flex-1 text-xs font-t3-medium", textToneClassName)}
        numberOfLines={1}
      >
        {m(copy.label)}
      </Text>
      <Text className={cn("shrink-0 text-xs tabular-nums", textToneClassName)}>{props.count}</Text>
      <SymbolView
        name="chevron.down"
        size={12}
        tintColorClassName={
          sidebarPane ? "accent-drawer-foreground-muted" : "accent-foreground-muted"
        }
        type="monochrome"
        style={{ transform: [{ rotate: props.expanded ? "0deg" : "-90deg" }] }}
      />
    </Pressable>
  );
}

export const ThreadListWorkingShelfHeader = memo(function ThreadListWorkingShelfHeader(
  props: ThreadListShelfHeaderProps,
) {
  return <ThreadListShelfHeader {...props} kind="working" />;
});

export const ThreadListSnoozedShelfHeader = memo(function ThreadListSnoozedShelfHeader(
  props: ThreadListShelfHeaderProps,
) {
  return <ThreadListShelfHeader {...props} kind="snoozed" />;
});

export const ThreadListSettledShelfHeader = memo(function ThreadListSettledShelfHeader(
  props: ThreadListShelfHeaderProps,
) {
  return <ThreadListShelfHeader {...props} kind="settled" />;
});

const FOLDER_DOT_CLASS_NAME: Record<ProjectFolderDot, string> = {
  attention: "bg-warning-foreground",
  failed: "bg-danger-foreground",
  unread: "bg-adaptive-emerald-600-400",
  working: "bg-adaptive-sky-600-400",
};

const ThreadListProjectFolderHeader = memo(function ThreadListProjectFolderHeader(props: {
  readonly scope: HomeProjectScope;
  readonly collapsed: boolean;
  readonly hiddenCount: number;
  readonly dot: ProjectFolderDot | null;
  readonly disabled?: boolean;
  readonly pane?: "screen" | "sidebar";
  readonly onToggle: (folderKey: string) => void;
  readonly targetProject?: EnvironmentProject | undefined;
  readonly onNewThreadInProject?: ((project: EnvironmentProject) => void) | undefined;
}) {
  const gt = useGT();
  const { scope, targetProject, onNewThreadInProject } = props;
  const project = scope.representative;
  const sidebarPane = props.pane === "sidebar";
  const mutedText = sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-muted";
  const mutedTint = sidebarPane ? "accent-drawer-foreground-muted" : "accent-foreground-muted";
  const folderLabel =
    props.dot === "attention"
      ? gt`${{ project: scope.title }}, needs you`
      : props.dot === "failed"
        ? gt`${{ project: scope.title }}, failed`
        : props.dot === "unread"
          ? gt`${{ project: scope.title }}, done`
          : props.dot === "working"
            ? gt`${{ project: scope.title }}, working`
            : scope.title;
  return (
    <View className={cn("mt-2 flex-row items-center", sidebarPane ? "pl-3 pr-1" : "pl-5 pr-3")}>
      <Pressable
        accessibilityLabel={folderLabel}
        accessibilityRole="button"
        accessibilityState={{ disabled: props.disabled, expanded: !props.collapsed }}
        className="min-h-10 flex-1 flex-row items-center gap-2 pr-2 android:min-h-[48px]"
        disabled={props.disabled}
        onPress={() => props.onToggle(scope.key)}
        style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
      >
        <ProjectFavicon
          environmentId={project.environmentId}
          projectId={project.id}
          faviconPath={project.faviconPath}
          projectIcon={project.projectIcon}
          size={20}
          projectTitle={project.title}
          workspaceRoot={project.workspaceRoot}
          fallbackProjects={groupIconFallbacks(scope.projects, project)}
        />
        <Text
          className={cn(
            "min-w-0 flex-1 text-base font-t3-medium",
            sidebarPane ? "text-drawer-foreground" : "text-foreground",
          )}
          numberOfLines={1}
        >
          {scope.title}
        </Text>
        {props.dot ? (
          <View className={cn("h-1.5 w-1.5 rounded-full", FOLDER_DOT_CLASS_NAME[props.dot])} />
        ) : null}
        {props.collapsed && props.hiddenCount > 0 ? (
          <Text className={cn("shrink-0 text-xs tabular-nums", mutedText)}>
            {props.hiddenCount}
          </Text>
        ) : null}
      </Pressable>
      {targetProject && onNewThreadInProject ? (
        <Pressable
          accessibilityLabel={gt`New thread in ${{ project: scope.title }}`}
          accessibilityRole="button"
          className="h-10 w-8 items-center justify-center android:h-[48px] android:w-[48px]"
          onPress={() => onNewThreadInProject(targetProject)}
          style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
        >
          <SymbolView name="plus" size={14} tintColorClassName={mutedTint} type="monochrome" />
        </Pressable>
      ) : null}
      <Pressable
        accessibilityElementsHidden
        importantForAccessibility="no"
        className="h-10 w-7 items-center justify-center android:h-[48px] android:w-[40px]"
        disabled={props.disabled}
        onPress={() => props.onToggle(scope.key)}
        style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
      >
        <SymbolView
          name="chevron.down"
          size={12}
          tintColorClassName={mutedTint}
          type="monochrome"
          style={{ transform: [{ rotate: props.collapsed ? "-90deg" : "0deg" }] }}
        />
      </Pressable>
    </View>
  );
});

const GROUP_RAIL_ELBOW_WIDTH = 8;
const GROUP_RAIL_RADIUS = 4;

/**
 * The web sidebar's group connector: a line under the heading's chevron that branches into the
 * middle of each row with a rounded elbow and ends at the last row's elbow.
 */
function ThreadGroupRail(props: {
  readonly end: boolean;
  readonly active: boolean;
  readonly sidebarPane: boolean;
}) {
  const color = props.sidebarPane ? "border-drawer-foreground" : "border-foreground";
  const opacity =
    useControlTheme().colorScheme === "dark"
      ? { idle: 0.2, active: 0.4 }
      : THREAD_LIST_GROUP_RAIL_LIGHT_OPACITY;
  return (
    <View
      pointerEvents="none"
      importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden
      className={props.sidebarPane ? undefined : THREAD_LIST_GROUP_INSETS.railClassName}
      style={{
        position: "absolute",
        ...(props.sidebarPane ? { left: THREAD_LIST_SIDEBAR_ROW_STYLE.paddingHorizontal } : {}),
        marginLeft: 6,
        top: 0,
        bottom: 0,
        width: GROUP_RAIL_ELBOW_WIDTH,
        opacity: props.active ? opacity.active : opacity.idle,
      }}
    >
      {props.end ? null : (
        <View
          className={color}
          style={{
            position: "absolute",
            left: 0,
            top: "50%",
            marginTop: -GROUP_RAIL_RADIUS,
            bottom: 0,
            borderLeftWidth: 1,
          }}
        />
      )}
      <View
        className={color}
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: GROUP_RAIL_ELBOW_WIDTH,
          height: "50%",
          borderLeftWidth: 1,
          borderBottomWidth: 1,
          borderBottomLeftRadius: GROUP_RAIL_RADIUS,
        }}
      />
    </View>
  );
}

const GROUP_MENU_ACTION_IDS = {
  rename: "group:rename",
  ungroup: "group:ungroup",
  pin: "group:pin",
  settle: "group:settle",
  wake: "group:wake",
  snooze: "group:snooze",
} as const;

/** The bulk thread actions a group heading's Pin, Settle, Snooze and Wake run. */
export type ThreadGroupHeadingActions = Pick<
  BulkThreadListHandlers,
  | "pinThreads"
  | "unpinThreads"
  | "settleThreads"
  | "unsettleThreads"
  | "snoozeThreads"
  | "unsnoozeThreads"
>;

/**
 * A thread group's heading: toggles its rows, and long press or ⋯ pins, settles, snoozes,
 * renames or ungroups it.
 */
export const ThreadListGroupHeader = memo(function ThreadListGroupHeader(props: {
  readonly heading: ThreadListGroupHeading;
  readonly sharedWakeLabelText: string | undefined;
  /** Every machine under the heading lets this connection change its threads. */
  readonly canEdit: boolean;
  /** Every machine under the heading supports pinning and lets this connection change threads. */
  readonly canPin: boolean;
  /** Every machine under the heading supports settling and lets this connection triage. */
  readonly canSettle: boolean;
  /** Every machine under the heading supports snoozing and lets this connection triage. */
  readonly canSnooze: boolean;
  /** The snooze choices of the heading's first machine. */
  readonly snoozePresets: ReadonlyArray<SnoozePreset> | undefined;
  readonly snoozePresetSettings: ReadonlyArray<SnoozePresetSetting> | undefined;
  readonly actions: ThreadGroupHeadingActions;
  readonly pane?: "screen" | "sidebar";
  readonly onToggle: (heading: ThreadListGroupHeading) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const t = useUiTranslation();
  const { heading } = props;
  const { projectIconSize } = useThreadRowMetrics();
  const [customSnoozeOpen, setCustomSnoozeOpen] = useState(false);
  const sidebarPane = props.pane === "sidebar";
  const mutedText = sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-muted";
  const mutedTint = sidebarPane ? "accent-drawer-foreground-muted" : "accent-foreground-muted";
  const theme = useUniwindTheme();
  const inactiveNameColor = flattenThemeColor(
    themeColorWithAlpha(
      theme[sidebarPane ? "--color-drawer-foreground" : "--color-foreground"],
      0.25,
    ),
    theme[sidebarPane ? "--color-drawer-foreground-muted" : "--color-foreground-muted"],
  );
  const countLabel = `${heading.count}${heading.partial ? "+" : ""}`;
  const pullRequestLabel = `${heading.pullRequestCount}${heading.partial ? "+" : ""}`;
  const settled = heading.section === "settled";
  const snoozed = heading.section === "snoozed";
  const pinned = heading.section === "pinned";
  const menuActions: MenuAction[] = [
    ...(threadGroupPinnable(heading.section)
      ? [
          {
            id: GROUP_MENU_ACTION_IDS.pin,
            title: pinned ? gt`Unpin group` : gt`Pin group`,
            image: pinned ? "pin.slash" : "pin",
            attributes: { disabled: !props.canPin },
          } satisfies MenuAction,
        ]
      : []),
    {
      id: GROUP_MENU_ACTION_IDS.settle,
      title: settled ? gt`Reopen group` : gt`Settle group`,
      image: settled ? "arrow.uturn.backward" : "checkmark",
      attributes: { disabled: !props.canSettle },
    },
    snoozed
      ? {
          id: GROUP_MENU_ACTION_IDS.wake,
          title: gt`Wake group`,
          image: "clock",
          attributes: { disabled: !props.canSnooze },
        }
      : {
          id: GROUP_MENU_ACTION_IDS.snooze,
          title: gt`Snooze group`,
          image: "clock",
          attributes: { disabled: !props.canSnooze },
          // Native submenus do not inherit the parent's disabled state.
          subactions: [
            ...(props.snoozePresets ?? []).map((preset) => ({
              id: `snooze:${preset.id}`,
              title: preset.label,
              subtitle: preset.whenLabel,
              attributes: { disabled: !props.canSnooze },
            })),
            {
              id: "snooze:custom",
              title: gt({ context: "custom snooze time" })`Custom…`,
              attributes: { disabled: !props.canSnooze },
            },
          ],
        },
    {
      id: GROUP_MENU_ACTION_IDS.rename,
      title: gt`Rename group`,
      image: "pencil",
      attributes: { disabled: !props.canEdit },
    },
    {
      id: GROUP_MENU_ACTION_IDS.ungroup,
      title: gt`Ungroup threads`,
      image: "list.bullet.indent",
      attributes: { disabled: !props.canEdit, destructive: true },
    },
  ];
  const run = (choice: ThreadGroupHeadingChoice) =>
    runThreadGroupHeadingAction(heading, choice, props.actions, messages);
  const onMenuAction = ({ nativeEvent }: { readonly nativeEvent: { readonly event: string } }) => {
    const { event } = nativeEvent;
    if (event === GROUP_MENU_ACTION_IDS.rename) renameThreadGroup(heading.group, messages);
    if (event === GROUP_MENU_ACTION_IDS.ungroup) ungroupThreadGroup(heading.group, messages);
    if (event === GROUP_MENU_ACTION_IDS.pin && props.canPin) run("pin");
    if (event === GROUP_MENU_ACTION_IDS.settle && props.canSettle) run("settle");
    if (event === GROUP_MENU_ACTION_IDS.wake && props.canSnooze) run("wake");
    if (!props.canSnooze) return;
    if (event === "snooze:custom") {
      setCustomSnoozeOpen(true);
      return;
    }
    const selection = resolveThreadListSnoozeMenuSelection({
      event,
      displayedPresets: props.snoozePresets ?? [],
      now: new Date(),
      presets: props.snoozePresetSettings,
      t,
    });
    if (selection._tag === "selected") run({ snoozedUntil: selection.preset.snoozedUntil });
    else if (selection._tag === "expired") {
      Dialog.alert(
        gt`Could not snooze group`,
        gt`That snooze time has passed. Choose another time.`,
      );
    }
  };
  const accessibilityLabel = [
    heading.group.name,
    gt`${plural(
      { count: heading.count },
      {
        one: part`${{ shown: countLabel }} thread`,
        other: part`${{ shown: countLabel }} threads`,
      },
    )}`,
    ...(props.sharedWakeLabelText ? [props.sharedWakeLabelText] : []),
    ...(heading.pullRequestCount > 0 ? [gt`Pull requests: ${{ count: pullRequestLabel }}`] : []),
  ].join(", ");
  return (
    <View
      className={cn(
        "mt-1 flex-row items-center pr-1",
        !sidebarPane && THREAD_LIST_GROUP_INSETS.headingClassName,
      )}
      style={{
        marginLeft: THREAD_LIST_GROUP_INSETS.marginLeft,
        ...(sidebarPane ? { paddingLeft: THREAD_LIST_SIDEBAR_ROW_STYLE.paddingHorizontal } : {}),
      }}
    >
      <Menu
        accessibilityLabel={accessibilityLabel}
        actions={menuActions}
        style={{ minWidth: 0, flex: 1 }}
        onPressAction={onMenuAction}
        shouldOpenOnLongPress
      >
        <Pressable
          accessibilityHint={
            heading.collapsed ? gt`Shows the group's threads.` : gt`Hides the group's threads.`
          }
          accessibilityLabel={accessibilityLabel}
          accessibilityRole="button"
          accessibilityState={{ expanded: !heading.collapsed }}
          className="min-h-[44px] flex-row items-center gap-2 pr-1 android:min-h-[48px]"
          onPress={() => props.onToggle(heading)}
          style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
        >
          {/* As wide as a row's project icon, so the name starts where row titles do. */}
          <View style={{ width: projectIconSize, alignItems: "flex-start" }}>
            <SymbolView
              name="chevron.down"
              size={12}
              tintColorClassName={mutedTint}
              type="monochrome"
              style={{ transform: [{ rotate: heading.collapsed ? "-90deg" : "0deg" }] }}
            />
          </View>
          <Text
            className={cn(
              "min-w-0 flex-1 text-sm font-t3-medium",
              heading.active && (sidebarPane ? "text-drawer-foreground" : "text-foreground"),
            )}
            style={heading.active ? undefined : { color: inactiveNameColor }}
            numberOfLines={1}
          >
            {heading.group.name}
          </Text>
          {heading.dot ? (
            <View className={cn("h-1.5 w-1.5 rounded-full", FOLDER_DOT_CLASS_NAME[heading.dot])} />
          ) : null}
          {props.sharedWakeLabelText ? (
            <View className="shrink-0 flex-row items-center gap-1">
              <SymbolView
                name="clock"
                size={11}
                tintColorClassName="accent-adaptive-sky-600-400"
                type="monochrome"
              />
              <Text className="text-xs text-adaptive-sky-600-400" numberOfLines={1}>
                {props.sharedWakeLabelText}
              </Text>
            </View>
          ) : null}
          {heading.pullRequestCount > 0 ? (
            <View className="shrink-0 flex-row items-center gap-0.5">
              <SymbolView
                name={PullRequestGlyph.pullRequest}
                size={11}
                tintColorClassName={mutedTint}
              />
              <Text className={cn("text-xs tabular-nums", mutedText)}>{pullRequestLabel}</Text>
            </View>
          ) : null}
          <Text className={cn("min-w-3 text-center text-xs tabular-nums", mutedText)}>
            {countLabel}
          </Text>
        </Pressable>
      </Menu>
      <Menu
        accessible
        accessibilityLabel={gt`Group actions for ${{ name: heading.group.name }}`}
        accessibilityRole="button"
        actions={menuActions}
        onPressAction={onMenuAction}
      >
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className="size-[44px] items-center justify-center android:size-[48px]"
        >
          <SymbolView name="ellipsis" size={14} tintColorClassName={mutedTint} type="monochrome" />
        </View>
      </Menu>
      {customSnoozeOpen ? (
        <CustomSnoozeSheet
          onClose={() => setCustomSnoozeOpen(false)}
          onSnooze={(snoozedUntil) => run({ snoozedUntil })}
        />
      ) : null}
    </View>
  );
});

const ThreadListProjectFolderMoreRow = memo(function ThreadListProjectFolderMoreRow(props: {
  readonly folderKey: string;
  readonly hiddenCount: number;
  readonly pane?: "screen" | "sidebar";
  readonly onPress: (folderKey: string) => void;
}) {
  const gt = useGT();
  const sidebarPane = props.pane === "sidebar";
  const count = props.hiddenCount;
  const label =
    count > 0
      ? gt`${plural({ count }, { one: part`Show ${{ count }} more`, other: part`Show ${{ count }} more` })}`
      : gt`Show less`;
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      onPress={() => props.onPress(props.folderKey)}
      className={cn(
        "min-h-9 flex-row items-center gap-2",
        sidebarPane ? "pl-[38px] pr-3" : "pl-[45px] pr-5",
      )}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <SymbolView
        name="chevron.down"
        size={13}
        tintColorClassName={
          sidebarPane ? "accent-drawer-foreground-muted" : "accent-foreground-muted"
        }
        type="monochrome"
        style={{ transform: [{ rotate: count === 0 ? "180deg" : "0deg" }] }}
      />
      <Text
        className={cn(
          "text-sm",
          sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-muted",
        )}
      >
        {label}
      </Text>
    </Pressable>
  );
});

export function renderThreadListProjectFolderRow(input: {
  readonly item: ThreadListProjectFolderListItem | ThreadListProjectFolderMoreListItem;
  readonly scopeByKey: ReadonlyMap<string, HomeProjectScope>;
  readonly resolveNewThreadProject: (scope: HomeProjectScope) => EnvironmentProject | undefined;
  readonly onNewThreadInProject: (project: EnvironmentProject) => void;
  readonly onToggle: (folderKey: string) => void;
  readonly onToggleShowAll: (folderKey: string) => void;
  readonly pane: "screen" | "sidebar";
}) {
  if (input.item.type === "list-project-folder-more") {
    return (
      <ThreadListProjectFolderMoreRow
        folderKey={input.item.folderKey}
        hiddenCount={input.item.hiddenCount}
        onPress={input.onToggleShowAll}
        pane={input.pane}
      />
    );
  }
  const scope = input.scopeByKey.get(input.item.folderKey);
  if (scope === undefined) return null;
  const targetProject = input.resolveNewThreadProject(scope);
  return (
    <ThreadListProjectFolderHeader
      scope={scope}
      collapsed={input.item.collapsed}
      hiddenCount={input.item.hiddenCount}
      dot={input.item.dot}
      disabled={input.item.disabled}
      onToggle={input.onToggle}
      targetProject={targetProject}
      onNewThreadInProject={input.onNewThreadInProject}
      pane={input.pane}
    />
  );
}

export const ThreadListShowMoreRow = memo(function ThreadListShowMoreRow(props: {
  readonly pane?: "screen" | "sidebar";
  readonly hiddenCount: number;
  /** Older settled threads are loading, or their last read failed. */
  readonly state?: "loading" | "failed";
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const sidebarPane = props.pane === "sidebar";
  const nextPageCount = Math.min(props.hiddenCount, THREAD_LIST_SETTLED_PAGE_COUNT);
  const label =
    props.state === "loading"
      ? gt({ context: "older threads are loading" })`Loading`
      : props.state === "failed"
        ? gt`Could not load older threads. Retry`
        : gt`${plural(
            { count: nextPageCount },
            {
              one: part`Show ${{ count: nextPageCount }} more`,
              other: part`Show ${{ count: nextPageCount }} more`,
            },
          )}`;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        props.state === undefined
          ? threadListShowMoreAccessibilityLabel(props.hiddenCount, messages)
          : label
      }
      disabled={props.state === "loading"}
      onPress={props.onPress}
      className={cn("min-h-9 flex-row items-center gap-2.5", sidebarPane ? "px-3" : "px-5")}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      <SymbolView
        name="chevron.down"
        size={14}
        tintColorClassName={
          sidebarPane ? "accent-drawer-foreground-muted" : "accent-foreground-muted"
        }
        type="monochrome"
      />
      <Text
        className={cn(
          "min-w-0 flex-1 text-sm",
          sidebarPane ? "text-drawer-foreground-muted" : "text-foreground-muted",
        )}
      >
        {label}
      </Text>
    </Pressable>
  );
});

const PENDING_TASK_MENU_ACTIONS: UnresolvedMenuAction[] = [
  {
    id: "delete",
    title: msg({ context: "verb, thread action" })`Delete`,
    image: "trash",
    attributes: { destructive: true },
  },
];

const DRAFT_TASK_MENU_ACTIONS: UnresolvedMenuAction[] = [
  {
    id: "delete",
    title: msg({ context: "verb, thread action" })`Discard`,
    image: "trash",
    attributes: { destructive: true },
  },
];

export const ThreadListPendingRow = memo(function ThreadListPendingRow(props: {
  readonly pendingTask: PendingNewTask;
  readonly rowLayout: SidebarRowLayout;
  readonly projectTitle?: string;
  readonly selected?: boolean;
  readonly project: EnvironmentProject | null;
  /** Projects whose icons the row tries, in order, when its own checkout has none. */
  readonly projectIconFallbacks: ReadonlyArray<EnvironmentProject> | undefined;
  readonly environmentLabel: string | null;
  readonly environmentMachine?: EnvironmentMachineKind;
  readonly pane?: "screen" | "sidebar";
  readonly showPendingDivider: boolean;
  readonly showTrailingDivider?: boolean;
  readonly onSelectPendingTask: (pendingTask: PendingNewTask) => void;
  readonly onDeletePendingTask: (pendingTask: PendingNewTask) => void;
  readonly fullSwipeWidth?: number;
  readonly onSwipeableWillOpen: (methods: SwipeableMethods) => void;
  readonly onSwipeableClose: (methods: SwipeableMethods) => void;
  readonly activationKey?: string;
  readonly simultaneousSwipeGesture?: ComponentProps<typeof ThreadSwipeable>["simultaneousWith"];
}) {
  const t = useUiTranslation();

  const { pendingTask, rowLayout, onSelectPendingTask, onDeletePendingTask } = props;
  const projectTitle = props.projectTitle ?? props.project?.title ?? "";
  const { width: windowWidth } = useWindowDimensions();
  const metrics = useThreadRowMetrics();
  const dormant = useSwipeRowDormant(props.activationKey);
  const theme = useUniwindTheme();
  const sidebarPane = props.pane === "sidebar";
  const selected = props.selected ?? false;
  const rowAppearance = getThreadListRowAppearance(theme, sidebarPane, selected);
  const gt = useGT();
  const m = useMessages();
  const isDraft = pendingTask.kind === "draft";
  const deleteLabel = isDraft
    ? gt({ context: "verb, thread action" })`Discard`
    : gt({ context: "verb, thread action" })`Delete`;
  const handleDelete = useCallback(
    () => onDeletePendingTask(pendingTask),
    [onDeletePendingTask, pendingTask],
  );
  const deleteAction = useMemo(
    () => ({
      accessibilityLabel: isDraft
        ? gt`Discard ${{ title: pendingTask.title }}`
        : gt`Delete ${{ title: pendingTask.title }}`,
      destructive: true,
      icon: "trash" as const,
      label: deleteLabel,
      onPress: handleDelete,
    }),
    [deleteLabel, gt, handleDelete, isDraft, pendingTask.title],
  );
  const projectCwd = props.project?.workspaceRoot || null;
  // Drafts only; the reads are shared per-project atoms, and queued rows skip them.
  const projectDefaults = useNewTaskProjectDefaults(isDraft ? props.project : null);
  const draftDefaults = {
    canChooseWorkspace: !projectDefaults.isScratch,
    defaultMode: projectDefaults.defaultWorkspaceMode,
    defaultModeSettled: projectDefaults.defaultWorkspaceModeSettled,
  };
  const draftBranchRefs = useBranches({
    environmentId: pendingTask.environmentId,
    cwd:
      isDraft && pendingDraftBranchNeedsRefs(pendingTask.draft, draftDefaults) ? projectCwd : null,
  });
  const branch = isDraft
    ? resolvePendingDraftBranch({
        draft: pendingTask.draft,
        defaults: draftDefaults,
        isGitRepo: draftBranchRefs.data?.isRepo ?? true,
        branches: draftBranchRefs.data?.refs ?? [],
        projectCwd,
      })
    : pendingTask.branch;

  const handleMenuAction = useCallback(
    ({ nativeEvent }: { readonly nativeEvent: { readonly event: string } }) => {
      if (nativeEvent.event === "delete") onDeletePendingTask(pendingTask);
    },
    [onDeletePendingTask, pendingTask],
  );

  const projectPresentation = useProjectPresentation();
  const showProjectIcon =
    props.project != null &&
    (projectDisplayKind(props.project) === "group"
      ? projectPresentation.showGroupIcons
      : projectPresentation.showRepositoryIcons);
  const rowItemContent: ThreadRowItemContent = {
    environmentId: pendingTask.environmentId,
    title: pendingTask.title,
    titleClassName: cn(
      "text-base font-t3-medium",
      selected ? selectedThreadRowColors.foregroundClassName : rowAppearance.foregroundClassName,
    ),
    project: props.project ? { ...props.project, title: projectTitle } : null,
    showProjectIcon,
    projectIconFallbacks: props.projectIconFallbacks,
    branch: branch ?? null,
    isWorktree: false,
    issues: undefined,
    pr: null,
    environmentLabel: props.environmentLabel,
    environmentMachine: props.environmentMachine,
    agents: null,
    subagents: 0,
    timeLabel: "",
    metrics,
    tone: {
      text: selected
        ? selectedThreadRowColors.mutedForegroundClassName
        : rowAppearance.tertiaryForegroundClassName,
      icon: selected
        ? selectedThreadRowColors.mutedIconTintClassName
        : rowAppearance.tertiaryIconTintClassName,
      mutedIcon: rowAppearance.mutedIconTintClassName,
      time: selected
        ? selectedThreadRowColors.foregroundClassName
        : rowAppearance.tertiaryForegroundClassName,
      providerSurfaceColor: rowAppearance.providerIconSurfaceColor,
    },
  };
  const draftStatus = isDraft ? (
    <View className="flex-row items-center gap-1" style={{ minHeight: metrics.titleLineHeight }}>
      <SymbolView
        name="square.and.pencil"
        size={metrics.statusIconSize}
        tintColorClassName={
          selected ? selectedThreadRowColors.iconTintClassName : "accent-adaptive-amber-700-300"
        }
        type="monochrome"
        weight="semibold"
      />
      <Text
        className={cn(
          "text-xs",
          THREAD_LIST_ROW_STATUS_FONT_CLASS_NAME,
          selected ? selectedThreadRowColors.foregroundClassName : "text-adaptive-amber-700-300",
        )}
      >
        {t("Draft")}
      </Text>
    </View>
  ) : undefined;
  const rowContent = (
    <ThreadRowLines
      content={rowItemContent}
      layout={rowLayout}
      status={draftStatus}
      belowTitle={
        !isDraft ? (
          <Text
            className={cn(
              "text-xs",
              selected
                ? selectedThreadRowColors.foregroundClassName
                : rowAppearance.tertiaryForegroundClassName,
            )}
          >
            {t("Sends on reconnect")}
          </Text>
        ) : null
      }
    />
  );

  return (
    <>
      {props.showPendingDivider ? (
        <ThreadListSectionDivider
          label={gt({ context: "section of tasks not yet sent" })`Unsent`}
          pane={props.pane}
        />
      ) : null}
      <ThreadSwipeable
        dormant={dormant}
        threadKey={pendingTask.key}
        backgroundColor={rowAppearance.swipeBackgroundColor}
        containerStyle={rowAppearance.swipeContainerStyle}
        enableTrackpadSwipe
        fullSwipeAction="primary"
        fullSwipeWidth={props.fullSwipeWidth ?? windowWidth - 32}
        listAnimatesLayout
        onDelete={handleDelete}
        onSwipeableClose={props.onSwipeableClose}
        onSwipeableWillOpen={props.onSwipeableWillOpen}
        primaryAction={deleteAction}
        secondaryAction={null}
        resetKey={pendingTask.key}
        simultaneousWith={props.simultaneousSwipeGesture}
        threadTitle={pendingTask.title}
      >
        {() => (
          <Menu
            actions={(isDraft ? DRAFT_TASK_MENU_ACTIONS : PENDING_TASK_MENU_ACTIONS).map(
              (action) => ({
                ...action,
                title: m(action.title),
              }),
            )}
            onPressAction={handleMenuAction}
            shouldOpenOnLongPress
          >
            <RowPressable
              accessibilityHint={
                isDraft
                  ? gt`Opens the draft in the new task composer. Swipe left to discard.`
                  : gt`Sends when the environment reconnects. Opens the task for editing. Swipe left to delete.`
              }
              accessibilityLabel={pendingTask.title}
              accessibilityRole="button"
              accessibilityState={{ selected: props.selected ?? false }}
              key={pendingTask.key}
              className={rowAppearance.className}
              interactionClassName={rowAppearance.interactionClassName}
              interactionOpacity={rowAppearance.interactionOpacity}
              onPress={() => onSelectPendingTask(pendingTask)}
              style={rowAppearance.cardStyle}
            >
              {sidebarPane ? (
                rowContent
              ) : (
                <View>
                  <View
                    className={THREAD_LIST_ROW_CONTENT_CLASS_NAME}
                    style={THREAD_LIST_ROW_CONTENT_STYLE}
                  >
                    {rowContent}
                  </View>
                  {props.showTrailingDivider !== false &&
                  THREAD_LIST_ROW_DIVIDER_CLASS_NAME !== null ? (
                    <View className={THREAD_LIST_ROW_DIVIDER_CLASS_NAME} />
                  ) : null}
                </View>
              )}
            </RowPressable>
          </Menu>
        )}
      </ThreadSwipeable>
    </>
  );
});

export const ThreadListRow = memo(function ThreadListRow(props: {
  readonly outline?: ThreadGroupRow | undefined;
  /** The last row under its group's heading: the connector ends here. */
  readonly groupEnd?: boolean;
  /** The group holds the selected thread, which brightens its connector. */
  readonly groupActive?: boolean;
  readonly thread: EnvironmentThreadShell;
  readonly variant: ThreadListVariant;
  readonly hasQueuedMessages?: boolean;
  readonly snoozed?: boolean;
  readonly pinned?: boolean;
  readonly wokeAt: string | null;
  readonly snoozeWakeLabelText?: string;
  readonly timeLabel: string;
  readonly snoozePresetMinute: string | undefined;
  readonly resolvedSnoozePresets: ReadonlyArray<SnoozePreset> | undefined;
  readonly project: EnvironmentProject | null;
  /** Projects whose icons the row tries, in order, when its own checkout has none. */
  readonly projectIconFallbacks: ReadonlyArray<EnvironmentProject> | undefined;
  readonly providers: ReadonlyArray<ThreadListProvider> | undefined;
  readonly providerInstance: ThreadRowProviderInstance | null;
  readonly environmentLabel: string | null;
  readonly environmentMachine?: EnvironmentMachineKind;
  readonly rowLayout: SidebarRowLayout;
  readonly threadSwipes?: ThreadSwipePreferences;
  readonly folderRowsMultiline?: boolean;
  readonly pane?: "screen" | "sidebar";
  readonly showTrailingDivider?: boolean;
  readonly selected?: boolean;
  readonly selectionMode?: boolean;
  readonly multiSelected?: boolean;
  readonly onStartMultiSelect?: (thread: EnvironmentThreadShell) => void;
  readonly onToggleMultiSelect?: (thread: EnvironmentThreadShell) => void;
  readonly fullSwipeWidth?: number;
  readonly onSelectThread: (thread: EnvironmentThreadShell) => void;
  readonly onOpenThreadPullRequests: (
    thread: EnvironmentThreadShell,
    pr: ThreadPrPresentation,
  ) => void;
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
  readonly settlementSupported: boolean;
  readonly snoozeSupported: boolean;
  readonly snoozePresets: ReadonlyArray<SnoozePresetSetting> | undefined;
  readonly pinningSupported: boolean;
  readonly autoSettleOptOutSupported: boolean;
  readonly titleRegenerationSupported: boolean;
  readonly canOperateThread: boolean;
  readonly triageOnly: boolean;
  readonly canShareWithGuest: boolean;
  readonly canMoveThreads: boolean;
  /** The thread's machine has Thread groups on and this connection may change its threads. */
  readonly canGroupThreads?: boolean;
  /** Every machine in the thread's current group lets this connection change its threads. */
  readonly canEditThreadGroup?: boolean;
  /** The listed groups by name, for Add to group. */
  readonly threadGroups?: ReadonlyArray<ThreadGroup>;
  readonly reorderSupported?: boolean;
  readonly onMoveThread?: (
    thread: EnvironmentThreadShell,
    direction: ThreadMoveDestination,
  ) => void;
  readonly canMoveUp?: boolean;
  readonly canMoveDown?: boolean;
  readonly onSwipeableWillOpen: (methods: SwipeableMethods) => void;
  readonly onSwipeableClose: (methods: SwipeableMethods) => void;
  readonly activationKey?: string;
  readonly searchMatch?: EnvironmentThreadSearchMatch;
  readonly searchQuery?: string;
  readonly simultaneousSwipeGesture?: ComponentProps<typeof ThreadSwipeable>["simultaneousWith"];
  /** A sample row in the layout editor: no swipe actions, context menu, or live lookups. */
  readonly preview?: boolean;
}) {
  const { width: windowWidth } = useWindowDimensions();
  const t = useUiTranslation();
  const projectPresentation = useProjectPresentation();
  const metrics = useThreadRowMetrics();
  const gt = useGT();
  const m = useMessages();
  const {
    thread,
    variant,
    rowLayout,
    onSelectThread,
    onOpenThreadPullRequests,
    onDeleteThread,
    onRenameThread,
    onRegenerateThreadTitle,
    onNewThreadOnBranch,
    onSettleThread,
    onSnoozeThread,
    onUnsnoozeThread,
    onUnsettleThread,
    onArchiveThread,
    onPinThread,
    onUnpinThread,
    onSetThreadAutoSettle,
    onMoveThread,
    onStartMultiSelect,
    onToggleMultiSelect,
  } = props;
  const snoozedRow = props.snoozed === true;
  const pinnedRow = props.pinned === true;
  const selectionMode = props.selectionMode === true;
  const multiSelected = selectionMode && props.multiSelected === true;
  const inFolder = variant === "folder";
  const folderMultiline = inFolder && props.folderRowsMultiline !== false;
  const usesRowLayout = variant === "card" || Boolean(props.outline) || folderMultiline;
  const folderRowLayout = useMemo(
    () => (folderMultiline ? resolveFolderSidebarRowLayout(rowLayout) : rowLayout),
    [folderMultiline, rowLayout],
  );
  const dormant = useSwipeRowDormant(props.activationKey);

  const providerIconUrl = useMemo(
    () =>
      props.providers?.find(
        (candidate) =>
          candidate.instanceId ===
          (thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId),
      )?.iconUrl,
    [thread.runtime?.providerInstanceId, thread.modelSelection.instanceId, props.providers],
  );

  const providerInstance = props.providerInstance;
  const providerNameLabel = providerInstance
    ? providerInstanceNameLabel({
        provider: providerInstance.driverKind,
        iconUrl: providerIconUrl,
        displayName: providerInstance.displayName,
        showBadge: providerInstance.showBadge,
      })
    : null;
  const livePr = useThreadPr(props.preview ? null : thread);
  const pr = props.preview ? presentThreadLinkedPullRequests(thread.pullRequests, m) : livePr;
  const prBadgeLabel = pr ? resolveThreadPrBadgeAction(pr, m).accessibilityLabel : null;
  const handleOpenPullRequests = useCallback(() => {
    if (pr) onOpenThreadPullRequests(thread, pr);
  }, [onOpenThreadPullRequests, pr, thread]);

  const theme = useUniwindTheme();
  const sidebarPane = props.pane === "sidebar";
  const selected = props.selected === true;
  const grouped = props.outline !== undefined;
  const rowAppearance = getThreadListRowAppearance(theme, sidebarPane, selected);

  const swipeContainerStyle =
    grouped && rowAppearance.swipeContainerStyle
      ? { ...rowAppearance.swipeContainerStyle, marginVertical: 0 }
      : rowAppearance.swipeContainerStyle;

  const rawStatus = resolveThreadListStatus(thread);
  const status = resolveThreadListRowStatus(thread);
  const isUnread = status === "ready" && threadHasUnseenCompletion(thread);
  const showsWoke = status === "ready" && props.wokeAt !== null;
  const liveSyncing = useAtomValue(staleThreadRowEnvironmentIdsAtom, (ids) =>
    ids.has(thread.environmentId),
  );
  const syncing = !props.preview && liveSyncing;
  const statusEntry = threadRowStatusLabel(status, {
    goalActive: thread.goal?.status === "active",
    // A completion read from rows that are still checking in can be old news.
    unread: isUnread && !syncing,
    autoMerge: hasArmedAutoMergePullRequest(thread.pullRequests),
  });
  const statusLabel = statusEntry && {
    ...statusEntry,
    label: statusEntry.label === null ? null : m(statusEntry.label),
  };
  const recede = shouldRecedeThreadListRow({
    status,
    isUnread,
    isWoke: showsWoke,
    isActive: false,
    isSelected: selected,
  });
  const fadeCard = shouldFadeThreadRow({ status, selected });
  const livePendingSync = useAtomValue(
    threadEnvironment.pendingSyncAtom(thread.environmentId),
    (threads) => threads.has(thread.id),
  );
  const pendingSync = !props.preview && livePendingSync;
  // Busy rows already fade, and rows that ask for something or wait to send stay clear.
  const syncDimmed = syncing && status === "ready" && !pendingSync;
  const isRegeneratingTitle = thread.titleRegeneration != null;
  const pendingLabel = gt({ context: "thread waiting to sync with its environment" })`Pending`;
  const timeLabel = pendingSync ? pendingLabel : props.timeLabel;
  const { snoozeWakeLabelText } = props;
  const liveHostPressure = useThreadHostPressureNote(thread.environmentId, thread.id);
  const hostPressure = props.preview ? null : liveHostPressure;
  const firstIssue = thread.issues?.[0];
  const issueCount = thread.issues?.length ?? 0;
  const issueBadgeLabel =
    issueCount === 1 && firstIssue
      ? gt`Open issue ${{ key: firstIssue.displayKey }}`
      : issueCount > 1
        ? gt`${plural(
            { count: issueCount },
            {
              one: part`${{ count: issueCount }} linked issue`,
              other: part`${{ count: issueCount }} linked issues`,
            },
          )}`
        : null;
  const baseAccessibilityLabel = threadListRowAccessibilityLabel(
    {
      title: thread.title,
      variant,
      woke: !pendingSync && showsWoke,
      statusLabel: pendingSync ? undefined : (statusLabel?.label ?? undefined),
      timeLabel,
      snoozeWakeLabel: snoozedRow && !pendingSync ? snoozeWakeLabelText : undefined,
      providerNameLabel,
      hasQueuedMessages: props.hasQueuedMessages === true,
      regeneratingTitle: isRegeneratingTitle,
    },
    m,
  );
  const rowAccessibilityLabel =
    hostPressure === null
      ? baseAccessibilityLabel
      : `${baseAccessibilityLabel}, ${hostPressure.title}`;

  const visitThread = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  const markThreadUnread = useAtomCommand(threadEnvironment.markUnread, { reportFailure: false });
  const setAutoMergeSettle = useAtomCommand(threadEnvironment.setPullRequestAutoMergeSettle, {
    reportFailure: false,
  });
  const updateServerSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const canUpdateBotSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(props.preview ? null : thread.environmentId),
  );
  const canWriteSourceControl = useEnvironmentScope(
    props.preview ? null : thread.environmentId,
    AuthSourceControlWriteScope,
  );
  const environmentCapabilities = useAtomValue(environmentServerConfigsAtom, (configs) =>
    props.preview ? null : (configs.get(thread.environmentId)?.environment.capabilities ?? null),
  );
  const botSupervisionState = useBotSupervisionState(
    props.preview ? null : thread.environmentId,
    thread,
  );
  const botName = useBotDisplayName(props.preview ? null : thread.environmentId);
  const botMenuIcon = useBotMenuIcon(props.preview ? null : thread.environmentId);
  const handleAcknowledgeWoke = useCallback(() => {
    if (selectionMode) {
      onToggleMultiSelect?.(thread);
      return;
    }
    if (props.preview || props.wokeAt === null) return;
    void visitThread({
      environmentId: thread.environmentId,
      input: { threadId: thread.id, visitedAt: props.wokeAt },
    });
  }, [onToggleMultiSelect, props.preview, props.wokeAt, selectionMode, thread, visitThread]);
  // VoiceOver cannot focus buttons inside the accessible row.
  const rowAccessibilityActions = useMemo(
    () => [
      ...(prBadgeLabel && !props.preview
        ? [{ name: "openPullRequests", label: prBadgeLabel }]
        : []),
      ...(issueBadgeLabel && !props.preview
        ? [{ name: "openIssues", label: issueBadgeLabel }]
        : []),
      ...(showsWoke && !pendingSync && !props.preview
        ? [{ name: "dismissWoke", label: gt`Dismiss Woke notification` }]
        : []),
      ...(hostPressure ? [{ name: "hostPressure", label: hostPressure.title }] : []),
    ],
    [gt, hostPressure, issueBadgeLabel, pendingSync, prBadgeLabel, props.preview, showsWoke],
  );

  const handleDelete = useCallback(() => onDeleteThread(thread), [onDeleteThread, thread]);
  const handleRename = useCallback(() => onRenameThread(thread), [onRenameThread, thread]);
  const { canOperateThread, triageOnly, canShareWithGuest } = props;
  const canContinueElsewhere = props.canMoveThreads && threadCanStartHandoff(thread.handoff);
  const canMoveWorkspace =
    useCanMoveThreadWorkspace(thread.environmentId) &&
    thread.workspace === undefined &&
    threadCanChangeProject(thread) &&
    thread.archivedAt === null;
  const navigation = useNavigation();
  const handleOpenIssues = useCallback(() => {
    if (issueCount === 1 && firstIssue) {
      navigation.dispatch(
        StackActions.push("Issue", {
          environmentId: String(thread.environmentId),
          projectId: String(firstIssue.projectId),
          tracker: firstIssue.tracker,
          host: firstIssue.host,
          scope: firstIssue.scope,
          issueKey: firstIssue.key,
        }),
      );
      return;
    }
    onSelectThread(thread);
  }, [firstIssue, issueCount, navigation, onSelectThread, thread]);
  const handleRegenerateTitle = useCallback(
    () => onRegenerateThreadTitle(thread),
    [onRegenerateThreadTitle, thread],
  );
  const handleSettle = useCallback(() => onSettleThread(thread), [onSettleThread, thread]);
  const [customSnoozeOpen, setCustomSnoozeOpen] = useState(false);
  // Recycling changes identity without remounting; clear local UI directly because equality may skip the render closure.
  const rowIdentity = `${thread.environmentId}:${thread.id}`;
  const [boundIdentity, setBoundIdentity] = useState(rowIdentity);
  if (boundIdentity !== rowIdentity) {
    setBoundIdentity(rowIdentity);
    setCustomSnoozeOpen(false);
  }
  const handleSnooze = useCallback(
    (snoozedUntil: string) => onSnoozeThread(thread, snoozedUntil),
    [onSnoozeThread, thread],
  );
  const handleUnsnooze = useCallback(() => onUnsnoozeThread(thread), [onUnsnoozeThread, thread]);
  const handleUnsettle = useCallback(() => onUnsettleThread(thread), [onUnsettleThread, thread]);
  const handlePin = useCallback(() => onPinThread(thread), [onPinThread, thread]);
  const handleUnpin = useCallback(() => onUnpinThread(thread), [onUnpinThread, thread]);
  const handleSetAutoSettle = useCallback(
    (enabled: boolean) => onSetThreadAutoSettle(thread, enabled),
    [onSetThreadAutoSettle, thread],
  );
  const handleMoveUp = useCallback(() => onMoveThread?.(thread, "up"), [onMoveThread, thread]);
  const handleMoveDown = useCallback(() => onMoveThread?.(thread, "down"), [onMoveThread, thread]);
  const handleArchive = useCallback(() => onArchiveThread(thread), [onArchiveThread, thread]);

  const canUnsettle = variant === "slim";
  // The gate's only time-dependent edge is the queued-turn grace window, so its
  // expiry is known without a clock: evaluate at the message's own timestamp.
  // A gate held by runtime status has no expiry, and no clock tick opens it.
  const snoozeGateExpiryMs = props.snoozeSupported
    ? resolveThreadListSnoozeGateExpiryMs(thread, { now: thread.latestUserMessageAt ?? "" })
    : null;
  // The window is inclusive, so wake just past it.
  const snoozeGateNowMs = useNowAfter(snoozeGateExpiryMs === null ? null : snoozeGateExpiryMs + 1);
  const snoozeGateNow = new Date(snoozeGateNowMs).toISOString();
  const swipeActions = resolveThreadListSwipeActions({
    variant,
    settlementSupported: props.settlementSupported,
    snoozeSupported: props.snoozeSupported,
    snoozable: canSnooze(thread, { now: snoozeGateNow }),
    snoozed: snoozedRow,
  });
  const snoozePresets =
    swipeActions.secondary === "snooze" && props.snoozePresetMinute && props.resolvedSnoozePresets
      ? props.resolvedSnoozePresets
      : resolveThreadListSnoozePresets({
          secondary: swipeActions.secondary,
          now: props.snoozePresetMinute || snoozeGateNow,
          presets: props.snoozePresets,
          t,
        });
  const snoozePresetActions = useMemo<MenuAction[]>(
    () => [
      ...snoozePresets.map((preset) => ({
        id: `snooze:${preset.id}`,
        title: preset.label,
        subtitle: preset.whenLabel,
      })),
      { id: "snooze:custom", title: gt({ context: "custom snooze time" })`Custom…`, subtitle: "" },
    ],
    [gt, snoozePresets],
  );
  const reorderMenuItems = useMemo<MenuAction[]>(
    () =>
      props.reorderSupported === true
        ? [
            { id: "arrange", title: t("Arrange threads…"), image: "line.3.horizontal" },
            {
              id: "move-up",
              title: t("Move up"),
              image: "arrow.up",
              attributes: { disabled: props.canMoveUp !== true },
            } satisfies MenuAction,
            {
              id: "move-down",
              title: t("Move down"),
              image: "arrow.down",
              attributes: { disabled: props.canMoveDown !== true },
            } satisfies MenuAction,
          ]
        : props.pinningSupported
          ? [{ id: "arrange", title: t("Arrange threads…"), image: "line.3.horizontal" }]
          : [],
    [props.canMoveDown, props.canMoveUp, props.pinningSupported, props.reorderSupported, t],
  );
  const pinMenuItems = useMemo<MenuAction[]>(
    () =>
      props.pinningSupported
        ? [
            thread.pinnedAt != null
              ? {
                  id: "unpin",
                  title: gt({ context: "verb, thread action" })`Unpin`,
                  image: "pin.slash",
                }
              : { id: "pin", title: gt({ context: "verb, thread action" })`Pin`, image: "pin" },
          ]
        : [],
    [gt, props.pinningSupported, thread.pinnedAt],
  );
  const autoSettleMenuItems = useMemo<MenuAction[]>(
    () =>
      props.autoSettleOptOutSupported
        ? [
            {
              id: "auto-settle",
              title: t("Auto-settle behavior"),
              image: "timer",
              subactions: [
                {
                  id: "auto-settle:enabled",
                  title: t("Follow settings"),
                  state: thread.autoSettleDisabledAt == null ? "on" : "off",
                },
                {
                  id: "auto-settle:disabled",
                  title: t("Never"),
                  state: thread.autoSettleDisabledAt == null ? "off" : "on",
                },
              ],
            } satisfies MenuAction,
          ]
        : [],
    [props.autoSettleOptOutSupported, thread.autoSettleDisabledAt, t],
  );
  const autoMergeState = useMemo(
    () =>
      resolveThreadAutoMergeMenuState({
        capabilities: environmentCapabilities,
        thread,
      }),
    [environmentCapabilities, thread],
  );
  const autoMergeMenuItem = useMemo<MenuAction | undefined>(() => {
    if (autoMergeState === null) return undefined;
    if (autoMergeState.mode === "armed") {
      return {
        id: "cancel-auto-merge-settle",
        title: t("Cancel merge & settle"),
        image: "xmark.circle",
        attributes: { disabled: !canOperateThread },
      };
    }
    const disabled = !canOperateThread || !canWriteSourceControl;
    if (autoMergeState.targets.length === 1) {
      return {
        id: "auto-merge-settle",
        title: t("Merge & settle when checks pass"),
        image: PullRequestGlyph.merged,
        attributes: { disabled },
      };
    }
    return {
      id: "auto-merge-settle",
      title: t("Merge & settle when checks pass"),
      image: PullRequestGlyph.merged,
      attributes: { disabled },
      subactions: autoMergeState.targets.map((target) => ({
        id: `auto-merge-settle:${target.url}`,
        title: target.title ? `#${target.number} ${target.title}` : `#${target.number}`,
        attributes: { disabled },
      })),
    };
  }, [autoMergeState, canOperateThread, canWriteSourceControl, t]);
  const botMenuItems = useMemo<MenuAction[]>(
    () =>
      botSupervisionState === null
        ? []
        : [
            botSupervisionState === "supervised"
              ? ({
                  id: "bot:pause",
                  title: t("Pause {name} supervision", { name: botName }),
                  image: "eye.slash",
                  attributes: { disabled: !canUpdateBotSettings },
                } satisfies MenuAction)
              : ({
                  id: "bot:resume",
                  title: t("Resume {name} supervision", { name: botName }),
                  image: botMenuIcon,
                  attributes: { disabled: !canUpdateBotSettings },
                } satisfies MenuAction),
          ],
    [botMenuIcon, botName, botSupervisionState, canUpdateBotSettings, t],
  );
  const menuLayout = useThreadContextMenuLayout();
  const canTurnIntoProject = canTurnThreadIntoProject(thread);
  const currentGroup =
    thread.group == null
      ? undefined
      : (props.threadGroups?.find((group) => group.id === thread.group?.id) ?? thread.group);
  const canEditCurrentGroup = props.canEditThreadGroup ?? props.canOperateThread;
  const groupMenuItem = useMemo<MenuAction | undefined>(() => {
    if (props.canGroupThreads !== true) return undefined;
    const joinable = (props.threadGroups ?? []).filter((group) => group.id !== thread.group?.id);
    if (currentGroup === undefined) {
      if (joinable.length === 0) {
        return {
          id: "group:new",
          title: gt({ context: "adds a thread to a new thread group" })`Add to group…`,
          image: "list.bullet.indent",
        };
      }
      return {
        id: "group-menu",
        title: gt({ context: "submenu, adds a thread to a thread group" })`Add to group`,
        image: "list.bullet.indent",
        subactions: [
          ...joinable.map((group) => ({ id: `group:join:${group.id}`, title: group.name })),
          { id: "group:new", title: gt`New group…`, image: "plus" },
        ],
      };
    }
    return {
      id: "group-menu",
      title: gt({ context: "thread group submenu" })`Group`,
      image: "list.bullet.indent",
      subactions: [
        ...joinable.map((group) => ({ id: `group:join:${group.id}`, title: group.name })),
        { id: "group:new", title: gt`New group…`, image: "plus" },
        { id: "group:remove", title: gt`Remove from group`, image: "minus" },
        {
          id: "group:rename",
          title: gt`Rename group`,
          image: "pencil",
          attributes: { disabled: !canEditCurrentGroup },
        },
        {
          id: "group:ungroup",
          title: gt`Ungroup threads`,
          image: "list.bullet.indent",
          attributes: { disabled: !canEditCurrentGroup, destructive: true },
        },
      ],
    };
  }, [
    canEditCurrentGroup,
    currentGroup,
    gt,
    props.canGroupThreads,
    props.threadGroups,
    thread.group?.id,
  ]);
  const titleRegenerationMenuItem = useMemo<MenuAction | undefined>(
    () =>
      buildThreadTitleRegenerationMenuItems(
        {
          supported: props.titleRegenerationSupported,
          isRegenerating: isRegeneratingTitle,
        },
        m,
      )[0],
    [isRegeneratingTitle, m, props.titleRegenerationSupported],
  );
  const menuActions = useMemo<MenuAction[]>(() => {
    const localized = (action: UnresolvedMenuAction): MenuAction => ({
      ...action,
      title: m(action.title),
    });
    const visibleReorderItems = snoozedRow
      ? []
      : canUnsettle
        ? reorderMenuItems.filter((action) => action.id !== "move-up" && action.id !== "move-down")
        : reorderMenuItems;
    const arrangeAction: MenuAction | undefined =
      visibleReorderItems.length > 1
        ? {
            id: "arrange-menu",
            title: m(msg({ context: "submenu for reordering threads" })`Arrange`),
            image: "arrow.up.arrow.down",
            subactions: visibleReorderItems,
          }
        : visibleReorderItems[0];
    const settleAction: MenuAction | undefined = snoozedRow
      ? localized(SNOOZED_MENU_ACTIONS[0]!)
      : !props.settlementSupported
        ? undefined
        : canUnsettle
          ? localized(SLIM_MENU_ACTIONS[0]!)
          : localized(CARD_MENU_ACTIONS[0]!);
    const deleteAction: MenuAction = snoozedRow
      ? localized(SNOOZED_MENU_ACTIONS[1]!)
      : !props.settlementSupported
        ? localized(LEGACY_MENU_ACTIONS[1]!)
        : canUnsettle
          ? localized(SLIM_MENU_ACTIONS[1]!)
          : localized(CARD_MENU_ACTIONS[1]!);

    const actionsBySlot: Partial<Record<ThreadContextMenuItemId, MenuAction>> = {
      pin: snoozedRow ? undefined : pinMenuItems[0],
      rename: {
        id: "rename",
        title: gt({ context: "verb, thread action" })`Rename`,
        image: "pencil",
      },
      "copy-thread": {
        id: "copy-thread",
        title: gt`Copy thread`,
        image: "doc.on.doc",
      },
      archive: localized(LEGACY_MENU_ACTIONS[0]!),
      delete: deleteAction,
      snooze:
        !snoozedRow &&
        props.settlementSupported &&
        !canUnsettle &&
        swipeActions.secondary === "snooze"
          ? {
              id: "snooze",
              title: gt({ context: "verb, thread action" })`Snooze`,
              image: "clock",
              subactions: snoozePresetActions,
            }
          : undefined,
      "new-thread-on-branch": thread.branch
        ? {
            id: "new-thread-on-branch",
            title: getThreadListNewBranchMenuTitle(thread.branch, m),
            image: "square.and.pencil",
          }
        : undefined,
      "continue-elsewhere": canContinueElsewhere
        ? {
            id: "continue-elsewhere",
            title: gt`Continue on another machine`,
            image: "arrow.up.right",
            // The server refuses a move while a turn runs.
            attributes: { disabled: !threadCanArchive(thread.runtime) },
          }
        : undefined,
      select: onStartMultiSelect
        ? {
            id: "select",
            title: gt({ context: "verb, enters multi-select mode for threads" })`Select`,
            image: "checkmark.circle",
          }
        : undefined,
      "mark-unread":
        thread.latestRun?.completedAt != null && threadCanArchive(thread.runtime)
          ? { id: "mark-unread", title: gt`Mark unread`, image: "envelope.badge" }
          : undefined,
      settle: settleAction,
      "share-guest": canShareWithGuest
        ? { id: "share-guest", title: gt`Share with guest`, image: "person.badge.plus" }
        : undefined,
      "move-workspace": canMoveWorkspace
        ? {
            id: "move-workspace",
            title: gt`Move to project…`,
            image: "folder",
            attributes: { disabled: !threadCanArchive(thread.runtime) },
          }
        : undefined,
      group: groupMenuItem,
      "turn-into-project": canTurnIntoProject
        ? {
            id: "turn-into-project",
            title: t("Turn into project"),
            image: "folder.badge.plus",
            attributes: { disabled: !threadCanArchive(thread.runtime) },
          }
        : undefined,
      "regenerate-title": titleRegenerationMenuItem,
      "copy-thread-id": { id: "copy-thread-id", title: gt`Copy thread ID`, image: "doc.on.doc" },
      arrange: arrangeAction,
      "auto-settle": props.settlementSupported ? autoSettleMenuItems[0] : undefined,
      "auto-merge-settle": autoMergeMenuItem,
      bot: botMenuItems[0],
    };

    return layoutThreadListRowMenuActions({ actionsBySlot, layout: menuLayout }, m);
  }, [
    autoMergeMenuItem,
    autoSettleMenuItems,
    botMenuItems,
    canContinueElsewhere,
    canMoveWorkspace,
    canShareWithGuest,
    canTurnIntoProject,
    canUnsettle,
    groupMenuItem,
    gt,
    m,
    menuLayout,
    onStartMultiSelect,
    pinMenuItems,
    props.settlementSupported,
    reorderMenuItems,
    snoozePresetActions,
    snoozedRow,
    swipeActions.secondary,
    t,
    thread.branch,
    thread.latestRun,
    thread.runtime,
    titleRegenerationMenuItem,
  ]);
  const handleMenuAction = useCallback(
    ({ nativeEvent }: { readonly nativeEvent: { readonly event: string } }) => {
      if (nativeEvent.event === "select") {
        onStartMultiSelect?.(thread);
        return;
      }
      if (nativeEvent.event === "new-thread-on-branch") onNewThreadOnBranch(thread);
      if (nativeEvent.event === "group:new") addThreadToNewGroup(thread, m);
      if (nativeEvent.event === "group:remove") removeThreadFromGroup(thread, m);
      if (nativeEvent.event === "group:rename" && currentGroup) renameThreadGroup(currentGroup, m);
      if (nativeEvent.event === "group:ungroup" && currentGroup)
        ungroupThreadGroup(currentGroup, m);
      if (nativeEvent.event.startsWith("group:join:")) {
        const id = nativeEvent.event.slice("group:join:".length);
        const group = props.threadGroups?.find((candidate) => candidate.id === id);
        if (group) joinThreadGroup(thread, group, m);
      }
      if (nativeEvent.event === "settle") handleSettle();
      if (nativeEvent.event === "unsettle") handleUnsettle();
      if (nativeEvent.event === "unsnooze") handleUnsnooze();
      if (nativeEvent.event === "pin") handlePin();
      if (nativeEvent.event === "unpin") handleUnpin();
      if (nativeEvent.event === "auto-settle:enabled") handleSetAutoSettle(true);
      if (nativeEvent.event === "auto-settle:disabled") handleSetAutoSettle(false);
      if (
        nativeEvent.event === "cancel-auto-merge-settle" ||
        nativeEvent.event === "auto-merge-settle" ||
        nativeEvent.event.startsWith("auto-merge-settle:")
      ) {
        const enabled = nativeEvent.event !== "cancel-auto-merge-settle";
        if (!canOperateThread || (enabled && !canWriteSourceControl)) return;
        let target:
          | Partial<
              Pick<
                ThreadAutoMergeTarget,
                "url" | "host" | "target" | "repository" | "number" | "projectId"
              >
            >
          | undefined;
        if (!enabled) {
          target = autoMergeState?.mode === "armed" ? autoMergeState.link : undefined;
        } else if (nativeEvent.event === "auto-merge-settle") {
          target = autoMergeState?.mode === "available" ? autoMergeState.targets[0] : undefined;
        } else {
          const url = nativeEvent.event.slice("auto-merge-settle:".length);
          target =
            autoMergeState?.mode === "available"
              ? (autoMergeState.targets.find((candidate) => candidate.url === url) ?? { url })
              : { url };
        }
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        void setAutoMergeSettle({
          environmentId: thread.environmentId,
          input: {
            threadId: thread.id,
            enabled,
            ...(target?.projectId !== undefined ? { projectId: target.projectId } : {}),
            ...(target?.url !== undefined ? { url: target.url } : {}),
            ...(target?.host !== undefined ? { host: target.host } : {}),
            ...(target?.target !== undefined ? { target: target.target } : {}),
            ...(target?.repository !== undefined ? { repository: target.repository } : {}),
            ...(target?.number !== undefined ? { number: target.number } : {}),
          },
        }).then((result) => {
          if (AsyncResult.isFailure(result) && !isAtomCommandInterrupted(result)) {
            Dialog.alert(
              enabled ? t("Could not enable auto-merge") : t("Could not cancel auto-merge"),
              errorDisplayMessage(squashAtomCommandFailure(result), m) ??
                m(msg("An error occurred.")),
            );
          }
        });
        return;
      }
      if (nativeEvent.event === "bot:pause" || nativeEvent.event === "bot:resume") {
        const settings = appAtomRegistry
          .get(environmentServerConfigsAtom)
          .get(thread.environmentId)?.settings;
        if (settings) {
          void updateServerSettings({
            environmentId: thread.environmentId,
            input: {
              patch: buildMobileBotSupervisionPatch(
                settings,
                thread.id,
                nativeEvent.event === "bot:pause" ? "pause" : "resume",
              ),
            },
          });
        }
      }
      if (nativeEvent.event === "arrange") appAtomRegistry.set(threadArrangementOpenAtom, true);
      if (nativeEvent.event === "move-up") handleMoveUp();
      if (nativeEvent.event === "move-down") handleMoveDown();
      if (nativeEvent.event === "archive") handleArchive();
      if (nativeEvent.event === "rename") handleRename();
      if (nativeEvent.event === "regenerate-title") handleRegenerateTitle();
      if (nativeEvent.event === "turn-into-project") void turnThreadIntoProject(thread);
      if (nativeEvent.event === "mark-unread") {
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
      }
      if (nativeEvent.event === "copy-thread") {
        const target = threadChipCopyTarget(
          { environmentId: thread.environmentId, threadId: thread.id },
          thread.title,
          undefined,
          m,
        );
        void copyThreadReference(target).then((didCopy) => {
          if (!didCopy) Dialog.alert(target.failureTitle, gt`Try copying this thread again.`);
        });
      }
      if (nativeEvent.event === "copy-thread-id") {
        copyTextWithHaptic(thread.id, { target: "thread-id" });
      }
      if (nativeEvent.event === "share-guest") {
        navigation.navigate("ThreadGuestShare", {
          environmentId: thread.environmentId,
          threadId: thread.id,
        });
      }
      if (nativeEvent.event === "move-workspace") {
        navigation.navigate("ThreadWorkspace", {
          environmentId: thread.environmentId,
          threadId: thread.id,
          mode: "project",
        });
      }
      if (nativeEvent.event === "continue-elsewhere") {
        navigation.navigate("ThreadHandoff", {
          environmentId: thread.environmentId,
          threadId: thread.id,
        });
      }
      if (nativeEvent.event === "delete") handleDelete();
      if (nativeEvent.event === "snooze:custom") {
        setCustomSnoozeOpen(true);
        return;
      }
      const snoozeSelection = resolveThreadListSnoozeMenuSelection({
        event: nativeEvent.event,
        displayedPresets: snoozePresets,
        now: new Date(),
        presets: props.snoozePresets,
        t,
      });
      if (snoozeSelection._tag === "selected") {
        handleSnooze(snoozeSelection.preset.snoozedUntil);
      } else if (snoozeSelection._tag === "expired") {
        Dialog.alert(
          gt`Could not snooze thread`,
          gt`That snooze time has passed. Choose another time.`,
        );
      }
    },
    [
      gt,
      m,
      onNewThreadOnBranch,
      onStartMultiSelect,
      thread,
      navigation,
      handleArchive,
      handleDelete,
      handleRegenerateTitle,
      handleRename,
      handleMoveDown,
      handleMoveUp,
      handlePin,
      handleSettle,
      handleSnooze,
      handleSetAutoSettle,
      handleUnpin,
      handleUnsettle,
      handleUnsnooze,
      autoMergeState,
      canOperateThread,
      canWriteSourceControl,
      markThreadUnread,
      setAutoMergeSettle,
      setCustomSnoozeOpen,
      snoozePresets,
      props.snoozePresets,
      props.threadGroups,
      currentGroup,
      t,
      updateServerSettings,
    ],
  );
  const defaultAction = useMemo(() => {
    if (swipeActions.primary === "archive") {
      return {
        accessibilityLabel: gt`Archive ${{ title: thread.title }}`,
        icon: "archivebox" as const,
        label: gt({ context: "verb, thread action" })`Archive`,
        swipeHint: gt`Opens the thread. Swipe left to archive.`,
        swipeSnoozeHint: gt`Opens the thread. Swipe left for archive and snooze actions.`,
        onPress: handleArchive,
      };
    }
    if (swipeActions.primary === "unsnooze") {
      return {
        accessibilityLabel: gt`Wake ${{ title: thread.title }} now`,
        icon: "clock" as const,
        label: gt({ context: "verb, thread action" })`Wake`,
        swipeHint: gt`Opens the thread. Swipe left to wake.`,
        swipeSnoozeHint: gt`Opens the thread. Swipe left for wake and snooze actions.`,
        onPress: handleUnsnooze,
      };
    }
    return swipeActions.primary === "unsettle"
      ? {
          accessibilityLabel: gt`Un-settle ${{ title: thread.title }}`,
          icon: "arrow.uturn.backward" as const,
          label: gt({ context: "verb, thread action" })`Un-settle`,
          swipeHint: gt`Opens the thread. Swipe left to un-settle.`,
          swipeSnoozeHint: gt`Opens the thread. Swipe left for un-settle and snooze actions.`,
          onPress: handleUnsettle,
        }
      : {
          accessibilityLabel: gt`Settle ${{ title: thread.title }}`,
          icon: "checkmark" as const,
          label: gt({ context: "verb, thread action" })`Settle`,
          swipeHint: gt`Opens the thread. Swipe left to settle.`,
          swipeSnoozeHint: gt`Opens the thread. Swipe left for settle and snooze actions.`,
          onPress: handleSettle,
        };
  }, [
    gt,
    handleArchive,
    handleSettle,
    handleUnsettle,
    handleUnsnooze,
    swipeActions.primary,
    thread.title,
  ]);
  const buttons = resolveThreadSwipeButtons(
    swipeActions,
    props.threadSwipes,
    thread,
    canOperateThread,
    props.pinningSupported,
  );
  function swipeButton(id: typeof buttons.primary) {
    if (id === null) return null;
    if (id === swipeActions.primary) return defaultAction;
    if (id === "snooze") {
      const title = t("Snooze until");
      return {
        accessibilityLabel: gt`Choose when to snooze ${{ title: thread.title }}`,
        icon: "clock" as const,
        label: t("Snooze"),
        menu: {
          actions: snoozePresetActions,
          onPressAction: handleMenuAction,
          title,
        },
        onPress: () =>
          Dialog.choose(
            title,
            snoozePresetActions.map((item) => ({
              text: [item.title, item.subtitle].filter(Boolean).join(" · "),
              onPress: () => {
                if (item.id) handleMenuAction({ nativeEvent: { event: item.id } });
              },
            })),
          ),
      };
    }
    const [label, icon] =
      id === "pin"
        ? ([gt({ context: "verb, thread action" })`Pin`, "pin"] as const)
        : id === "unpin"
          ? ([gt({ context: "verb, thread action" })`Unpin`, "pin.slash"] as const)
          : id === "copy-thread"
            ? ([gt`Copy`, "text.bubble"] as const)
            : ([
                gt({ context: "short swipe button to mark a thread unread" })`Unread`,
                "envelope.badge",
              ] as const);
    const name =
      id === "copy-thread" ? gt`Copy thread` : id === "mark-unread" ? gt`Mark unread` : label;
    return {
      label,
      icon,
      accessibilityLabel: `${name}, ${thread.title}`,
      onPress: () => handleMenuAction({ nativeEvent: { event: id } }),
    };
  }
  const primaryAction = swipeButton(buttons.primary ?? buttons.secondary);
  const secondaryAction = buttons.primary === null ? null : swipeButton(buttons.secondary);
  const canUseMenu =
    canOperateThread || (triageOnly && TRIAGE_MENU_ACTION_IDS.has(swipeActions.primary));
  const swipeAccessibilityHint =
    !canUseMenu || !primaryAction
      ? gt`Opens the thread`
      : primaryAction === defaultAction &&
          (secondaryAction === null || buttons.secondary === "snooze")
        ? secondaryAction === null
          ? defaultAction.swipeHint
          : defaultAction.swipeSnoozeHint
        : gt`Opens the thread. Swipe left for ${{ actions: [primaryAction.label, secondaryAction?.label].filter(Boolean).join(", ") }}.`;

  const projectIconFallbacks = props.projectIconFallbacks ?? [];
  const muteTitle =
    status === "ready" &&
    recede &&
    !multiSelected &&
    !syncing &&
    !pendingSync &&
    !isRegeneratingTitle;
  const titleColor = selected
    ? selectedThreadRowColors.foregroundClassName
    : muteTitle
      ? rowAppearance.mutedForegroundClassName
      : rowAppearance.foregroundClassName;
  const rowItemContent: ThreadRowItemContent = {
    environmentId: thread.environmentId,
    title: thread.title,
    titleClassName: cn(
      "text-base",
      !recede && "font-t3-medium",
      titleColor,
      isRegeneratingTitle && "opacity-55",
    ),
    project: props.project,
    showProjectIcon:
      props.project != null &&
      (projectDisplayKind(props.project) === "group"
        ? projectPresentation.showGroupIcons
        : projectPresentation.showRepositoryIcons),
    projectIconFallbacks,
    branch: thread.branch,
    isWorktree: Boolean(thread.worktreePath?.trim()),
    issues: thread.issues,
    issueAction:
      !props.preview && !selectionMode && issueBadgeLabel
        ? { label: issueBadgeLabel, onPress: handleOpenIssues }
        : null,
    pr,
    pullRequestAction:
      !props.preview && !selectionMode && prBadgeLabel
        ? { label: prBadgeLabel, onPress: handleOpenPullRequests }
        : null,
    environmentLabel: props.environmentLabel,
    environmentMachine: props.environmentMachine,
    agents: providerInstance
      ? {
          instance: providerInstance,
          iconUrl: providerIconUrl,
          nameLabel: providerNameLabel,
          earlierCount: props.outline ? 0 : resolveThreadProviderStack(thread).length - 1,
        }
      : null,
    subagents: thread.runningSubagentCount ?? 0,
    timeLabel,
    metrics,
    tone: {
      text: selected
        ? selectedThreadRowColors.mutedForegroundClassName
        : rowAppearance.tertiaryForegroundClassName,
      icon: selected
        ? selectedThreadRowColors.mutedIconTintClassName
        : rowAppearance.tertiaryIconTintClassName,
      mutedIcon: rowAppearance.mutedIconTintClassName,
      time: selected
        ? selectedThreadRowColors.foregroundClassName
        : rowAppearance.tertiaryForegroundClassName,
      providerSurfaceColor: rowAppearance.providerIconSurfaceColor,
    },
  };
  const showsError =
    (rawStatus === "failed" || rawStatus === "limited") && Boolean(thread.runtime?.lastError);
  const hasTopTrailing = Boolean(props.hasQueuedMessages || pinnedRow || hostPressure);
  const statusNode = pendingSync ? (
    <Text className={cn("text-xs", rowItemContent.tone.time)}>{pendingLabel}</Text>
  ) : showsWoke ? (
    <ThreadRowStatus
      environmentId={thread.environmentId}
      selected={selected}
      iconSize={metrics.statusIconSize}
      value={{ kind: "woke", onDismiss: handleAcknowledgeWoke }}
    />
  ) : statusEntry ? (
    <ThreadRowStatus
      environmentId={thread.environmentId}
      selected={selected}
      iconSize={metrics.statusIconSize}
      value={{
        kind: "run",
        label: statusEntry,
        timerStartedAt:
          status === "preparing" || status === "working"
            ? resolveThreadWorkingStartedAt(thread)
            : status === "waiting"
              ? (thread.latestRun?.completedAt ?? null)
              : null,
      }}
    />
  ) : undefined;
  const activeLayout = props.outline?.differences.layout ?? folderRowLayout;
  const replacesProjectIcon =
    selectionMode &&
    !grouped &&
    Boolean(props.project) &&
    rowItemContent.showProjectIcon !== false &&
    VISIBLE_ROW_LINES.some((line) =>
      activeLayout[line].some((token) => token.id === "projectIcon"),
    );
  const checkboxSize =
    replacesProjectIcon || (selectionMode && !usesRowLayout && !inFolder && Boolean(props.project))
      ? Math.round(metrics.projectIconSize)
      : 22;
  const selectionCheckbox = selectionMode ? (
    <View
      pointerEvents="none"
      importantForAccessibility="no-hide-descendants"
      className="justify-center"
      style={
        usesRowLayout && !replacesProjectIcon ? { height: metrics.titleLineHeight } : undefined
      }
    >
      <View
        className={cn(
          "items-center justify-center",
          multiSelected ? "border-primary bg-primary" : "border-secondary-border bg-transparent",
        )}
        style={{
          width: checkboxSize,
          height: checkboxSize,
          borderRadius: checkboxSize / 2,
          borderWidth: 1.75,
        }}
      >
        {multiSelected ? (
          <SymbolView
            name="checkmark"
            size={12}
            tintColorClassName="accent-primary-foreground"
            type="monochrome"
            weight="bold"
          />
        ) : null}
      </View>
    </View>
  ) : null;

  const cardContent = (
    <ThreadRowLines
      content={rowItemContent}
      layout={activeLayout}
      projectIconReplacement={replacesProjectIcon ? selectionCheckbox : undefined}
      error={
        showsError
          ? {
              text:
                thread.runtime?.lastErrorCode ===
                ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE
                  ? t(thread.runtime?.lastError ?? "")
                  : (thread.runtime?.lastError ?? ""),
              className: selected
                ? selectedThreadRowColors.mutedForegroundClassName
                : status === "limited"
                  ? "text-warning-foreground"
                  : "text-danger-foreground",
            }
          : null
      }
      topTrailing={
        hasTopTrailing ? (
          <>
            {props.hasQueuedMessages ? (
              <QueuedMessageIcon selected={selected} size={metrics.metaIconSize} />
            ) : null}
            {pinnedRow ? (
              <SymbolView
                name="pin"
                size={metrics.trailingBadgeIconSize}
                tintColorClassName={
                  selected
                    ? selectedThreadRowColors.mutedIconTintClassName
                    : rowAppearance.mutedIconTintClassName
                }
                type="monochrome"
              />
            ) : null}
            {hostPressure ? (
              <ThreadHostPressureIcon
                note={hostPressure}
                size={metrics.trailingBadgeIconSize}
                tintColorClassName={
                  selected ? selectedThreadRowColors.iconTintClassName : "accent-warning-foreground"
                }
              />
            ) : null}
          </>
        ) : undefined
      }
      status={statusNode}
      belowTitle={
        props.searchMatch ? (
          <ThreadSearchMatchExcerpt
            sidebar={sidebarPane}
            match={props.searchMatch}
            query={props.searchQuery ?? ""}
            selected={selected}
          />
        ) : null
      }
    />
  );

  // Keep one View around ThreadRowLines so sync/busy opacity changes do not remount its subtree mid-tap.
  const dimmedCardContent = (
    <View style={fadeCard ? FADED_CARD_STYLE : syncDimmed ? SYNC_DIMMED_STYLE : undefined}>
      {cardContent}
    </View>
  );

  const fadedCardContent = props.outline ? (
    <View>
      <View className="pl-2" style={{ marginLeft: metrics.projectIconSize }}>
        {dimmedCardContent}
        {snoozedRow && snoozeWakeLabelText ? (
          <Text className={cn("text-xs", rowItemContent.tone.text)}>{snoozeWakeLabelText}</Text>
        ) : null}
      </View>
    </View>
  ) : (
    dimmedCardContent
  );

  const selectableCardContent =
    selectionMode && !replacesProjectIcon ? (
      <View className="flex-row items-start gap-3">
        {selectionCheckbox}
        <View className="min-w-0 flex-1">{fadedCardContent}</View>
      </View>
    ) : (
      fadedCardContent
    );

  const showsSlimIssues =
    Boolean(firstIssue) && !rowLayout.hidden.some((token) => token.id === "issues");
  const slimAccessibilityActions = useMemo(
    () => [
      ...(showsSlimIssues && issueBadgeLabel && !props.preview
        ? [{ name: "openIssues", label: issueBadgeLabel }]
        : []),
      ...(inFolder && showsWoke && !pendingSync && !props.preview
        ? [{ name: "dismissWoke", label: gt`Dismiss Woke notification` }]
        : []),
      ...(hostPressure ? [{ name: "hostPressure", label: hostPressure.title }] : []),
    ],
    [
      gt,
      hostPressure,
      inFolder,
      issueBadgeLabel,
      pendingSync,
      props.preview,
      showsSlimIssues,
      showsWoke,
    ],
  );

  const selectionHint = multiSelected ? gt`Deselects this thread.` : gt`Selects this thread.`;
  const rowBackgroundClassName = rowAppearance.className;
  const cardStyle =
    multiSelected && !selected
      ? { ...rowAppearance.cardStyle, backgroundColor: theme["--color-thread-hover"] }
      : rowAppearance.cardStyle;
  const slimStyle =
    multiSelected && !selected
      ? { ...rowAppearance.style, backgroundColor: theme["--color-thread-hover"] }
      : rowAppearance.style;

  // Without a swipeable, Pressable treats a drag across the row as a tap.
  const pressStartX = useRef<number | null>(null);
  const rowPress = (close: () => void) => ({
    onPressIn:
      primaryAction === null
        ? (event: GestureResponderEvent) => {
            pressStartX.current = event.nativeEvent.pageX;
          }
        : undefined,
    onPress: (event: GestureResponderEvent) => {
      if (
        primaryAction === null &&
        pressStartX.current !== null &&
        Math.abs(event.nativeEvent.pageX - pressStartX.current) > 8
      )
        return;
      close();
      if (selectionMode) onToggleMultiSelect?.(thread);
      else onSelectThread(thread);
    },
  });
  const rowContent = (close: () => void) =>
    usesRowLayout ? (
      <RowPressable
        key={`${thread.environmentId}:${thread.id}`}
        interactionClassName={rowAppearance.interactionClassName}
        interactionOpacity={rowAppearance.interactionOpacity}
        className={cn(
          rowBackgroundClassName,
          grouped && "min-h-[44px] justify-center android:min-h-[48px]",
        )}
        accessibilityHint={
          selectionMode ? selectionHint : props.preview ? undefined : swipeAccessibilityHint
        }
        accessibilityLabel={rowAccessibilityLabel}
        accessibilityRole={selectionMode ? "checkbox" : "button"}
        accessibilityState={selectionMode ? { checked: multiSelected } : { selected }}
        accessibilityActions={selectionMode ? undefined : rowAccessibilityActions}
        onAccessibilityAction={
          selectionMode
            ? undefined
            : (event) => {
                if (event.nativeEvent.actionName === "openPullRequests") handleOpenPullRequests();
                if (event.nativeEvent.actionName === "openIssues") handleOpenIssues();
                if (event.nativeEvent.actionName === "dismissWoke") handleAcknowledgeWoke();
                if (event.nativeEvent.actionName === "hostPressure" && hostPressure) {
                  showThreadHostPressureNote(hostPressure);
                }
              }
        }
        {...rowPress(close)}
        style={folderMultiline ? slimStyle : cardStyle}
      >
        {grouped ? (
          <ThreadGroupRail
            end={props.groupEnd === true}
            active={props.groupActive === true}
            sidebarPane={sidebarPane}
          />
        ) : null}
        {folderMultiline ? (
          <View
            className={cn(
              "py-2",
              sidebarPane
                ? THREAD_LIST_SIDEBAR_FOLDER_ROW_CONTENT_CLASS_NAME
                : THREAD_LIST_FOLDER_ROW_CONTENT_CLASS_NAME,
            )}
          >
            {selectableCardContent}
          </View>
        ) : sidebarPane ? (
          selectableCardContent
        ) : (
          <View>
            <View
              className={THREAD_LIST_ROW_CONTENT_CLASS_NAME}
              style={THREAD_LIST_ROW_CONTENT_STYLE}
            >
              {selectableCardContent}
            </View>
            {props.showTrailingDivider !== false &&
            THREAD_LIST_ROW_DIVIDER_CLASS_NAME !== null &&
            (!grouped || props.groupEnd) ? (
              <View className={THREAD_LIST_ROW_DIVIDER_CLASS_NAME} />
            ) : null}
          </View>
        )}
      </RowPressable>
    ) : (
      <RowPressable
        key={`${thread.environmentId}:${thread.id}`}
        interactionClassName={rowAppearance.interactionClassName}
        interactionOpacity={rowAppearance.interactionOpacity}
        accessibilityHint={
          selectionMode ? selectionHint : props.preview ? undefined : swipeAccessibilityHint
        }
        accessibilityLabel={rowAccessibilityLabel}
        accessibilityRole={selectionMode ? "checkbox" : "button"}
        accessibilityState={selectionMode ? { checked: multiSelected } : { selected }}
        accessibilityActions={selectionMode ? undefined : slimAccessibilityActions}
        onAccessibilityAction={
          selectionMode
            ? undefined
            : (event) => {
                if (event.nativeEvent.actionName === "openIssues") handleOpenIssues();
                if (event.nativeEvent.actionName === "dismissWoke") handleAcknowledgeWoke();
                if (event.nativeEvent.actionName === "hostPressure" && hostPressure) {
                  showThreadHostPressureNote(hostPressure);
                }
              }
        }
        className={rowBackgroundClassName}
        {...rowPress(close)}
        style={slimStyle}
      >
        <View
          style={[syncDimmed ? SYNC_DIMMED_STYLE : undefined, THREAD_LIST_SLIM_ROW_CONTENT_STYLE]}
          className={cn(
            "flex-row items-center gap-2",
            inFolder
              ? cn(
                  "min-h-[38px] py-1.5",
                  sidebarPane
                    ? THREAD_LIST_SIDEBAR_FOLDER_ROW_CONTENT_CLASS_NAME
                    : THREAD_LIST_FOLDER_ROW_CONTENT_CLASS_NAME,
                )
              : cn("min-h-[44px] py-2", THREAD_LIST_ROW_CONTENT_CLASS_NAME, sidebarPane && "px-3"),
          )}
        >
          {selectionMode &&
          !inFolder &&
          props.project &&
          rowItemContent.showProjectIcon !== false ? (
            selectionCheckbox
          ) : (
            <>
              {selectionCheckbox}
              {!inFolder && props.project && rowItemContent.showProjectIcon !== false ? (
                <View className={selected && snoozedRow ? undefined : "opacity-40"}>
                  <ProjectFavicon
                    environmentId={thread.environmentId}
                    projectId={props.project.id}
                    faviconPath={props.project.faviconPath}
                    projectIcon={props.project.projectIcon}
                    size={metrics.projectIconSize}
                    projectTitle={props.project.title}
                    workspaceConfig={props.project.workspaceConfig}
                    workspaceRoot={props.project.workspaceRoot}
                    fallbackProjects={projectIconFallbacks}
                  />
                </View>
              ) : null}
            </>
          )}
          <View className="min-w-0 flex-1">
            <Text
              className={cn(
                "text-base",
                inFolder && !recede && "font-t3-medium",
                inFolder || selected ? titleColor : rowAppearance.mutedForegroundClassName,
                (isRegeneratingTitle || (inFolder && fadeCard)) && "opacity-55",
              )}
              numberOfLines={1}
            >
              {thread.title}
            </Text>
            {!inFolder && providerNameLabel ? (
              <Text
                className={cn(
                  "text-xs",
                  selected
                    ? selectedThreadRowColors.mutedForegroundClassName
                    : rowAppearance.tertiaryForegroundClassName,
                )}
                ellipsizeMode="middle"
                numberOfLines={1}
              >
                {providerNameLabel}
              </Text>
            ) : null}
            {props.searchMatch ? (
              <ThreadSearchMatchExcerpt
                sidebar={sidebarPane}
                match={props.searchMatch}
                query={props.searchQuery ?? ""}
                selected={selected}
              />
            ) : null}
          </View>
          {pinnedRow ? (
            <SymbolView
              name="pin"
              size={metrics.trailingBadgeIconSize}
              tintColorClassName={
                selected
                  ? selectedThreadRowColors.mutedIconTintClassName
                  : rowAppearance.mutedIconTintClassName
              }
              type="monochrome"
            />
          ) : null}
          {hostPressure ? (
            <ThreadHostPressureIcon
              note={hostPressure}
              size={metrics.trailingBadgeIconSize}
              tintColorClassName={
                selected ? selectedThreadRowColors.iconTintClassName : "accent-warning-foreground"
              }
            />
          ) : null}
          {showsSlimIssues
            ? threadRowItemNode({ id: "issues", form: null, key: "issues" }, rowItemContent)
            : null}
          {props.hasQueuedMessages ? (
            <QueuedMessageIcon selected={selected} size={metrics.metaIconSize} />
          ) : null}
          {inFolder && statusNode ? (
            fadeCard ? (
              <View className="opacity-55">{statusNode}</View>
            ) : (
              statusNode
            )
          ) : !pendingSync && snoozedRow && snoozeWakeLabelText !== undefined ? (
            <View className="flex-row items-center gap-1">
              <SymbolView
                name="alarm.fill"
                size={metrics.metaIconSize}
                tintColorClassName={
                  selected
                    ? selectedThreadRowColors.mutedIconTintClassName
                    : "accent-adaptive-sky-600-400"
                }
                type="monochrome"
              />
              <Text
                className={cn(
                  "font-mono text-sm tabular-nums",
                  selected
                    ? selectedThreadRowColors.mutedForegroundClassName
                    : "text-adaptive-sky-600-400",
                )}
              >
                {snoozeWakeLabelText}
              </Text>
            </View>
          ) : (
            <Text
              className={cn(
                inFolder ? "text-xs tabular-nums" : "font-mono text-sm tabular-nums",
                selected
                  ? selectedThreadRowColors.mutedForegroundClassName
                  : rowAppearance.tertiaryForegroundClassName,
              )}
            >
              {timeLabel}
            </Text>
          )}
        </View>
      </RowPressable>
    );

  if (props.preview || selectionMode || !canUseMenu)
    return <View style={swipeContainerStyle}>{rowContent(() => {})}</View>;

  const withMenu = (close: () => void) => {
    const rowMenuActions = triageOnly
      ? filterThreadListRowMenuActions(menuActions, TRIAGE_MENU_ACTION_IDS)
      : menuActions;
    if (rowMenuActions.length === 0) {
      return rowContent(close);
    }
    return (
      <Menu
        accessibilityLabel={rowAccessibilityLabel}
        actions={rowMenuActions}
        longPressAccessibilityLabel={gt`More actions`}
        onPressAction={handleMenuAction}
        shouldOpenOnLongPress
      >
        {rowContent(close)}
      </Menu>
    );
  };

  return (
    <View collapsable={false}>
      {customSnoozeOpen && (
        <CustomSnoozeSheet onClose={() => setCustomSnoozeOpen(false)} onSnooze={handleSnooze} />
      )}
      {!primaryAction ? (
        <View style={swipeContainerStyle}>{withMenu(() => {})}</View>
      ) : (
        <ThreadSwipeable
          dormant={dormant}
          threadKey={`${thread.environmentId}:${thread.id}`}
          backgroundColor={rowAppearance.swipeBackgroundColor}
          compactActions={!usesRowLayout}
          containerStyle={swipeContainerStyle}
          enableTrackpadSwipe
          fullSwipeAction={buttons.primary === null ? "none" : "primary"}
          fullSwipeWidth={props.fullSwipeWidth ?? windowWidth - 32}
          listAnimatesLayout
          onDelete={handleDelete}
          onSwipeableClose={props.onSwipeableClose}
          onSwipeableWillOpen={props.onSwipeableWillOpen}
          primaryAction={primaryAction}
          secondaryAction={secondaryAction}
          resetKey={`${thread.environmentId}:${thread.id}:${variant}:${folderMultiline}:${snoozedRow}:${thread.settledAt}:${thread.unsettledAt}:${thread.snoozedUntil}:${thread.pinnedAt}:${buttons.primary}:${buttons.secondary}`}
          simultaneousWith={props.simultaneousSwipeGesture}
          threadTitle={thread.title}
        >
          {withMenu}
        </ThreadSwipeable>
      )}
    </View>
  );
});

export type ThreadRowMetrics = ReturnType<typeof useThreadRowMetrics>;

export function useThreadRowMetrics() {
  const { fontScale } = useWindowDimensions();
  const titleTypography = useScaledTextRole("body");
  const metadataTypography = useScaledTextRole("label");
  const { scale: controlScale } = useAndroidControlSizing();
  const iconSizing = getThreadListRowIconSizing({
    titleFontSize: titleTypography.fontSize,
    metadataFontSize: metadataTypography.fontSize,
    fontScale,
    controlScale,
  });
  // Android's nonlinear system text scaling can differ from the fontScale estimate.
  const [androidTitleLineHeight, setTitleLineHeight] = useState(
    titleTypography.lineHeight * fontScale,
  );
  const titleLineHeight =
    Platform.OS === "android" ? androidTitleLineHeight : titleTypography.lineHeight * fontScale;
  return {
    ...iconSizing,
    titleLineHeight,
    metadataLineHeight: metadataTypography.lineHeight * fontScale,
    onTitleTextLayout:
      Platform.OS === "android"
        ? ({ nativeEvent }: TextLayoutEvent) => {
            const firstLine = nativeEvent.lines[0];
            if (firstLine && Math.abs(firstLine.height - titleLineHeight) > 0.5) {
              setTitleLineHeight(firstLine.height);
            }
          }
        : undefined,
  };
}

/** What a thread row shows for each layout item, so the list and the settings preview match. */
export interface ThreadRowItemContent {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly titleClassName: string;
  readonly project:
    | (Pick<
        ComponentProps<typeof ProjectFavicon>,
        "faviconPath" | "projectIcon" | "workspaceRoot" | "workspaceConfig"
      > & {
        readonly id: EnvironmentProject["id"];
        readonly title: string;
      })
    | null;
  readonly showProjectIcon?: boolean;
  readonly projectIconFallbacks?: ComponentProps<typeof ProjectFavicon>["fallbackProjects"];
  readonly branch: string | null;
  readonly isWorktree?: boolean;
  readonly issues: ReadonlyArray<{ readonly displayKey: string }> | undefined;
  /** Makes the linked issue badge a button; the settings preview leaves it inert. */
  readonly issueAction?: { readonly label: string; readonly onPress: () => void } | null;
  readonly pr: ThreadPrPresentation | null;
  /** Makes the pull request badge a button; the settings preview leaves it inert. */
  readonly pullRequestAction?: { readonly label: string; readonly onPress: () => void } | null;
  readonly environmentLabel: string | null;
  readonly environmentMachine?: EnvironmentMachineKind | undefined;
  readonly agents: {
    readonly instance: ThreadRowProviderInstance;
    readonly iconUrl: string | null | undefined;
    readonly nameLabel: string | null;
    readonly earlierCount?: number;
  } | null;
  /** Subagents the thread is running. */
  readonly subagents: number;
  readonly timeLabel: string;
  readonly metrics: ThreadRowMetrics;
  readonly tone: {
    readonly text: string;
    readonly icon: string;
    readonly mutedIcon: string;
    readonly time: string;
    readonly providerSurfaceColor: string | undefined;
  };
}

function ThreadWorktreeSymbol(props: {
  readonly size: number;
  readonly tintColorClassName: string;
}) {
  const badgeSize = Math.max(7, Math.round((9 * props.size) / 16));
  const badgeOverflow = Math.round(props.size / 6);
  return (
    <View style={{ width: props.size + badgeOverflow, height: props.size }}>
      <SymbolView
        name="folder"
        size={props.size}
        tintColorClassName={props.tintColorClassName}
        type="monochrome"
      />
      <View className="absolute" style={{ right: 0, bottom: -badgeOverflow }}>
        <SymbolView
          name="arrow.triangle.branch"
          size={badgeSize}
          tintColorClassName={props.tintColorClassName}
          type="monochrome"
        />
      </View>
    </View>
  );
}

/** Null when the thread has nothing to show for the item. */
export function threadRowItemNode(
  token: SidebarRowToken,
  content: ThreadRowItemContent,
): ReactNode {
  const { metrics, tone, project, pr, agents } = content;
  switch (token.id) {
    case "title":
      return (
        <Text
          className={content.titleClassName}
          numberOfLines={token.form === "truncate" ? 1 : 2}
          onTextLayout={metrics.onTitleTextLayout}
        >
          {content.title}
        </Text>
      );
    case "projectIcon":
      return project && content.showProjectIcon !== false ? (
        <ProjectFavicon
          environmentId={content.environmentId}
          projectId={project.id}
          faviconPath={project.faviconPath}
          projectIcon={project.projectIcon}
          size={metrics.projectIconSize}
          projectTitle={project.title}
          workspaceRoot={project.workspaceRoot}
          workspaceConfig={project.workspaceConfig}
          fallbackProjects={content.projectIconFallbacks ?? []}
        />
      ) : null;
    case "projectName":
      return project ? (
        <Text className={cn("text-xs", tone.text)} numberOfLines={1}>
          {project.title}
        </Text>
      ) : null;
    case "environment":
      return content.environmentLabel ? (
        <View className="min-w-0 flex-row items-center gap-1">
          {content.environmentMachine ? (
            <EnvironmentMachineSymbol
              kind={content.environmentMachine}
              size={metrics.machineIconSize}
              tintColorClassName={tone.icon}
            />
          ) : null}
          {/* Icon only needs an icon: a machine of unknown kind shows its name instead. */}
          {token.form === "compact" && content.environmentMachine ? null : (
            <Text className={cn("shrink text-xs", tone.text)} numberOfLines={1}>
              {content.environmentLabel}
            </Text>
          )}
        </View>
      ) : null;
    case "branch":
      return content.branch ? (
        <View className="min-w-0 flex-row items-center gap-1">
          {content.isWorktree ? (
            <ThreadWorktreeSymbol size={metrics.machineIconSize} tintColorClassName={tone.icon} />
          ) : (
            <SymbolView
              name="arrow.triangle.branch"
              size={metrics.machineIconSize}
              tintColorClassName={tone.icon}
            />
          )}
          {token.form === "compact" ? null : (
            <Text
              className={cn("shrink text-xs", tone.text)}
              ellipsizeMode="middle"
              numberOfLines={1}
            >
              {content.branch}
            </Text>
          )}
        </View>
      ) : null;
    case "issues": {
      if (!content.issues?.[0]) return null;
      const badge = (
        <>
          <SymbolView name="git.issue" size={metrics.metaIconSize} tintColorClassName={tone.icon} />
          <Text className={cn("font-mono text-xs", tone.text)}>
            {content.issues.length === 1
              ? content.issues[0].displayKey.replace(/^#/, "")
              : `+${content.issues.length}`}
          </Text>
        </>
      );
      return content.issueAction ? (
        <Pressable
          className="-m-2.5 flex-row items-center gap-1 p-2.5"
          accessibilityRole="button"
          accessibilityLabel={content.issueAction.label}
          onPress={content.issueAction.onPress}
          onLongPress={() => undefined}
          style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
        >
          {badge}
        </Pressable>
      ) : (
        <View className="flex-row items-center gap-1">{badge}</View>
      );
    }
    case "pullRequest": {
      if (!pr) return null;
      const badge = (
        <>
          <SymbolView
            name={
              pr.kind === "stack"
                ? PullRequestGlyph.stack
                : pr.state === null
                  ? PullRequestGlyph.pullRequest
                  : pullRequestStatus({ state: pr.state, isDraft: pr.isDraft }).icon
            }
            size={metrics.metaIconSize}
            tintColorClassName={
              pr.state === null || pr.isDraft
                ? tone.mutedIcon
                : pr.state === "open"
                  ? "accent-adaptive-emerald-600-400"
                  : pr.state === "closed"
                    ? "accent-adaptive-rose-600-400"
                    : "accent-adaptive-violet-600-400"
            }
          />
          <Text
            accessibilityLabel={pr.accessibilityLabel}
            className={cn("font-mono text-xs", pr.textClassName)}
          >
            {pr.label}
          </Text>
        </>
      );
      return content.pullRequestAction ? (
        <Pressable
          className={THREAD_ROW_ACTION_CLASS_NAME}
          accessibilityRole="button"
          accessibilityLabel={content.pullRequestAction.label}
          onPress={content.pullRequestAction.onPress}
          // Handle long-press so opening the iOS row menu cannot also open the PR on release.
          onLongPress={() => undefined}
          style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
        >
          {badge}
        </Pressable>
      ) : (
        <View className="flex-row items-center gap-1">{badge}</View>
      );
    }
    case "agents": {
      const earlierCount = agents?.earlierCount ?? 0;
      return agents ? (
        <View className="flex-row items-center">
          <ProviderInstanceIcon
            iconUrl={agents.iconUrl}
            provider={agents.instance.driverKind}
            size={metrics.providerIconSize}
            displayName={agents.instance.displayName}
            accentColor={agents.instance.accentColor}
            showBadge={agents.instance.showBadge}
            surfaceColor={tone.providerSurfaceColor}
          />
          {earlierCount > 0 ? (
            <Text
              accessibilityElementsHidden
              importantForAccessibility="no"
              className={cn("ml-0.5 font-t3-medium text-3xs tabular-nums", tone.text)}
            >
              +{earlierCount}
            </Text>
          ) : null}
          {agents.nameLabel ? (
            <Text
              className={cn("ml-1.5 text-xs", tone.text)}
              ellipsizeMode="middle"
              numberOfLines={1}
              style={{ maxWidth: 140 }}
            >
              {agents.nameLabel}
            </Text>
          ) : null}
        </View>
      ) : null;
    }
    case "subagents":
      return content.subagents > 0 ? (
        <View className="flex-row items-center gap-1">
          <SymbolView name="robot" size={metrics.metaIconSize} tintColorClassName={tone.icon} />
          <Text className={cn("font-mono text-xs", tone.text)}>{content.subagents}</Text>
        </View>
      ) : null;
    case "time":
      return content.timeLabel ? (
        <Text className={cn("text-xs tabular-nums", tone.time)}>{content.timeLabel}</Text>
      ) : null;
    case "spacer":
      return <View className="flex-1" />;
    case "terminals":
      return null;
  }
}

const isTextItem = (token: SidebarRowToken) =>
  token.id === "title" ||
  token.id === "projectName" ||
  ((token.id === "branch" || token.id === "environment") && token.form !== "compact");

const VISIBLE_ROW_LINES = ["top", "middle", "bottom"] as const;

/** The lines of a thread card, laid out as `layout` says. */
export function ThreadRowLines(props: {
  readonly content: ThreadRowItemContent;
  readonly layout: SidebarRowLayout;
  /** Replaces the project icon in place (e.g. multi-select checkbox without shifting titles). */
  readonly projectIconReplacement?: ReactNode;
  /** A failed run's error, shown on the line under the title. */
  readonly error?: { readonly text: string; readonly className: string } | null;
  /** The run status. It takes the Time item's place, or ends the top line when Time is hidden. */
  readonly status?: ReactNode;
  readonly topTrailing?: ReactNode;
  readonly belowTitle?: ReactNode;
}) {
  const { content, layout } = props;
  const { metrics } = content;
  const status = props.status ?? null;
  const titleLine =
    VISIBLE_ROW_LINES.find((line) => layout[line].some((token) => token.id === "title")) ?? "top";
  const titleLineIndex = VISIBLE_ROW_LINES.indexOf(titleLine);
  const nodes = new Map<SidebarRowToken, ReactNode>();
  const itemNode = (token: SidebarRowToken) => {
    if (nodes.has(token)) return nodes.get(token);
    const node =
      token.id === "time" && status !== null
        ? status
        : token.id === "projectIcon" &&
            props.projectIconReplacement !== undefined &&
            content.project &&
            content.showProjectIcon !== false
          ? props.projectIconReplacement
          : threadRowItemNode(token, content);
    nodes.set(token, node);
    return node;
  };
  // A failed run's error takes the line under the title, as it always has, even when that line
  // would fold. It replaces the line's text items and keeps its badges.
  const errorLine = props.error ? (titleLine === "bottom" ? "middle" : "bottom") : null;
  const resolvedLines = resolveSidebarRowLines({
    lines: layout,
    titleLine,
    keepLines: errorLine ? [...layout.keepLines, errorLine] : layout.keepLines,
    hasContent: (token) => itemNode(token) !== null,
  });
  // A line with no items still folds, so the error gets an empty one.
  const lines =
    errorLine && resolvedLines[errorLine] === null
      ? { ...resolvedLines, [errorLine]: [] }
      : resolvedLines;
  // A time that ends the top line sits in the trailing slot. Agents from a folded line join
  // after it, so the slot reads the layout, not the resolved line.
  const slotTime = layout.top.at(-1)?.id === "time" ? layout.top.at(-1) : undefined;
  // A hidden time leaves the status in the trailing slot, so a status is never lost.
  const timeShown = VISIBLE_ROW_LINES.some((line) =>
    layout[line].some((token) => token.id === "time"),
  );
  const trailing = slotTime ? itemNode(slotTime) : timeShown ? null : status;
  const showsTopTrailing = trailing !== null || Boolean(props.topTrailing);
  // Lines under the title start where the title text does.
  const titleTextInset = layout[titleLine]
    .slice(
      0,
      layout[titleLine].findIndex((token) => token.id === "title"),
    )
    .some(
      (token) => token.id === "projectIcon" && content.project && content.showProjectIcon !== false,
    )
    ? metrics.projectIconSize + metrics.leadingGap
    : 0;
  const renderItems = (tokens: ReadonlyArray<SidebarRowToken>, onTitleLine: boolean) =>
    tokens.map((token) => {
      const node = itemNode(token);
      if (node === null) return null;
      const grows =
        token.id === "spacer" ||
        (token.id === "title" && !tokens.some((other) => other.id === "spacer"));
      // Title lines use items-start so wrapped titles stay anchored; center sibling items on line 1.
      const alignToTitleFirstLine = onTitleLine && token.id !== "title" && token.id !== "spacer";
      return (
        <View
          key={token.key}
          className={cn(
            token.id === "title" ? "min-w-12" : "min-w-0",
            grows ? "flex-1" : isTextItem(token) ? "shrink" : "shrink-0",
            alignToTitleFirstLine && "justify-center",
          )}
          style={alignToTitleFirstLine ? { minHeight: metrics.titleLineHeight } : undefined}
        >
          {node}
        </View>
      );
    });
  const visibleLines = VISIBLE_ROW_LINES.filter((line) => lines[line] !== null);
  return (
    <>
      {visibleLines.map((line, visibleIndex) => {
        const tokens = lines[line]!;
        const isTitleLine = line === titleLine;
        const lineSpacingStyle = isTitleLine ? metrics.titleLineStyle : metrics.metadataLineStyle;
        const lineIndex = VISIBLE_ROW_LINES.indexOf(line);
        const shown =
          line === "top" && slotTime ? tokens.filter((token) => token !== slotTime) : tokens;
        return (
          <View key={line}>
            <View
              className={cn(
                "flex-row",
                !lineSpacingStyle && "gap-2",
                visibleIndex > 0 && "mt-1",
                isTitleLine ? "items-start" : "items-center",
              )}
              style={[
                {
                  // A kept line holds its height even when it has nothing to show.
                  minHeight: isTitleLine ? metrics.titleLineHeight : metrics.metadataLineHeight,
                  paddingLeft: lineIndex > titleLineIndex ? titleTextInset : 0,
                },
                lineSpacingStyle,
                // Android carries the space above a line in its line styles; the first line
                // never has one, even when the title moved below it.
                lineSpacingStyle === undefined
                  ? null
                  : { marginTop: visibleIndex > 0 ? metrics.metadataLineStyle?.marginTop : 0 },
              ]}
            >
              {line === errorLine && props.error ? (
                <>
                  <Text className={cn("flex-1 text-xs", props.error.className)} numberOfLines={1}>
                    {props.error.text}
                  </Text>
                  {renderItems(
                    shown.filter((token) => !isTextItem(token) && token.id !== "spacer"),
                    isTitleLine,
                  )}
                </>
              ) : (
                renderItems(shown, isTitleLine)
              )}
              {line === "top" && showsTopTrailing ? (
                <View
                  className={cn(
                    "ml-auto flex-row items-center",
                    !metrics.trailingClusterStyle && "gap-1.5",
                  )}
                  style={[
                    {
                      minHeight: isTitleLine ? metrics.titleLineHeight : metrics.metadataLineHeight,
                    },
                    metrics.trailingClusterStyle,
                  ]}
                >
                  {props.topTrailing}
                  {trailing}
                </View>
              ) : null}
            </View>
            {isTitleLine && props.belowTitle ? (
              <View
                className={metrics.belowTitleStyle ? undefined : "mt-1"}
                style={[{ paddingLeft: titleTextInset }, metrics.belowTitleStyle]}
              >
                {props.belowTitle}
              </View>
            ) : null}
          </View>
        );
      })}
    </>
  );
}
