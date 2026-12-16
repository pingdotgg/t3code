import type { ThreadGroupRow } from "@t3tools/client-runtime/state/thread-groups";
import { useAtomValue } from "@effect/atom-react";
import * as Dialog from "../../components/ui/Dialog";
import { attachedLaunchIssue } from "@t3tools/client-runtime/issue-launch";
import type { ThreadRowProviderInstance } from "./thread-provider-instance";
import {
  THREAD_LIST_V2_FOLDER_ROW_CONTENT_CLASS_NAME,
  THREAD_LIST_V2_GROUP_INSETS,
  THREAD_LIST_V2_GROUP_RAIL_LIGHT_OPACITY,
  THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
  THREAD_LIST_V2_ROW_DIVIDERS,
  THREAD_LIST_V2_SIDEBAR_FOLDER_ROW_CONTENT_CLASS_NAME,
  THREAD_LIST_V2_SIDEBAR_ROW_STYLE,
  selectedThreadRowColors,
  getThreadListV2NewBranchMenuTitle,
  getThreadListV2RowAppearance,
} from "./thread-list-v2-row-appearance";
import { RowPressable } from "../../components/ui/RowPressable";
import { CustomSnoozeSheet } from "./CustomSnoozeSheet";
import { appAtomRegistry } from "../../state/atom-registry";
import { threadArrangementOpenAtom } from "../../state/thread-order";
import { staleThreadRowEnvironmentIdsAtom, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useVisibleSecondClock } from "./use-visible-second-clock";
import type { ThreadMoveDestination } from "./threadOrder";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentThreadSearchMatch } from "@t3tools/client-runtime/state/thread-search";
import {
  formatWorkingDurationLabel,
  resolveThreadWorkingStartedAt,
  workingDurationShownMs,
} from "@t3tools/client-runtime/state/models";
import {
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ThreadGroup,
} from "@t3tools/contracts";
import { toServerClock } from "@t3tools/client-runtime/clock";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { canSnooze, type SnoozePreset } from "@t3tools/client-runtime/state/thread-settled";
import { shouldRecedeThreadListRow } from "@t3tools/client-runtime/state/thread-status";
import {
  countFinishedPipelineSegments,
  isPipelineAttentionStatus,
  mergePipelineParentStatus,
  pipelineAttentionNoun,
  pipelineStepLabelWithoutAttempt,
  type PipelineProgressStatus,
  type PipelineStepStatus,
} from "@t3tools/client-runtime/state/pipeline-nesting";
import { threadChipCopyTarget } from "@t3tools/client-runtime/thread-reference";
import type { MenuAction } from "@react-native-menu/menu";
import { StackActions, useNavigation } from "@react-navigation/native";
import { msg, T, useGT, useMessages, plural, part, Var, type Msg } from "gt-react-native";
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
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type {
  ProjectFolderDot,
  ThreadListV2GroupHeading,
  ThreadListV2ProjectFolderListItem,
  ThreadListV2ProjectFolderMoreListItem,
  ThreadListV2Variant,
} from "@t3tools/client-runtime/state/thread-list";
import type { HomeProjectScope } from "../home/homeThreadList";
import {
  ProviderIcon,
  ProviderInstanceIcon,
  providerInstanceNameLabel,
} from "../../components/ProviderIcon";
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
  ungroupThreadGroup,
} from "./threadGroupActions";
import {
  resolveThreadListV2SwipeActions,
  resolveThreadSwipeButtons,
  type ThreadSwipePreferences,
} from "@t3tools/client-runtime/state/thread-list";
import { threadCanArchive } from "../home/threadArchive";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import {
  THREAD_LIST_V2_SETTLED_PAGE_COUNT,
  threadListV2ShowMoreAccessibilityLabel,
  resolveThreadListV2SnoozeGateExpiryMs,
  resolveThreadListV2SnoozeMenuSelection,
  resolveThreadListV2SnoozePresets,
  threadHasUnseenCompletion,
  resolveThreadListV2RowStatus,
  resolveThreadListV2Status,
  resolveThreadListV2ProviderStack,
  layoutThreadListV2RowMenuActions,
  threadListV2RowAccessibilityLabel,
  type ThreadListV2PipelineSegment,
  type ThreadListV2Status,
} from "./threadListV2";
import { QueuedMessageIcon } from "./queued-message-icon";
import { shouldFadeThreadRow } from "./thread-row-emphasis";
import { ThreadSearchMatchExcerpt } from "./thread-search-match";
import {
  ThreadHostPressureIcon,
  showThreadHostPressureNote,
  useThreadHostPressureNote,
} from "./ThreadHostPressureIcon";
import { useScaledTextRole } from "../settings/appearance/useScaledTextRole";
import { LinearAgentBadge } from "../../components/LinearAgentIndicator";
import { useLinearAgentLink } from "../../state/linearAgent";
import { JiraAgentBadge } from "../../components/JiraAgentIndicator";
import { useJiraAgentLink } from "../../state/jiraAgent";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { pullRequestStatus } from "../pull-requests/pullRequestStatus";
import {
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
const STATUS_LABEL_BY_STATUS: Partial<Record<ThreadListV2Status, StatusLabel>> = {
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
  queued: {
    label: msg({ context: "thread status" })`Queued`,
    icon: "clock",
    className: "text-foreground-muted",
    iconTintClassName: "accent-foreground-muted",
  },
  waiting: {
    label: msg({ context: "thread status" })`Waiting`,
    icon: "circle.dashed.inset.filled",
    className: "text-foreground-muted",
    iconTintClassName: "accent-foreground-muted",
  },
  stuck: {
    label: msg({ context: "thread status" })`Possibly stuck`,
    icon: "exclamationmark.circle",
    className: "text-warning-foreground",
    iconTintClassName: "accent-warning-foreground",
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
/** A row whose environment is checking in, so its content can be out of date. */
const SYNC_DIMMED_STYLE = { opacity: 0.76 } as const;
const FADED_CARD_STYLE = { opacity: 0.55 } as const;
const DONE_STATUS_LABEL: StatusLabel = {
  label: msg({ context: "thread status, turn finished" })`Done`,
  icon: "checkmark.circle.fill",
  className: "text-adaptive-emerald-700-300",
  iconTintClassName: "accent-adaptive-emerald-700-300",
};

// DM Sans has no tabular figures, so a ticking timer in it reflows the row every second.
const TABULAR_DURATION_STYLE = {
  fontFamily: Platform.OS === "ios" ? "System" : "sans-serif",
  fontWeight: "700",
  fontVariant: ["tabular-nums"],
} as const;

function ThreadListV2Duration(props: {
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
  status: ThreadListV2Status,
  options: { readonly goalActive: boolean; readonly unread: boolean },
): StatusLabel | undefined {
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
}) {
  const gt = useGT();
  const m = useMessages();
  const { selected, value } = props;
  if (value.kind === "woke") {
    return (
      <Pressable
        className="-m-2.5 flex-row items-center gap-1 p-2.5"
        accessibilityRole="button"
        accessibilityLabel={gt`Dismiss Woke notification`}
        onPress={value.onDismiss}
        onLongPress={() => undefined}
        style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
      >
        <SymbolView
          name="alarm.fill"
          size={13}
          tintColorClassName={
            selected ? selectedThreadRowColors.iconTintClassName : "accent-adaptive-sky-600-400"
          }
          type="monochrome"
          weight="semibold"
        />
        <Text
          className={cn(
            "text-xs font-t3-bold",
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
        size={13}
        tintColorClassName={
          selected ? selectedThreadRowColors.iconTintClassName : label.iconTintClassName
        }
        type="monochrome"
        weight="semibold"
      />
      <Text
        className={cn(
          "text-xs font-t3-bold",
          selected ? selectedThreadRowColors.foregroundClassName : label.className,
        )}
      >
        {label.label === null ? null : m(label.label)}
        {value.timerStartedAt === null ? null : (
          <ThreadListV2Duration
            environmentId={props.environmentId}
            startedAt={value.timerStartedAt}
            leadingSpace={label.label !== null}
          />
        )}
      </Text>
    </View>
  );
}

// A quiet rail under the parent's icon with a tick into each step; the last one closes it.
function PipelineStepConnector(props: {
  readonly left: number;
  readonly last: boolean;
  readonly className: string;
}) {
  return (
    <>
      <View
        pointerEvents="none"
        className={cn("absolute top-0 w-px", props.className)}
        style={{ left: props.left, ...(props.last ? { height: "50%" } : { bottom: 0 }) }}
      />
      <View
        pointerEvents="none"
        className={cn("absolute top-1/2 h-px w-2.5", props.className)}
        style={{ left: props.left }}
      />
    </>
  );
}

const PIPELINE_SEGMENT_CLASS_NAME: Record<PipelineProgressStatus, string> = {
  completed: "bg-adaptive-emerald-600-400",
  running: "bg-adaptive-sky-600-400",
  attention: "bg-adaptive-indigo-600-300",
  failed: "bg-adaptive-rose-600-400",
  stopped: "bg-foreground-muted",
  skipped: "bg-foreground-muted/35",
  pending: "bg-foreground-muted/15",
};

/** A pipeline parent's progress: one segment per step and a done count. Tapping it shows or hides the steps. */
function PipelineProgressLine(props: {
  readonly segments: ReadonlyArray<ThreadListV2PipelineSegment>;
  /** Unset while no step has a row to show. */
  readonly expanded: boolean | undefined;
  readonly onToggle: () => void;
  readonly iconTintClassName: string;
  readonly countClassName: string;
}) {
  const gt = useGT();
  const content = (
    <>
      {props.expanded === undefined ? null : (
        <SymbolView
          name="chevron.right"
          size={10}
          tintColorClassName={props.iconTintClassName}
          type="monochrome"
          weight="semibold"
          style={{ transform: [{ rotate: props.expanded ? "90deg" : "0deg" }] }}
        />
      )}
      <View className="min-w-0 flex-1 flex-row gap-0.5">
        {props.segments.map((segment) => (
          <View
            key={segment.stepId}
            className={cn("h-1 flex-1 rounded-full", PIPELINE_SEGMENT_CLASS_NAME[segment.status])}
          />
        ))}
      </View>
      <Text className={cn("text-2xs tabular-nums", props.countClassName)}>
        {countFinishedPipelineSegments(props.segments)}/{props.segments.length}
      </Text>
    </>
  );
  if (props.expanded === undefined) {
    return <View className="flex-row items-center gap-1.5">{content}</View>;
  }
  return (
    <Pressable
      // Padding cancelled by negative margin grows the touch target without moving the bar.
      className="-my-1.5 flex-row items-center gap-1.5 py-1.5"
      accessibilityRole="button"
      accessibilityLabel={props.expanded ? gt`Hide pipeline steps` : gt`Show pipeline steps`}
      accessibilityState={{ expanded: props.expanded }}
      onPress={props.onToggle}
      // Handle long-press so opening the iOS row menu cannot also toggle the steps on release.
      onLongPress={() => undefined}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      {content}
    </Pressable>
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

function ThreadListV2Section(props: {
  readonly label: string;
  readonly pane?: "screen" | "sidebar";
}) {
  const sidebarPane = props.pane === "sidebar";
  return (
    <View
      className={cn("mb-1.5 mt-4 flex-row items-center gap-2.5", sidebarPane ? "px-3" : "px-5")}
    >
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

const ThreadListV2SectionDivider = memo(function ThreadListV2SectionDivider(props: {
  readonly label: string;
  readonly pane?: "screen" | "sidebar";
}) {
  return <ThreadListV2Section {...props} />;
});

type ThreadListV2ShelfHeaderProps = {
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
  stuck: {
    label: msg({ context: "thread list section" })`Possibly stuck`,
    count: ({ count }: { count: number }) =>
      msg`${plural(
        { count },
        {
          one: part`${{ count }} possibly stuck thread`,
          other: part`${{ count }} possibly stuck threads`,
        },
      )}`,
    collapse: msg("Collapses the possibly stuck threads."),
    expand: msg("Expands the possibly stuck threads."),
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

function ThreadListV2ShelfHeader(
  props: ThreadListV2ShelfHeaderProps & { readonly kind: keyof typeof SHELF_COPY },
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

export const ThreadListV2WorkingShelfHeader = memo(function ThreadListV2WorkingShelfHeader(
  props: ThreadListV2ShelfHeaderProps,
) {
  return <ThreadListV2ShelfHeader {...props} kind="working" />;
});

export const ThreadListV2StuckShelfHeader = memo(function ThreadListV2StuckShelfHeader(
  props: ThreadListV2ShelfHeaderProps,
) {
  return <ThreadListV2ShelfHeader {...props} kind="stuck" />;
});

export const ThreadListV2SnoozedShelfHeader = memo(function ThreadListV2SnoozedShelfHeader(
  props: ThreadListV2ShelfHeaderProps,
) {
  return <ThreadListV2ShelfHeader {...props} kind="snoozed" />;
});

export const ThreadListV2SettledShelfHeader = memo(function ThreadListV2SettledShelfHeader(
  props: ThreadListV2ShelfHeaderProps,
) {
  return <ThreadListV2ShelfHeader {...props} kind="settled" />;
});

const FOLDER_DOT_CLASS_NAME: Record<ProjectFolderDot, string> = {
  attention: "bg-warning-foreground",
  failed: "bg-danger-foreground",
  unread: "bg-adaptive-emerald-600-400",
  working: "bg-adaptive-sky-600-400",
};

const ThreadListV2ProjectFolderHeader = memo(function ThreadListV2ProjectFolderHeader(props: {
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
        className="min-h-10 flex-1 flex-row items-center gap-2 pr-2"
        disabled={props.disabled}
        onPress={() => props.onToggle(scope.key)}
        style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
      >
        <ProjectFavicon
          environmentId={project.environmentId}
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
          className="h-10 w-8 items-center justify-center"
          onPress={() => onNewThreadInProject(targetProject)}
          style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
        >
          <SymbolView name="plus" size={14} tintColorClassName={mutedTint} type="monochrome" />
        </Pressable>
      ) : null}
      <Pressable
        accessibilityElementsHidden
        importantForAccessibility="no"
        className="h-10 w-7 items-center justify-center"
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
      : THREAD_LIST_V2_GROUP_RAIL_LIGHT_OPACITY;
  return (
    <View
      pointerEvents="none"
      importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden
      className={props.sidebarPane ? undefined : THREAD_LIST_V2_GROUP_INSETS.railClassName}
      style={{
        position: "absolute",
        ...(props.sidebarPane ? { left: THREAD_LIST_V2_SIDEBAR_ROW_STYLE.paddingHorizontal } : {}),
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

const GROUP_MENU_ACTION_IDS = { rename: "group:rename", ungroup: "group:ungroup" } as const;

/** A thread group's heading: toggles its rows, and long press or ⋯ renames or ungroups it. */
export const ThreadListV2GroupHeader = memo(function ThreadListV2GroupHeader(props: {
  readonly heading: ThreadListV2GroupHeading;
  readonly sharedWakeLabelText: string | undefined;
  /** Every machine under the heading lets this connection change its threads. */
  readonly canEdit: boolean;
  readonly pane?: "screen" | "sidebar";
  readonly onToggle: (heading: ThreadListV2GroupHeading) => void;
}) {
  const gt = useGT();
  const { heading } = props;
  const { projectIconSize } = useThreadRowMetrics();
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
  const menuActions: MenuAction[] = [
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
  const onMenuAction = ({ nativeEvent }: { readonly nativeEvent: { readonly event: string } }) => {
    if (nativeEvent.event === GROUP_MENU_ACTION_IDS.rename) renameThreadGroup(heading.group);
    if (nativeEvent.event === GROUP_MENU_ACTION_IDS.ungroup) ungroupThreadGroup(heading.group);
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
    ...(heading.pullRequestCount > 0
      ? [
          gt`${plural(
            { count: heading.pullRequestCount },
            {
              one: part`${{ shown: pullRequestLabel }} thread with a pull request`,
              other: part`${{ shown: pullRequestLabel }} threads with a pull request`,
            },
          )}`,
        ]
      : []),
  ].join(", ");
  return (
    <View
      className={cn(
        "mt-1 flex-row items-center pr-1",
        !sidebarPane && THREAD_LIST_V2_GROUP_INSETS.headingClassName,
      )}
      style={{
        marginLeft: THREAD_LIST_V2_GROUP_INSETS.marginLeft,
        ...(sidebarPane ? { paddingLeft: THREAD_LIST_V2_SIDEBAR_ROW_STYLE.paddingHorizontal } : {}),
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
    </View>
  );
});

const ThreadListV2ProjectFolderMoreRow = memo(function ThreadListV2ProjectFolderMoreRow(props: {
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

export function renderThreadListV2ProjectFolderRow(input: {
  readonly item: ThreadListV2ProjectFolderListItem | ThreadListV2ProjectFolderMoreListItem;
  readonly scopeByKey: ReadonlyMap<string, HomeProjectScope>;
  readonly resolveNewThreadProject: (scope: HomeProjectScope) => EnvironmentProject | undefined;
  readonly onNewThreadInProject: (project: EnvironmentProject) => void;
  readonly onToggle: (folderKey: string) => void;
  readonly onToggleShowAll: (folderKey: string) => void;
  readonly pane: "screen" | "sidebar";
}) {
  if (input.item.type === "v2-project-folder-more") {
    return (
      <ThreadListV2ProjectFolderMoreRow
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
    <ThreadListV2ProjectFolderHeader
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

export const ThreadListV2ShowMoreRow = memo(function ThreadListV2ShowMoreRow(props: {
  readonly pane?: "screen" | "sidebar";
  readonly hiddenCount: number;
  /** Older settled threads are loading, or their last read failed. */
  readonly state?: "loading" | "failed";
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const sidebarPane = props.pane === "sidebar";
  const nextPageCount = Math.min(props.hiddenCount, THREAD_LIST_V2_SETTLED_PAGE_COUNT);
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
          ? threadListV2ShowMoreAccessibilityLabel(props.hiddenCount, messages)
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

export const ThreadListV2PendingRow = memo(function ThreadListV2PendingRow(props: {
  readonly pendingTask: PendingNewTask;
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
  const { pendingTask, onSelectPendingTask, onDeletePendingTask } = props;
  const { width: windowWidth, fontScale } = useWindowDimensions();
  const titleTypography = useScaledTextRole("body");
  const metadataTypography = useScaledTextRole("label");
  const projectIconSize = titleTypography.fontSize * 1.25 * fontScale;
  const machineIconSize = metadataTypography.fontSize * fontScale;
  // Android's nonlinear system text scaling can differ from the fontScale estimate.
  const [androidTitleLineHeight, setTitleLineHeight] = useState(
    titleTypography.lineHeight * fontScale,
  );
  const titleLineHeight =
    Platform.OS === "android" ? androidTitleLineHeight : titleTypography.lineHeight * fontScale;
  const dormant = useSwipeRowDormant(props.activationKey);
  const theme = useUniwindTheme();
  const sidebarPane = props.pane === "sidebar";
  const selected = props.selected ?? false;
  const rowAppearance = getThreadListV2RowAppearance(theme, sidebarPane, selected);
  const gt = useGT();
  const m = useMessages();
  const isDraft = pendingTask.kind === "draft";
  const draftIssue =
    pendingTask.kind === "draft"
      ? attachedLaunchIssue(pendingTask.draft.launchIssue, pendingTask.draft.context?.records ?? [])
      : null;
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

  const titleTextInset = props.project ? projectIconSize + 8 : 0;
  const rowContent = (
    <>
      <View className="flex-row items-start gap-2">
        {props.project ? (
          <View className="justify-center" style={{ height: titleLineHeight }}>
            <ProjectFavicon
              environmentId={pendingTask.environmentId}
              faviconPath={props.project.faviconPath}
              projectIcon={props.project.projectIcon}
              size={projectIconSize}
              projectTitle={props.project.title}
              workspaceRoot={props.project.workspaceRoot}
              fallbackProjects={props.projectIconFallbacks ?? []}
            />
          </View>
        ) : null}
        <Text
          className={cn(
            "flex-1 text-base font-t3-medium",
            selected
              ? selectedThreadRowColors.foregroundClassName
              : rowAppearance.foregroundClassName,
          )}
          numberOfLines={2}
          onTextLayout={
            Platform.OS === "android"
              ? ({ nativeEvent }) => {
                  const firstLine = nativeEvent.lines[0];
                  if (firstLine && Math.abs(firstLine.height - titleLineHeight) > 0.5) {
                    setTitleLineHeight(firstLine.height);
                  }
                }
              : undefined
          }
        >
          {pendingTask.title}
        </Text>
        {isDraft ? (
          <View className="flex-row items-center gap-1" style={{ minHeight: titleLineHeight }}>
            <SymbolView
              name="square.and.pencil"
              size={13}
              tintColorClassName={
                selected
                  ? selectedThreadRowColors.iconTintClassName
                  : "accent-adaptive-amber-700-300"
              }
              type="monochrome"
              weight="semibold"
            />
            <Text
              className={cn(
                "text-xs font-t3-bold",
                selected
                  ? selectedThreadRowColors.foregroundClassName
                  : "text-adaptive-amber-700-300",
              )}
            >
              {draftIssue ? (
                <T>
                  Draft · from <Var>{draftIssue.identifier}</Var>
                </T>
              ) : (
                <T>Draft</T>
              )}
            </Text>
          </View>
        ) : null}
      </View>
      {!isDraft ? (
        <View className="mt-1" style={{ paddingLeft: titleTextInset }}>
          <Text
            className={cn(
              "text-xs",
              selected
                ? selectedThreadRowColors.foregroundClassName
                : rowAppearance.tertiaryForegroundClassName,
            )}
          >
            <T>Sends on reconnect</T>
          </Text>
        </View>
      ) : null}
      {branch || props.environmentLabel ? (
        <View className="mt-1 flex-row items-center gap-1" style={{ paddingLeft: titleTextInset }}>
          {props.environmentLabel && props.environmentMachine ? (
            <EnvironmentMachineSymbol
              kind={props.environmentMachine}
              size={machineIconSize}
              tintColorClassName={
                selected
                  ? selectedThreadRowColors.mutedIconTintClassName
                  : rowAppearance.tertiaryIconTintClassName
              }
            />
          ) : null}
          <Text
            className={cn(
              "shrink text-xs text-foreground-muted",
              selected
                ? selectedThreadRowColors.mutedForegroundClassName
                : rowAppearance.mutedForegroundClassName,
            )}
            numberOfLines={1}
          >
            {branch ? (
              <Text
                className={cn(
                  "font-mono text-xs",
                  selected
                    ? selectedThreadRowColors.mutedForegroundClassName
                    : rowAppearance.mutedForegroundClassName,
                )}
              >
                {branch}
              </Text>
            ) : null}
            {branch && props.environmentLabel ? "  ·  " : null}
            {props.environmentLabel ? (
              <Text
                className={cn(
                  "text-xs",
                  selected
                    ? selectedThreadRowColors.mutedForegroundClassName
                    : rowAppearance.tertiaryForegroundClassName,
                )}
              >
                {props.environmentLabel}
              </Text>
            ) : null}
          </Text>
        </View>
      ) : null}
    </>
  );

  return (
    <>
      {props.showPendingDivider ? (
        <ThreadListV2SectionDivider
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
                  <View className={THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME}>{rowContent}</View>
                  {THREAD_LIST_V2_ROW_DIVIDERS && props.showTrailingDivider !== false ? (
                    <View className="ml-5 h-px bg-border-subtle" />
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

const ThreadListV2ThreadRow = memo(function ThreadListV2ThreadRow(props: {
  readonly outline?: ThreadGroupRow | undefined;
  /** The last row under its group's heading: the connector ends here. */
  readonly groupEnd?: boolean;
  /** The group holds the selected thread, which brightens its connector. */
  readonly groupActive?: boolean;
  readonly thread: EnvironmentThreadShell;
  readonly variant: ThreadListV2Variant;
  /** A pipeline step under its parent: indented, shows its own status, offers no settle, snooze or pin. */
  readonly nested?: boolean;
  readonly isLastStep?: boolean;
  /** On a pipeline's parent: what its steps need; replaces a quiet status of its own. */
  readonly stepStatus?: PipelineStepStatus | null;
  /** On a pipeline step: its label under the parent; the thread title when unset. */
  readonly stepLabel?: string;
  /** On a step of a live run that will redo it: no unseen "Done". */
  readonly suppressUnseenDone?: boolean;
  /** Background work outlived the user's threshold since the last turn ended. */
  readonly possiblyStuck?: boolean;
  /** On an earlier attempt of a step: its number; the row is dimmed. */
  readonly earlierAttempt?: number;
  /** On a pipeline's parent: the step its attention badge opens; null opens the parent. */
  readonly attentionTarget?: EnvironmentThreadShell | null;
  readonly attentionLabel?: string;
  /** On a pipeline's parent: its progress bar. */
  readonly pipelineProgress?: ReadonlyArray<ThreadListV2PipelineSegment>;
  /** On a pipeline's parent with step rows: whether they all show. */
  readonly pipelineExpanded?: boolean;
  readonly onTogglePipelineSteps?: (threadKey: string) => void;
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
    onTogglePipelineSteps,
  } = props;
  const snoozedRow = props.snoozed === true;
  const pinnedRow = props.pinned === true;
  const selectionMode = props.selectionMode === true;
  const multiSelected = selectionMode && props.multiSelected === true;
  const inFolder = variant === "folder";
  // Steps follow their parent's shelf, so they offer none of the shelf actions.
  const nested = props.nested === true;
  const settlementSupported = props.settlementSupported && !nested;
  const snoozeSupported = props.snoozeSupported && !nested;
  const pinningSupported = props.pinningSupported && !nested;
  const dormant = useSwipeRowDormant(props.activationKey);

  const { providerStack, providerIconUrl } = useMemo(() => {
    const provider = props.providers?.find(
      (candidate) =>
        candidate.instanceId ===
        (thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId),
    );
    return {
      providerStack: resolveThreadListV2ProviderStack(thread, props.providers),
      providerIconUrl: provider?.iconUrl,
    };
  }, [thread, props.providers]);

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
  const rowAppearance = getThreadListV2RowAppearance(theme, sidebarPane, selected);

  const swipeContainerStyle =
    grouped && rowAppearance.swipeContainerStyle
      ? { ...rowAppearance.swipeContainerStyle, marginVertical: 0 }
      : rowAppearance.swipeContainerStyle;

  const rawStatus = resolveThreadListV2Status(thread);
  const status = mergePipelineParentStatus(
    resolveThreadListV2RowStatus(thread, props.possiblyStuck === true),
    props.stepStatus ?? null,
  );
  const isUnread =
    status === "ready" && props.suppressUnseenDone !== true && threadHasUnseenCompletion(thread);
  const showsWoke = status === "ready" && props.wokeAt !== null;
  const liveSyncing = useAtomValue(staleThreadRowEnvironmentIdsAtom, (ids) =>
    ids.has(thread.environmentId),
  );
  const syncing = !props.preview && liveSyncing;
  const statusEntry = threadRowStatusLabel(status, {
    goalActive: thread.goal?.status === "active",
    // A completion read from rows that are still checking in can be old news.
    unread: isUnread && !syncing,
  });
  const statusLabel = statusEntry && {
    ...statusEntry,
    label: statusEntry.label === null ? null : m(statusEntry.label),
  };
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

  const visitThread = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  const markThreadUnread = useAtomCommand(threadEnvironment.markUnread, { reportFailure: false });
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
  const pipelineProgress = props.pipelineProgress;
  const pipelineExpanded = props.pipelineExpanded;
  // A run's attention badge opens the step that needs the user, or the parent when it has no thread yet.
  const attentionBadge =
    !nested &&
    props.attentionTarget !== undefined &&
    props.stepStatus != null &&
    props.stepStatus !== "working" &&
    status === props.stepStatus;
  const attentionTargetThread = props.attentionTarget ?? thread;
  const attentionBadgeLabel =
    props.attentionLabel === undefined || !isPipelineAttentionStatus(status)
      ? `${thread.title} needs your attention`
      : `${props.attentionLabel} needs your ${pipelineAttentionNoun(status)}`;
  const earlierAttemptLabel =
    nested && props.earlierAttempt !== undefined
      ? pipelineStepLabelWithoutAttempt(props.stepLabel ?? thread.title)
      : null;
  const openAttention = useCallback(
    () => onSelectThread(attentionTargetThread),
    [onSelectThread, attentionTargetThread],
  );
  // VoiceOver cannot focus buttons inside the accessible row.
  const pipelineAccessibilityActions = useMemo(
    () =>
      pipelineExpanded === undefined
        ? []
        : [
            {
              name: "togglePipelineSteps",
              label: pipelineExpanded ? gt`Hide pipeline steps` : gt`Show pipeline steps`,
            },
          ],
    [gt, pipelineExpanded],
  );
  const rowAccessibilityActions = useMemo(
    () => [
      ...(attentionBadge && props.attentionLabel !== undefined
        ? [{ name: "openAttention", label: gt`Open ${{ name: props.attentionLabel }}` }]
        : []),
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
      ...pipelineAccessibilityActions,
    ],
    [
      attentionBadge,
      gt,
      hostPressure,
      issueBadgeLabel,
      pendingSync,
      pipelineAccessibilityActions,
      prBadgeLabel,
      props.attentionLabel,
      props.preview,
      showsWoke,
    ],
  );
  const threadAccessibilityLabel = [
    threadListV2RowAccessibilityLabel(
      {
        title:
          earlierAttemptLabel === null
            ? thread.title
            : gt`${{ label: earlierAttemptLabel }}, attempt ${{ attempt: props.earlierAttempt }}`,
        variant,
        woke: !pendingSync && showsWoke,
        // Working and waiting rows show only an icon and a duration, so name them for speech.
        statusLabel:
          pendingSync || !statusLabel
            ? undefined
            : (statusLabel.label ??
              (status === "waiting"
                ? gt({ context: "thread status" })`Waiting`
                : gt({ context: "thread status" })`Working`)),
        timeLabel,
        snoozeWakeLabel: snoozedRow && !pendingSync ? snoozeWakeLabelText : undefined,
        providerNameLabel,
        hasQueuedMessages: props.hasQueuedMessages === true,
        regeneratingTitle: isRegeneratingTitle,
      },
      m,
    ),
    attentionBadge
      ? props.attentionLabel === undefined
        ? "needs your attention"
        : attentionBadgeLabel
      : null,
    pipelineProgress
      ? `${countFinishedPipelineSegments(pipelineProgress)} of ${pipelineProgress.length} steps done`
      : null,
    hostPressure === null ? null : hostPressure.title,
  ]
    .filter((part) => part !== null)
    .join(", ");
  // The group heading is drawn inside its first row, so that row announces it.
  const rowAccessibilityLabel = props.outline?.heading
    ? `${props.outline.heading}, ${threadAccessibilityLabel}`
    : threadAccessibilityLabel;
  const rowAccessibilityState = {
    selected,
    ...(pipelineExpanded === undefined ? {} : { expanded: pipelineExpanded }),
  };

  const handleDelete = useCallback(() => onDeleteThread(thread), [onDeleteThread, thread]);
  const handleRename = useCallback(() => onRenameThread(thread), [onRenameThread, thread]);
  const { canOperateThread, triageOnly, canShareWithGuest } = props;
  const canContinueElsewhere = props.canMoveThreads && threadCanStartHandoff(thread.handoff);
  const canMoveWorkspace =
    useCanMoveThreadWorkspace(thread.environmentId) &&
    thread.lineage.relationshipToParent !== "subagent" &&
    threadCanStartHandoff(thread.handoff) &&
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
  const togglePipelineSteps = useCallback(
    () => onTogglePipelineSteps?.(rowIdentity),
    [onTogglePipelineSteps, rowIdentity],
  );
  const pipelineProgressLine = pipelineProgress ? (
    <PipelineProgressLine
      segments={pipelineProgress}
      expanded={pipelineExpanded}
      onToggle={togglePipelineSteps}
      iconTintClassName={
        selected
          ? selectedThreadRowColors.mutedIconTintClassName
          : rowAppearance.tertiaryIconTintClassName
      }
      countClassName={
        selected
          ? selectedThreadRowColors.mutedForegroundClassName
          : rowAppearance.tertiaryForegroundClassName
      }
    />
  ) : null;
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
  const snoozeGateExpiryMs = snoozeSupported
    ? resolveThreadListV2SnoozeGateExpiryMs(thread, { now: thread.latestUserMessageAt ?? "" })
    : null;
  // The window is inclusive, so wake just past it.
  const snoozeGateNowMs = useNowAfter(snoozeGateExpiryMs === null ? null : snoozeGateExpiryMs + 1);
  const snoozeGateNow = new Date(snoozeGateNowMs).toISOString();
  const swipeActions = resolveThreadListV2SwipeActions({
    variant,
    settlementSupported,
    snoozeSupported,
    snoozable: canSnooze(thread, { now: snoozeGateNow }),
    snoozed: snoozedRow,
  });
  const snoozePresets =
    swipeActions.secondary === "snooze" && props.snoozePresetMinute && props.resolvedSnoozePresets
      ? props.resolvedSnoozePresets
      : resolveThreadListV2SnoozePresets(
          {
            secondary: swipeActions.secondary,
            now: props.snoozePresetMinute ?? snoozeGateNow,
            presets: props.snoozePresets,
          },
          m,
        );
  const snoozePresetActions = useMemo(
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
      props.reorderSupported === true && !nested
        ? [
            { id: "arrange", title: gt`Arrange threads…`, image: "line.3.horizontal" },
            {
              id: "move-up",
              title: gt`Move up`,
              image: "arrow.up",
              attributes: { disabled: props.canMoveUp !== true },
            } satisfies MenuAction,
            {
              id: "move-down",
              title: gt`Move down`,
              image: "arrow.down",
              attributes: { disabled: props.canMoveDown !== true },
            } satisfies MenuAction,
          ]
        : pinningSupported
          ? [{ id: "arrange", title: gt`Arrange threads…`, image: "line.3.horizontal" }]
          : [],
    [gt, nested, pinningSupported, props.canMoveDown, props.canMoveUp, props.reorderSupported],
  );
  const pinMenuItems = useMemo<MenuAction[]>(
    () =>
      pinningSupported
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
    [gt, pinningSupported, thread.pinnedAt],
  );
  const autoSettleMenuItems = useMemo<MenuAction[]>(
    () =>
      props.autoSettleOptOutSupported
        ? [
            {
              id: "auto-settle",
              title: gt`Auto-settle behavior`,
              image: "timer",
              subactions: [
                {
                  id: "auto-settle:enabled",
                  title: gt`Follow settings`,
                  state: thread.autoSettleDisabledAt == null ? "on" : "off",
                },
                {
                  id: "auto-settle:disabled",
                  title: gt({ context: "never auto-settle this thread" })`Never`,
                  state: thread.autoSettleDisabledAt == null ? "off" : "on",
                },
              ],
            } satisfies MenuAction,
          ]
        : [],
    [gt, props.autoSettleOptOutSupported, thread.autoSettleDisabledAt],
  );
  const canTurnIntoProject = canTurnThreadIntoProject(thread);
  const groupMenuItems = useMemo<MenuAction[]>(() => {
    if (props.canGroupThreads !== true) return [];
    const joinable = (props.threadGroups ?? []).filter((group) => group.id !== thread.group?.id);
    const grouped = thread.group != null;
    // iOS menus hold three levels, so a grouped thread's moves and removal share one submenu.
    if (grouped && Platform.OS === "ios") {
      return [
        {
          id: "group-menu",
          title: gt({ context: "submenu, a thread's group actions" })`Group`,
          image: "list.bullet.indent",
          subactions: [
            ...joinable.map((group) => ({ id: `group:join:${group.id}`, title: group.name })),
            { id: "group:new", title: gt`New group…`, image: "plus" },
            { id: "group:remove", title: gt`Remove from group`, image: "minus" },
          ],
        },
      ];
    }
    const title = grouped
      ? gt({ context: "submenu, moves a thread into another thread group" })`Move to group`
      : gt({ context: "submenu, adds a thread to a thread group" })`Add to group`;
    return [
      joinable.length === 0
        ? { id: "group:new", title: `${title}…`, image: "list.bullet.indent" }
        : {
            id: "group-menu",
            title,
            image: "list.bullet.indent",
            subactions: [
              ...joinable.map((group) => ({ id: `group:join:${group.id}`, title: group.name })),
              { id: "group:new", title: gt`New group…`, image: "plus" },
            ],
          },
      ...(grouped ? [{ id: "group:remove", title: gt`Remove from group`, image: "minus" }] : []),
    ];
  }, [gt, props.canGroupThreads, props.threadGroups, thread.group]);
  const secondaryMetaItems = useMemo<MenuAction[]>(
    () => [
      ...(thread.latestRun?.completedAt != null && threadCanArchive(thread.runtime)
        ? [{ id: "mark-unread", title: gt`Mark unread`, image: "envelope.badge" }]
        : []),
      ...buildThreadTitleRegenerationMenuItems(
        {
          supported: props.titleRegenerationSupported,
          isRegenerating: isRegeneratingTitle,
        },
        m,
      ),
    ],
    [
      gt,
      m,
      props.titleRegenerationSupported,
      thread.latestRun,
      thread.runtime,
      isRegeneratingTitle,
    ],
  );
  const menuActions = useMemo<MenuAction[]>(() => {
    const localized = (action: UnresolvedMenuAction): MenuAction => ({
      ...action,
      title: m(action.title),
    });
    const quickTail: MenuAction[] = [
      ...(onStartMultiSelect
        ? [
            {
              id: "select",
              title: gt({ context: "verb, enters multi-select mode for threads" })`Select`,
              image: "checkmark.circle",
            },
          ]
        : []),
      {
        id: "rename",
        title: gt({ context: "verb, thread action" })`Rename`,
        image: "square.and.pencil",
      },
    ];
    // iOS MenuView encodes only three menu levels, so More > Organize > group
    // submenu would lose its children there.
    const groupsUnderMore = Platform.OS === "ios";
    const organizeBase: MenuAction[] = [
      ...(groupsUnderMore ? [] : groupMenuItems),
      ...(canMoveWorkspace
        ? [
            {
              id: "move-workspace",
              title: gt`Move to project…`,
              image: "folder",
              attributes: { disabled: !threadCanArchive(thread.runtime) },
            } satisfies MenuAction,
          ]
        : []),
      ...(canTurnIntoProject
        ? [
            {
              id: "turn-into-project",
              title: gt`Turn into project`,
              image: "folder.badge.plus",
              attributes: { disabled: !threadCanArchive(thread.runtime) },
            } satisfies MenuAction,
          ]
        : []),
      ...(thread.branch
        ? [
            {
              id: "new-thread-on-branch",
              title: getThreadListV2NewBranchMenuTitle(thread.branch, m),
              image: "square.and.pencil",
            },
          ]
        : []),
    ];
    const handOffActions: MenuAction[] = [
      ...(canContinueElsewhere
        ? [
            {
              id: "continue-elsewhere",
              title: gt`Continue on another machine`,
              image: "arrow.up.right",
              // The server refuses a move while a turn runs.
              attributes: { disabled: !threadCanArchive(thread.runtime) },
            } satisfies MenuAction,
          ]
        : []),
      ...(canShareWithGuest
        ? [{ id: "share-guest", title: gt`Share with guest`, image: "person.badge.plus" }]
        : []),
    ];
    const copyActions: MenuAction[] = [
      { id: "copy-thread", title: gt`Copy thread`, image: "text.bubble" },
      { id: "copy-thread-id", title: gt`Copy thread ID`, image: "doc.on.doc" },
    ];
    const archiveAction = localized(LEGACY_MENU_ACTIONS[0]!);
    const shared = {
      secondary: groupsUnderMore ? [...secondaryMetaItems, ...groupMenuItems] : secondaryMetaItems,
      handOff: handOffActions,
    };
    const trailingWithArchive = [...copyActions, ...autoSettleMenuItems, archiveAction];
    if (snoozedRow) {
      return layoutThreadListV2RowMenuActions(
        {
          ...shared,
          direct: [localized(SNOOZED_MENU_ACTIONS[0]!), ...quickTail],
          organize: organizeBase,
          trailing: trailingWithArchive,
          destructive: [localized(SNOOZED_MENU_ACTIONS[1]!)],
        },
        m,
      );
    }
    if (!settlementSupported) {
      return layoutThreadListV2RowMenuActions(
        {
          ...shared,
          direct: [archiveAction, ...pinMenuItems, ...quickTail],
          organize: [...organizeBase, ...reorderMenuItems],
          trailing: copyActions,
          destructive: [localized(LEGACY_MENU_ACTIONS[1]!)],
        },
        m,
      );
    }
    if (canUnsettle) {
      return layoutThreadListV2RowMenuActions(
        {
          ...shared,
          direct: [localized(SLIM_MENU_ACTIONS[0]!), ...pinMenuItems, ...quickTail],
          organize: [
            ...organizeBase,
            ...reorderMenuItems.filter(
              (action) => action.id !== "move-up" && action.id !== "move-down",
            ),
          ],
          trailing: trailingWithArchive,
          destructive: [localized(SLIM_MENU_ACTIONS[1]!)],
        },
        m,
      );
    }
    return layoutThreadListV2RowMenuActions(
      {
        ...shared,
        direct: [
          localized(CARD_MENU_ACTIONS[0]!),
          ...(swipeActions.secondary === "snooze"
            ? [
                {
                  id: "snooze",
                  title: gt({ context: "verb, thread action" })`Snooze`,
                  image: "clock",
                  subactions: snoozePresetActions,
                },
              ]
            : []),
          ...pinMenuItems,
          ...quickTail,
        ],
        organize: [...organizeBase, ...reorderMenuItems],
        trailing: trailingWithArchive,
        destructive: [localized(CARD_MENU_ACTIONS[1]!)],
      },
      m,
    );
  }, [
    autoSettleMenuItems,
    canShareWithGuest,
    canContinueElsewhere,
    canMoveWorkspace,
    canTurnIntoProject,
    groupMenuItems,
    onStartMultiSelect,
    thread.runtime,
    canUnsettle,
    pinMenuItems,
    reorderMenuItems,
    secondaryMetaItems,
    settlementSupported,
    snoozePresetActions,
    snoozedRow,
    gt,
    m,
    swipeActions.secondary,
    thread.branch,
  ]);
  // A step is part of its run: no archive, delete, settle or auto-settle of its own.
  const nestedMenuActions = secondaryMetaItems;
  const handleMenuAction = useCallback(
    ({ nativeEvent }: { readonly nativeEvent: { readonly event: string } }) => {
      if (nativeEvent.event === "select") {
        onStartMultiSelect?.(thread);
        return;
      }
      if (nativeEvent.event === "new-thread-on-branch") onNewThreadOnBranch(thread);
      if (nativeEvent.event === "group:new") addThreadToNewGroup(thread);
      if (nativeEvent.event === "group:remove") removeThreadFromGroup(thread);
      if (nativeEvent.event.startsWith("group:join:")) {
        const id = nativeEvent.event.slice("group:join:".length);
        const group = props.threadGroups?.find((candidate) => candidate.id === id);
        if (group) joinThreadGroup(thread, group);
      }
      if (nativeEvent.event === "settle") handleSettle();
      if (nativeEvent.event === "unsettle") handleUnsettle();
      if (nativeEvent.event === "unsnooze") handleUnsnooze();
      if (nativeEvent.event === "pin") handlePin();
      if (nativeEvent.event === "unpin") handleUnpin();
      if (nativeEvent.event === "auto-settle:enabled") handleSetAutoSettle(true);
      if (nativeEvent.event === "auto-settle:disabled") handleSetAutoSettle(false);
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
      const snoozeSelection = resolveThreadListV2SnoozeMenuSelection({
        event: nativeEvent.event,
        displayedPresets: snoozePresets,
        now: new Date(),
        presets: props.snoozePresets,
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
      markThreadUnread,
      setCustomSnoozeOpen,
      snoozePresets,
      props.snoozePresets,
      props.threadGroups,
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
      const title = gt`Snooze until`;
      return {
        accessibilityLabel: gt`Choose when to snooze ${{ title: thread.title }}`,
        icon: "clock" as const,
        label: gt({ context: "verb, thread action" })`Snooze`,
        menu: { actions: snoozePresetActions, onPressAction: handleMenuAction, title },
        onPress: () =>
          Dialog.choose(
            title,
            snoozePresetActions.map((item) => ({
              text: [item.title, item.subtitle].filter(Boolean).join(" · "),
              onPress: () => handleMenuAction({ nativeEvent: { event: item.id } }),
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
    !canUseMenu || !primaryAction || nested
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
          earlier: props.outline ? [] : providerStack.slice(0, -1),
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
  // The slim row's horizontal padding (px-3 in the sidebar, px-5 on screen).
  const rowInset = sidebarPane ? 12 : 20;
  const titleClassName = cn(
    "text-base",
    inFolder && !recede && "font-t3-medium",
    inFolder || selected ? titleColor : rowAppearance.mutedForegroundClassName,
    (isRegeneratingTitle || (inFolder && fadeCard)) && "opacity-55",
  );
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
  const hasTopTrailing = Boolean(
    props.hasQueuedMessages || pinnedRow || hostPressure || linearLink || jiraLink,
  );
  const runStatus = statusEntry ? (
    <ThreadRowStatus
      environmentId={thread.environmentId}
      selected={selected}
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
  ) : null;
  const statusNode = pendingSync ? (
    <Text className={cn("text-xs", rowItemContent.tone.time)}>{pendingLabel}</Text>
  ) : showsWoke ? (
    <ThreadRowStatus
      environmentId={thread.environmentId}
      selected={selected}
      value={{ kind: "woke", onDismiss: handleAcknowledgeWoke }}
    />
  ) : runStatus === null ? undefined : attentionBadge ? (
    <Pressable
      // Padding cancelled by negative margin grows the touch target to about 44pt without moving the badge.
      className="-m-3 p-3"
      accessibilityRole="button"
      accessibilityLabel={attentionBadgeLabel}
      onPress={openAttention}
      // Handle long-press so opening the iOS row menu cannot also open the step on release.
      onLongPress={() => undefined}
      style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
    >
      {runStatus}
    </Pressable>
  ) : (
    runStatus
  );
  const cardLines = (
    <ThreadRowLines
      content={rowItemContent}
      layout={props.outline?.differences.layout ?? rowLayout}
      error={
        showsError
          ? {
              text: thread.runtime?.lastError ?? "",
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
            {linearLink ? <LinearAgentBadge link={linearLink} /> : null}
            {jiraLink ? <JiraAgentBadge link={jiraLink} /> : null}
            {props.hasQueuedMessages ? <QueuedMessageIcon selected={selected} /> : null}
            {pinnedRow ? (
              <SymbolView
                name="pin"
                size={11}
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
  const cardContent = pipelineProgressLine ? (
    <View>
      {cardLines}
      <View
        className="mt-2"
        style={{ paddingLeft: props.project ? metrics.projectIconSize + 8 : 0 }}
      >
        {pipelineProgressLine}
      </View>
    </View>
  ) : (
    cardLines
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

  const selectionCheckbox = selectionMode ? (
    <View
      pointerEvents="none"
      importantForAccessibility="no-hide-descendants"
      className="justify-center"
      style={variant === "card" ? { height: metrics.titleLineHeight } : undefined}
    >
      <View
        className={cn(
          "items-center justify-center",
          multiSelected ? "border-primary bg-primary" : "border-secondary-border bg-transparent",
        )}
        style={{
          width: 22,
          height: 22,
          borderRadius: 11,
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

  const selectableCardContent = selectionMode ? (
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
      ...pipelineAccessibilityActions,
    ],
    [
      gt,
      hostPressure,
      inFolder,
      issueBadgeLabel,
      pendingSync,
      pipelineAccessibilityActions,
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
    variant === "card" || props.outline ? (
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
        accessibilityState={selectionMode ? { checked: multiSelected } : rowAccessibilityState}
        accessibilityActions={selectionMode ? undefined : rowAccessibilityActions}
        onAccessibilityAction={
          selectionMode
            ? undefined
            : (event) => {
                if (event.nativeEvent.actionName === "openAttention") openAttention();
                if (event.nativeEvent.actionName === "openPullRequests") handleOpenPullRequests();
                if (event.nativeEvent.actionName === "openIssues") handleOpenIssues();
                if (event.nativeEvent.actionName === "dismissWoke") handleAcknowledgeWoke();
                if (event.nativeEvent.actionName === "hostPressure" && hostPressure) {
                  showThreadHostPressureNote(hostPressure);
                }
                if (event.nativeEvent.actionName === "togglePipelineSteps") togglePipelineSteps();
              }
        }
        {...rowPress(close)}
        style={cardStyle}
      >
        {grouped ? (
          <ThreadGroupRail
            end={props.groupEnd === true}
            active={props.groupActive === true}
            sidebarPane={sidebarPane}
          />
        ) : null}
        {sidebarPane ? (
          selectableCardContent
        ) : (
          <View>
            <View className={THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME}>{selectableCardContent}</View>
            {THREAD_LIST_V2_ROW_DIVIDERS &&
            props.showTrailingDivider !== false &&
            (!grouped || props.groupEnd) ? (
              <View className="ml-5 h-px bg-border-subtle" />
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
        accessibilityState={selectionMode ? { checked: multiSelected } : rowAccessibilityState}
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
                if (event.nativeEvent.actionName === "togglePipelineSteps") togglePipelineSteps();
              }
        }
        className={rowBackgroundClassName}
        {...rowPress(close)}
        style={slimStyle}
      >
        <View
          className={cn(
            "flex-row items-center gap-2",
            inFolder
              ? cn(
                  "min-h-[38px] py-1.5",
                  sidebarPane
                    ? THREAD_LIST_V2_SIDEBAR_FOLDER_ROW_CONTENT_CLASS_NAME
                    : THREAD_LIST_V2_FOLDER_ROW_CONTENT_CLASS_NAME,
                )
              : cn(
                  "min-h-[44px] py-2",
                  THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
                  sidebarPane && "px-3",
                ),
          )}
          // Steps start where the parent's title does, with a rail under its icon.
          style={
            nested
              ? {
                  paddingLeft: rowInset + metrics.projectIconSize + 8,
                  ...(props.earlierAttempt === undefined
                    ? syncDimmed
                      ? SYNC_DIMMED_STYLE
                      : {}
                    : { opacity: 0.55 }),
                }
              : syncDimmed
                ? SYNC_DIMMED_STYLE
                : undefined
          }
        >
          {selectionCheckbox}
          {nested ? (
            <PipelineStepConnector
              left={rowInset + metrics.projectIconSize / 2}
              last={props.isLastStep === true}
              className={sidebarPane ? "bg-drawer-border" : "bg-border"}
            />
          ) : !inFolder && props.project ? (
            <View className={selected && snoozedRow ? undefined : "opacity-40"}>
              <ProjectFavicon
                environmentId={thread.environmentId}
                faviconPath={props.project.faviconPath}
                projectIcon={props.project.projectIcon}
                size={metrics.projectIconSize}
                projectTitle={props.project.title}
                workspaceRoot={props.project.workspaceRoot}
                fallbackProjects={projectIconFallbacks}
              />
            </View>
          ) : null}
          <View className="min-w-0 flex-1">
            {earlierAttemptLabel === null ? (
              <Text className={titleClassName} numberOfLines={1}>
                {nested ? (props.stepLabel ?? thread.title) : thread.title}
              </Text>
            ) : (
              // The step name truncates first so the attempt number stays readable.
              <View className="flex-row">
                <Text className={cn(titleClassName, "shrink")} numberOfLines={1}>
                  {earlierAttemptLabel}
                </Text>
                <Text className={cn(titleClassName, "shrink-0")} numberOfLines={1}>
                  {` · ${gt`attempt ${{ attempt: props.earlierAttempt }}`}`}
                </Text>
              </View>
            )}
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
            {pipelineProgressLine ? <View className="mt-1">{pipelineProgressLine}</View> : null}
          </View>
          {pinnedRow ? (
            <SymbolView
              name="pin"
              size={11}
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
              tintColorClassName={
                selected ? selectedThreadRowColors.iconTintClassName : "accent-warning-foreground"
              }
            />
          ) : null}
          {showsSlimIssues
            ? threadRowItemNode({ id: "issues", form: null, key: "issues" }, rowItemContent)
            : null}
          {props.hasQueuedMessages ? <QueuedMessageIcon selected={selected} /> : null}
          {nested && statusLabel ? (
            <View className="flex-row items-center gap-1">
              <SymbolView
                name={statusLabel.icon}
                size={13}
                tintColorClassName={
                  selected
                    ? selectedThreadRowColors.iconTintClassName
                    : statusLabel.iconTintClassName
                }
                type="monochrome"
                weight="semibold"
              />
              <Text
                className={cn(
                  "text-xs font-t3-bold",
                  selected ? selectedThreadRowColors.foregroundClassName : statusLabel.className,
                )}
              >
                {statusLabel.label}
                {status === "working" ? (
                  <ThreadListV2Duration
                    environmentId={thread.environmentId}
                    startedAt={resolveThreadWorkingStartedAt(thread)}
                    leadingSpace={statusLabel.label !== null}
                  />
                ) : null}
              </Text>
            </View>
          ) : inFolder && statusNode ? (
            fadeCard ? (
              <View className="opacity-55">{statusNode}</View>
            ) : (
              statusNode
            )
          ) : !pendingSync && snoozedRow && snoozeWakeLabelText !== undefined ? (
            <View className="flex-row items-center gap-1">
              <SymbolView
                name="alarm"
                size={12}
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

  // Steps never swipe to a destructive action; the row only opens the step.
  if (nested)
    return (
      <View style={swipeContainerStyle}>
        <Menu
          actions={[
            ...(thread.branch
              ? [
                  {
                    id: "new-thread-on-branch",
                    title: getThreadListV2NewBranchMenuTitle(thread.branch, m),
                    image: "square.and.pencil",
                  },
                ]
              : []),
            { id: "copy-thread", title: gt`Copy thread`, image: "text.bubble" },
            { id: "copy-thread-id", title: gt`Copy thread ID`, image: "doc.on.doc" },
            ...nestedMenuActions,
          ]}
          onPressAction={handleMenuAction}
          shouldOpenOnLongPress
        >
          {rowContent(() => {})}
        </Menu>
      </View>
    );

  const withMenu = (close: () => void) => (
    <Menu
      accessibilityLabel={rowAccessibilityLabel}
      actions={
        triageOnly
          ? menuActions.filter((action) => TRIAGE_MENU_ACTION_IDS.has(action.id ?? ""))
          : menuActions
      }
      onPressAction={handleMenuAction}
      shouldOpenOnLongPress
    >
      {rowContent(close)}
    </Menu>
  );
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
          compactActions={variant !== "card"}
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
          resetKey={`${thread.environmentId}:${thread.id}:${variant}:${snoozedRow}:${thread.settledAt}:${thread.unsettledAt}:${thread.snoozedUntil}:${thread.pinnedAt}:${buttons.primary}:${buttons.secondary}`}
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
  // Android's nonlinear system text scaling can differ from the fontScale estimate.
  const [androidTitleLineHeight, setTitleLineHeight] = useState(
    titleTypography.lineHeight * fontScale,
  );
  const titleLineHeight =
    Platform.OS === "android" ? androidTitleLineHeight : titleTypography.lineHeight * fontScale;
  return {
    titleLineHeight,
    metadataLineHeight: metadataTypography.lineHeight * fontScale,
    projectIconSize: titleTypography.fontSize * 1.25 * fontScale,
    machineIconSize: metadataTypography.fontSize * fontScale,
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
        "faviconPath" | "projectIcon" | "workspaceRoot"
      > & {
        readonly title: string;
      })
    | null;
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
    /** Providers the thread was handed off from, oldest first. */
    readonly earlier?: ReadonlyArray<ThreadListProvider>;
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
  return (
    <View style={{ width: props.size, height: props.size }}>
      <SymbolView
        name="folder"
        size={props.size}
        tintColorClassName={props.tintColorClassName}
        type="monochrome"
      />
      <View
        className="absolute"
        style={{ right: -Math.round(props.size / 6), bottom: -Math.round(props.size / 6) }}
      >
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
      return project ? (
        <ProjectFavicon
          environmentId={content.environmentId}
          faviconPath={project.faviconPath}
          projectIcon={project.projectIcon}
          size={metrics.projectIconSize}
          projectTitle={project.title}
          workspaceRoot={project.workspaceRoot}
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
          <SymbolView name="git.issue" size={12} tintColorClassName={tone.icon} />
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
            size={12}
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
          // Padding cancelled by negative margin grows the touch target into
          // the row padding without moving the badge.
          className="-m-2.5 flex-row items-center gap-1 p-2.5"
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
    case "agents":
      return agents ? (
        <View className="flex-row items-center">
          {agents.earlier?.map((provider) => (
            // Clipped, not covered: the next logo starts 6px in, and a clip holds on any row
            // background, including the hover one.
            <View key={provider.instanceId} className="mr-px w-[5px] overflow-hidden opacity-30">
              <ProviderIcon provider={provider.driver} iconUrl={provider.iconUrl} size={12} />
            </View>
          ))}
          <ProviderInstanceIcon
            iconUrl={agents.iconUrl}
            provider={agents.instance.driverKind}
            size={14}
            displayName={agents.instance.displayName}
            accentColor={agents.instance.accentColor}
            showBadge={agents.instance.showBadge}
            surfaceColor={tone.providerSurfaceColor}
          />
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
    case "subagents":
      return content.subagents > 0 ? (
        <View className="flex-row items-center gap-1">
          <SymbolView name="robot" size={12} tintColorClassName={tone.icon} />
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
      token.id === "time" && status !== null ? status : threadRowItemNode(token, content);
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
    .some((token) => token.id === "projectIcon" && content.project)
    ? metrics.projectIconSize + 8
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
        const lineIndex = VISIBLE_ROW_LINES.indexOf(line);
        const shown =
          line === "top" && slotTime ? tokens.filter((token) => token !== slotTime) : tokens;
        return (
          <View key={line}>
            <View
              className={cn(
                "flex-row gap-2",
                visibleIndex > 0 && "mt-1",
                isTitleLine ? "items-start" : "items-center",
              )}
              style={{
                // A kept line holds its height even when it has nothing to show.
                minHeight: isTitleLine ? metrics.titleLineHeight : metrics.metadataLineHeight,
                paddingLeft: lineIndex > titleLineIndex ? titleTextInset : 0,
              }}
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
                  className="ml-auto flex-row items-center gap-1.5"
                  style={{
                    minHeight: isTitleLine ? metrics.titleLineHeight : metrics.metadataLineHeight,
                  }}
                >
                  {props.topTrailing}
                  {trailing}
                </View>
              ) : null}
            </View>
            {isTitleLine && props.belowTitle ? (
              <View className="mt-1" style={{ paddingLeft: titleTextInset }}>
                {props.belowTitle}
              </View>
            ) : null}
          </View>
        );
      })}
    </>
  );
}
/** The muted row ending a run's steps: how many earlier attempts there are, and a way to show them. */
function ThreadListV2EarlierAttemptsRow(props: {
  readonly fold: { readonly foldKey: string; readonly count: number; readonly expanded: boolean };
  readonly pane?: "screen" | "sidebar";
  readonly isLastStep?: boolean;
  readonly onTogglePipelineSteps?: (threadKey: string) => void;
}) {
  const theme = useUniwindTheme();
  const sidebarPane = props.pane === "sidebar";
  const rowAppearance = getThreadListV2RowAppearance(theme, sidebarPane, false);
  const titleTypography = useScaledTextRole("body");
  const { fontScale } = useWindowDimensions();
  const projectIconSize = titleTypography.fontSize * 1.25 * fontScale;
  const rowInset = sidebarPane ? 12 : 20;
  const { foldKey, count, expanded } = props.fold;
  return (
    <RowPressable
      interactionClassName={rowAppearance.interactionClassName}
      interactionOpacity={rowAppearance.interactionOpacity}
      accessibilityLabel={`${count} earlier ${count === 1 ? "attempt" : "attempts"}`}
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      className={rowAppearance.className}
      onPress={() => props.onTogglePipelineSteps?.(foldKey)}
      style={rowAppearance.style}
    >
      <View
        className={cn(
          THREAD_LIST_V2_ROW_CONTENT_CLASS_NAME,
          "min-h-[44px] flex-row items-center gap-1.5 py-2",
          sidebarPane && "px-3",
        )}
        style={{ paddingLeft: rowInset + projectIconSize + 8 }}
      >
        <PipelineStepConnector
          left={rowInset + projectIconSize / 2}
          last={props.isLastStep === true}
          className={sidebarPane ? "bg-drawer-border" : "bg-border"}
        />
        <SymbolView
          name="chevron.right"
          size={10}
          tintColorClassName={rowAppearance.tertiaryIconTintClassName}
          type="monochrome"
          weight="semibold"
          style={{ transform: [{ rotate: expanded ? "90deg" : "0deg" }] }}
        />
        <Text className={cn("text-sm", rowAppearance.tertiaryForegroundClassName)}>
          {count} earlier {count === 1 ? "attempt" : "attempts"}
        </Text>
      </View>
    </RowPressable>
  );
}

export const ThreadListV2Row = memo(function ThreadListV2Row(
  props: ComponentProps<typeof ThreadListV2ThreadRow> & {
    readonly earlierFold?: {
      readonly foldKey: string;
      readonly count: number;
      readonly expanded: boolean;
    };
  },
) {
  const { earlierFold, ...rowProps } = props;
  if (earlierFold !== undefined) {
    return (
      <ThreadListV2EarlierAttemptsRow
        fold={earlierFold}
        pane={props.pane}
        isLastStep={props.isLastStep}
        onTogglePipelineSteps={props.onTogglePipelineSteps}
      />
    );
  }
  return <ThreadListV2ThreadRow {...rowProps} />;
});
