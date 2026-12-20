import { useAtomMount, useAtomSet, useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  BOT_ACTIVITY_TURN_ITEM_TAIL,
  findLatestActiveBotAssistantItemId,
  resolveBotAgentText,
} from "@t3tools/client-runtime/state/bot";
import {
  BOT_QUESTIONS_FILE,
  BOT_TODO_FILE,
  BOT_TODO_SUMMARY_ORDER,
  applyPendingBotTodoDeletes,
  botAnswersTurnInput,
  botMessageSourceId,
  botQuestionAnswer,
  botQuestionDraftsAtom,
  botQuestionGroupsOf,
  botQuestionKey,
  botQuestionsWaiting,
  botTodoPendingDeletesAtom,
  withBotAnswersSent,
  withoutBotAnswersSent,
  botTaskAgent,
  botThreadAgent,
  canDeleteBotTodo,
  collectReopenedRemoteTaskIds,
  countBotTodos,
  findBotQuestionMessage,
  formatBotQuestionAnswers,
  isBotLaunchedThread,
  isBotTodoClosed,
  openBotTodoCount,
  parseBotTodoTree,
  partitionBotSettledAgents,
  toggleCollapsedBotTodo,
  totalBotTodoCount,
  visibleBotTodoRows,
  type BotAgentGroup,
  type BotQuestion,
  type BotQuestionDraft,
  type BotQuestionDrafts,
  type BotTodo,
  type BotTodoCounts,
  type BotWorkTab,
} from "@t3tools/client-runtime/state/bot-work";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import {
  resolveThreadWorkingStartedAt,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  formatModelSelectionEffort,
  presentProviderGoal,
  splitPendingBackgroundWork,
  threadLimitRecoveryOwnsSnooze,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  effectiveSnoozed,
  isIndefiniteSnooze,
  isThreadWokeUnseen,
  snoozeWakeLabel,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  hasUnseenCompletion,
  resolveThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import {
  deriveThreadSubagentsOverview,
  resolveSubagentPillSegment,
  subagentThreadTarget,
  type SubagentThreadTarget,
  type ThreadSubagentOverviewRow,
} from "@t3tools/client-runtime/state/thread-subagents";
import { subagentRequest, threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import {
  AuthOrchestrationOperateScope,
  hasAnyThreadDeliveryStatus,
  isManagedSettingPath,
  MessageId,
  type EnvironmentId,
  type NodeId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { formatModelSlugName, resolveSelectableModel } from "@t3tools/shared/model";
import { formatLiveDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useState, type ReactElement, type ReactNode } from "react";
import {
  Keyboard,
  Pressable,
  ScrollView,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
} from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  Easing,
  LinearTransition,
  ReduceMotion,
  runOnJS,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { LIST_SECTION_RADIUS } from "../../components/ui/ListSection";
import { Menu } from "../../components/ui/Menu";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { MOBILE_MOTION } from "../../lib/designTokens";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { botCleanViewAtom } from "../../state/bot";
import { useEnvironmentServerConfig, useProject, useQuietThreadShell } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useLinkedThreadReach } from "../../state/linkedThread";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
  threadFamilies,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  useAssistantMessageText,
  useTimelineVisibleTurnItemsWithLiveReasoning,
} from "../../state/use-thread-detail";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { WorkingDots } from "../threads/BotFeedBubbles";
import { ComposerContextWindowMeter } from "../threads/ComposerContextWindowMeter";
import {
  useSubagentElapsed,
  useThreadHasSubagents,
  useThreadTurnSubagents,
} from "../threads/ThreadAgentsSheet";
import { ThreadDeliveryStatusBar } from "../threads/ThreadDeliveryStatusBar";
import { useThreadQueuedCount } from "../threads/ThreadQueueControl";
import type { ExistingThreadSettingsRouteParams } from "../threads/ThreadSettingsSheet";
import { requestThreadMessageJump } from "../threads/threadMessageJump";
import { useVisibleElapsedClock } from "../threads/use-visible-second-clock";
import { useOpenLinkedThreadRead } from "../threads/useOpenLinkedThread";
import { BotTokenUsagePage } from "./BotTokenUsagePage";
import { requestMobileBotTodoDelete } from "./botTodoDelete";

const OPEN_MS = 280;
const CLOSE_MS = 220;
const MIN_SETTLE_MS = 120;
const FLING_VELOCITY = 500;
const EDGE_WIDTH = 32;
const DRAWER_MAX_WIDTH = 380;
const CONVERSATION_PEEK = 56;
const CLOSED_LIST_LIMIT = 20;
const TODO_INDENT = 16;
// Deeper to-dos keep the indent of this level, so a deep tree still fits the drawer.
const TODO_INDENT_LEVELS = 5;
const TAB_ORDER: ReadonlyArray<BotWorkTab> = ["coding", "questions", "todos"];
const SCRIM_COLOR = {
  light: "rgba(0, 0, 0, 0.35)",
  dark: "rgba(0, 0, 0, 0.5)",
} as const;

const ROW_LAYOUT = LinearTransition.duration(OPEN_MS)
  .easing(Easing.out(Easing.cubic))
  .reduceMotion(ReduceMotion.System);
const PAGE_TIMING = {
  duration: OPEN_MS,
  easing: Easing.out(Easing.cubic),
  reduceMotion: ReduceMotion.System,
};

function settleDrawer(progress: SharedValue<number>, toOpen: boolean, onClosed: () => void) {
  "worklet";
  const remaining = toOpen ? 1 - progress.value : progress.value;
  progress.value = withTiming(
    toOpen ? 1 : 0,
    {
      duration: Math.max(MIN_SETTLE_MS, (toOpen ? OPEN_MS : CLOSE_MS) * remaining),
      easing: Easing.out(Easing.cubic),
    },
    (finished) => {
      if (finished && !toOpen) runOnJS(onClosed)();
    },
  );
}

/**
 * The state of the bot sheet's work drawer, which slides in from the trailing edge so it does
 * not share an axis with the sheet's own drag down. `shown` stays true until the drawer has
 * slid out, so its content can leave with it.
 */
export function useBotWorkDrawer(options?: {
  readonly width?: number;
  readonly edge?: "left" | "right";
  readonly enabled?: boolean;
}) {
  const { width: windowWidth } = useWindowDimensions();
  const width = options?.width ?? Math.min(windowWidth - CONVERSATION_PEEK, DRAWER_MAX_WIDTH);
  const edge = options?.edge ?? "right";
  const enabled = options?.enabled ?? true;
  const progress = useSharedValue(0);
  const drawerWidth = useSharedValue(width);
  const dragStart = useSharedValue(0);
  const [shown, setShown] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the worklet drawer width aligned after fold, unfold, or rotation
  useEffect(() => {
    drawerWidth.set(width);
  }, [drawerWidth, width]);

  if (!enabled && shown) {
    setShown(false);
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resets slide progress when transitioning from overlay drawer into docked mode
  useEffect(() => {
    if (!enabled) progress.set(0);
  }, [enabled, progress]);

  const show = () => {
    Keyboard.dismiss();
    setShown(true);
  };
  const hide = () => setShown(false);
  const [gestures] = useState(() => {
    // Both pans move the drawer from where it is, so one that starts on an open or moving
    // drawer does not make it jump. Outside a `Gesture` chain the Babel plugin does not see
    // these callbacks, so each one says it is a worklet to stay on the UI thread.
    const follow = (pan: ReturnType<typeof Gesture.Pan>, sign: 1 | -1) =>
      pan
        .failOffsetY([-16, 16])
        .onStart(() => {
          "worklet";
          dragStart.value = progress.value;
          runOnJS(show)();
        })
        .onUpdate((event) => {
          "worklet";
          progress.value = Math.min(
            1,
            Math.max(0, dragStart.value - (sign * event.translationX) / drawerWidth.value),
          );
        })
        .onEnd((event) => {
          "worklet";
          const fling = Math.abs(event.velocityX) > FLING_VELOCITY;
          settleDrawer(progress, fling ? sign * event.velocityX < 0 : progress.value > 0.5, hide);
        });
    return {
      openRight: follow(
        Gesture.Pan().hitSlop({ right: 0, width: EDGE_WIDTH }).activeOffsetX(-12),
        1,
      ),
      closeRight: follow(Gesture.Pan().activeOffsetX(12), 1),
      openLeft: follow(Gesture.Pan().hitSlop({ left: 0, width: EDGE_WIDTH }).activeOffsetX(12), -1),
      closeLeft: follow(Gesture.Pan().activeOffsetX(-12), -1),
      disabledOpen: Gesture.Pan().enabled(false),
      dismiss: Gesture.Tap().onStart(() => settleDrawer(progress, false, hide)),
    };
  });

  return {
    width,
    edge,
    progress,
    drawerWidth,
    onLayout: (event: LayoutChangeEvent) => {
      drawerWidth.set(event.nativeEvent.layout.width);
    },
    shown,
    gestures: {
      open: !enabled
        ? gestures.disabledOpen
        : edge === "left"
          ? gestures.openLeft
          : gestures.openRight,
      close: edge === "left" ? gestures.closeLeft : gestures.closeRight,
      dismiss: gestures.dismiss,
    },
    open: () => {
      show();
      settleDrawer(progress, true, hide);
    },
    toggle: () => {
      if (shown) settleDrawer(progress, false, hide);
      else {
        show();
        settleDrawer(progress, true, hide);
      }
    },
    close: () => settleDrawer(progress, false, hide),
  };
}

type BotWorkDrawer = ReturnType<typeof useBotWorkDrawer>;

/** The drawer over the bot's conversation: live status, agents, questions, to-dos, tokens, and controls. */
export function BotWorkPanel(props: {
  readonly drawer: BotWorkDrawer;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly hideTabs?: boolean;
  readonly railInset?: number;
  readonly topInset?: number;
  readonly onCloseSheet: () => void;
}) {
  const { drawer } = props;
  const edge = drawer.edge;
  const railInset = props.railInset ?? 0;
  const gt = useGT();
  const { themeAppearance } = useAppearancePreferences();
  const { progress, drawerWidth } = drawer;
  const scrimStyle = useAnimatedStyle(() => ({ opacity: progress.value }));
  const drawerStyle = useAnimatedStyle(() => ({
    transform: [
      {
        translateX: (edge === "left" ? -1 : 1) * (1 - progress.value) * drawerWidth.value,
      },
    ],
  }));

  return (
    <GestureDetector gesture={drawer.gestures.close}>
      <View
        className="absolute inset-y-0 z-20 overflow-hidden"
        style={{
          left: edge === "left" ? railInset : 0,
          right: edge === "right" ? railInset : 0,
        }}
        pointerEvents={drawer.shown ? "box-none" : "none"}
        accessibilityViewIsModal={drawer.shown && railInset === 0}
      >
        <GestureDetector gesture={drawer.gestures.dismiss}>
          <Animated.View
            accessibilityRole="button"
            accessibilityLabel={gt`Close agents, questions, and to-dos`}
            accessibilityElementsHidden={!drawer.shown}
            importantForAccessibility={drawer.shown ? "yes" : "no-hide-descendants"}
            className="absolute inset-0"
            style={[{ backgroundColor: SCRIM_COLOR[themeAppearance] }, scrimStyle]}
          />
        </GestureDetector>
        <Animated.View
          className={cn(
            "absolute inset-y-0 overflow-hidden bg-sheet-solid",
            edge === "left" ? "left-0" : "right-0",
          )}
          style={[
            {
              width: drawer.width,
              ...(edge === "left"
                ? {
                    borderTopRightRadius: LIST_SECTION_RADIUS,
                    borderBottomRightRadius: LIST_SECTION_RADIUS,
                  }
                : {
                    borderTopLeftRadius: LIST_SECTION_RADIUS,
                    borderBottomLeftRadius: LIST_SECTION_RADIUS,
                  }),
            },
            drawerStyle,
          ]}
          onLayout={drawer.onLayout}
        >
          {drawer.shown ? (
            <BotWorkContent
              environmentId={props.environmentId}
              threadId={props.threadId}
              width={drawer.width}
              hideTabs={props.hideTabs}
              topInset={props.topInset}
              onCloseDrawer={drawer.close}
              onCloseSheet={props.onCloseSheet}
            />
          ) : null}
        </Animated.View>
      </View>
    </GestureDetector>
  );
}

type Agent =
  | {
      readonly kind: "thread";
      readonly key: string;
      readonly group: BotAgentGroup;
      readonly at: number;
      readonly settledAt: number | null;
      readonly settledAtIso: string | null;
      readonly shell: EnvironmentThreadShell;
    }
  | {
      readonly kind: "task";
      readonly key: string;
      readonly group: BotAgentGroup;
      readonly at: number;
      readonly settledAt: number | null;
      readonly settledAtIso: string | null;
      readonly remoteTitle: string | null;
      readonly row: ThreadSubagentOverviewRow;
    };

const parsedTimeOf = (value: string | null | undefined): number | null => {
  if (value == null) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
};
const timeOf = (value: string | null | undefined) => parsedTimeOf(value) ?? 0;
const isoOf = (value: DateTime.Utc | null) => (value === null ? null : DateTime.formatIso(value));
const modelName = (slug: string | null | undefined) =>
  slug ? formatModelSlugName(slug.slice(slug.lastIndexOf("/") + 1)) : null;

const EMPTY_REOPENED_REMOTE_TASKS: ReadonlySet<NodeId> = new Set();

const reopenedRemoteTasksAtomFamily = Atom.family((key: string) => {
  const ref = parseThreadKey(key);
  let previous: ReadonlySet<NodeId> = EMPTY_REOPENED_REMOTE_TASKS;
  return Atom.make((get) => {
    const tasks = get(environmentThreadDetails.subagentsSourceAtom(ref))?.subagents ?? [];
    const next = collectReopenedRemoteTaskIds(tasks, (child) =>
      get(environmentThreadShells.quietThreadShellAtom(child)),
    );
    if (previous.size === next.size) {
      let same = true;
      for (const id of next) {
        if (!previous.has(id)) {
          same = false;
          break;
        }
      }
      if (same) return previous;
    }
    previous = next;
    return next;
  }).pipe(Atom.withLabel(`mobile-bot-reopened-remote-tasks:${key}`));
});

/** What the bot started, newest first, in the groups the web sidebar uses. */
function useBotAgents(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  botShell: EnvironmentThreadShell | null,
) {
  const messages = useMessages();
  const botRef = scopeThreadRef(environmentId, threadId);
  const shells = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  useAtomMount(threadFamilies.mountAtom(environmentId, threadId, "sheet"));
  const familyRead = threadFamilyRead(
    useAtomValue(threadFamilies.familyAtom(environmentId, threadId)),
  );
  const projection = useAtomValue(environmentThreadDetails.subagentsSourceAtom(botRef));
  const subagentShells = useAtomValue(environmentThreadShells.descendantSubagentsAtom(botRef));
  const reopenedRemoteTasks = useAtomValue(reopenedRemoteTasksAtomFamily(threadKey(botRef)));
  const botGroupId = botShell?.group?.id ?? null;

  const agents: Agent[] = [];
  const shellsByScopedKey = new Map<string, EnvironmentThreadShell>();
  for (const shell of shells) {
    shellsByScopedKey.set(`${shell.environmentId}:${shell.id}`, shell);
    if (!isBotLaunchedThread(shell.source, botGroupId)) continue;
    const { group } = botThreadAgent(shell);
    const settledAtIso = group === "settled" ? shell.settledAt : null;
    agents.push({
      kind: "thread",
      key: `thread:${shell.environmentId}:${shell.id}`,
      group,
      at: timeOf(
        group === "running"
          ? (resolveThreadWorkingStartedAt(shell) ?? shell.updatedAt)
          : group === "settled"
            ? (shell.settledAt ?? shell.latestRun?.completedAt ?? shell.updatedAt)
            : (shell.latestRun?.completedAt ?? shell.updatedAt),
      ),
      settledAt: parsedTimeOf(settledAtIso),
      settledAtIso,
      shell,
    });
  }
  const { rows } = deriveThreadSubagentsOverview({
    currentThreadId: threadId,
    projection,
    shells: subagentShells,
    reopenedRemoteTaskIds: reopenedRemoteTasks,
    childShellsComplete: familyRead === "settled",
    resolve: messages,
  });
  for (const row of rows) {
    if (row.depth !== 0) continue;
    const remote = row.subagent?.remoteChild;
    const remoteShell =
      remote === undefined
        ? undefined
        : shellsByScopedKey.get(`${remote.environmentId}:${remote.threadId}`);
    const taskShell = row.childShell ?? remoteShell?.source ?? null;
    const asks = row.childShell !== null && subagentRequest(row.childShell) !== null;
    const taskAgent = botTaskAgent({
      active: row.active,
      asksUser: asks,
      settledOverride: taskShell?.settledOverride,
      settledAt: isoOf(taskShell?.settledAt ?? null),
    });
    agents.push({
      kind: "task",
      key: `task:${row.key}`,
      group: taskAgent.group,
      at: timeOf(
        taskAgent.group === "settled"
          ? (taskAgent.settledAt ?? isoOf(row.completedAt ?? row.updatedAt))
          : row.active
            ? (isoOf(row.startedAt) ??
              (remoteShell ? resolveThreadWorkingStartedAt(remoteShell) : null) ??
              isoOf(row.updatedAt))
            : isoOf(row.completedAt ?? row.updatedAt),
      ),
      settledAt: parsedTimeOf(taskAgent.settledAt),
      settledAtIso: taskAgent.settledAt,
      remoteTitle: remoteShell?.title ?? null,
      row,
    });
  }
  agents.sort((left, right) => right.at - left.at);
  return { agents, botGroupId };
}

/** The bot is the only writer of its folder's files, so they are read again when one of its runs ends. */
function useBotFolderFile(
  environmentId: EnvironmentId,
  botShell: EnvironmentThreadShell | null,
  relativePath: string,
) {
  const botFolder = useEnvironmentServerConfig(environmentId)?.bot?.workspaceRoot ?? null;
  // A run that starts has no end yet, and keeps the last one.
  const runEndedAt = botShell?.latestRun?.completedAt ?? null;
  const [revision, setRevision] = useState(runEndedAt);
  if (runEndedAt !== null && runEndedAt !== revision) setRevision(runEndedAt);
  return useEnvironmentQuery(
    botFolder === null
      ? null
      : revisionedQuery(
          projectEnvironment.readFile({
            environmentId,
            input: { cwd: botFolder, relativePath, allowMissing: true },
          }),
          revision,
        ),
  );
}

/** The bot's questions, and how many still wait on the owner here. */
export function useBotQuestions(
  environmentId: EnvironmentId,
  botShell: EnvironmentThreadShell | null,
) {
  const file = useBotFolderFile(environmentId, botShell, BOT_QUESTIONS_FILE);
  const drafts = useAtomValue(botQuestionDraftsAtom(environmentId));
  const groups = file.data === null ? null : botQuestionGroupsOf(file.data);
  return { file, groups, drafts, waiting: botQuestionsWaiting(groups, drafts) };
}

export function BotWorkContent(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly width: number;
  readonly hideTabs?: boolean;
  readonly topInset?: number;
  readonly surfaceClassName?: "bg-sheet-solid" | "bg-drawer";
  readonly onCloseDrawer?: () => void;
  readonly onCloseSheet: () => void;
}) {
  const { width } = props;
  const surfaceClassName = props.surfaceClassName ?? "bg-sheet-solid";
  const gt = useGT();
  const botRef = scopeThreadRef(props.environmentId, props.threadId);
  const botShell = useQuietThreadShell(botRef);
  const { agents, botGroupId } = useBotAgents(props.environmentId, props.threadId, botShell);
  const todoFile = useBotFolderFile(props.environmentId, botShell, BOT_TODO_FILE);
  const questions = useBotQuestions(props.environmentId, botShell);
  const { environments } = useEnvironments();
  const reach = useLinkedThreadReach(
    props.environmentId,
    agents.flatMap((agent) =>
      agent.kind === "task" && agent.row.subagent !== null ? [agent.row.subagent] : [],
    ),
  );
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const servesTokens =
    useEnvironmentServerConfig(props.environmentId)?.environment.capabilities.botTokenUsage ===
    true;
  const tabs: ReadonlyArray<BotWorkTab> = servesTokens ? [...TAB_ORDER, "tokens"] : TAB_ORDER;
  const savedTab = AsyncResult.isSuccess(preferences)
    ? preferences.value.botWorkLastTab
    : undefined;
  const tab: BotWorkTab = savedTab !== undefined && tabs.includes(savedTab) ? savedTab : "coding";
  const pageIndex = tabs.indexOf(tab);
  const page = useDerivedValue(() => withTiming(pageIndex, PAGE_TIMING));
  const pagerStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: -page.value * width }],
  }));
  const [finishedShown, setFinishedShown] = useState(CLOSED_LIST_LIMIT);
  const [settledExpanded, setSettledExpanded] = useState(true);
  const [settledShowAll, setSettledShowAll] = useState(false);
  const [closedShown, setClosedShown] = useState(0);
  const [expandedClosedTodoIds, setExpandedClosedTodoIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const toggleExpandedClosedTodos = (id: string) => {
    setExpandedClosedTodoIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const nowMs = useNowMinuteMs(tab === "coding");
  const machineOf = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)?.label ?? null;
  const file = todoFile.data;
  const rawTodos = file === null || file.exists === false ? null : parseBotTodoTree(file.contents);
  const pendingDeletedIds = useAtomValue(botTodoPendingDeletesAtom(props.environmentId));
  const todos = rawTodos === null ? null : applyPendingBotTodoDeletes(rawTodos, pendingDeletedIds);
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const canDeleteTodos = canOperate && botShell !== null;
  const collapsedKeys = AsyncResult.isSuccess(preferences)
    ? (preferences.value.botCollapsedTodos ?? [])
    : [];
  const collapsedPrefix = `${props.environmentId}:`;
  const collapsedTodos = new Set(
    collapsedKeys.flatMap((key) =>
      key.startsWith(collapsedPrefix) ? [key.slice(collapsedPrefix.length)] : [],
    ),
  );
  const toggleTodo = (id: string) => {
    if (todos === null) return;
    void savePreferences({
      botCollapsedTodos: [
        ...collapsedKeys.filter((key) => !key.startsWith(collapsedPrefix)),
        ...toggleCollapsedBotTodo(collapsedTodos, id, todos).map(
          (todoId) => collapsedPrefix + todoId,
        ),
      ],
    });
  };

  // Every section's rows of a tab are children of that tab's one list, so a row that changes
  // section keeps its element and slides to its new place. Rows are opaque because on Android a
  // re-inserted row can start its slide a JS task after its siblings, so rows pass over rows.
  const todoRows: ReactElement[] = [];
  const agentRows: ReactElement[] = [];
  const add = (rows: ReactElement[], key: string, child: ReactNode) =>
    rows.push(
      <Animated.View key={key} layout={ROW_LAYOUT} className={surfaceClassName}>
        {child}
      </Animated.View>,
    );
  const addAgent = (agent: Agent) =>
    add(
      agentRows,
      agent.key,
      agent.kind === "thread" ? (
        <ThreadAgentRow shell={agent.shell} machine={machineOf(agent.shell.environmentId)} />
      ) : (
        <TaskAgentRow
          row={agent.row}
          group={agent.group}
          machine={machineOf(props.environmentId)}
          environmentId={props.environmentId}
          threadId={props.threadId}
          reach={reach}
        />
      ),
    );
  const addSettledAgent = (agent: Agent) =>
    add(
      agentRows,
      agent.key,
      agent.kind === "thread" ? (
        <SettledThreadAgentRow shell={agent.shell} settledAt={agent.settledAtIso} />
      ) : (
        <SettledTaskAgentRow
          row={agent.row}
          remoteTitle={agent.remoteTitle}
          settledAt={agent.settledAtIso}
          environmentId={props.environmentId}
          threadId={props.threadId}
          reach={reach}
        />
      ),
    );
  const addTodoTrees = (trees: ReadonlyArray<BotTodo>) => {
    for (const row of visibleBotTodoRows(trees, collapsedTodos, expandedClosedTodoIds)) {
      if (row.kind === "closed-group") {
        add(
          todoRows,
          `todo-closed:${row.parent.id}`,
          <ClosedTodoGroupRow
            depth={row.depth}
            count={row.count}
            expanded={row.expanded}
            under={row.depth > TODO_INDENT_LEVELS ? row.parent.title : null}
            onToggle={() => toggleExpandedClosedTodos(row.parent.id)}
          />,
        );
        continue;
      }
      const { todo, depth, parent } = row;
      add(
        todoRows,
        `todo:${todo.id}`,
        <TodoRow
          todo={todo}
          depth={depth}
          under={depth > TODO_INDENT_LEVELS ? (parent?.title ?? null) : null}
          collapsed={todo.children.length === 0 ? null : collapsedTodos.has(todo.id)}
          onToggle={() => toggleTodo(todo.id)}
          canDelete={canDeleteTodos}
          onDelete={
            canDeleteBotTodo(todo)
              ? () => requestMobileBotTodoDelete({ botRef, todo, rawTodos })
              : undefined
          }
        />,
      );
    }
  };
  const addSection = <A,>(
    rows: ReactElement[],
    key: string,
    title: string,
    list: ReadonlyArray<A>,
    render: (item: A) => void,
  ) => {
    if (list.length === 0) return;
    add(rows, key, <SectionHeader title={title} count={list.length} />);
    list.forEach(render);
  };
  // Finished work only grows, so it opens a page at a time.
  const addCappedSection = <A,>(
    rows: ReactElement[],
    key: string,
    title: string,
    list: ReadonlyArray<A>,
    shown: number,
    setShown: (shown: number) => void,
    render: (item: A) => void,
    count?: number,
  ) => {
    if (list.length === 0) return;
    add(
      rows,
      key,
      <CollapsibleHeader
        title={title}
        count={count ?? list.length}
        expanded={shown > 0}
        onToggle={() => setShown(shown > 0 ? 0 : CLOSED_LIST_LIMIT)}
      />,
    );
    list.slice(0, shown).forEach(render);
    const hidden = list.length - shown;
    if (shown > 0 && hidden > 0) {
      add(
        rows,
        `${key}:more`,
        <ShowMore
          count={Math.min(hidden, CLOSED_LIST_LIMIT)}
          onPress={() => setShown(shown + CLOSED_LIST_LIMIT)}
        />,
      );
    }
  };
  const agentsIn = (group: BotAgentGroup) => agents.filter((agent) => agent.group === group);
  const needsYou = agentsIn("needsYou");

  if (todos !== null && todos.open.length > 0) {
    add(
      todoRows,
      "todos-open",
      <SectionHeader
        title={gt({ context: "section title, the to-dos not done or cancelled yet" })`Open to-dos`}
        count={openBotTodoCount(countBotTodos(todos.open))}
      />,
    );
    addTodoTrees(todos.open);
  }
  addCappedSection(
    todoRows,
    "closed",
    gt`Closed to-dos`,
    todos?.closed ?? [],
    closedShown,
    setClosedShown,
    (tree) => addTodoTrees([tree]),
    totalBotTodoCount(countBotTodos(todos?.closed ?? [])),
  );
  if (file === null) {
    if (todoFile.error !== null) {
      add(todoRows, "note:todos", <Note>{gt`Could not read the to-do list.`}</Note>);
    } else if (todoFile.isPending) {
      add(
        todoRows,
        "note:todos",
        <View className="items-start py-3">
          <AppActivityIndicator />
        </View>,
      );
    }
  } else if (todos === null) {
    add(
      todoRows,
      "note:todos",
      <Note>
        {file.exists === false
          ? gt`The bot folder has no to-do list.`
          : gt`The to-do list has a format this version cannot read.`}
      </Note>,
    );
  } else if (todos.open.length + todos.closed.length === 0) {
    add(todoRows, "note:todos", <Note>{gt`The to-do list is empty.`}</Note>);
  }

  addSection(agentRows, "needs-you", gt`Waiting on you`, needsYou, addAgent);
  addSection(
    agentRows,
    "running",
    gt({ context: "agents that are working now" })`Running`,
    agentsIn("running"),
    addAgent,
  );
  addSection(agentRows, "merge-waiting", gt`Waiting for merge`, agentsIn("mergeWaiting"), addAgent);
  addCappedSection(
    agentRows,
    "finished",
    gt`Finished agents`,
    agentsIn("finished"),
    finishedShown,
    setFinishedShown,
    addAgent,
  );
  const settled = partitionBotSettledAgents(agentsIn("settled"), { nowMs });
  if (settled.all.length > 0) {
    add(
      agentRows,
      "settled",
      <CollapsibleHeader
        title={gt({ context: "thread list section" })`Settled`}
        count={settled.all.length}
        expanded={settledExpanded}
        onToggle={() => setSettledExpanded(!settledExpanded)}
      />,
    );
    if (settledExpanded) {
      (settledShowAll ? settled.all : settled.visible).forEach(addSettledAgent);
      if (!settledShowAll && settled.hidden.length > 0) {
        add(
          agentRows,
          "settled:more",
          <ShowMore count={settled.hidden.length} onPress={() => setSettledShowAll(true)} />,
        );
      }
    }
  }
  if (botShell !== null && botGroupId === null) {
    add(
      agentRows,
      "note:agents",
      <Note>
        {gt`Threads the bot starts are listed here once it has a thread group. Turn on Thread groups to get one.`}
      </Note>,
    );
  } else if (botShell !== null && agents.length === 0) {
    add(agentRows, "note:agents", <Note>{gt`The bot has started no agents yet.`}</Note>);
  }

  return (
    <View className="flex-1" style={props.topInset ? { paddingTop: props.topInset } : undefined}>
      <BotControlsHeader
        environmentId={props.environmentId}
        threadId={props.threadId}
        botRef={botRef}
        botShell={botShell}
        onCloseDrawer={props.onCloseDrawer}
        onCloseSheet={props.onCloseSheet}
      />
      {props.hideTabs ? null : (
        <View className="min-h-12 justify-center px-4">
          <SegmentedControl
            role="tab"
            selected={tab}
            onSelect={(next) => void savePreferences({ botWorkLastTab: next })}
            options={[
              {
                value: "coding",
                label:
                  needsYou.length > 0
                    ? gt({
                        context:
                          "tab, the threads and tasks the bot started, with how many wait on the user",
                      })`Coding · ${{ count: needsYou.length }}`
                    : gt({ context: "tab, the threads and tasks the bot started" })`Coding`,
              },
              {
                value: "questions",
                label:
                  questions.waiting > 0
                    ? gt({
                        context:
                          "tab, the bot's questions for the user, with how many wait on the user",
                      })`Questions · ${{ count: questions.waiting }}`
                    : gt({ context: "tab, the bot's questions for the user" })`Questions`,
              },
              { value: "todos", label: gt({ context: "tab, the bot's to-do list" })`To-dos` },
              ...(servesTokens
                ? [
                    {
                      value: "tokens" as const,
                      label: gt({ context: "tab, the bot's token usage" })`Tokens`,
                    },
                  ]
                : []),
            ]}
          />
        </View>
      )}
      <BotLiveStatusSection
        environmentId={props.environmentId}
        threadId={props.threadId}
        botRef={botRef}
        botShell={botShell}
        spacedTop={props.hideTabs === true}
      />
      <View className="flex-1 overflow-hidden">
        <Animated.View
          className="flex-1 flex-row"
          style={[{ width: width * tabs.length }, pagerStyle]}
        >
          <BotWorkPage shown={tab === "coding"} width={width}>
            {agentRows}
          </BotWorkPage>
          <BotQuestionsPage
            shown={tab === "questions"}
            width={width}
            surfaceClassName={surfaceClassName}
            environmentId={props.environmentId}
            threadId={props.threadId}
            onCloseDrawer={props.onCloseDrawer}
            botShell={botShell}
            questions={questions}
          />
          <BotWorkPage shown={tab === "todos"} width={width}>
            {todoRows}
          </BotWorkPage>
          {servesTokens ? (
            <BotWorkPage shown={tab === "tokens"} width={width}>
              <BotTokenUsagePage
                environmentId={props.environmentId}
                threadId={props.threadId}
                shown={tab === "tokens"}
                launchedThreads={agents.some((agent) => agent.kind === "thread")}
              />
            </BotWorkPage>
          ) : null}
        </Animated.View>
      </View>
    </View>
  );
}

/** One tab's list. All tabs stay mounted, so each keeps its scroll and its open sections. */
function BotWorkPage(props: {
  readonly shown: boolean;
  readonly width: number;
  readonly footer?: ReactNode;
  readonly children: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  const horizontalPadding = props.width <= 360 ? 16 : 20;
  return (
    <View
      style={{ width: props.width }}
      accessibilityElementsHidden={!props.shown}
      importantForAccessibility={props.shown ? "auto" : "no-hide-descendants"}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingHorizontal: horizontalPadding,
          paddingBottom: props.footer ? 16 : Math.max(insets.bottom, 16) + 8,
        }}
      >
        {props.children}
      </ScrollView>
      {props.footer ? (
        <View
          className="gap-2 border-t border-border-subtle pt-3"
          style={{
            paddingHorizontal: horizontalPadding,
            paddingBottom: Math.max(insets.bottom, 16),
          }}
        >
          {props.footer}
        </View>
      ) : null}
    </View>
  );
}

function Note(props: { readonly children: string }) {
  return (
    <Text textRole="footnote" className="py-3 text-foreground-muted">
      {props.children}
    </Text>
  );
}

const SECTION_HEADER_CLASS = "min-h-14 flex-row items-end gap-2 pb-2 pt-4";

function SectionLabel(props: { readonly title: string; readonly count: number }) {
  return (
    <>
      <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
        {props.title}
      </Text>
      <Text textRole="footnote" className="tabular-nums text-foreground-muted">
        {props.count}
      </Text>
    </>
  );
}

function SectionHeader(props: { readonly title: string; readonly count: number }) {
  return (
    <View accessibilityRole="header" className={SECTION_HEADER_CLASS}>
      <SectionLabel {...props} />
    </View>
  );
}

function CollapsibleHeader(props: {
  readonly title: string;
  readonly count: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const chevronStyle = useAnimatedStyle(() => ({
    transform: [
      { rotate: withTiming(props.expanded ? "90deg" : "0deg", { duration: MOBILE_MOTION.enter }) },
    ],
  }));
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: props.expanded }}
      onPress={props.onToggle}
      className={cn(SECTION_HEADER_CLASS, "active:opacity-70")}
    >
      <SectionLabel title={props.title} count={props.count} />
      <View className="flex-1" />
      <Animated.View className="pb-0.5" style={chevronStyle}>
        <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-muted" />
      </Animated.View>
    </Pressable>
  );
}

function ShowMore(props: { readonly count: number; readonly onPress: () => void }) {
  const gt = useGT();
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      className="min-h-14 justify-center active:opacity-70"
    >
      <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
        {gt`Show ${{ count: props.count }} more`}
      </Text>
    </Pressable>
  );
}

const TODO_ICON = {
  open: ["circle", "accent-icon-subtle"],
  doing: ["circle.inset.filled", "accent-adaptive-sky-600-400"],
  waiting: ["clock", "accent-adaptive-amber-700-300"],
  done: ["checkmark.circle.fill", "accent-adaptive-emerald-600-400"],
  cancelled: ["slash.circle", "accent-icon-subtle"],
} as const;

function ClosedTodoGroupRow(props: {
  readonly depth: number;
  readonly count: number;
  readonly expanded: boolean;
  readonly under: string | null;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const [icon, tint] = TODO_ICON.done;
  const levels = Math.min(props.depth, TODO_INDENT_LEVELS);
  const chevronStyle = useAnimatedStyle(() => ({
    transform: [
      {
        rotate: withTiming(props.expanded ? "90deg" : "0deg", {
          duration: MOBILE_MOTION.enter,
        }),
      },
    ],
  }));
  return (
    <View className="min-h-9 flex-row py-1.5" style={{ paddingLeft: levels * TODO_INDENT }}>
      {Array.from({ length: levels }, (_, level) => (
        <View
          key={level}
          className="absolute inset-y-0 w-5 items-center"
          style={{ left: level * TODO_INDENT }}
        >
          <View className="h-full w-px bg-border-subtle" />
        </View>
      ))}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: props.expanded }}
        hitSlop={{ top: 4, bottom: 4 }}
        onPress={props.onToggle}
        className="-my-1.5 flex-1 flex-row items-center py-1.5 active:opacity-60"
      >
        <View className="h-5 flex-row items-center gap-2 pr-2.5">
          <View className="w-5 items-center">
            <Animated.View style={chevronStyle}>
              <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-muted" />
            </Animated.View>
          </View>
          <View className="w-4 items-center">
            <SymbolView name={icon} size={14} tintColorClassName={tint} />
          </View>
        </View>
        <Text
          numberOfLines={1}
          className="min-w-0 flex-1 font-t3-medium text-xs tabular-nums text-foreground-muted"
        >
          {gt({
            context: "toggle label for folded completed sub-to-dos",
          })`${{ count: props.count }} completed`}
        </Text>
        {props.under === null ? null : (
          <View className="ml-2 max-w-28 shrink flex-row items-center gap-1">
            <SymbolView
              name="arrow.turn.down.right"
              size={11}
              tintColorClassName="accent-icon-subtle"
            />
            <Text textRole="label" numberOfLines={1} className="shrink text-foreground-muted">
              {props.under}
            </Text>
          </View>
        )}
      </Pressable>
    </View>
  );
}

/** One row of the to-do tree. `collapsed` is null for a to-do with nothing under it. */
function TodoRow(props: {
  readonly todo: BotTodo;
  readonly depth: number;
  /** The parent's title, for a to-do deeper than the indent goes, which sits level with it. */
  readonly under: string | null;
  readonly collapsed: boolean | null;
  readonly onToggle: () => void;
  readonly canDelete: boolean;
  readonly onDelete?: (() => void) | undefined;
}) {
  const { todo, under, collapsed, canDelete, onDelete } = props;
  const gt = useGT();
  const [textOpen, setTextOpen] = useState(false);
  const [icon, tint] = TODO_ICON[todo.status];
  const closed = isBotTodoClosed(todo.status);
  const levels = Math.min(props.depth, TODO_INDENT_LEVELS);
  const summary = collapsed === true ? countBotTodos(todo.children) : null;
  const summaryLabel =
    summary === null
      ? null
      : gt`Open below: ${{ open: openBotTodoCount(summary) }} of ${{ total: totalBotTodoCount(summary) }}`;
  const due =
    todo.dueAt === null
      ? null
      : new Date(todo.dueAt).toLocaleString(undefined, {
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        });
  const showContent = todo.content !== null && (!closed || textOpen);
  const showDue = due !== null && (!closed || textOpen);
  const showUnder = under !== null && (!closed || textOpen);
  const inlineSummary = closed && !textOpen && summary !== null;
  const showMetaRow = showUnder || showDue || (summary !== null && !inlineSummary);
  const chevronStyle = useAnimatedStyle(() => ({
    transform: [
      {
        rotate: withTiming(collapsed === false ? "90deg" : "0deg", {
          duration: MOBILE_MOTION.enter,
        }),
      },
    ],
  }));
  // A touch past a parent's bounds never reaches the child on Android, so the toggle takes the
  // whole row height and the status icon's width instead of reaching out of a small slot.
  const marker = (
    <View className="h-5 flex-row items-center gap-2">
      <View className="w-5 items-center">
        {collapsed === null ? null : (
          <Animated.View style={chevronStyle}>
            <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-muted" />
          </Animated.View>
        )}
      </View>
      <View className="w-4 items-center">
        <SymbolView name={icon} size={closed ? 14 : 16} tintColorClassName={tint} />
      </View>
    </View>
  );
  const content = (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: textOpen }}
      accessibilityLabel={[
        todo.title,
        showContent ? todo.content : null,
        showDue ? due : null,
        summaryLabel,
      ]
        .filter((part) => part !== null)
        .join(", ")}
      hitSlop={closed ? { top: 4, bottom: 4 } : undefined}
      onPress={() => setTextOpen(!textOpen)}
      className={cn(
        "active:opacity-70",
        closed ? "-my-1.5 justify-center gap-0.5 py-1.5" : "-my-2.5 gap-1 py-2.5",
      )}
    >
      <View className="flex-row items-center gap-2">
        <Text
          numberOfLines={textOpen ? undefined : 1}
          className={cn(
            "min-w-0 flex-1",
            closed
              ? textOpen
                ? "text-xs text-foreground"
                : "text-xs text-foreground-muted"
              : "font-t3-medium text-sm text-foreground",
            todo.status === "cancelled" && "line-through",
          )}
        >
          {todo.title}
        </Text>
        {inlineSummary ? <TodoSummary counts={summary} /> : null}
      </View>
      {showContent ? (
        <Text numberOfLines={textOpen ? undefined : 2} className="text-xs text-foreground-muted">
          {todo.content}
        </Text>
      ) : null}
      {showMetaRow ? (
        <View className="flex-row flex-wrap items-center gap-x-3 gap-y-1">
          {showUnder ? (
            <View className="min-w-0 max-w-full flex-row items-center gap-1">
              <SymbolView
                name="arrow.turn.down.right"
                size={12}
                tintColorClassName="accent-icon-subtle"
              />
              <Text textRole="label" numberOfLines={1} className="shrink text-foreground-muted">
                {under}
              </Text>
            </View>
          ) : null}
          {showDue ? (
            <Text textRole="label" className="text-foreground-muted">
              {due}
            </Text>
          ) : null}
          {summary !== null && !inlineSummary ? <TodoSummary counts={summary} /> : null}
        </View>
      ) : null}
    </Pressable>
  );
  return (
    <View
      className={cn("flex-row", closed ? "min-h-9 py-1.5" : "min-h-14 py-2.5")}
      style={{ paddingLeft: levels * TODO_INDENT }}
    >
      {Array.from({ length: levels }, (_, level) => (
        <View
          key={level}
          className="absolute inset-y-0 w-5 items-center"
          style={{ left: level * TODO_INDENT }}
        >
          <View className="h-full w-px bg-border-subtle" />
        </View>
      ))}
      {collapsed === null ? (
        <View className="pr-2.5">{marker}</View>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: !collapsed }}
          accessibilityLabel={
            collapsed ? gt`Expand ${{ name: todo.title }}` : gt`Collapse ${{ name: todo.title }}`
          }
          hitSlop={closed ? { top: 4, bottom: 4 } : undefined}
          onPress={props.onToggle}
          className={cn("pr-2.5 active:opacity-60", closed ? "-my-1.5 py-1.5" : "-my-2.5 py-2.5")}
        >
          {marker}
        </Pressable>
      )}
      <View className="min-w-0 flex-1">
        {onDelete === undefined ? (
          content
        ) : (
          <Menu
            shouldOpenOnLongPress
            actions={[
              {
                id: "delete",
                title: gt({ context: "verb, delete the to-do" })`Delete`,
                image: "trash",
                attributes: { destructive: true, disabled: !canDelete },
              },
            ]}
            onPressAction={({ nativeEvent }) => {
              if (nativeEvent.event === "delete" && canDelete) onDelete();
            }}
          >
            {content}
          </Menu>
        )}
      </View>
    </View>
  );
}

/** How many to-dos of each status a collapsed to-do holds, in the icons its rows use. */
function TodoSummary({ counts }: { readonly counts: BotTodoCounts }) {
  return (
    <View className="flex-row items-center gap-2.5">
      {BOT_TODO_SUMMARY_ORDER.filter((status) => counts[status] > 0).map((status) => {
        const [icon, tint] = TODO_ICON[status];
        return (
          <View key={status} className="flex-row items-center gap-1">
            <SymbolView name={icon} size={12} tintColorClassName={tint} />
            <Text textRole="label" className="tabular-nums text-foreground-muted">
              {counts[status]}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

const AGENT_DOT_CLASS = {
  needsYou: "bg-adaptive-amber-700-400",
  running: "bg-adaptive-sky-600-400",
  mergeWaiting: "bg-adaptive-violet-600-400",
  finished: "bg-foreground-muted",
  done: "bg-adaptive-emerald-600-400",
  failed: "bg-adaptive-rose-600-400",
} as const satisfies Record<Exclude<BotAgentGroup, "settled"> | "done" | "failed", string>;

function SettledAgentRow(props: {
  readonly title: string;
  readonly settledAt: string | null;
  readonly hint: string;
  readonly onOpen: (() => void) | null;
}) {
  return (
    <Pressable
      accessibilityRole={props.onOpen === null ? undefined : "link"}
      accessibilityHint={props.hint}
      disabled={props.onOpen === null}
      onPress={props.onOpen ?? undefined}
      className="min-h-11 flex-row items-center gap-2 py-2 active:opacity-70"
    >
      <Text numberOfLines={1} className="min-w-0 flex-1 text-sm text-foreground-muted">
        {props.title}
      </Text>
      {props.settledAt === null ? null : (
        <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">
          <RelativeTime timestamp={props.settledAt} />
        </Text>
      )}
    </Pressable>
  );
}

function SettledThreadAgentRow(props: {
  readonly shell: EnvironmentThreadShell;
  readonly settledAt: string | null;
}) {
  const { shell } = props;
  const gt = useGT();
  const navigation = useNavigation();
  return (
    <SettledAgentRow
      title={shell.title}
      settledAt={props.settledAt}
      hint={gt`Opens this agent's thread`}
      onOpen={() =>
        navigation.dispatch(
          StackActions.push("Thread", {
            environmentId: String(shell.environmentId),
            threadId: String(shell.id),
          }),
        )
      }
    />
  );
}

function SettledTaskAgentRow(props: {
  readonly row: ThreadSubagentOverviewRow;
  readonly remoteTitle: string | null;
  readonly settledAt: string | null;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly reach: ReturnType<typeof useLinkedThreadReach>;
}) {
  const { row } = props;
  const { subagent, childShell } = row;
  const gt = useGT();
  const navigation = useNavigation();
  const openLinkedRead = useOpenLinkedThreadRead();
  const title =
    childShell?.title.trim() ||
    props.remoteTitle?.trim() ||
    subagent?.title?.trim() ||
    gt`Subagent`;
  const target: SubagentThreadTarget | null =
    subagent !== null
      ? subagentThreadTarget(
          subagent,
          props.environmentId,
          props.reach.ownConnection,
          props.reach.isLinked,
        )
      : row.childThreadId !== null
        ? { environmentId: props.environmentId, threadId: row.childThreadId }
        : null;
  return (
    <SettledAgentRow
      title={title}
      settledAt={props.settledAt}
      hint={
        target === null
          ? gt`Provider-managed agent`
          : target.linked === undefined
            ? gt`Opens this agent's thread`
            : gt`Opens a read-only view of this agent's thread on ${{ label: target.linked.label }}`
      }
      onOpen={
        target === null
          ? null
          : () => {
              if (target.linked !== undefined) {
                openLinkedRead(target, target.linked, title, {
                  source: { environmentId: props.environmentId, threadId: props.threadId },
                });
                return;
              }
              navigation.dispatch(
                StackActions.push("Thread", {
                  environmentId: String(target.environmentId),
                  threadId: String(target.threadId),
                }),
              );
            }
      }
    />
  );
}

/** One agent, a launched thread or a delegated task alike, as the web sidebar draws both. */
function AgentRow(props: {
  readonly dot: keyof typeof AGENT_DOT_CLASS;
  readonly title: string;
  readonly meta: ReadonlyArray<string | null>;
  readonly time: ReactNode;
  readonly badge?: string;
  readonly failure?: { readonly reason: string; readonly className: string } | null;
  readonly hint: string;
  readonly onOpen: (() => void) | null;
}) {
  return (
    <Pressable
      accessibilityRole={props.onOpen === null ? undefined : "link"}
      accessibilityHint={props.hint}
      disabled={props.onOpen === null}
      onPress={props.onOpen ?? undefined}
      className="flex-row gap-3 py-2.5 active:opacity-70"
    >
      <View className="h-5 justify-center">
        <View className={cn("size-2 rounded-full", AGENT_DOT_CLASS[props.dot])} />
      </View>
      <View className="min-w-0 flex-1 gap-1">
        <View className="min-h-5 flex-row items-center gap-2">
          <Text numberOfLines={1} className="min-w-0 flex-1 font-t3-medium text-sm text-foreground">
            {props.title}
          </Text>
          {props.badge === undefined ? null : (
            <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">
              {props.badge}
            </Text>
          )}
          {props.onOpen === null ? null : (
            <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-subtle" />
          )}
        </View>
        <View className="flex-row items-center gap-2">
          <Text numberOfLines={1} className="min-w-0 flex-1 text-xs text-foreground-muted">
            {props.meta.filter((part) => part !== null).join(" · ")}
          </Text>
          {props.time}
        </View>
        {props.failure ? (
          <Text numberOfLines={1} className={cn("text-xs", props.failure.className)}>
            {props.failure.reason}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

function ElapsedLabel(props: { readonly children: string }) {
  return (
    <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">{props.children}</Text>
  );
}

/** A thread the bot started with `t3_thread_launch`, here or on a linked machine. */
function ThreadAgentRow(props: {
  readonly shell: EnvironmentThreadShell;
  readonly machine: string | null;
}) {
  const { shell } = props;
  const gt = useGT();
  const navigation = useNavigation();
  const project = useProject(scopeProjectRef(shell.environmentId, shell.projectId));
  const pullRequest = resolveThreadCurrentPullRequestLink(shell.pullRequests);
  const agent = botThreadAgent(shell);
  return (
    <AgentRow
      dot={
        agent.status === "failed"
          ? "failed"
          : agent.group === "finished" && hasUnseenCompletion(shell)
            ? "done"
            : agent.group === "settled"
              ? "finished"
              : agent.group
      }
      title={shell.title}
      meta={[project?.title ?? null, props.machine, modelName(shell.modelSelection.model)]}
      time={
        agent.group === "running" ? (
          <WorkingFor startedAt={resolveThreadWorkingStartedAt(shell)} />
        ) : null
      }
      failure={
        agent.failure === null
          ? null
          : {
              reason: agent.failure,
              className:
                agent.status === "limited" ? "text-warning-foreground" : "text-danger-foreground",
            }
      }
      {...(pullRequest === null ? {} : { badge: `#${pullRequest.number}` })}
      hint={gt`Opens this agent's thread`}
      onOpen={() =>
        navigation.dispatch(
          StackActions.push("Thread", {
            environmentId: String(shell.environmentId),
            threadId: String(shell.id),
          }),
        )
      }
    />
  );
}

function WorkingFor(props: { readonly startedAt: string | null }) {
  const messages = useMessages();
  const startedAtMs = props.startedAt === null ? null : Date.parse(props.startedAt);
  const nowMs = useVisibleElapsedClock(startedAtMs);
  if (startedAtMs === null) return null;
  return (
    <ElapsedLabel>{formatLiveDuration(Math.max(0, nowMs - startedAtMs), messages)}</ElapsedLabel>
  );
}

/** A task the bot delegated, or a subagent its provider runs. */
function TaskAgentRow(props: {
  readonly row: ThreadSubagentOverviewRow;
  readonly group: BotAgentGroup;
  readonly machine: string | null;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly reach: ReturnType<typeof useLinkedThreadReach>;
}) {
  const { row } = props;
  const { subagent, childShell } = row;
  const gt = useGT();
  const navigation = useNavigation();
  const openLinkedRead = useOpenLinkedThreadRead();
  const elapsed = useSubagentElapsed(row, row.active);
  const title = childShell?.title.trim() || subagent?.title?.trim() || gt`Subagent`;
  const target: SubagentThreadTarget | null =
    subagent !== null
      ? subagentThreadTarget(
          subagent,
          props.environmentId,
          props.reach.ownConnection,
          props.reach.isLinked,
        )
      : row.childThreadId !== null
        ? { environmentId: props.environmentId, threadId: row.childThreadId }
        : null;
  return (
    <AgentRow
      dot={
        props.group === "finished" && row.status === "failed"
          ? "failed"
          : props.group === "settled"
            ? "finished"
            : props.group
      }
      title={title}
      meta={[
        subagent?.remoteChild?.label ?? props.machine,
        modelName(subagent?.executedModel ?? subagent?.model ?? childShell?.modelSelection.model),
      ]}
      time={row.active && elapsed !== null ? <ElapsedLabel>{elapsed}</ElapsedLabel> : null}
      hint={
        target === null
          ? gt`Provider-managed agent`
          : target.linked === undefined
            ? gt`Opens this agent's thread`
            : gt`Opens a read-only view of this agent's thread on ${{ label: target.linked.label }}`
      }
      onOpen={
        target === null
          ? null
          : () => {
              if (target.linked !== undefined) {
                openLinkedRead(target, target.linked, title, {
                  source: { environmentId: props.environmentId, threadId: props.threadId },
                });
                return;
              }
              navigation.dispatch(
                StackActions.push("Thread", {
                  environmentId: String(target.environmentId),
                  threadId: String(target.threadId),
                }),
              );
            }
      }
    />
  );
}

/**
 * The bot's open questions with its recommended answers already picked, sent together in one
 * message the bot's hook records, and the questions it has closed.
 */
function BotQuestionsPage(props: {
  readonly shown: boolean;
  readonly width: number;
  readonly surfaceClassName: "bg-sheet-solid" | "bg-drawer";
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onCloseDrawer?: () => void;
  readonly botShell: EnvironmentThreadShell | null;
  readonly questions: ReturnType<typeof useBotQuestions>;
}) {
  const { environmentId, botShell } = props;
  const { file, groups, drafts, waiting } = props.questions;
  const gt = useGT();
  const messages = useMessages();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const setDrafts = useAtomSet(botQuestionDraftsAtom(environmentId));
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [closedShown, setClosedShown] = useState(0);
  // The drawer stays open while the message is looked up, so a miss shows under its question.
  const [locating, setLocating] = useState<string | null>(null);
  const [missing, setMissing] = useState<string | null>(null);
  const showMessage = async (question: BotQuestion) => {
    const key = botQuestionKey(question);
    const thread = scopeThreadRef(environmentId, props.threadId);
    setLocating(key);
    setMissing(null);
    const item = await findBotQuestionMessage({
      registry: appAtomRegistry,
      details: environmentThreadDetails,
      loadEarlier: threadEnvironment.loadEarlierHistory,
      thread,
      question,
    });
    setLocating((current) => (current === key ? null : current));
    if (item === null) {
      setMissing(key);
      return;
    }
    requestThreadMessageJump(scopedThreadKey(thread), MessageId.make(botMessageSourceId(item)));
    props.onCloseDrawer?.();
  };
  const showMessageOf = (question: BotQuestion) => {
    const key = botQuestionKey(question);
    return {
      locating: locating === key,
      missing: missing === key,
      onShowMessage: () => void showMessage(question),
    };
  };
  const pending = groups?.pending ?? [];
  const isSent = (question: BotQuestion) =>
    drafts.get(botQuestionKey(question))?.sent !== undefined;
  const open = pending.filter((question) => !isSent(question));
  const sent = pending.filter(isSent);
  const answers = open.flatMap((question) => {
    const answer = botQuestionAnswer(question, drafts.get(botQuestionKey(question)));
    return answer === null ? [] : [{ question, answer }];
  });
  const count = answers.length;

  // Drafts of the questions the bot has closed go with the next change.
  const editDrafts = (edit: (current: BotQuestionDrafts) => BotQuestionDrafts) => {
    const pendingKeys = new Set(pending.map(botQuestionKey));
    setDrafts((current) => edit(new Map([...current].filter(([key]) => pendingKeys.has(key)))));
  };
  const editDraft = (question: BotQuestion, change: BotQuestionDraft) =>
    editDrafts((current) => {
      const key = botQuestionKey(question);
      return new Map(current).set(key, { ...current.get(key), ...change });
    });
  const unlock = (keys: ReadonlyArray<string>) =>
    setDrafts((current) => withoutBotAnswersSent(current, keys));
  const send = async () => {
    if (botShell === null || count === 0) return;
    Keyboard.dismiss();
    const batch = answers;
    // Locked before the request, so the drawer opened again meanwhile cannot send the batch twice.
    editDrafts((current) => withBotAnswersSent(current, batch));
    setSending(true);
    setFailure(null);
    const result = await startTurn({
      environmentId,
      input: botAnswersTurnInput({
        shell: botShell,
        messageId: MessageId.make(uuidv4()),
        text: formatBotQuestionAnswers(batch),
      }),
    });
    setSending(false);
    if (result._tag === "Success") return;
    unlock(batch.map(({ question }) => botQuestionKey(question)));
    if (!isAtomCommandInterrupted(result)) {
      setFailure(
        errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not send the answers.`,
      );
    }
  };

  const rows: ReactElement[] = [];
  const add = (key: string, child: ReactNode) =>
    rows.push(
      <Animated.View key={key} layout={ROW_LAYOUT} className={props.surfaceClassName}>
        {child}
      </Animated.View>,
    );
  const addPending = (key: string, title: string, list: ReadonlyArray<BotQuestion>) => {
    if (list.length === 0) return;
    add(key, <SectionHeader title={title} count={list.length} />);
    for (const question of list) {
      add(
        `question:${botQuestionKey(question)}`,
        <PendingQuestion
          question={question}
          {...showMessageOf(question)}
          draft={drafts.get(botQuestionKey(question))}
          disabled={!canOperate || sending}
          onChange={(change) => editDraft(question, change)}
          onAnswerAgain={() => unlock([botQuestionKey(question)])}
        />,
      );
    }
  };
  addPending("questions-open", gt`Waiting for your answer`, open);
  addPending("questions-sent", gt`Sent to the bot`, sent);
  const closed = groups?.closed ?? [];
  if (closed.length > 0) {
    add(
      "questions-closed",
      <CollapsibleHeader
        title={gt`Closed questions`}
        count={closed.length}
        expanded={closedShown > 0}
        onToggle={() => setClosedShown(closedShown > 0 ? 0 : CLOSED_LIST_LIMIT)}
      />,
    );
    for (const question of closed.slice(0, closedShown)) {
      add(
        `closed-question:${botQuestionKey(question)}`,
        <ClosedQuestion question={question} {...showMessageOf(question)} />,
      );
    }
    const hidden = closed.length - closedShown;
    if (closedShown > 0 && hidden > 0) {
      add(
        "questions-closed:more",
        <ShowMore
          count={Math.min(hidden, CLOSED_LIST_LIMIT)}
          onPress={() => setClosedShown(closedShown + CLOSED_LIST_LIMIT)}
        />,
      );
    }
  }
  if (file.data === null) {
    if (file.error !== null) {
      add("note:questions", <Note>{gt`Could not read the questions.`}</Note>);
    } else if (file.isPending) {
      add(
        "note:questions",
        <View className="items-start py-3">
          <AppActivityIndicator />
        </View>,
      );
    }
  } else if (groups === null) {
    add(
      "note:questions",
      <Note>{gt`The question list has a format this version cannot read.`}</Note>,
    );
  } else if (pending.length + closed.length === 0) {
    add("note:questions", <Note>{gt`The bot has no questions for you.`}</Note>);
  }

  return (
    <BotWorkPage
      shown={props.shown}
      width={props.width}
      footer={
        waiting === 0 ? null : (
          <>
            {failure === null ? null : (
              <Text textRole="label" className="text-danger-foreground">
                {failure}
              </Text>
            )}
            <Button
              tone="primary"
              fullWidth
              loading={sending}
              disabled={!canOperate || botShell === null || count === 0}
              label={
                count === 0
                  ? gt`Send answers`
                  : gt`${plural(
                      { count },
                      {
                        one: part`Send ${{ count }} answer`,
                        other: part`Send ${{ count }} answers`,
                      },
                    )}`
              }
              onPress={() => void send()}
            />
          </>
        )
      }
    >
      {rows}
    </BotWorkPage>
  );
}

function PendingQuestion(props: {
  readonly question: BotQuestion;
  readonly draft: BotQuestionDraft | undefined;
  readonly locating: boolean;
  readonly missing: boolean;
  readonly onShowMessage: () => void;
  readonly disabled: boolean;
  readonly onChange: (change: BotQuestionDraft) => void;
  readonly onAnswerAgain: () => void;
}) {
  const { question, draft } = props;
  const gt = useGT();
  const custom = draft?.custom ?? "";
  const picked = custom.trim().length > 0 ? null : (draft?.choice ?? question.recommended);
  const state = draft?.sent !== undefined ? "sent" : draft?.skipped ? "skipped" : "open";
  const [icon, tint] = QUESTION_ICON[state];
  return (
    <View className="flex-row gap-3 py-2.5">
      <View className="h-5 justify-center">
        <SymbolView name={icon} size={16} tintColorClassName={tint} />
      </View>
      <View className="min-w-0 flex-1 gap-2">
        <View className="flex-row items-start gap-2">
          <Text
            className={cn(
              "min-w-0 flex-1 text-sm",
              state === "open" ? "text-foreground" : "text-foreground-muted",
            )}
          >
            {question.text}
          </Text>
          <ShowMessageButton locating={props.locating} onPress={props.onShowMessage} />
        </View>
        {props.missing ? <MessageMissing /> : null}
        {question.reason === null ? null : (
          <Text textRole="label" className="text-foreground-muted">
            {question.reason}
          </Text>
        )}
        {state === "sent" ? (
          <>
            <Text textRole="label" className="text-foreground-muted">
              {gt`Sent “${{ answer: draft?.sent }}”, waiting for the bot to record it`}
            </Text>
            <Button
              tone="text"
              size="compact"
              label={gt`Answer again`}
              disabled={props.disabled}
              onPress={props.onAnswerAgain}
            />
          </>
        ) : state === "skipped" ? (
          <>
            <Text textRole="label" className="text-foreground-muted">
              {gt`Left out of the next send`}
            </Text>
            <Button
              tone="text"
              size="compact"
              label={gt`Put back`}
              disabled={props.disabled}
              onPress={() => props.onChange({ skipped: false })}
            />
          </>
        ) : (
          <>
            <View className="overflow-hidden rounded-2xl">
              {question.options.map((option, index) => (
                <ListChoiceRow
                  key={option}
                  label={option}
                  selected={option === picked}
                  separated={index > 0}
                  disabled={props.disabled}
                  meta={
                    option === question.recommended ? (
                      <Text textRole="label" className="text-primary-text">
                        {gt({ context: "the answer the bot suggests" })`Recommended`}
                      </Text>
                    ) : undefined
                  }
                  onPress={() => props.onChange({ choice: option, custom: "" })}
                />
              ))}
            </View>
            <AppTextInput
              value={custom}
              editable={!props.disabled}
              placeholder={gt`Your own answer`}
              accessibilityLabel={gt`Your own answer`}
              onChangeText={(text) => props.onChange({ custom: text })}
            />
            <Button
              tone="text"
              size="compact"
              label={gt`Answer later`}
              disabled={props.disabled}
              onPress={() => props.onChange({ skipped: true })}
            />
          </>
        )}
      </View>
    </View>
  );
}

const QUESTION_ICON = {
  open: ["questionmark.circle.fill", "accent-adaptive-amber-700-300"],
  sent: ["clock", "accent-adaptive-sky-600-400"],
  skipped: ["circle", "accent-icon-subtle"],
} as const;

function ClosedQuestion(props: {
  readonly question: BotQuestion;
  readonly locating: boolean;
  readonly missing: boolean;
  readonly onShowMessage: () => void;
}) {
  const { question } = props;
  const gt = useGT();
  const cancelled = question.status === "cancelled";
  return (
    <View className="flex-row gap-3 py-2.5">
      <View className="h-5 justify-center">
        <SymbolView
          name={cancelled ? "slash.circle" : "checkmark.circle.fill"}
          size={16}
          tintColorClassName={cancelled ? "accent-icon-subtle" : "accent-adaptive-emerald-600-400"}
        />
      </View>
      <View className="min-w-0 flex-1 gap-1">
        <View className="flex-row items-start gap-2">
          <Text
            numberOfLines={4}
            className={cn(
              "min-w-0 flex-1 text-sm text-foreground-muted",
              cancelled && "line-through",
            )}
          >
            {question.text}
          </Text>
          <ShowMessageButton locating={props.locating} onPress={props.onShowMessage} />
        </View>
        {props.missing ? <MessageMissing /> : null}
        <Text textRole="label" className="text-foreground-muted">
          {cancelled
            ? question.closeReason === null
              ? gt`Cancelled`
              : gt`Cancelled: ${{ reason: question.closeReason }}`
            : question.answer === null
              ? gt`Answered`
              : gt`Answer: ${{ answer: question.answer }}`}
        </Text>
      </View>
    </View>
  );
}

/** Scrolls the bot's conversation to the message the question came from. */
function ShowMessageButton(props: { readonly locating: boolean; readonly onPress: () => void }) {
  const gt = useGT();
  // A 48dp target whose negative margins keep the question's line as tall as its text.
  return props.locating ? (
    <View className="-my-3.5 -mr-2 size-12 items-center justify-center">
      <AppActivityIndicator />
    </View>
  ) : (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`Show in conversation`}
      onPress={props.onPress}
      className="-my-3.5 -mr-2 size-12 items-center justify-center rounded-full active:opacity-60"
    >
      <SymbolView name="text.bubble" size={16} tintColorClassName="accent-icon-muted" />
    </Pressable>
  );
}

function MessageMissing() {
  const gt = useGT();
  return (
    <Text textRole="label" className="text-danger-foreground">
      {gt`Could not find the message for this question`}
    </Text>
  );
}

/** Model picker, context meter, folder, view mode, and close controls moved out of the chat chrome. */
function BotControlsHeader(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly botRef: ScopedThreadRef;
  readonly botShell: EnvironmentThreadShell | null;
  readonly onCloseDrawer?: () => void;
  readonly onCloseSheet: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const { environments } = useEnvironments();
  const current = environments.find((entry) => entry.environmentId === props.environmentId);
  const config = useEnvironmentServerConfig(props.environmentId);
  const canUpdate = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(props.environmentId),
  );
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const cleanView = useAtomValue(botCleanViewAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);

  const folderLocked =
    !canUpdate ||
    current?.connection.phase !== "connected" ||
    !config ||
    isManagedSettingPath(config.managedPolicy, "botDirectory");

  const editFolder = () => {
    if (!config) return;
    Dialog.prompt({
      title: gt`Bot folder`,
      message: gt`The folder the bot works in. Leave empty to use the default folder.`,
      initialValue: config.settings.botDirectory,
      placeholder: config.settings.botDirectory ? gt`Default folder` : config.bot?.workspaceRoot,
      confirmText: gt`Save`,
      onConfirm: async (value) => {
        const botDirectory = value.trim();
        if (botDirectory === config.settings.botDirectory) return;
        const result = await updateSettings({
          environmentId: props.environmentId,
          input: { patch: { botDirectory } },
        });
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          Dialog.alert(
            gt`Could not save settings`,
            errorDisplayMessage(squashAtomCommandFailure(result), messages),
          );
        }
      },
    });
  };

  const selection = props.botShell?.modelSelection ?? null;
  const provider =
    selection === null
      ? null
      : (config?.providers.find((entry) => entry.instanceId === selection.instanceId) ?? null);
  const resolvedModelSlug =
    selection === null || provider === null
      ? null
      : resolveSelectableModel(provider.driver, selection.model, provider.models);
  const catalogModel =
    resolvedModelSlug === null || provider === null
      ? null
      : (provider.models.find((entry) => entry.slug === resolvedModelSlug) ?? null);
  const modelBase =
    selection === null ? gt`Model` : (catalogModel?.name ?? formatModelSlugName(selection.model));
  const effort =
    selection === null ? null : formatModelSelectionEffort(selection, provider?.models);
  const modelLabel = effort ? `${modelBase} · ${effort}` : modelBase;

  const listStatus = props.botShell === null ? "ready" : resolveThreadListStatus(props.botShell);
  const busy = listStatus === "working" || listStatus === "preparing";
  const compactSupported =
    provider?.slashCommands.some((command) => command.name === "compact") ?? false;
  const compactDisabledReason = !canOperate
    ? gt`This connection cannot change threads.`
    : busy || props.botShell === null
      ? gt`Compacting is unavailable right now`
      : null;

  const compactContext = () => {
    if (props.botShell === null || !canOperate) return;
    void startTurn({
      environmentId: props.environmentId,
      input: {
        threadId: props.threadId,
        message: {
          messageId: MessageId.make(uuidv4()),
          role: "user",
          text: "/compact",
          attachments: [],
        },
        modelSelection: props.botShell.modelSelection,
        runtimeMode: props.botShell.runtimeMode,
        interactionMode: props.botShell.interactionMode,
        dispatchMode: "queue",
      },
    });
  };

  const openModelSettings = () => {
    if (props.botShell === null) return;
    Keyboard.dismiss();
    navigation.dispatch(
      StackActions.push("ThreadSettingsSheet", {
        environmentId: props.environmentId,
        threadId: props.threadId,
        draftKey: scopedThreadKey(props.botRef),
      } satisfies ExistingThreadSettingsRouteParams),
    );
  };

  return (
    <View className="flex-row items-center gap-2 px-4 pb-1 pt-3.5">
      {props.onCloseDrawer ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Close agents, questions, and to-dos`}
          onPress={props.onCloseDrawer}
          className="size-9 shrink-0 items-center justify-center rounded-full bg-grouped-card active:opacity-70"
        >
          <SymbolView name="xmark" size={14} tintColorClassName="accent-foreground" />
        </Pressable>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Model & reasoning`}
        accessibilityValue={{ text: modelLabel }}
        disabled={props.botShell === null}
        onPress={openModelSettings}
        className="h-9 min-w-0 flex-1 flex-row items-center gap-1.5 rounded-full bg-grouped-card px-3 active:opacity-70 disabled:opacity-50"
      >
        <SymbolView name="slider.horizontal.3" size={14} tintColorClassName="accent-icon-muted" />
        <Text numberOfLines={1} className="min-w-0 flex-1 font-t3-medium text-xs text-foreground">
          {modelLabel}
        </Text>
        <SymbolView name="chevron.down" size={10} tintColorClassName="accent-icon-subtle" />
      </Pressable>
      <ComposerContextWindowMeter
        threadRef={props.botRef}
        compactSupported={compactSupported}
        compactDisabledReason={compactDisabledReason}
        onCompact={compactContext}
      />
      <Menu
        accessibilityLabel={gt`Bot options`}
        actions={[
          {
            id: "bot-folder",
            title: gt`Bot folder`,
            ...(config?.settings.botDirectory ? { subtitle: config.settings.botDirectory } : {}),
            ...(folderLocked ? { attributes: { disabled: true } } : {}),
          },
          {
            id: "messages-only",
            title: gt`Messages only`,
            state: cleanView ? "on" : "off",
          },
          {
            id: "close-bot",
            title: gt`Close bot`,
          },
        ]}
        onPressAction={({ nativeEvent }) => {
          if (nativeEvent.event === "bot-folder") {
            editFolder();
          } else if (nativeEvent.event === "messages-only") {
            void savePreferences({ botCleanView: !cleanView });
          } else if (nativeEvent.event === "close-bot") {
            props.onCloseSheet();
          }
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Bot options`}
          className="size-9 items-center justify-center rounded-full bg-grouped-card active:opacity-70"
        >
          <SymbolView name="ellipsis" size={16} tintColorClassName="accent-foreground" />
        </Pressable>
      </Menu>
    </View>
  );
}

/**
 * Live status moved out of the conversation and composer bar: working activity, active subagents,
 * queued messages, background work, delivery labels, goals, and snooze/settle state.
 */
function BotLiveStatusSection(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly botRef: ScopedThreadRef;
  readonly botShell: EnvironmentThreadShell | null;
  readonly spacedTop?: boolean;
}) {
  const { botShell, botRef } = props;
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const unsnoozeThread = useAtomCommand(threadEnvironment.unsnooze, { reportFailure: false });
  const unsettleThread = useAtomCommand(threadEnvironment.unsettle, { reportFailure: false });
  const visitThread = useAtomCommand(threadEnvironment.visit, { reportFailure: false });
  const [lifecyclePending, setLifecyclePending] = useState(false);

  const listStatus = botShell === null ? "ready" : resolveThreadListStatus(botShell);
  const working = listStatus === "working" || listStatus === "preparing";
  const anyRunStop = useAtomValue(environmentThreadDetails.runStopAtom(botRef));
  const runStop =
    anyRunStop?.background && (botShell?.pendingBackgroundTasks.length ?? 0) === 0
      ? null
      : anyRunStop;
  const hasSubagents = useThreadHasSubagents(botRef);
  const turnSubagents = useThreadTurnSubagents(botRef);
  const agentsSegment = hasSubagents ? resolveSubagentPillSegment(turnSubagents, messages) : null;
  const queuedCount = useThreadQueuedCount(botRef);
  const tasks = botShell?.pendingBackgroundTasks ?? [];
  const { background } = splitPendingBackgroundWork(tasks, messages);
  const hasDelivery = hasAnyThreadDeliveryStatus(botShell?.deliveryStatus);
  const goalPresentation =
    botShell?.goal != null ? presentProviderGoal(botShell.goal, working, messages) : null;

  const [nowIso] = useState(() => new Date().toISOString());
  const snoozed = botShell !== null && effectiveSnoozed(botShell, { now: nowIso });
  const lifecycleSnoozed =
    snoozed && botShell !== null && !threadLimitRecoveryOwnsSnooze(botShell, Date.parse(nowIso));
  const settled = botShell !== null && botShell.settledOverride === "settled";
  const wokeAt = botShell !== null ? threadWokeAt(botShell, { now: nowIso }) : null;
  const woke =
    botShell !== null &&
    isThreadWokeUnseen({
      wokeAt,
      settled,
      lastVisitedAt: botShell.lastVisitedAt,
      latestRunCompletedAt: botShell.latestRun?.completedAt ?? null,
    });
  const hasLifecycle = lifecycleSnoozed || settled || woke;

  if (
    !working &&
    runStop === null &&
    agentsSegment === null &&
    queuedCount === 0 &&
    background === null &&
    !hasDelivery &&
    goalPresentation === null &&
    !hasLifecycle
  ) {
    return null;
  }

  const snoozedUntil = botShell?.snoozedUntil ?? null;
  const wakeLabel =
    lifecycleSnoozed &&
    snoozedUntil !== null &&
    !isIndefiniteSnooze(snoozedUntil) &&
    Date.parse(snoozedUntil) > Date.parse(nowIso)
      ? snoozeWakeLabel(snoozedUntil, { now: nowIso }, messages)
      : null;

  const runLifecycleAction = async () => {
    if (!canOperate || lifecyclePending) return;
    setLifecyclePending(true);
    const target = { environmentId: props.environmentId, input: { threadId: props.threadId } };
    const result = lifecycleSnoozed
      ? await unsnoozeThread({ ...target, input: { ...target.input, reason: "user" } })
      : settled
        ? await unsettleThread({ ...target, input: { ...target.input, reason: "user" } })
        : await visitThread({
            ...target,
            input: { ...target.input, visitedAt: wokeAt ?? nowIso },
          });
    setLifecyclePending(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not update thread`,
        errorDisplayMessage(squashAtomCommandFailure(result), messages) ?? gt`Try again.`,
      );
    }
  };

  return (
    <View
      className={cn(
        "mx-4 mb-2 gap-1.5 rounded-2xl bg-grouped-card px-3.5 py-2.5",
        props.spacedTop && "mt-2",
      )}
    >
      {working || runStop !== null ? (
        <BotWorkingStatusRow
          botRef={botRef}
          listStatus={listStatus}
          startedAt={botShell ? resolveThreadWorkingStartedAt(botShell) : null}
          stoppingLabel={
            runStop === null
              ? null
              : runStop.state === "unresponsive"
                ? gt`Not responding to Stop`
                : gt`Stopping…`
          }
        />
      ) : null}
      {agentsSegment !== null ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Open agents, ${{ agents: agentsSegment.accessibilityLabel }}`}
          onPress={() => {
            Keyboard.dismiss();
            navigation.dispatch(
              StackActions.push("ThreadAgents", {
                environmentId: props.environmentId,
                threadId: props.threadId,
              }),
            );
          }}
          className="min-h-8 flex-row items-center gap-2 active:opacity-70"
        >
          <SymbolView name="person.2" size={14} tintColorClassName="accent-icon-muted" />
          <Text numberOfLines={1} className="min-w-0 flex-1 font-t3-medium text-xs text-foreground">
            {gt`Agents`}
          </Text>
          <Text className="font-t3-medium text-xs tabular-nums text-foreground-muted">
            {agentsSegment.label}
          </Text>
          <SymbolView name="chevron.right" size={11} tintColorClassName="accent-icon-subtle" />
        </Pressable>
      ) : null}
      {queuedCount > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`${plural(
            { count: queuedCount },
            {
              one: part`Open queue, ${{ count: queuedCount }} message`,
              other: part`Open queue, ${{ count: queuedCount }} messages`,
            },
          )}`}
          onPress={() => {
            Keyboard.dismiss();
            navigation.dispatch(
              StackActions.push("ThreadQueue", {
                environmentId: props.environmentId,
                threadId: props.threadId,
              }),
            );
          }}
          className="min-h-8 flex-row items-center gap-2 active:opacity-70"
        >
          <SymbolView name="list.number" size={14} tintColorClassName="accent-icon-muted" />
          <Text
            numberOfLines={1}
            className="min-w-0 flex-1 font-t3-medium text-xs tabular-nums text-foreground"
          >
            {gt`${plural(
              { count: queuedCount },
              {
                other: part`${{ count: queuedCount }} queued`,
              },
            )}`}
          </Text>
          <SymbolView name="chevron.right" size={11} tintColorClassName="accent-icon-subtle" />
        </Pressable>
      ) : null}
      {background !== null ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={background.title}
          onPress={() => {
            Keyboard.dismiss();
            navigation.dispatch(
              StackActions.push("ThreadBackgroundWork", {
                environmentId: props.environmentId,
                threadId: props.threadId,
              }),
            );
          }}
          className="min-h-8 flex-row items-center gap-2 active:opacity-70"
        >
          <SymbolView
            name={background.waiting ? "person.2" : "terminal"}
            size={14}
            tintColorClassName="accent-icon-muted"
          />
          <Text numberOfLines={1} className="min-w-0 flex-1 font-t3-medium text-xs text-foreground">
            {background.title}
          </Text>
          <SymbolView name="chevron.right" size={11} tintColorClassName="accent-icon-subtle" />
        </Pressable>
      ) : null}
      {goalPresentation !== null ? (
        <View className="min-h-8 flex-row items-center gap-2">
          <SymbolView name="target" size={14} tintColorClassName="accent-icon-muted" />
          <Text
            numberOfLines={1}
            className="min-w-0 flex-1 font-t3-medium text-xs tabular-nums text-foreground"
          >
            {goalPresentation.title}
            {goalPresentation.usage !== null ? ` · ${goalPresentation.usage}` : ""}
          </Text>
        </View>
      ) : null}
      {hasLifecycle ? (
        <View className="min-h-8 flex-row items-center gap-2">
          <SymbolView
            name={settled && !lifecycleSnoozed ? "checkmark.circle" : "alarm"}
            size={14}
            tintColorClassName="accent-icon-muted"
          />
          <Text numberOfLines={1} className="min-w-0 flex-1 font-t3-medium text-xs text-foreground">
            {lifecycleSnoozed
              ? wakeLabel === null
                ? gt({ context: "thread state" })`Snoozed`
                : gt`Snoozed, ${{ time: wakeLabel }} left`
              : settled
                ? gt({ context: "thread state" })`Settled`
                : gt`Woke from snooze`}
          </Text>
          <Pressable
            accessibilityRole="button"
            disabled={!canOperate || lifecyclePending}
            onPress={() => void runLifecycleAction()}
            className="rounded-full bg-subtle-strong px-2.5 py-1 active:opacity-70 disabled:opacity-50"
          >
            <Text className="font-t3-medium text-xs text-foreground">
              {lifecycleSnoozed
                ? gt`Wake now`
                : settled
                  ? gt({ context: "verb, thread action" })`Un-settle`
                  : gt`Dismiss`}
            </Text>
          </Pressable>
        </View>
      ) : null}
      {hasDelivery ? (
        <View className="-mx-4 -mb-1.5 pt-0.5">
          <ThreadDeliveryStatusBar deliveryStatus={botShell?.deliveryStatus} />
        </View>
      ) : null}
    </View>
  );
}

/** Mounted only while the bot is working, so an idle drawer never subscribes to streaming deltas. */
function BotWorkingStatusRow(props: {
  readonly botRef: ScopedThreadRef;
  readonly listStatus: ReturnType<typeof resolveThreadListStatus>;
  readonly startedAt: string | null;
  readonly stoppingLabel: string | null;
}) {
  const gt = useGT();
  const turnItems = useTimelineVisibleTurnItemsWithLiveReasoning(props.botRef);
  const tail = turnItems.slice(-BOT_ACTIVITY_TURN_ITEM_TAIL);
  const latestAssistantItemId = findLatestActiveBotAssistantItemId(tail);
  const liveAssistantText = useAssistantMessageText(props.botRef, latestAssistantItemId);
  const { text, hasReasoning } = resolveBotAgentText(
    tail,
    latestAssistantItemId,
    liveAssistantText,
  );
  const label =
    props.stoppingLabel ??
    text ??
    (hasReasoning ? gt`Thinking` : props.listStatus === "preparing" ? gt`Starting…` : gt`Thinking`);

  return (
    <View accessible accessibilityLabel={label} className="min-h-8 flex-row items-center gap-2.5">
      <WorkingDots />
      <Text numberOfLines={1} className="min-w-0 flex-1 font-t3-medium text-xs text-foreground">
        {label}
      </Text>
      {props.startedAt !== null ? <WorkingFor startedAt={props.startedAt} /> : null}
    </View>
  );
}
