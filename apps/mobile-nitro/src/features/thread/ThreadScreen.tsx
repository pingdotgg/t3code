import { useAtomValue } from "@effect/atom-react";
import { resolveThreadWorkingStartedAt } from "@t3tools/client-runtime/state/models";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  deriveRunlessWorkStartedAt,
  deriveThreadActivityRun,
  deriveThreadRuntime,
} from "@t3tools/client-runtime/state/thread-execution";
import { threadErrorText } from "@t3tools/client-runtime/state/threads";
import {
  buildThreadFeed,
  createThreadFeedCache,
  deriveThreadFeedPresentation,
  failedFeedRunIds,
  isContextCompactionActivityGroup,
  type ThreadFeedEntry,
  threadFeedRunIsUnsettled,
} from "@t3tools/client-runtime/work-log/thread-feed";
import {
  AuthOrchestrationOperateScope,
  type RunId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "react-nitro-navigation";
import {
  createListDataSource,
  List,
  type ListItem,
  type ListRenderers,
  useSafeAreaInsets,
  View,
} from "react-nitro-renderer";

import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { resumeThreadRun, stopThread, useThreadRunControls } from "../../state/threadRun.ts";
import {
  composerSettingsAtom,
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
  visitThread,
} from "../../state/threads.ts";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { hideFlippedScrollEdgeEffects } from "../../ui/uikit.ts";
import { settingsTargetsAtom } from "../settings/EnvironmentPicker.tsx";
import { useThreadWorkspace } from "../files/threadWorkspace.ts";
import { PendingReviewComments } from "../review/PendingReviewComments.tsx";
import { Composer } from "./Composer.tsx";
import { useThreadGitMenu } from "./git/useThreadGitMenu.ts";
import { ThreadStatusPills } from "./ThreadAgentsScreen.tsx";
import { BackgroundWorkLine } from "./ThreadBackgroundWorkScreen.tsx";
import { useCanShareWithGuest } from "./ThreadGuestShareScreen.tsx";
import { PendingApprovalCard, PendingUserInputCard } from "./RequestCards.tsx";
import { UsageLimitRecoveryCard } from "./UsageLimitRecoveryCard.tsx";
import {
  LoadEarlier,
  type TimelineActions,
  TimelineContext,
  TimelineEntry,
  type TimelineRow,
} from "./Timeline.tsx";

// UIKit reuses a cell only for items of its type. One type per entry kind hands a scrolled-in
// message a cell that already holds a message tree, so React updates it instead of rebuilding
// every native view (markdown text views included) on the main thread.
const ENTRY_CELL_TYPES = [
  "user-message",
  "assistant-message",
  "run-fold",
  "thinking",
  "work-toggle",
  "activity-group",
  "sent-message",
  "embed",
  "entry",
] as const;
type EntryCellType = (typeof ENTRY_CELL_TYPES)[number];

function entryCellType(entry: TimelineRow["entry"]): EntryCellType {
  switch (entry.type) {
    case "message":
      return entry.message.role === "user" ? "user-message" : "assistant-message";
    case "run-fold":
    case "thinking":
    case "work-toggle":
    case "activity-group":
    case "sent-message":
      return entry.type;
    case "viewed-images":
    case "html-render":
    case "mcp-app":
      return "embed";
    default:
      return "entry";
  }
}

type Rows = { [Type in EntryCellType]: TimelineRow } & {
  history: { readonly loading: boolean; readonly error: string | null; readonly hasMore: boolean };
};

/** Cells are flipped back inside the flipped list, which keeps the newest row at the bottom. */
function Upright(props: { readonly children: React.ReactNode }) {
  return <View style={{ scaleY: -1 }}>{props.children}</View>;
}

const renderEntry = ({ item }: { readonly item: { readonly data: TimelineRow } }) => (
  <Upright>
    <TimelineEntry row={item.data} />
  </Upright>
);

const sameEntryRow = (
  left: { readonly data: TimelineRow },
  right: { readonly data: TimelineRow },
) =>
  left.data.entry === right.data.entry &&
  left.data.showAssistantMeta === right.data.showAssistantMeta &&
  left.data.compactionActive === right.data.compactionActive &&
  left.data.nowMs === right.data.nowMs &&
  sameIds(left.data.expandedRowIds, right.data.expandedRowIds);

const renderers = {
  ...(Object.fromEntries(ENTRY_CELL_TYPES.map((type) => [type, renderEntry])) as Record<
    EntryCellType,
    typeof renderEntry
  >),
  history: ({ item }: { readonly item: { readonly data: Rows["history"] } }) => (
    <Upright>
      <LoadEarlier {...item.data} />
    </Upright>
  ),
} satisfies ListRenderers<Rows>;

const sameIds = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((id, index) => id === right[index]);

function toggled<T>(set: ReadonlySet<T>, value: T): ReadonlySet<T> {
  const next = new Set(set);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

export function ThreadScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["Thread"];
  const { environmentId, threadId } = params;
  const target = useAtomValue(settingsTargetsAtom).find(
    (entry) => entry.environmentId === environmentId,
  );
  const [threadRef] = useState<ScopedThreadRef>(() => ({ environmentId, threadId }));
  const items = useAtomValue(environmentThreadDetails.timelineVisibleTurnItemsAtom(threadRef));
  const thread = useAtomValue(environmentThreadDetails.threadAtom(threadRef));
  const shell = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const history = useAtomValue(environmentThreadDetails.historyAtom(threadRef));
  const requests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const approval = requests?.approvals[0] ?? null;
  const userInput = requests?.userInputs[0] ?? null;
  const runControls = useThreadRunControls(threadRef);
  const [feedCache] = useState(createThreadFeedCache);
  const [expandedRuns, setExpandedRuns] = useState<ReadonlySet<RunId>>(new Set());
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(new Set());
  const [expandedRows, setExpandedRows] = useState<ReadonlySet<string>>(new Set());
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [rows] = useState(() =>
    createListDataSource<Rows>({
      isContentEqualByType: {
        ...(Object.fromEntries(ENTRY_CELL_TYPES.map((type) => [type, sameEntryRow])) as Record<
          EntryCellType,
          typeof sameEntryRow
        >),
        history: (left, right) =>
          left.data.loading === right.data.loading &&
          left.data.error === right.data.error &&
          left.data.hasMore === right.data.hasMore,
      },
    }),
  );

  const stop = () => {
    if (runControls.interruptibleRunId !== null)
      void stopThread(threadRef, runControls.interruptibleRunId);
  };
  const resume = async () => {
    await resumeThreadRun(
      threadRef,
      appAtomRegistry.get(composerSettingsAtom(threadRef)).modelSelection ?? null,
    );
  };

  useEffect(() => {
    void visitThread(threadRef);
  }, [threadRef]);

  const projection = thread?.projection ?? null;
  const gitMenu = useThreadGitMenu({ threadRef, projection, navigation });
  const canShareWithGuest = useCanShareWithGuest(environmentId);
  const linkedPullRequests = shell?.pullRequests?.length ?? 0;
  // apps/mobile reaches these from its command palette and the thread row; Nitro has no palette.
  const threadMenuItems = [
    ...(linkedPullRequests > 0
      ? [
          {
            id: "thread-pull-requests",
            title: "Linked pull requests",
            icon: "arrow.triangle.pull",
            subtitle: `${linkedPullRequests} linked`,
            onPress: () => navigation.push("ThreadPullRequests", threadRef),
          },
        ]
      : []),
    ...(canShareWithGuest
      ? [
          {
            id: "thread-share-guest",
            title: "Share with guest",
            icon: "person.badge.plus",
            onPress: () => navigation.push("ThreadGuestShare", threadRef),
          },
        ]
      : []),
  ];
  const { cwd } = useThreadWorkspace(threadRef);
  const latestRun = projection === null ? null : deriveThreadActivityRun(projection);
  const runtime = projection === null ? null : deriveThreadRuntime(projection);
  const runlessWorkStartedAt = projection === null ? null : deriveRunlessWorkStartedAt(projection);
  const activeWorkStartedAt =
    resolveThreadWorkingStartedAt({ latestRun, runtime }) ?? runlessWorkStartedAt;
  // A running turn's "Working for" fold ticks once a second.
  const ticking = activeWorkStartedAt !== null;
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);

  // The native List owns its rows outside React; the feed builder reuses its unchanged prefix.
  useEffect(() => {
    const feed = buildThreadFeed(items, {
      ...(projection ? { attempts: projection.attempts, nodes: projection.nodes } : {}),
      cache: feedCache,
    });
    const presented = deriveThreadFeedPresentation(
      feed,
      latestRun,
      expandedRuns,
      expandedGroups,
      activeWorkStartedAt,
      runlessWorkStartedAt !== null,
      feedCache,
    );
    const unsettledRunId = threadFeedRunIsUnsettled(latestRun) ? latestRun.runId : null;
    const failedRunIds = failedFeedRunIds(feed, latestRun);
    const lastAnswerByRun = new Map<RunId, string>();
    for (const entry of feed) {
      if (entry.type === "message" && entry.message.role === "assistant" && entry.message.runId)
        lastAnswerByRun.set(entry.message.runId, entry.message.id);
    }
    const terminalAnswers = new Set(lastAnswerByRun.values());
    const toRow = (entry: ThreadFeedEntry): ListItem<Rows> => {
      const message = entry.type === "message" ? entry.message : null;
      const showAssistantMeta =
        message !== null &&
        message.role === "assistant" &&
        terminalAnswers.has(message.id) &&
        !message.streaming &&
        !(unsettledRunId !== null && message.runId === unsettledRunId) &&
        !(message.runId !== null && failedRunIds.has(message.runId));
      const compactionActive =
        entry.type === "activity-group" &&
        isContextCompactionActivityGroup(entry) &&
        unsettledRunId !== null &&
        entry.runId === unsettledRunId &&
        entry.activities[0]?.projectedItem.item.status === "running";
      const expandedRowIds =
        entry.type === "activity-group"
          ? [entry.id, ...entry.activities.map((activity) => activity.id)].filter((id) =>
              expandedRows.has(id),
            )
          : [];
      return {
        type: entryCellType(entry),
        key: entry.id,
        data: {
          entry,
          expandedRowIds,
          showAssistantMeta,
          compactionActive,
          nowMs: entry.type === "run-fold" && entry.workingSince !== undefined ? nowMs : 0,
        },
      };
    };
    const listed: Array<ListItem<Rows>> = presented.map(toRow);
    if (history.hasMoreHistory || history.error !== null) {
      listed.unshift({
        type: "history",
        key: "history",
        data: {
          loading: history.loading,
          error: history.error === null ? null : threadErrorText(history.error),
          hasMore: history.hasMoreHistory,
        },
      });
    }
    rows.replaceData(listed.toReversed());
    hideFlippedScrollEdgeEffects();
  }, [
    activeWorkStartedAt,
    expandedGroups,
    expandedRows,
    expandedRuns,
    feedCache,
    history,
    items,
    latestRun,
    nowMs,
    projection,
    rows,
    runlessWorkStartedAt,
  ]);

  const actions: TimelineActions = {
    threadRef,
    toggleRow: (rowId, groupId) => {
      setExpandedRows((current) => toggled(current, rowId));
      // A lone call stands in for its group: they open and close together.
      if (groupId !== undefined) setExpandedGroups((current) => toggled(current, groupId));
    },
    toggleGroup: (groupId) => setExpandedGroups((current) => toggled(current, groupId)),
    toggleFold: (runId) => setExpandedRuns((current) => toggled(current, runId)),
    loadEarlier: () =>
      void runAtomCommand(appAtomRegistry, threadEnvironment.loadEarlierHistory, {
        environmentId,
        input: { threadId },
      }),
  };

  return (
    <TimelineContext.Provider value={actions}>
      {/* Native keyboard avoidance: the composer (last child) rides the keyboard, the list gains inset. */}
      <KeyboardInset layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <NavigationBar
          title={{
            text: shell?.title ?? params.title,
            // A running git action shows here, like apps/mobile's progress toast.
            subtitle:
              gitMenu.busy ?? (target ? `${params.subtitle} · ${target.label}` : params.subtitle),
          }}
          menu={{ title: gitMenu.title, items: [...gitMenu.items, ...threadMenuItems] }}
          {...(cwd === null
            ? {}
            : {
                actions: {
                  items: [{ id: "files", title: "Files", systemImage: "folder" }],
                  onSelect: () => navigation.push("ThreadFiles", { environmentId, threadId }),
                },
              })}
        />
        <List
          dataSource={rows}
          renderers={renderers}
          estimatedItemSize={60}
          // Flipped: `top` pads the visual bottom under the composer, `bottom` the nav bar.
          contentPadding={{
            left: insets.left,
            right: insets.right,
            // The composer's own height is added natively (KeyboardInset) as the draft grows.
            top: insets.bottom + 24,
            bottom: insets.top + 8,
          }}
          style={{ scaleY: -1 }}
          layout={{ flex: 1 }}
        />
        {/* Stands in for the nav bar's scroll edge effect, which is off for the flipped list. */}
        <View
          isUserInteractionEnabled={false}
          layout={{ position: "absolute", top: 0, left: 0, right: 0, height: insets.top + 28 }}
          style={{
            background: {
              type: "linear-gradient",
              colors: [theme.screen, theme.screen, theme.screenClear],
              locations: [0, insets.top / (insets.top + 28), 1],
            },
          }}
        />
        <Composer
          threadRef={threadRef}
          bottomInset={insets.bottom}
          run={{
            controls: runControls,
            approvals: userInput === null ? (requests?.approvals ?? []) : [],
            onStop: stop,
            onResume: resume,
          }}
          accessory={
            <>
              {shell ? (
                <UsageLimitRecoveryCard
                  key={shell.latestRun?.runId}
                  thread={shell}
                  environmentId={environmentId}
                />
              ) : null}
              <BackgroundWorkLine threadRef={threadRef} canOperate={canOperate} />
              <ThreadStatusPills threadRef={threadRef} queuedCount={runControls.queuedCount} />
              <PendingReviewComments
                threadRef={threadRef}
                onOpenReview={() => navigation.push("ThreadReview", { environmentId, threadId })}
              />
              {approval ? (
                <PendingApprovalCard
                  key={approval.requestId}
                  threadRef={threadRef}
                  approval={approval}
                  canOperate={canOperate}
                />
              ) : userInput ? (
                <PendingUserInputCard
                  key={userInput.requestId}
                  threadRef={threadRef}
                  request={userInput}
                  canOperate={canOperate}
                  onStop={runControls.interruptibleRunId === null ? null : stop}
                />
              ) : null}
            </>
          }
        />
      </KeyboardInset>
    </TimelineContext.Provider>
  );
}
