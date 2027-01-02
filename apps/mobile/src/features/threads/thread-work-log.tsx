import { ProviderIcon } from "../../components/ProviderIcon";
import { Button } from "../../components/ui/Button";
import { ProposedPlanCard } from "./ProposedPlanCard";
import {
  workRowCommandLabel,
  workRowCommandSummaryTarget,
} from "@t3tools/client-runtime/work-log/thread-feed";
import {
  WorkLogLabel,
  WorkLogBlock,
  WorkLogRows,
  WorkLogIconSlot,
  WorkLogPressable,
} from "./work-log-layout";
import { QuestionAnswerHistory } from "./QuestionAnswerHistory";
import { McpSignInSheet, type McpSignInTarget } from "./McpSignInSheet";
import {
  CommandOutputNotice,
  ThreadCommandOutput,
  useCommandOutputStreaming,
} from "./thread-command-output";
import {
  getQuestionAnswerHistory,
  userInputRequestQuestions,
} from "@t3tools/client-runtime/work-log/user-input";
import * as Haptics from "expo-haptics";
import { T, useGT, useMessages, plural, part } from "gt-react-native";
import { Image } from "expo-image";
import { type AppSymbolName, SymbolView } from "../../components/ui/AppSymbol";
import { MaskedView } from "@expo/ui/community/masked-view";
import type { LegendListRef } from "@legendapp/list/react-native";
import { AnimatedLegendList } from "@legendapp/list/reanimated";
import { useIsFocused } from "@react-navigation/native";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  Animated as NativeAnimated,
  type ColorValue,
  Pressable,
  ScrollView,
  StyleSheet,
  Text as RNText,
  useAnimatedValue,
  View,
} from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import type { AssetImageDimensions } from "@t3tools/contracts/assets";
import {
  type EnvironmentId,
  type RunId,
  type ThreadId,
  type TurnItemId,
  MessageId,
} from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE } from "@t3tools/contracts/orchestrationV2";
import type { ToolActivityIcon } from "@t3tools/contracts/providerRuntime";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as DateTime from "effect/DateTime";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { workspacePreparationRetryRunIds } from "@t3tools/client-runtime/state/turn-item-presentation";
import { serverEnvironment } from "../../state/server";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { commandNotificationLabel } from "@t3tools/shared/toolActivity";
import { toolActivityFaviconUrl } from "@t3tools/shared/favicon";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import { useMarkdownCodeHighlight } from "./markdownCodeHighlightState";
import { highlightCommand, type HighlightedLines, withTokenStarts } from "../../lib/highlights";
import {
  commandHighlightLanguage,
  summarizeRunningCommand,
  withVisibleControlCharacters,
} from "@t3tools/client-runtime/work-log/command-label";

import { AppText as Text, type AppTextProps } from "../../components/ui/AppText";
import { T3Wordmark } from "../../components/T3Wordmark";
import { BrowserAppIcon } from "./BrowserAppIcon";
import { useAppActive, useReduceMotionEnabled } from "../../lib/appState";
import { cn } from "../../lib/cn";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { THREAD_WORK_ROW_MIN_HEIGHT, type deriveThreadWorkLogSizing } from "../../lib/layout";
import {
  workRowDetail,
  formatLiveThoughtPreview,
  type ThreadFeedActivity,
  type ThreadFeedStreamingTextSource,
  type WorkRowCopyRequest,
  workEntryRowLabel,
} from "@t3tools/client-runtime/work-log/thread-feed";
import {
  isJsonToolText,
  toolDebugEnabled,
  threadReadTarget,
  toolArgumentLanguage,
  turnItemOutputImages,
} from "@t3tools/client-runtime/work-log/item-detail";
import { useCommandSummary, useTurnItemDetail } from "../../state/queries";
import {
  resolveThreadWorkGroupInitialScroll,
  type ThreadWorkGroupScrollPosition,
} from "./thread-feed-scroll-position";
import {
  codexReasoningHeading,
  resolveWorkEntryToolPresentation,
  toolGroupAction,
  type ToolGroupSummaryKind,
  workEntryViewedImageDimensions,
  workEntryViewedImagePath,
} from "@t3tools/client-runtime/work-log/presentation";
import { notificationChildThreadId } from "@t3tools/client-runtime/state/thread-execution";
import type { FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { FilePreviewGallery } from "../../components/ui/FilePreviewGallery";
import { ThreadMarkdownImage } from "./ThreadMarkdownImage";
import Animated, {
  FadeIn,
  FadeOut,
  LinearTransition,
  ReduceMotion,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useAssetUrl } from "../../state/assets";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { useOpenLinkedThread, useOpenLinkedThreadRead } from "./useOpenLinkedThread";
import { environmentThreadShells } from "../../state/threads";
import { environmentPresentations } from "../../state/presentation";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { startShimmerSteps } from "./work-shimmer-steps";
import { ToolCallDiff, ToolChangeCount } from "./ToolCallDiff";
import { useMcpServerIcon } from "./McpServerIconsContext";

const SHIMMER_WIDTH = 72;
const SHIMMER_ICON_AND_GAP_WIDTH = 30;
export const THREAD_DISCLOSURE_TRANSITION_MS = 180;
const WORK_LOG_LAYOUT_TRANSITION = LinearTransition.duration(
  THREAD_DISCLOSURE_TRANSITION_MS,
).reduceMotion(ReduceMotion.System);
const WORK_LOG_DETAIL_ENTER_TRANSITION = FadeIn.duration(160).reduceMotion(ReduceMotion.System);
const WORK_LOG_DETAIL_EXIT_TRANSITION = FadeOut.duration(120).reduceMotion(ReduceMotion.System);
type ToolIcon = NonNullable<ReturnType<typeof resolveWorkEntryToolPresentation>>["icon"];

function toolSymbol(icon: ToolIcon | "brain"): WorkContentIcon {
  switch (icon) {
    case "repository":
      return "arrow.triangle.branch";
    case "git-commit":
      return "git.commit";
    case "file-text":
      return "doc.text";
    case "code-search":
      return "chevron.left.forwardslash.chevron.right";
    case "issue":
      return "git.issue";
    case "comments":
      return "bubble.left.and.bubble.right";
    case "search":
    case "globe":
    case "wrench":
      return workRowSymbolName(icon);
    default:
      return icon;
  }
}

type WorkContentIcon =
  | AppSymbolName
  | "browser"
  | "computer"
  | "device"
  | "t3-code"
  | "pull-request";

function WorkLogIcon(props: {
  readonly icon: WorkContentIcon;
  readonly color: ColorValue;
  readonly colorClassName?: string;
  readonly highlighted?: boolean;
}) {
  const colorClassName = props.highlighted ? "accent-foreground" : props.colorClassName;
  if (props.icon === "t3-code") {
    return (
      <T3Wordmark height={10} {...(colorClassName ? { colorClassName } : { color: props.color })} />
    );
  }
  if (props.icon === "computer") {
    return (
      <BrowserAppIcon
        size={14}
        {...(colorClassName ? { colorClassName } : { color: props.color })}
      />
    );
  }
  return (
    <SymbolView
      name={
        props.icon === "pull-request"
          ? PullRequestGlyph.pullRequest
          : props.icon === "browser"
            ? { ios: "globe", android: "public" }
            : props.icon === "device"
              ? { ios: "iphone", android: "smartphone" }
              : props.icon
      }
      size={14}
      weight="medium"
      {...(colorClassName ? { tintColorClassName: colorClassName } : { tintColor: props.color })}
      type="monochrome"
    />
  );
}

export function ThreadDisclosureChevron(props: {
  readonly expanded: boolean;
  readonly collapsedDirection: "right" | "down";
  readonly size: number;
  readonly tintColor: ColorValue;
}) {
  const expandedAngle = props.collapsedDirection === "right" ? 90 : 180;
  const rotation = useSharedValue(props.expanded ? expandedAngle : 0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives the chevron's Reanimated rotation value when the expanded state changes
  useLayoutEffect(() => {
    rotation.set(
      withTiming(props.expanded ? expandedAngle : 0, {
        duration: THREAD_DISCLOSURE_TRANSITION_MS,
        reduceMotion: ReduceMotion.System,
      }),
    );
  }, [expandedAngle, props.expanded, rotation]);

  const rotationStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${rotation.value}deg` }],
  }));

  return (
    <Animated.View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={[{ width: props.size, height: props.size }, rotationStyle]}
    >
      <SymbolView
        name={props.collapsedDirection === "right" ? "chevron.right" : "chevron.down"}
        size={props.size}
        tintColor={props.tintColor}
        type="monochrome"
      />
    </Animated.View>
  );
}

function ShimmerWorkContent(props: {
  readonly textClassName?: string;
  readonly compact?: boolean;
  readonly environmentId?: EnvironmentId;
  readonly highlighted: boolean;
  readonly icon: WorkContentIcon;
  readonly iconNode?: ReactNode;
  readonly iconSubtleColor: ColorValue;
  readonly label: string;
  readonly onTextLayout?: ComponentProps<typeof Text>["onTextLayout"];
  readonly showIcon: boolean;
  readonly themeAppearance?: "light" | "dark";
  readonly toolIcon?: ToolActivityIcon;
}) {
  return (
    <View className="flex-row items-center gap-1.5">
      {props.showIcon ? (
        <View className="h-6 w-6 shrink-0 items-center justify-center">
          {props.iconNode !== undefined ? (
            props.iconNode
          ) : props.toolIcon && props.environmentId ? (
            <ToolActivityIconView
              environmentId={props.environmentId}
              icon={props.toolIcon}
              fallback={props.icon}
              fallbackColor={props.iconSubtleColor}
              themeAppearance={props.themeAppearance ?? "light"}
            />
          ) : (
            <WorkLogIcon
              icon={props.icon}
              color={props.iconSubtleColor}
              highlighted={props.highlighted}
            />
          )}
        </View>
      ) : null}
      <Text
        className={cn(
          "min-w-0 shrink",
          props.compact ? "text-xs" : "text-sm",
          props.highlighted ? "text-foreground" : "text-foreground-muted",
          props.textClassName,
        )}
        numberOfLines={1}
        onTextLayout={props.onTextLayout}
      >
        {props.label}
      </Text>
    </View>
  );
}

export function ShimmeringWorkContent(props: {
  readonly className?: string;
  readonly textClassName?: string;
  readonly compact?: boolean;
  readonly environmentId?: EnvironmentId;
  readonly icon: WorkContentIcon;
  readonly iconNode?: ReactNode;
  readonly iconSubtleColor: ColorValue;
  readonly label: string;
  readonly showIcon: boolean;
  readonly themeAppearance?: "light" | "dark";
  readonly toolIcon?: ToolActivityIcon;
}) {
  const [availableWidth, setAvailableWidth] = useState(0);
  const [textWidth, setTextWidth] = useState(0);
  const appIsActive = useAppActive();
  const reducedMotion = useReduceMotionEnabled();
  const screenIsFocused = useIsFocused();
  // Native from creation, so each setValue updates the view without a React render.
  const progress = useAnimatedValue(0, { useNativeDriver: true });
  const gradientId = `work-shimmer-${useId().replaceAll(":", "")}`;
  const contentWidth = Math.min(
    availableWidth,
    (props.showIcon ? SHIMMER_ICON_AND_GAP_WIDTH : 0) + Math.ceil(textWidth),
  );

  // Uses a native Animated value instead of Reanimated, whose per-frame commits
  // starve React's while commit pausing is disabled (package.json). See
  // docs/internals/16_performance-regressions.md.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- steps the native shimmer value on timers while visible and active, and stops them on cleanup
  useEffect(() => {
    progress.setValue(0);
    if (contentWidth <= 0 || reducedMotion || !appIsActive || !screenIsFocused) return;
    return startShimmerSteps(progress);
  }, [appIsActive, contentWidth, progress, reducedMotion, screenIsFocused]);

  // The React Compiler memoizes these, so re-renders don't rebuild the native
  // animation nodes.
  const sweepTranslateX = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [-SHIMMER_WIDTH, contentWidth],
  });
  const counterSweepTranslateX = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [SHIMMER_WIDTH, -contentWidth],
  });

  return (
    <View
      className={cn("min-w-0 flex-1 overflow-hidden", props.className)}
      onLayout={(event) => setAvailableWidth(event.nativeEvent.layout.width)}
    >
      <ShimmerWorkContent
        textClassName={props.textClassName}
        compact={props.compact}
        environmentId={props.environmentId}
        highlighted={false}
        icon={props.icon}
        iconNode={props.iconNode}
        iconSubtleColor={props.iconSubtleColor}
        label={props.label}
        showIcon={props.showIcon}
        themeAppearance={props.themeAppearance}
        toolIcon={props.toolIcon}
        onTextLayout={(event) => setTextWidth(event.nativeEvent.lines[0]?.width ?? 0)}
      />
      {!reducedMotion && appIsActive && screenIsFocused && contentWidth > 0 ? (
        <NativeAnimated.View
          pointerEvents="none"
          accessible={false}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            left: 0,
            overflow: "hidden",
            width: SHIMMER_WIDTH,
            transform: [{ translateX: sweepTranslateX }],
          }}
        >
          <MaskedView
            style={StyleSheet.absoluteFill}
            maskElement={
              <Svg width="100%" height="100%">
                <Defs>
                  <LinearGradient id={gradientId} x1="0%" x2="100%" y1="0%" y2="0%">
                    <Stop offset="0" stopColor="white" stopOpacity={0} />
                    <Stop offset="0.15" stopColor="white" stopOpacity={0.12} />
                    <Stop offset="0.35" stopColor="white" stopOpacity={0.55} />
                    <Stop offset="0.5" stopColor="white" stopOpacity={1} />
                    <Stop offset="0.65" stopColor="white" stopOpacity={0.55} />
                    <Stop offset="0.85" stopColor="white" stopOpacity={0.12} />
                    <Stop offset="1" stopColor="white" stopOpacity={0} />
                  </LinearGradient>
                </Defs>
                <Rect width="100%" height="100%" fill={`url(#${gradientId})`} />
              </Svg>
            }
          >
            <NativeAnimated.View
              style={{ width: availableWidth, transform: [{ translateX: counterSweepTranslateX }] }}
            >
              <ShimmerWorkContent
                textClassName={props.textClassName}
                compact={props.compact}
                environmentId={props.environmentId}
                highlighted
                icon={props.icon}
                iconNode={props.iconNode}
                iconSubtleColor={props.iconSubtleColor}
                label={props.label}
                showIcon={props.showIcon}
                themeAppearance={props.themeAppearance}
                toolIcon={props.toolIcon}
              />
            </NativeAnimated.View>
          </MaskedView>
        </NativeAnimated.View>
      ) : null}
    </View>
  );
}

function workRowSymbolName(icon: ThreadFeedActivity["icon"]): WorkContentIcon {
  switch (icon) {
    case "agent":
      return "robot";
    case "alert":
      return { ios: "exclamationmark.triangle", android: "error" };
    case "browser":
      return { ios: "safari", android: "public" };
    case "check":
      return { ios: "checkmark", android: "check" };
    case "command":
      return { ios: "terminal", android: "terminal" };
    case "computer":
      return "computer";
    case "code":
      return "chevron.left.forwardslash.chevron.right";
    case "edit":
      return { ios: "square.and.pencil", android: "edit" };
    case "eye":
      return { ios: "eye", android: "visibility" };
    case "globe":
      return { ios: "globe", android: "public" };
    case "search":
      return "magnifyingglass";
    case "stop":
      return "stop.fill";
    case "hammer":
      return { ios: "hammer", android: "construction" };
    case "lock":
      return { ios: "lock", android: "lock" };
    case "message":
      return { ios: "bubble.left", android: "chat_bubble" };
    case "warning":
      return { ios: "xmark", android: "close" };
    case "wrench":
      return { ios: "wrench", android: "build" };
    case "zap":
      return { ios: "bolt", android: "bolt" };
  }
}

// Animate only fresh rows; virtualization remounts old rows during scrolling.
const FRESH_ROW_WINDOW_MS = 3_000;
function isFreshRow(createdAt: string): boolean {
  const timestamp = Date.parse(createdAt);
  return Number.isFinite(timestamp) && Date.now() - timestamp < FRESH_ROW_WINDOW_MS;
}

// Match min-h-8; disable exact sizing when native accessibility scaling can exceed it.
const WORK_ROW_HEIGHT = THREAD_WORK_ROW_MIN_HEIGHT;
const WORK_ROW_GAP = 1;
const WORK_LOG_BOTTOM_MARGIN = 3.5;
const WORK_GROUP_MAX_HEIGHT = 256;
const WORK_GROUP_EDGE_FADE_HEIGHT = 12;

export const WORK_GROUP_TOGGLE_HEIGHT = THREAD_WORK_ROW_MIN_HEIGHT;

function workLogRowsHeight(
  activities: ReadonlyArray<ThreadFeedActivity>,
  rowHeight = WORK_ROW_HEIGHT,
): number {
  return activities.length * rowHeight + Math.max(0, activities.length - 1) * WORK_ROW_GAP;
}

/** A finished agent's notice shows its whole label, so its row is as tall as its text. */
export function workRowWraps(row: ThreadFeedActivity): boolean {
  const { item } = row.projectedItem;
  return item.type === "notification" && notificationChildThreadId(item.source) !== undefined;
}

export function collapsedWorkLogHeight(
  activities: ReadonlyArray<ThreadFeedActivity>,
  continues = false,
): number {
  const bottomMargin = continues ? 0 : WORK_LOG_BOTTOM_MARGIN;
  if (activities.length === 0) {
    return 0;
  }
  if (activities[0]?.projectedItem.item.type === "subagent") {
    return bottomMargin + WORK_ROW_HEIGHT;
  }
  return bottomMargin + workLogRowsHeight(activities);
}

function workGroupContentHeight(
  activities: ReadonlyArray<ThreadFeedActivity>,
  expandedRows: Readonly<Record<string, boolean>>,
  expandedRowHeights: ReadonlyMap<string, number>,
  rowHeight: number,
): number {
  return activities.reduce(
    (total, row) =>
      total + ((expandedRows[row.id] ? expandedRowHeights.get(row.id) : undefined) ?? rowHeight),
    Math.max(0, activities.length - 1) * WORK_ROW_GAP,
  );
}

/** The first height of a group forming around an open command; undefined once the group is measured. */
export function joinedWorkGroupHeight(
  activities: ReadonlyArray<ThreadFeedActivity>,
  expandedRows: Readonly<Record<string, boolean>>,
  expandedRowHeights: ReadonlyMap<string, number>,
  rowHeight: number,
  continues = false,
): number | undefined {
  if (!activities.some((row) => expandedRows[row.id] && expandedRowHeights.has(row.id))) {
    return undefined;
  }
  return (
    Math.min(
      workGroupContentHeight(activities, expandedRows, expandedRowHeights, rowHeight),
      WORK_GROUP_MAX_HEIGHT,
    ) + (continues ? 0 : WORK_LOG_BOTTOM_MARGIN)
  );
}

export type ViewedImageRenderer = (
  path: string,
  storedSize: AssetImageDimensions | undefined,
  /** Defaults to the feed's content width, which an expanded row spans. */
  availableWidth?: number,
) => ReactNode;

export type RenderReasoning = (
  text: string,
  options?: { readonly sourceId?: MessageId; readonly copyThought?: boolean },
) => ReactNode;

interface ThreadWorkLogProps {
  readonly onGroupResize: (key: string, height: number) => void;
  readonly continuesWorkLog?: boolean | undefined;
  readonly activities: ReadonlyArray<ThreadFeedActivity>;
  readonly anchorKey: string;
  readonly detailRef?: ScopedThreadRef | null | undefined;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot?: string | null | undefined;
  readonly copiedRowId: string | null;
  readonly expandedRows: Readonly<Record<string, boolean>>;
  readonly rowSizing: ReturnType<typeof deriveThreadWorkLogSizing>;
  readonly scrollPositions: Map<string, ThreadWorkGroupScrollPosition>;
  readonly expandedRowHeights: Map<string, number>;
  readonly iconSubtleColor: ColorValue;
  readonly edgeFadeColor: string;
  readonly themeAppearance: "light" | "dark";
  readonly onCopyRow: (request: WorkRowCopyRequest) => void;
  /** `groupId` is the group a lone call stands in for; it opens and closes with the row. */
  readonly onToggleRow: (rowId: string, anchorKey: string, groupId?: string) => void;
  readonly renderImage: ViewedImageRenderer;
  readonly renderReasoning: RenderReasoning;
  readonly onPressPreview: (source: FilePreviewSource) => void;
}

export function ThreadWorkLog(props: ThreadWorkLogProps) {
  const fetchTurnItem = useAtomQueryRunner(orchestrationEnvironment.turnItem, {
    reportFailure: false,
  });
  const handleCopyRow = (request: Omit<WorkRowCopyRequest, "fetchTurnItem">) => {
    props.onCopyRow({
      ...request,
      fetchTurnItem: async (input, signal) => {
        const result = await fetchTurnItem(
          { environmentId: props.environmentId, input },
          { signal },
        );
        return result._tag === "Success" ? result.value.item : null;
      },
    });
  };
  const renderRow = (row: ThreadFeedActivity) => (
    <ThreadWorkLogRow
      key={row.id}
      row={row}
      anchorKey={props.anchorKey}
      workspaceRoot={props.workspaceRoot}
      copied={props.copiedRowId === row.id}
      detailRef={props.detailRef}
      expanded={props.expandedRows[row.id] ?? false}
      environmentId={props.environmentId}
      iconSubtleColor={props.iconSubtleColor}
      onCopyRow={handleCopyRow}
      onToggleRow={props.onToggleRow}
      renderImage={props.renderImage}
      renderReasoning={props.renderReasoning}
      onPressPreview={props.onPressPreview}
      themeAppearance={props.themeAppearance}
    />
  );

  if (props.activities.length === 0) {
    return null;
  }

  const plan = props.activities[0]?.projectedItem.item;
  if (plan?.type === "proposed_plan") {
    return (
      <ProposedPlanCard
        environmentId={props.environmentId}
        workspaceRoot={props.workspaceRoot}
        markdown={plan.markdown}
        renderMarkdown={(text) =>
          props.renderReasoning(text, { sourceId: MessageId.make(plan.id) })
        }
      />
    );
  }

  if (
    props.activities[0]?.groupedToolDetail &&
    props.activities.every((row) => row.projectedItem.item.type === "reasoning")
  ) {
    return (
      <WorkLogBlock continues={props.continuesWorkLog}>
        <ThreadReasoningGroup
          activities={props.activities}
          detailRef={props.detailRef}
          environmentId={props.environmentId}
          edgeFadeColor={props.edgeFadeColor}
          renderReasoning={props.renderReasoning}
        />
      </WorkLogBlock>
    );
  }

  return (
    <WorkLogBlock continues={props.continuesWorkLog}>
      {props.activities[0]?.groupedToolDetail ? (
        <ThreadWorkGroupList
          onResize={(height) =>
            props.onGroupResize(
              props.anchorKey,
              height + (props.continuesWorkLog ? 0 : WORK_LOG_BOTTOM_MARGIN),
            )
          }
          activities={props.activities}
          edgeFadeColor={props.edgeFadeColor}
          expandedRows={props.expandedRows}
          groupId={props.anchorKey}
          rowSizing={props.rowSizing}
          scrollPositions={props.scrollPositions}
          expandedRowHeights={props.expandedRowHeights}
          renderRow={renderRow}
        />
      ) : (
        <WorkLogRows
          onLayout={({ nativeEvent: { layout } }) => {
            const [row] = props.activities;
            if (row?.groupStandIn && props.expandedRows[row.id]) {
              props.expandedRowHeights.set(row.id, layout.height);
            }
          }}
        >
          {props.activities.map(renderRow)}
        </WorkLogRows>
      )}
    </WorkLogBlock>
  );
}

function ThreadReasoningGroupEntry(props: {
  readonly row: ThreadFeedActivity;
  readonly detailRef?: ScopedThreadRef | null | undefined;
  readonly environmentId: EnvironmentId;
  readonly renderReasoning: RenderReasoning;
}) {
  const gt = useGT();
  const reasoning =
    props.row.projectedItem.item.type === "reasoning" ? props.row.projectedItem.item : null;
  const liveReasoningText = useAtomValue(
    props.row.lifecycleStatus === "inProgress" && reasoning?.streaming && props.detailRef != null
      ? environmentThreadDetails.reasoningTextAtom(props.detailRef, reasoning.id)
      : NO_STREAMING_TEXT,
  );
  const fetchedDetail = useTurnItemDetail(
    props.row.fetchesDetail
      ? { environmentId: props.environmentId, row: props.row.projectedItem }
      : null,
  );
  const fetchedItem = fetchedDetail.data?.item;
  const fetchedReasoning = fetchedItem?.type === "reasoning" ? fetchedItem : null;
  const text =
    fetchedReasoning !== null
      ? fetchedReasoning.text
      : (liveReasoningText ?? props.row.workEntry.detail ?? "");
  const status =
    !props.row.fetchesDetail || fetchedReasoning !== null
      ? null
      : fetchedDetail.error
        ? gt`Couldn't load output: ${{ error: fetchedDetail.error }}`
        : fetchedDetail.data
          ? gt`Output is no longer available.`
          : gt`Loading output…`;
  return (
    <View>
      {text ? props.renderReasoning(text, { copyThought: status === null }) : null}
      {status ? (
        <Text className="mt-1 font-mono text-2xs leading-normal text-foreground-muted">
          {status}
        </Text>
      ) : null}
    </View>
  );
}

function ThreadReasoningGroup(props: {
  readonly activities: ReadonlyArray<ThreadFeedActivity>;
  readonly detailRef?: ScopedThreadRef | null | undefined;
  readonly environmentId: EnvironmentId;
  readonly edgeFadeColor: string;
  readonly renderReasoning: RenderReasoning;
}) {
  const scrollOffset = useSharedValue(0);
  const contentHeight = useSharedValue(0);
  const viewportHeight = useSharedValue(0);
  const onScroll = useAnimatedScrollHandler((event) => {
    scrollOffset.set(event.contentOffset.y);
  });
  const bottomFadeStyle = useAnimatedStyle(() => ({
    opacity: Math.min(
      1,
      Math.max(0, contentHeight.value - viewportHeight.value - scrollOffset.value) /
        WORK_GROUP_EDGE_FADE_HEIGHT,
    ),
  }));

  return (
    <View className="ml-7">
      <Animated.ScrollView
        nestedScrollEnabled
        className="max-h-96"
        contentContainerClassName="py-1"
        scrollEventThrottle={16}
        onScroll={onScroll}
        onLayout={(event) => {
          viewportHeight.set(event.nativeEvent.layout.height);
        }}
        onContentSizeChange={(_width, height) => {
          contentHeight.set(height);
        }}
      >
        {props.activities.map((row) => (
          <ThreadReasoningGroupEntry
            key={row.id}
            row={row}
            detailRef={props.detailRef}
            environmentId={props.environmentId}
            renderReasoning={props.renderReasoning}
          />
        ))}
      </Animated.ScrollView>
      <Animated.View
        pointerEvents="none"
        className="absolute inset-x-0 bottom-0"
        style={[{ height: WORK_GROUP_EDGE_FADE_HEIGHT }, bottomFadeStyle]}
      >
        <EdgeFade color={props.edgeFadeColor} direction="up" />
      </Animated.View>
    </View>
  );
}

const WORK_GROUP_MAINTAIN_SCROLL_AT_END = {
  animated: false,
  on: { dataAppend: true },
} as const;

// Clip new output to the allocated space until the list moves the rows below it.
function WorkGroupRow(props: {
  readonly expanded: boolean;
  readonly initialHeight: number | undefined;
  readonly onGrow: (size: { width: number; height: number }) => void;
  readonly children: ReactNode;
}) {
  const [height, setHeight] = useState(props.initialHeight);
  const clip = props.expanded && height !== undefined;
  return (
    <View style={clip ? { height, overflow: "hidden" } : undefined}>
      <View
        className={clip ? "absolute inset-x-0 top-0" : undefined}
        onLayout={({ nativeEvent: { layout } }) => {
          if (clip && layout.height > height) props.onGrow(layout);
          setHeight(layout.height);
        }}
      >
        {props.children}
      </View>
    </View>
  );
}

function ThreadWorkGroupList(props: {
  readonly onResize: (height: number) => void;
  readonly activities: ReadonlyArray<ThreadFeedActivity>;
  readonly edgeFadeColor: string;
  readonly expandedRows: Readonly<Record<string, boolean>>;
  readonly groupId: string;
  readonly rowSizing: ReturnType<typeof deriveThreadWorkLogSizing>;
  readonly scrollPositions: Map<string, ThreadWorkGroupScrollPosition>;
  readonly expandedRowHeights: Map<string, number>;
  readonly renderRow: (row: ThreadFeedActivity) => ReactNode;
}) {
  // A command opened on its own keeps its height when a second one turns it into a group.
  const [initialHeights] = useState(
    () =>
      new Map(
        props.activities.flatMap((row, index) => {
          const height = props.expandedRows[row.id]
            ? props.expandedRowHeights.get(row.id)
            : undefined;
          return height === undefined
            ? []
            : [
                [
                  row.id,
                  height + (index < props.activities.length - 1 ? WORK_ROW_GAP : 0),
                ] as const,
              ];
        }),
      ),
  );
  const savedPosition = props.scrollPositions.get(props.groupId);
  const initialPosition = props.activities.some((row) => row.id === savedPosition?.rowId)
    ? savedPosition
    : undefined;
  const initialScrollIndex = resolveThreadWorkGroupInitialScroll(props.activities, initialPosition);
  const listRef = useRef<LegendListRef>(null);
  const previousTextSize = useRef(props.rowSizing.textSizeKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the list's cached row sizes when the text size changes
  useLayoutEffect(() => {
    if (previousTextSize.current === props.rowSizing.textSizeKey) return;
    previousTextSize.current = props.rowSizing.textSizeKey;
    listRef.current?.clearCaches({ mode: "sizes" });
  }, [props.rowSizing.textSizeKey]);
  const loadedRef = useRef(false);
  // The list paints before effects run, so it needs the known heights in its first render. It
  // ignores measurements of fixed rows, so they go back to being measured once it is ready.
  const [heightsFixed, setHeightsFixed] = useState(initialHeights.size > 0);
  const [contentHeight, setContentHeight] = useState(() =>
    workGroupContentHeight(
      props.activities,
      props.expandedRows,
      props.expandedRowHeights,
      props.rowSizing.estimatedRowHeight,
    ),
  );
  const height = Math.min(contentHeight, WORK_GROUP_MAX_HEIGHT);
  const scrollOffset = useSharedValue(initialPosition?.scrollOffset ?? 0);
  const sharedValues = { scrollOffset };

  // Each edge fades only while content continues past it. Scroll offset stays
  // on the UI thread; only content-size changes update React state.
  const topFadeStyle = useAnimatedStyle(() => ({
    opacity: Math.min(1, Math.max(0, scrollOffset.value) / WORK_GROUP_EDGE_FADE_HEIGHT),
  }));
  const bottomFadeStyle = useAnimatedStyle(() => ({
    opacity: Math.min(
      1,
      Math.max(0, contentHeight - height - scrollOffset.value) / WORK_GROUP_EDGE_FADE_HEIGHT,
    ),
  }));
  const rememberPosition = (scroll: number) => {
    if (!loadedRef.current) return;
    const position = listRef.current?.anchorVisibleContent({ hold: false });
    if (!position) return;
    props.scrollPositions.set(props.groupId, {
      rowId: position.key,
      offsetWithinRow: position.offset,
      scrollOffset: scroll,
    });
  };
  const handleMetricsChange = () => {
    const metrics = listRef.current?.getState();
    // Before its first layout the list reports no content; collapsing to that would move the feed.
    if (!metrics || metrics.contentLength <= 0) return;
    const nextHeight = metrics.contentLength;
    const nextViewport = Math.min(nextHeight, WORK_GROUP_MAX_HEIGHT);
    if (nextViewport > height) props.onResize(nextViewport);
    setContentHeight(nextHeight);
    rememberPosition(metrics.scroll);
  };
  const handleReady = () => {
    loadedRef.current = true;
    setHeightsFixed(false);
    // Only the join can use these; the output may have another height when the group mounts again.
    for (const row of props.activities) props.expandedRowHeights.delete(row.id);
    handleMetricsChange();
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the list these rows are measured now, or it drops their heights on the next change
  useLayoutEffect(() => {
    if (heightsFixed) return;
    for (const [id, height] of initialHeights) {
      const known = listRef.current?.getState().sizes.get(id) ?? height;
      listRef.current?.setItemSize(id, { width: 0, height: known });
    }
  }, [heightsFixed, initialHeights]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to LegendList's totalSize state to report content height in the same commit
  useLayoutEffect(() => {
    const state = listRef.current?.getState();
    if (!state) return;
    handleMetricsChange();
    const stops = [
      state.listen("totalSize", handleMetricsChange),
      state.listen("footerSize", handleMetricsChange),
      state.listen("headerSize", handleMetricsChange),
    ];
    return () => {
      for (const stop of stops) stop();
    };
  }, [handleMetricsChange]);
  const getFixedItemSize = (row: ThreadFeedActivity, index: number) =>
    props.expandedRows[row.id] || workRowWraps(row) || props.rowSizing.fixedRowHeight === undefined
      ? heightsFixed
        ? initialHeights.get(row.id)
        : undefined
      : props.rowSizing.fixedRowHeight + (index < props.activities.length - 1 ? WORK_ROW_GAP : 0);
  const renderItem = ({ item, index }: { item: ThreadFeedActivity; index: number }) => (
    <WorkGroupRow
      expanded={!!props.expandedRows[item.id]}
      initialHeight={heightsFixed ? initialHeights.get(item.id) : undefined}
      onGrow={(size) => listRef.current?.setItemSize(item.id, size)}
    >
      <View className={index < props.activities.length - 1 ? "pb-px" : undefined}>
        {props.renderRow(item)}
      </View>
    </WorkGroupRow>
  );

  return (
    <View style={{ height, overflow: "hidden" }}>
      {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- Nested in a fixed-height card inside the thread feed, which owns the header's scroll view. */}
      <AnimatedLegendList
        ref={listRef}
        data={props.activities}
        dataKey={props.groupId}
        keyExtractor={workLogRowKey}
        estimatedItemSize={props.rowSizing.estimatedRowHeight + WORK_ROW_GAP}
        estimatedListSize={{ height, width: 0 }}
        showImmediately={
          initialScrollIndex === undefined &&
          props.rowSizing.fixedRowHeight !== undefined &&
          !props.activities.some(
            (row) =>
              (props.expandedRows[row.id] || workRowWraps(row)) && !initialHeights.has(row.id),
          )
        }
        getFixedItemSize={getFixedItemSize}
        initialScrollIndex={initialScrollIndex}
        recycleItems={false}
        extraData={props.renderRow}
        renderItem={renderItem}
        sharedValues={sharedValues}
        onReady={handleReady}
        onScroll={handleMetricsChange}
        onLayout={handleMetricsChange}
        maintainScrollAtEnd={WORK_GROUP_MAINTAIN_SCROLL_AT_END}
        maintainScrollAtEndThreshold={1 / Math.max(1, height)}
        maintainVisibleContentPosition
        nestedScrollEnabled
        directionalLockEnabled
        showsVerticalScrollIndicator
        scrollsToTop={false}
        bounces={false}
        keyboardShouldPersistTaps="handled"
        style={{ height }}
      />
      <Animated.View
        pointerEvents="none"
        className="absolute inset-x-0 top-0"
        style={[{ height: WORK_GROUP_EDGE_FADE_HEIGHT }, topFadeStyle]}
      >
        <EdgeFade color={props.edgeFadeColor} direction="down" />
      </Animated.View>
      <Animated.View
        pointerEvents="none"
        className="absolute inset-x-0 bottom-0"
        style={[{ height: WORK_GROUP_EDGE_FADE_HEIGHT }, bottomFadeStyle]}
      >
        <EdgeFade color={props.edgeFadeColor} direction="up" />
      </Animated.View>
    </View>
  );
}

/** A screen-colored gradient painted over the list edge that still has content past it. */
function EdgeFade(props: { readonly color: string; readonly direction: "up" | "down" }) {
  const gradientId = `work-group-fade-${useId().replaceAll(":", "")}`;
  return (
    <Svg width="100%" height="100%">
      <Defs>
        <LinearGradient id={gradientId} x1="0%" x2="0%" y1="0%" y2="100%">
          <Stop
            offset={0}
            stopColor={props.color}
            stopOpacity={props.direction === "down" ? 1 : 0}
          />
          <Stop
            offset={1}
            stopColor={props.color}
            stopOpacity={props.direction === "down" ? 0 : 1}
          />
        </LinearGradient>
      </Defs>
      <Rect width="100%" height="100%" fill={`url(#${gradientId})`} />
    </Svg>
  );
}

function workLogRowKey(row: ThreadFeedActivity): string {
  return row.id;
}

function WorkspacePreparationRetryButton(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly inline?: boolean;
}) {
  const retryable = useAtomValue(
    environmentThreadDetails.quietThreadAtom(scopeThreadRef(props.environmentId, props.threadId)),
    (thread) => {
      const projection = thread?.projection;
      const run = projection?.runs.find((candidate) => candidate.id === props.runId);
      return (
        projection !== undefined &&
        run !== undefined &&
        workspacePreparationRetryRunIds([run], projection.turnItems).has(run.id)
      );
    },
  );
  const gt = useGT();
  const retry = useAtomCommand(threadEnvironment.retryWorkspacePreparation, "retry setup");
  const [busy, setBusy] = useState(false);
  if (!retryable) return null;
  return (
    <View className={props.inline ? "shrink-0" : "ml-7 mt-2"}>
      <Button
        label={gt`Retry`}
        tone="secondary"
        accessibilityLabel={gt`Retry workspace preparation`}
        disabled={busy}
        onPress={() => {
          setBusy(true);
          void Haptics.selectionAsync();
          void retry({
            environmentId: props.environmentId,
            input: { threadId: props.threadId, runId: props.runId },
          }).finally(() => setBusy(false));
        }}
        icon="arrow.clockwise"
      />
    </View>
  );
}

function ToolCodeText({
  code,
  language,
  theme,
}: {
  readonly code: string;
  readonly language: "typescript" | "html" | "json";
  readonly theme: "light" | "dark";
}) {
  const lines = useMarkdownCodeHighlight({ code, language, theme, enabled: true });
  return <HighlightedCodeText code={code} lines={lines} />;
}

export function CommandCodeText({
  command,
  theme,
  ...textProps
}: Pick<AppTextProps, "numberOfLines" | "onTextLayout"> & {
  readonly command: string;
  readonly theme: "light" | "dark";
}) {
  const code = withVisibleControlCharacters(command.trim());
  const lines = useMemo(
    () => highlightCommand(code, commandHighlightLanguage(code), theme),
    [code, theme],
  );
  return <HighlightedCodeText code={code} lines={lines} {...textProps} />;
}

function HighlightedCodeText({
  code,
  lines,
  ...textProps
}: Pick<AppTextProps, "numberOfLines" | "onTextLayout"> & {
  readonly code: string;
  readonly lines: HighlightedLines | null;
}) {
  const highlighted = (lines ? withTokenStarts(lines) : undefined)?.flatMap((line, lineIndex) => {
    const separator = lineIndex > 0 ? "\n" : "";
    return [
      separator,
      ...line.map(({ token, start }) => {
        // Plain RN Text inherits the mono font; AppText would reset it to sans.
        return (
          <RNText key={start} style={token.color ? { color: token.color } : undefined}>
            {token.content}
          </RNText>
        );
      }),
    ];
  });
  return (
    <Text selectable className="font-mono text-2xs leading-normal text-foreground" {...textProps}>
      {highlighted ?? code}
    </Text>
  );
}

// Rows that aren't sign-in notices read this, so every row reads an atom.
const NOT_SIGNED_IN = Atom.make(false);
const NO_SETTINGS = Atom.make<ServerSettings | null>(null);
const NO_STREAMING_TEXT = Atom.make<string | null>(null);
const NO_TARGET = Atom.make(null);
const selectShellTitle = (shell: { readonly title: string } | null) =>
  shell === null ? null : shell.title.trim();

function ThreadReadWorkLogLink(props: {
  readonly target: ScopedThreadRef;
  readonly sourceEnvironmentId: EnvironmentId;
  readonly title: string;
  readonly linked: boolean;
  readonly checkLinked: boolean;
  readonly iconColor: ColorValue;
}) {
  const gt = useGT();
  const open = useOpenLinkedThread();
  const openLinked = useOpenLinkedThreadRead();
  const links = useLinkedEnvironments(
    props.checkLinked ? props.sourceEnvironmentId : null,
    props.checkLinked ? [props.target.environmentId] : [],
  );
  const label = links.get(props.target.environmentId);
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={gt`Open thread ${{ title: props.title }}`}
      hitSlop={6}
      className="size-7 shrink-0 items-center justify-center rounded-md active:bg-subtle"
      onPress={() => {
        if (props.linked || label !== undefined) {
          openLinked(
            props.target,
            {
              viaEnvironmentId: props.sourceEnvironmentId,
              label: label ?? props.target.environmentId,
            },
            props.title,
          );
        } else {
          open(props.target);
        }
      }}
    >
      <SymbolView name="arrow.up.right" size={12} tintColor={props.iconColor} type="monochrome" />
    </Pressable>
  );
}

const ThreadWorkLogRow = function ThreadWorkLogRow(
  props: Omit<
    ThreadWorkLogProps,
    | "onGroupResize"
    | "expandedRowHeights"
    | "continuesWorkLog"
    | "activities"
    | "copiedRowId"
    | "edgeFadeColor"
    | "expandedRows"
    | "onCopyRow"
    | "rowSizing"
    | "scrollPositions"
  > & {
    readonly row: ThreadFeedActivity;
    readonly copied: boolean;
    readonly expanded: boolean;
    readonly onCopyRow: (request: Omit<WorkRowCopyRequest, "fetchTurnItem">) => void;
  },
) {
  const { row, expanded } = props;
  const gt = useGT();
  const messages = useMessages();
  const serverIcon = useMcpServerIcon(row.workEntry.toolSource?.key);
  const openLinkedThread = useOpenLinkedThread();
  const readTarget = threadReadTarget(row.projectedItem.item, props.environmentId);
  const readRef = readTarget?.ref ?? null;
  const remoteRead = readRef !== null && readRef.environmentId !== props.environmentId;
  const targetConnectionPhase = useAtomValue(
    remoteRead ? environmentPresentations.presentationAtom(readRef.environmentId) : NO_TARGET,
    (environment) => environment?.connection.phase ?? null,
  );
  const targetConnected = targetConnectionPhase === "connected";
  const readShellTitle = useAtomValue(
    readRef === null ? NO_TARGET : environmentThreadShells.quietThreadShellAtom(readRef),
    selectShellTitle,
  );
  const readTitleLookup = useEnvironmentQuery(
    readRef && readShellTitle === null && (!remoteRead || targetConnected)
      ? orchestrationEnvironment.threadTitles({
          environmentId: readRef.environmentId,
          input: { threadIds: [readRef.threadId] },
        })
      : null,
  );
  const lookedUpTitle = readRef ? readTitleLookup.data?.[readRef.threadId] : undefined;
  const readTitle =
    readShellTitle ||
    (typeof lookedUpTitle === "string" ? lookedUpTitle.trim() : "") ||
    readTarget?.title;

  const canSignInToMcp = useAtomValue(
    threadEnvironment.mcpSignInStart.permissionAtom(props.environmentId),
  );
  const [mcpSignInOpen, setMcpSignInOpen] = useState(false);
  const signInNotice = row.projectedItem.item;
  const mcpSignedIn = useAtomValue(
    signInNotice.type === "system_notice" && signInNotice.mcpSignIn !== undefined
      ? threadEnvironment.mcpSignedInAtom(props.environmentId, {
          threadId: signInNotice.threadId,
          server: signInNotice.mcpSignIn.server,
          noticeAt: DateTime.toEpochMillis(signInNotice.updatedAt),
        })
      : NOT_SIGNED_IN,
  );
  const noticeSettings = useAtomValue(
    signInNotice.type === "system_notice" && signInNotice.mcpSignIn !== undefined
      ? serverEnvironment.settingsValueAtom(props.environmentId)
      : NO_SETTINGS,
  );
  const mcpTurnedOff =
    noticeSettings !== null &&
    signInNotice.type === "system_notice" &&
    signInNotice.mcpSignIn !== undefined &&
    isAgentMcpServerOff(noticeSettings, signInNotice.mcpSignIn.server);
  const streamsOutput =
    useCommandOutputStreaming(props.environmentId) &&
    row.projectedItem.item.type === "command_execution";
  const summarizeRunningCommands = useAtomValue(
    mobilePreferencesAtom,
    (prefs) => AsyncResult.isSuccess(prefs) && prefs.value.summarizeRunningCommands !== false,
  );
  const commandModelSummary = useCommandSummary(
    summarizeRunningCommands && !expanded
      ? workRowCommandSummaryTarget(row, props.environmentId)
      : null,
  );
  const fetchedDetail = useTurnItemDetail(
    expanded && row.fetchesDetail && !streamsOutput
      ? { environmentId: props.environmentId, row: row.projectedItem }
      : null,
  );
  const reasoning = row.projectedItem.item.type === "reasoning" ? row.projectedItem.item : null;
  const liveReasoningText = useAtomValue(
    row.lifecycleStatus === "inProgress" && reasoning?.streaming && props.detailRef != null
      ? environmentThreadDetails.reasoningTextAtom(props.detailRef, reasoning.id)
      : NO_STREAMING_TEXT,
  );
  const failureItem = row.projectedItem.item;
  if (failureItem.type === "error" && failureItem.status === "failed") {
    const warning = failureItem.failure.class === "usage_limit";
    const timestamp = new Date(row.createdAt);
    const resetAt = failureItem.failure.resetAt;
    // The reset time is the viewer's local time; naming the zone keeps it unambiguous.
    const resetTime = resetAt
      ? `${new Date(resetAt).toLocaleString(undefined, {
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        })} (${new Intl.DateTimeFormat().resolvedOptions().timeZone})`
      : null;
    const label = warning
      ? resetTime
        ? gt`Usage limit reached. Retry after ${{ resetTime }}.`
        : gt`Usage limit reached.`
      : row.summary;
    const errorRow = (
      <WorkLogPressable
        accessibilityLabel={
          warning
            ? label
            : gt`${{ summary: row.summary }}: ${{ message: failureItem.failure.message }}`
        }
        accessibilityHint={gt`Long press to copy.`}
        onLongPress={() => props.onCopyRow({ row, fetchedItem: null, isRead: false })}
      >
        <View className="flex-1 py-1">
          <View className="flex-row items-center gap-1.5">
            <WorkLogIconSlot>
              <WorkLogIcon
                icon="exclamationmark.circle"
                color={props.iconSubtleColor}
                colorClassName={warning ? "accent-warning-foreground" : "accent-danger-foreground"}
              />
            </WorkLogIconSlot>
            <Text
              className={
                warning
                  ? "min-w-0 flex-1 font-t3-medium text-sm text-warning-foreground"
                  : "min-w-0 flex-1 font-t3-medium text-sm text-adaptive-rose-600-400"
              }
            >
              {label}
            </Text>
            {props.copied ? (
              <Text className="pr-1 font-t3-medium text-3xs text-adaptive-emerald-600-400">
                <T>Copied</T>
              </Text>
            ) : null}
            <Text
              accessibilityLabel={timestamp.toLocaleString()}
              className="shrink-0 text-xs text-foreground-muted"
            >
              {timestamp.toLocaleString(undefined, {
                month: "short",
                day: "numeric",
                hour: "numeric",
                minute: "2-digit",
              })}
            </Text>
          </View>
          {!warning ? (
            <Text selectable className="ml-7 text-sm text-foreground">
              {failureItem.failure.message}
            </Text>
          ) : null}
          {failureItem.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE &&
          failureItem.runId !== null ? (
            <WorkspacePreparationRetryButton
              environmentId={props.environmentId}
              threadId={failureItem.threadId}
              runId={failureItem.runId}
            />
          ) : null}
        </View>
      </WorkLogPressable>
    );
    const verificationUrl = failureItem.failure.verificationUrl;
    return verificationUrl === undefined ? (
      errorRow
    ) : (
      <View>
        {errorRow}
        <View className="ml-7 mt-1.5 pb-1">
          <Button
            label={gt`Verify Google account`}
            size="compact"
            tone="secondary"
            onPress={() => void tryOpenExternalUrl(verificationUrl, "provider-auth")}
          />
        </View>
      </View>
    );
  }
  const notifiedSubagentThreadId =
    row.projectedItem.item.type === "notification"
      ? notificationChildThreadId(row.projectedItem.item.source)
      : undefined;
  const notice = row.projectedItem.item;
  const mcpSignInTarget: McpSignInTarget | null =
    canSignInToMcp &&
    notice.type === "system_notice" &&
    notice.mcpSignIn !== undefined &&
    notice.providerThreadId !== null
      ? {
          threadId: notice.threadId,
          providerThreadId: notice.providerThreadId,
          server: notice.mcpSignIn.server,
        }
      : null;
  // Signed in or turned off, the notice is an ordinary row again.
  const opensMcpSignIn = mcpSignInTarget !== null && !mcpSignedIn && !mcpTurnedOff;
  // A sign-in notice opens its sheet instead; a nested button would be out of VoiceOver's reach.
  const heading = codexReasoningHeading(reasoning, liveReasoningText);
  const canExpand =
    !heading && row.canExpand && notifiedSubagentThreadId === undefined && !opensMcpSignIn;
  const fetchedItem = fetchedDetail.data?.item ?? null;
  const fetchedReasoning = fetchedItem?.type === "reasoning" ? fetchedItem : null;
  const reasoningText = reasoning
    ? fetchedReasoning !== null
      ? fetchedReasoning.text
      : (liveReasoningText ?? reasoning.text)
    : null;
  const workEntry =
    liveReasoningText !== null && liveReasoningText !== row.workEntry.detail
      ? { ...row.workEntry, detail: liveReasoningText }
      : row.workEntry;
  const reasoningStatus =
    !expanded || reasoning === null || !row.fetchesDetail || fetchedReasoning !== null
      ? null
      : fetchedDetail.error
        ? gt`Couldn't load output: ${{ error: fetchedDetail.error }}`
        : fetchedDetail.data
          ? gt`Output is no longer available.`
          : gt`Loading output…`;
  const isRead = toolGroupAction(row.workEntry) === "read";
  const shownItem = fetchedItem ?? row.projectedItem.item;
  const detail =
    expanded && !reasoning && !row.workEntry.questionAnswer
      ? workRowDetail(row, fetchedItem, messages, streamsOutput)
      : null;
  const call = detail?.call;
  const fullDetail = detail?.fullDetail;
  const failedExitCode = detail?.exitCode ?? null;
  const outputImages = expanded ? turnItemOutputImages(shownItem) : [];
  const viewedImagePath = workEntryViewedImagePath(row.workEntry);
  const fetchedOutput =
    !detail || streamsOutput
      ? null
      : (detail.output ??
        (!row.fetchesDetail
          ? null
          : fetchedItem
            ? fullDetail || outputImages.length > 0 || viewedImagePath
              ? null
              : gt`No output.`
            : fetchedDetail.error
              ? gt`Couldn't load output: ${{ error: fetchedDetail.error }}`
              : fetchedDetail.data
                ? gt`Output is no longer available.`
                : gt`Loading output…`));
  const exitLine =
    failedExitCode === null ? null : (
      <Text className="mt-1.5 font-mono text-2xs leading-normal text-danger-foreground">
        exit {failedExitCode}
      </Text>
    );
  const toolPresentation = resolveWorkEntryToolPresentation(workEntry, undefined, messages);
  const answer = workEntry.questionAnswer;
  const rowLabel =
    heading ??
    readTitle ??
    workRowCommandLabel(row, {
      summarize: summarizeRunningCommands,
      expanded,
      modelSummary: commandModelSummary,
      resolve: messages,
    });
  const previewText = rowLabel ?? workEntryRowLabel(workEntry, false, messages);
  const history = answer
    ? getQuestionAnswerHistory(answer, userInputRequestQuestions(row.projectedItem.item), messages)
    : null;
  const answerPreview = history?.preview;
  const displayText = rowLabel ?? workEntryRowLabel(workEntry, expanded, messages);
  const expandedRetry = expanded && notice.type === "error" && notice.retry !== undefined;
  const accessiblePreview = [previewText, expandedRetry ? displayText : answerPreview]
    .filter(Boolean)
    .join(": ");
  const commandNotice =
    notice.type === "notification" && notice.summary === displayText
      ? commandNotificationLabel(notice)
      : undefined;
  const isSystemNotice = row.projectedItem.item.type === "system_notice";
  const isUsageLimit =
    row.projectedItem.item.type === "error" &&
    row.projectedItem.item.failure.class === "usage_limit" &&
    row.projectedItem.item.status !== "completed";
  const iconIsDestructive =
    !isSystemNotice && !isUsageLimit && (row.icon === "alert" || row.icon === "warning");
  const failed = row.status === "failure";
  const toolIcon = row.workEntry.toolIcon ?? row.workEntry.toolSource?.icon ?? serverIcon;
  const icon = reasoning
    ? "brain"
    : toolPresentation
      ? toolSymbol(toolPresentation.icon)
      : workRowSymbolName(row.icon);

  // The nested list repositions its siblings as soon as the row changes size.
  const layout = row.groupedToolDetail ? undefined : WORK_LOG_LAYOUT_TRANSITION;
  return (
    <Animated.View
      layout={layout}
      className="overflow-hidden"
      {...(!row.groupedToolDetail && isFreshRow(row.createdAt)
        ? { entering: FadeIn.duration(200).reduceMotion(ReduceMotion.System) }
        : {})}
    >
      <WorkLogPressable
        trailing={
          readRef && readTitle ? (
            <ThreadReadWorkLogLink
              target={readRef}
              sourceEnvironmentId={props.environmentId}
              title={readTitle}
              linked={remoteRead && targetConnectionPhase === null}
              checkLinked={remoteRead && !targetConnected}
              iconColor={props.iconSubtleColor}
            />
          ) : row.projectedItem.visibility === "local" &&
            notice.type === "run_interrupt_result" &&
            notice.runId !== null ? (
            <WorkspacePreparationRetryButton
              inline
              environmentId={props.environmentId}
              threadId={notice.threadId}
              runId={notice.runId}
            />
          ) : null
        }
        accessibilityRole={
          notifiedSubagentThreadId !== undefined
            ? "link"
            : canExpand || opensMcpSignIn
              ? "button"
              : undefined
        }
        accessibilityLabel={
          failed
            ? gt`${{ preview: accessiblePreview }}, tool call failed`
            : mcpSignInTarget !== null && mcpSignedIn
              ? gt`${{ preview: accessiblePreview }}, signed in`
              : mcpSignInTarget !== null && mcpTurnedOff
                ? gt`${{ preview: accessiblePreview }}, turned off`
                : accessiblePreview
        }
        accessibilityHint={
          notifiedSubagentThreadId !== undefined
            ? gt`Opens this agent's thread. Long press to copy.`
            : opensMcpSignIn
              ? gt`Opens the sign-in. Long press to copy.`
              : canExpand
                ? expanded
                  ? gt`Double tap to hide full details. Long press to copy.`
                  : gt`Double tap to show full details. Long press to copy.`
                : gt`Long press to copy.`
        }
        accessibilityState={canExpand ? { expanded } : undefined}
        onPress={() => {
          if (notifiedSubagentThreadId !== undefined) {
            openLinkedThread({
              environmentId: String(props.environmentId),
              threadId: String(notifiedSubagentThreadId),
            });
            return;
          }
          if (opensMcpSignIn) {
            void Haptics.selectionAsync();
            setMcpSignInOpen(true);
            return;
          }
          if (canExpand) {
            void Haptics.selectionAsync();
            props.onToggleRow(row.id, props.anchorKey, row.groupStandIn?.groupId);
          }
        }}
        onLongPress={() =>
          props.onCopyRow({
            row,
            fetchedItem:
              fetchedItem ??
              (reasoning !== null &&
              liveReasoningText !== null &&
              liveReasoningText !== reasoning.text
                ? { ...reasoning, text: liveReasoningText }
                : null),
            isRead,
          })
        }
      >
        {heading ? (
          <Text className="min-w-0 flex-1 text-sm text-foreground-muted">{heading}</Text>
        ) : row.live && !expanded ? (
          <ShimmeringWorkContent
            environmentId={props.environmentId}
            icon={icon}
            iconSubtleColor={props.iconSubtleColor}
            label={displayText}
            showIcon
            themeAppearance={props.themeAppearance}
            toolIcon={toolIcon}
          />
        ) : (
          <>
            <WorkLogIconSlot>
              {toolIcon ? (
                <ToolActivityIconView
                  environmentId={props.environmentId}
                  icon={toolIcon}
                  fallback={icon}
                  fallbackColor={props.iconSubtleColor}
                  themeAppearance={props.themeAppearance}
                />
              ) : (
                <WorkLogIcon
                  icon={icon}
                  color={props.iconSubtleColor}
                  colorClassName={
                    isUsageLimit
                      ? "accent-warning-foreground"
                      : iconIsDestructive
                        ? "accent-adaptive-rose-600-400"
                        : failed
                          ? "accent-danger-foreground/40"
                          : undefined
                  }
                />
              )}
            </WorkLogIconSlot>
            {commandNotice ? (
              <View className="min-w-0 flex-1 flex-row items-baseline">
                <Text numberOfLines={1} className="shrink text-sm text-foreground-muted">
                  {commandNotice.label}
                </Text>
                <Text numberOfLines={1} className="text-sm text-foreground-muted">
                  {commandNotice.suffix}
                </Text>
              </View>
            ) : answerPreview ? (
              <View className="min-w-0 flex-1 flex-row items-baseline gap-1.5">
                <Text numberOfLines={1} className="shrink text-sm text-foreground-muted">
                  {displayText}
                </Text>
                <Text
                  numberOfLines={1}
                  className={cn(
                    "max-w-[50%] text-sm",
                    expanded ? "text-foreground-muted" : "text-foreground",
                  )}
                >
                  {answerPreview}
                </Text>
              </View>
            ) : shownItem.type === "file_change" ? (
              <Text
                selectable={false}
                numberOfLines={expanded ? 0 : 1}
                ellipsizeMode="middle"
                className="min-w-0 flex-1 font-t3-medium text-sm text-foreground"
              >
                {displayText}
              </Text>
            ) : (
              <WorkLogLabel
                tone={isUsageLimit ? "warning" : iconIsDestructive ? "danger" : "default"}
                wrap={expandedRetry || notifiedSubagentThreadId !== undefined}
              >
                {displayText}
              </WorkLogLabel>
            )}
          </>
        )}

        <View className="shrink-0 flex-row items-center gap-px">
          {!expanded && shownItem.type === "file_change" ? (
            <ToolChangeCount item={shownItem} />
          ) : null}
          {props.copied ? (
            <Text className="pr-1 font-t3-medium text-3xs text-adaptive-emerald-600-400">
              <T>Copied</T>
            </Text>
          ) : mcpSignInTarget !== null ? (
            <Text
              className={cn(
                "pr-1 font-t3-medium text-sm",
                mcpSignedIn
                  ? "text-adaptive-emerald-600-400"
                  : mcpTurnedOff
                    ? "text-foreground-muted"
                    : "text-primary-text",
              )}
            >
              {mcpSignedIn ? <T>Signed in</T> : mcpTurnedOff ? <T>Turned off</T> : <T>Sign in</T>}
            </Text>
          ) : null}
          {failed && toolIcon !== undefined ? (
            <View
              className="h-4 w-4 items-center justify-center"
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
            >
              <SymbolView
                name="xmark"
                size={11}
                tintColorClassName="accent-danger-foreground/40"
                type="monochrome"
              />
            </View>
          ) : null}
          <View className="h-4 w-4 items-center justify-center">
            {canExpand ? (
              <ThreadDisclosureChevron
                expanded={expanded}
                collapsedDirection="down"
                size={11}
                tintColor={props.iconSubtleColor}
              />
            ) : null}
          </View>
        </View>
      </WorkLogPressable>
      {mcpSignInOpen && mcpSignInTarget !== null ? (
        <McpSignInSheet
          environmentId={props.environmentId}
          target={mcpSignInTarget}
          onClose={() => setMcpSignInOpen(false)}
        />
      ) : null}

      {expanded &&
      !heading &&
      (reasoning ||
        fullDetail ||
        call ||
        fetchedOutput ||
        viewedImagePath ||
        outputImages.length > 0 ||
        row.workEntry.questionAnswer) ? (
        <Animated.View
          entering={row.groupedToolDetail ? undefined : WORK_LOG_DETAIL_ENTER_TRANSITION}
          exiting={
            row.groupedToolDetail || row.groupStandIn ? undefined : WORK_LOG_DETAIL_EXIT_TRANSITION
          }
          layout={layout}
          className={reasoning ? "ml-7 py-1" : "pb-1 pt-0.5"}
        >
          {history ? (
            <QuestionAnswerHistory environmentId={props.environmentId} entries={history.entries} />
          ) : null}
          {viewedImagePath ? (
            <View className="pb-1.5">
              {props.renderImage(viewedImagePath, workEntryViewedImageDimensions(row.workEntry))}
            </View>
          ) : null}
          <FilePreviewGallery
            value={outputImages.map((resource) => ({
              kind: "image",
              environmentId: props.environmentId,
              resource,
            }))}
          >
            {outputImages.map((resource) => (
              <View key={resource.index} className="pb-1.5">
                <ThreadMarkdownImage
                  environmentId={props.environmentId}
                  resource={resource}
                  alt={null}
                  onPressPreview={props.onPressPreview}
                />
              </View>
            ))}
          </FilePreviewGallery>
          <ScrollView
            nestedScrollEnabled
            directionalLockEnabled
            showsVerticalScrollIndicator
            className="max-h-60"
            contentContainerStyle={{ paddingRight: 8 }}
          >
            {reasoningText !== null ? (
              <>
                {reasoningText ? props.renderReasoning(reasoningText) : null}
                {reasoningStatus ? (
                  <Text className="mt-1 font-mono text-2xs leading-normal text-foreground-muted">
                    {reasoningStatus}
                  </Text>
                ) : null}
              </>
            ) : call ? (
              [
                call.command ? (
                  <CommandCodeText
                    key="command"
                    command={call.command}
                    theme={props.themeAppearance}
                  />
                ) : null,
                ...(call.args ?? []).map((argument) => {
                  const { key, text, inlineJson } = argument;
                  const language = toolArgumentLanguage(
                    argument,
                    shownItem.type === "dynamic_tool" ? shownItem : undefined,
                  );
                  const value = language ? (
                    <ToolCodeText code={text} language={language} theme={props.themeAppearance} />
                  ) : (
                    text
                  );
                  return language && !inlineJson ? (
                    <View key={key}>
                      <Text className="font-mono text-2xs leading-normal text-foreground-muted">
                        {key}
                      </Text>
                      {value}
                    </View>
                  ) : (
                    <Text
                      key={key}
                      selectable
                      className="font-mono text-2xs leading-normal text-foreground"
                    >
                      {key} {value}
                    </Text>
                  );
                }),
                call.argsText,
              ]
                .filter((line) => Boolean(line))
                .map(
                  (line, index) =>
                    /* oxlint-disable react/no-array-index-key -- Log lines are stateless positions within this output. */ typeof line ===
                    "string" ? (
                      <Text
                        key={`${index}:${line}`}
                        selectable
                        className="font-mono text-2xs leading-normal text-foreground"
                      >
                        {isJsonToolText(line) ? (
                          <ToolCodeText code={line} language="json" theme={props.themeAppearance} />
                        ) : (
                          line
                        )}
                      </Text>
                    ) : (
                      line
                    ) /* oxlint-enable react/no-array-index-key */,
                )
            ) : fullDetail ? (
              <Text selectable className="font-mono text-2xs leading-normal text-foreground-muted">
                {isJsonToolText(fullDetail) ? (
                  <ToolCodeText code={fullDetail} language="json" theme={props.themeAppearance} />
                ) : (
                  fullDetail
                )}
              </Text>
            ) : null}
            {fetchedOutput ? (
              <Text
                selectable
                className={cn(
                  "font-mono text-2xs leading-normal text-foreground-muted",
                  (!call || call.command || call.args || call.argsText) && "mt-1.5",
                )}
              >
                {toolDebugEnabled() && isJsonToolText(fetchedOutput) ? (
                  <ToolCodeText
                    code={fetchedOutput}
                    language="json"
                    theme={props.themeAppearance}
                  />
                ) : (
                  fetchedOutput
                )}
              </Text>
            ) : null}
            {streamsOutput ? null : exitLine}
          </ScrollView>
          {shownItem.type === "file_change" && shownItem.status === "completed" ? (
            <ToolCallDiff item={shownItem} workspaceRoot={props.workspaceRoot} />
          ) : null}
          {!streamsOutput &&
          shownItem.type === "command_execution" &&
          shownItem.savedOutputPath !== undefined ? (
            <CommandOutputNotice path={shownItem.savedOutputPath} />
          ) : null}
          {streamsOutput ? (
            <>
              <ThreadCommandOutput
                environmentId={props.environmentId}
                threadId={row.projectedItem.sourceThreadId}
                itemId={row.projectedItem.sourceItemId}
                themeAppearance={props.themeAppearance}
              />
              {exitLine}
            </>
          ) : null}
        </Animated.View>
      ) : null}
    </Animated.View>
  );
};

export function ThreadWorkGroupToggle(props: {
  readonly detailRef?: ScopedThreadRef | null | undefined;
  readonly environmentId: EnvironmentId;
  readonly rowSizing: ReturnType<typeof deriveThreadWorkLogSizing>;
  readonly expanded: boolean;
  readonly hiddenCount: number;
  readonly iconSubtleColor: import("react-native").ColorValue;
  readonly summary: string;
  readonly subjects?: string | undefined;
  readonly summaryKind: ToolGroupSummaryKind;
  readonly summaryToolIcon?: ToolIcon | "brain";
  readonly themeAppearance: "light" | "dark";
  readonly toolSurface?: import("@t3tools/contracts/providerRuntime").ToolActivitySurface;
  readonly toolIcon?: ToolActivityIcon;
  /** The group's tool source, for an icon T3 found that the provider didn't send. */
  readonly toolSourceKey?: string | undefined;
  readonly hasFailure: boolean;
  readonly shimmer: boolean;
  readonly inlineThought?: boolean | undefined;
  readonly thought?: string | undefined;
  readonly streamingThoughtItemId?: TurnItemId | undefined;
  readonly liveCommand?:
    | {
        readonly threadId: ThreadId;
        readonly itemId: TurnItemId;
        readonly command: string;
        readonly description?: string;
      }
    | undefined;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const serverIcon = useMcpServerIcon(props.toolSourceKey);
  const summarizeRunningCommands = useAtomValue(
    mobilePreferencesAtom,
    (prefs) => AsyncResult.isSuccess(prefs) && prefs.value.summarizeRunningCommands !== false,
  );
  const liveCommandSummary = useCommandSummary(
    summarizeRunningCommands && !props.expanded && props.liveCommand !== undefined
      ? {
          command: props.liveCommand.command,
          description: props.liveCommand.description,
          environmentId: props.environmentId,
          threadId: props.liveCommand.threadId,
          itemId: props.liveCommand.itemId,
        }
      : null,
  );
  const liveReasoningText = useAtomValue(
    props.detailRef != null && props.streamingThoughtItemId !== undefined
      ? environmentThreadDetails.reasoningTextAtom(props.detailRef, props.streamingThoughtItemId)
      : NO_STREAMING_TEXT,
  );
  const preview =
    liveReasoningText !== null
      ? formatLiveThoughtPreview(liveReasoningText) || props.thought
      : props.thought;
  const thought = props.inlineThought ? undefined : preview;
  const summary = props.inlineThought
    ? (preview ?? props.summary)
    : summarizeRunningCommands && !props.expanded && props.liveCommand !== undefined
      ? summarizeRunningCommand(
          props.liveCommand.command,
          messages,
          liveCommandSummary ?? props.liveCommand.description,
        )
      : props.summary;
  const toolIcon = props.toolIcon ?? serverIcon;
  const statusLabel = props.hasFailure ? gt`${{ preview: summary }}, tool call failed` : summary;
  const accessibilityLabel = [thought, statusLabel, props.subjects].filter(Boolean).join(" ");
  const icon = props.summaryToolIcon
    ? toolSymbol(props.summaryToolIcon)
    : props.toolSurface
      ? workRowSymbolName(props.toolSurface)
      : toolGroupSummarySymbolName(props.summaryKind);

  return (
    <WorkLogBlock layout="group-header">
      {thought ? (
        <Pressable
          accessible={false}
          onPress={props.onToggle}
          className="flex-row items-start gap-1.5 rounded-md px-0.5 active:bg-subtle"
        >
          <WorkLogIconSlot>
            <WorkLogIcon icon="brain" color={props.iconSubtleColor} />
          </WorkLogIconSlot>
          <Text
            selectable={false}
            numberOfLines={4}
            ellipsizeMode="tail"
            className="min-w-0 flex-1 py-0.5 text-sm text-foreground-muted"
          >
            {thought}
          </Text>
        </Pressable>
      ) : null}
      <View className="flex-row items-center">
        <View className="min-w-0 flex-1">
          <WorkLogPressable
            accessibilityRole="button"
            accessibilityState={{ expanded: props.expanded }}
            accessibilityLabel={accessibilityLabel}
            accessibilityHint={
              props.expanded
                ? gt`${plural(
                    { count: props.hiddenCount },
                    {
                      one: part`Double tap to hide ${{ count: props.hiddenCount }} tool call.`,
                      other: part`Double tap to hide ${{ count: props.hiddenCount }} tool calls.`,
                    },
                  )}`
                : gt`${plural(
                    { count: props.hiddenCount },
                    {
                      one: part`Double tap to show ${{ count: props.hiddenCount }} tool call.`,
                      other: part`Double tap to show ${{ count: props.hiddenCount }} tool calls.`,
                    },
                  )}`
            }
            onPress={() => {
              void Haptics.selectionAsync();
              props.onToggle();
            }}
            rowSizing={props.rowSizing}
          >
            {props.shimmer ? (
              <ShimmeringWorkContent
                environmentId={props.environmentId}
                icon={icon}
                iconSubtleColor={props.iconSubtleColor}
                label={summary}
                showIcon={!props.inlineThought}
                themeAppearance={props.themeAppearance}
                toolIcon={toolIcon}
              />
            ) : props.inlineThought ? (
              <WorkLogLabel>{summary}</WorkLogLabel>
            ) : (
              <>
                <WorkLogIconSlot>
                  <ToolActivityIconView
                    environmentId={props.environmentId}
                    icon={toolIcon}
                    fallback={icon}
                    fallbackColor={props.iconSubtleColor}
                    themeAppearance={props.themeAppearance}
                  />
                </WorkLogIconSlot>
                <WorkLogLabel>{summary}</WorkLogLabel>
              </>
            )}
            {props.subjects ? (
              <Text
                numberOfLines={1}
                ellipsizeMode="middle"
                className="max-w-[45%] font-mono text-xs text-foreground-muted"
              >
                {props.subjects}
              </Text>
            ) : props.shimmer && props.hiddenCount > 1 ? (
              <Animated.View
                key={props.hiddenCount}
                entering={WORK_LOG_DETAIL_ENTER_TRANSITION}
                className="rounded-md bg-subtle px-1.5 py-0.5"
              >
                <Text className="text-xs tabular-nums text-foreground-muted">
                  {props.hiddenCount}
                </Text>
              </Animated.View>
            ) : null}
            <ThreadDisclosureChevron
              expanded={props.expanded}
              collapsedDirection="down"
              size={11}
              tintColor={props.iconSubtleColor}
            />
          </WorkLogPressable>
        </View>
      </View>
    </WorkLogBlock>
  );
}

export function ThreadThinkingRow(props: {
  readonly detailRef?: ScopedThreadRef | null | undefined;
  readonly rowSizing: ReturnType<typeof deriveThreadWorkLogSizing>;
  readonly iconSubtleColor: ColorValue;
  readonly label?: string;
  readonly waitingOnSubagents?: boolean | undefined;
  /** Replaces "Thinking" while the provider has not started a turn. */
  readonly providerStartingLabel?: string | undefined;
  /** The starting provider, whose logo replaces the thinking icon. */
  readonly providerStartingDriver?: string | undefined;
  readonly streamingSource?: ThreadFeedStreamingTextSource | undefined;
}) {
  const gt = useGT();
  const liveText = useAtomValue(
    props.detailRef != null && props.streamingSource !== undefined
      ? props.streamingSource.type === "reasoning"
        ? environmentThreadDetails.reasoningTextAtom(props.detailRef, props.streamingSource.itemId)
        : environmentThreadDetails.assistantMessageTextAtom(
            props.detailRef,
            props.streamingSource.itemId,
          )
      : NO_STREAMING_TEXT,
  );
  const liveLabel = liveText !== null ? formatLiveThoughtPreview(liveText) || undefined : undefined;
  const label = props.providerStartingLabel ?? liveLabel ?? props.label ?? gt`Thinking`;
  const driver = props.providerStartingDriver;
  return (
    <View
      accessible
      accessibilityLabel={label}
      className="-mx-1 min-h-8 flex-row items-center px-1.5 py-0"
      style={{ minHeight: props.rowSizing.estimatedRowHeight }}
    >
      <ShimmeringWorkContent
        icon={props.waitingOnSubagents ? "robot" : "brain"}
        iconNode={
          driver === undefined ? undefined : (
            <View style={{ opacity: 0.7 }}>
              <ProviderIcon provider={driver} size={14} />
            </View>
          )
        }
        iconSubtleColor={props.iconSubtleColor}
        label={label}
        showIcon
      />
    </View>
  );
}

function ToolActivityIconView(props: {
  readonly environmentId: EnvironmentId;
  readonly icon?: ToolActivityIcon;
  readonly fallback: WorkContentIcon;
  readonly fallbackColor: ColorValue;
  readonly themeAppearance: "light" | "dark";
}) {
  if (!props.icon || props.fallback === "git.commit") {
    return <WorkLogIcon icon={props.fallback} color={props.fallbackColor} />;
  }
  if (props.icon._tag === "website") {
    const source = toolActivityFaviconUrl(props.icon, props.themeAppearance, 32);
    return source ? (
      <ToolActivityImage
        key={source}
        source={source}
        fallback={props.fallback}
        color={props.fallbackColor}
        themeAppearance={props.themeAppearance}
      />
    ) : (
      <WorkLogIcon icon={props.fallback} color={props.fallbackColor} />
    );
  }
  if (props.icon._tag === "themed-logo") {
    const source =
      props.themeAppearance === "dark"
        ? (props.icon.logoUrlDark ?? props.icon.logoUrl)
        : props.icon.logoUrl;
    return (
      <ToolActivityImage
        key={source}
        source={source}
        fallback={props.fallback}
        color={props.fallbackColor}
        themeAppearance={props.themeAppearance}
      />
    );
  }
  return (
    <NativeAppToolActivityIcon
      environmentId={props.environmentId}
      app={props.icon.app}
      fallback={props.fallback}
      color={props.fallbackColor}
      themeAppearance={props.themeAppearance}
    />
  );
}

function NativeAppToolActivityIcon(props: {
  readonly environmentId: EnvironmentId;
  readonly app: Extract<ToolActivityIcon, { readonly _tag: "native-app" }>["app"];
  readonly fallback: WorkContentIcon;
  readonly color: ColorValue;
  readonly themeAppearance: "light" | "dark";
}) {
  const source = useAssetUrl(props.environmentId, {
    _tag: "native-app-icon",
    app: props.app,
  });
  return source ? (
    <ToolActivityImage
      key={source}
      source={source}
      fallback={props.fallback}
      color={props.color}
      themeAppearance={props.themeAppearance}
    />
  ) : (
    <WorkLogIcon icon={props.fallback} color={props.color} />
  );
}

function ToolActivityImage(props: {
  readonly source: string;
  readonly fallback: WorkContentIcon;
  readonly color: ColorValue;
  readonly themeAppearance: "light" | "dark";
}) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <View className="h-4 w-4 items-center justify-center overflow-hidden rounded-[3px] bg-screen">
      {!loaded || failed ? <WorkLogIcon icon={props.fallback} color={props.color} /> : null}
      {!failed ? (
        <View
          style={[
            StyleSheet.absoluteFill,
            props.themeAppearance === "light" ? { filter: [{ brightness: 0.7 }] } : undefined,
          ]}
        >
          <Image
            source={props.source}
            cachePolicy="memory-disk"
            contentFit="contain"
            style={[
              StyleSheet.absoluteFill,
              { opacity: loaded ? (props.themeAppearance === "dark" ? 0.7 : 1) : 0 },
            ]}
            onLoad={() => setLoaded(true)}
            onError={() => setFailed(true)}
          />
        </View>
      ) : null}
    </View>
  );
}

function toolGroupSummarySymbolName(kind: ToolGroupSummaryKind): AppSymbolName {
  switch (kind) {
    case "git-commit":
      return "git.commit";
    case "pull-request":
    case "link-pr":
    case "unlink-pr":
    case "list-prs":
    case "watch-pr":
    case "unwatch-pr":
      return PullRequestGlyph.pullRequest;
    case "read":
      return { ios: "eye", android: "visibility" };
    case "edit":
      return { ios: "square.and.pencil", android: "edit" };
    case "thread-create":
      return { ios: "bubble.left", android: "chat" };
    case "command":
      return { ios: "terminal", android: "terminal" };
    case "device":
      return { ios: "iphone", android: "smartphone" };
    case "browser":
    case "search":
      return { ios: "globe", android: "public" };
    case "file-search":
    case "code-search":
      return "magnifyingglass";
    case "other":
      return { ios: "wrench", android: "build" };
    case "reasoning":
      return { ios: "brain", android: "psychology" };
    case "agent-tool":
      return "robot";
    case "tone-tool":
      return { ios: "bolt", android: "bolt" };
    case "dynamic-tool":
    case "update":
    case "mixed":
      return { ios: "hammer", android: "construction" };
  }
}
