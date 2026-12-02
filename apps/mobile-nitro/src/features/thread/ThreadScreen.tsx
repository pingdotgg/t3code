import { useAtomValue } from "@effect/atom-react";
import { resolveThreadWorkingStartedAt } from "@t3tools/client-runtime/state/models";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  deriveRunlessWorkStartedAt,
  deriveThreadActivityRun,
  deriveThreadStructureRuntime,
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
import { msg, plural, part } from "gt-i18n";
import { useEffect, useMemo, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { createListDataSource, List, type ListItem, type ListRenderers } from "nitro-ui-renderer";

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
import { isListScrolling, waitForScrollIdle } from "../../ui/uikit.ts";
import { settingsTargetsAtom } from "../settings/EnvironmentPicker.tsx";
import { useThreadWorkspace } from "../files/threadWorkspace.ts";
import { PendingReviewComments } from "../review/PendingReviewComments.tsx";
import { Composer } from "./Composer.tsx";
import { useThreadGitMenu } from "./git/useThreadGitMenu.ts";
import { useThreadTerminalMenu } from "../terminal/useThreadTerminalMenu.ts";
import { ThreadInlineWorkflowCards, ThreadStatusPills } from "./ThreadAgentsScreen.tsx";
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
import { useSafeArea } from "../../ui/safeArea.ts";
import { useLocale, useMessages } from "../../i18n/messages.ts";
import { useOpenBrowserPreview } from "../browser/BrowserPreviewScreen.tsx";
import { ThreadBrowserFloat } from "../browser/ThreadBrowserFloat.tsx";
import { useThreadDevicePreviewCount } from "../../state/device.ts";
import { useServerBrowserEnabled, useThreadServerBrowserTabCount } from "../../state/preview.ts";
import { prewarmMarkdown } from "../markdown/Markdown.tsx";
import { useTimelineEmbedWidth } from "./embedWidth.ts";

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

const renderEntry = ({ item }: { readonly item: { readonly data: TimelineRow } }) => (
  <TimelineEntry row={item.data} />
);

const sameEntryRow = (
  left: { readonly data: TimelineRow },
  right: { readonly data: TimelineRow },
) =>
  left.data.entry === right.data.entry &&
  left.data.showAssistantMeta === right.data.showAssistantMeta &&
  left.data.compactionActive === right.data.compactionActive &&
  sameIds(left.data.expandedRowIds, right.data.expandedRowIds);

const sameHistoryRow = (
  left: { readonly data: Rows["history"] },
  right: { readonly data: Rows["history"] },
) =>
  left.data.loading === right.data.loading &&
  left.data.error === right.data.error &&
  left.data.hasMore === right.data.hasMore;

const renderers = {
  ...(Object.fromEntries(ENTRY_CELL_TYPES.map((type) => [type, renderEntry])) as Record<
    EntryCellType,
    typeof renderEntry
  >),
  history: ({ item }: { readonly item: { readonly data: Rows["history"] } }) => (
    <LoadEarlier {...item.data} />
  ),
} satisfies ListRenderers<Rows>;

const sameIds = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left === right ||
  (left.length === right.length && left.every((id, index) => id === right[index]));

const NO_EXPANDED_ROWS: ReadonlyArray<string> = [];

function expandedIdsForEntry(
  entry: ThreadFeedEntry,
  expandedRows: ReadonlySet<string>,
): ReadonlyArray<string> {
  if (entry.type !== "activity-group" || expandedRows.size === 0) return NO_EXPANDED_ROWS;
  let matchingIds: Array<string> | undefined;
  if (expandedRows.has(entry.id)) matchingIds = [entry.id];
  for (const activity of entry.activities) {
    if (expandedRows.has(activity.id)) (matchingIds ??= []).push(activity.id);
  }
  return matchingIds ?? NO_EXPANDED_ROWS;
}

function toggled<T>(set: ReadonlySet<T>, value: T): ReadonlySet<T> {
  const next = new Set(set);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

export function ThreadScreen() {
  const theme = useTheme();
  const insets = useSafeArea("bottom", "left", "right");
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["Thread"];
  const { environmentId, threadId } = params;
  const environmentLabel = useAtomValue(
    settingsTargetsAtom,
    (targets) => targets.find((entry) => entry.environmentId === environmentId)?.label,
  );
  const [threadRef] = useState<ScopedThreadRef>(() => ({ environmentId, threadId }));
  const items = useAtomValue(environmentThreadDetails.timelineVisibleTurnItemsAtom(threadRef));
  const thread = useAtomValue(environmentThreadDetails.quietThreadAtom(threadRef));
  const shell = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const {
    hasMoreHistory,
    loading: historyLoading,
    error: historyError,
  } = useAtomValue(environmentThreadDetails.historyAtom(threadRef));
  const requests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const approval = requests?.approvals[0] ?? null;
  const userInput = requests?.userInputs[0] ?? null;
  const runControls = useThreadRunControls(threadRef);
  const [feedCache] = useState(createThreadFeedCache);
  const [expandedRuns, setExpandedRuns] = useState<ReadonlySet<RunId>>(new Set());
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(new Set());
  const [expandedRows, setExpandedRows] = useState<ReadonlySet<string>>(new Set());
  const [rows] = useState(() =>
    createListDataSource<Rows>({
      isContentEqualByType: {
        ...(Object.fromEntries(ENTRY_CELL_TYPES.map((type) => [type, sameEntryRow])) as Record<
          EntryCellType,
          typeof sameEntryRow
        >),
        history: sameHistoryRow,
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
  const terminalMenuItems = useThreadTerminalMenu({ threadRef, navigation });
  const canShareWithGuest = useCanShareWithGuest(environmentId);
  const linkedPullRequests = shell?.pullRequests?.length ?? 0;
  const m = useMessages();
  const locale = useLocale();
  const embedWidth = useTimelineEmbedWidth();
  // apps/mobile reaches these from its command palette and the thread row; Nitro has no palette.
  const threadMenuItems = [
    ...(linkedPullRequests > 0
      ? [
          {
            id: "thread-pull-requests",
            title: m(msg("Linked pull requests")),
            icon: "arrow.triangle.pull",
            subtitle: m(
              msg`${plural({ count: linkedPullRequests }, { other: part`${{ count: linkedPullRequests }} linked` })}`,
            ),
            onPress: () => navigation.push("ThreadPullRequests", threadRef),
          },
        ]
      : []),
    ...(canShareWithGuest
      ? [
          {
            id: "thread-share-guest",
            title: m(msg("Share with guest")),
            icon: "person.badge.plus",
            onPress: () => navigation.push("ThreadGuestShare", threadRef),
          },
        ]
      : []),
  ];
  const { cwd } = useThreadWorkspace(threadRef);
  const serverBrowserEnabled = useServerBrowserEnabled(environmentId);
  const browserTabCount = useThreadServerBrowserTabCount({
    environmentId,
    threadId,
    enabled: serverBrowserEnabled,
  });
  const devicePreviewCount = useThreadDevicePreviewCount(environmentId, threadId);
  const openBrowserPreview = useOpenBrowserPreview(environmentId, threadId);
  const openDevicePreview = () =>
    navigation.push("ThreadDevicePreview", { environmentId, threadId });
  // apps/mobile shows these beside its floating working control; here they are header buttons.
  const headerActions = [
    ...(devicePreviewCount > 0
      ? [
          {
            id: "devices",
            title: m(
              msg`${plural({ count: devicePreviewCount }, { "=1": "View device", other: part`View ${{ count: devicePreviewCount }} devices` })}`,
            ),
            systemImage: "iphone",
          },
        ]
      : []),
    ...(browserTabCount > 0
      ? [
          {
            id: "browser",
            title: m(
              msg`${plural({ count: browserTabCount }, { "=1": "View browser", other: part`View ${{ count: browserTabCount }} browser tabs` })}`,
            ),
            systemImage: "globe",
          },
        ]
      : []),
    ...(cwd === null ? [] : [{ id: "files", title: m(msg("Files")), systemImage: "folder" }]),
  ];
  const { latestRun, runlessWorkStartedAt, activeWorkStartedAt } = useMemo(() => {
    if (projection === null)
      return { latestRun: null, runlessWorkStartedAt: null, activeWorkStartedAt: null };
    const latestRun = deriveThreadActivityRun(projection);
    const runtime = deriveThreadStructureRuntime(projection);
    const runlessWorkStartedAt = deriveRunlessWorkStartedAt(projection);
    return {
      latestRun,
      runlessWorkStartedAt,
      activeWorkStartedAt:
        resolveThreadWorkingStartedAt({ latestRun, runtime }) ?? runlessWorkStartedAt,
    };
  }, [projection]);
  // The native List owns its rows outside React; the feed builder reuses its unchanged prefix.
  useEffect(() => {
    const feed = buildThreadFeed(items, {
      ...(projection ? { attempts: projection.attempts, nodes: projection.nodes } : {}),
      cache: feedCache,
      resolve: m,
      locale,
    });
    const presented = deriveThreadFeedPresentation(
      feed,
      latestRun,
      expandedRuns,
      expandedGroups,
      activeWorkStartedAt,
      runlessWorkStartedAt !== null,
      feedCache,
      { toolCallVisibility: "showAll", revealedMessageId: null },
      m,
      locale,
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
      return {
        type: entryCellType(entry),
        key: entry.id,
        data: {
          entry,
          expandedRowIds: expandedIdsForEntry(entry, expandedRows),
          showAssistantMeta,
          compactionActive,
        },
      };
    };
    const listed: Array<ListItem<Rows>> = presented.map(toRow);
    if (hasMoreHistory || historyError !== null) {
      listed.unshift({
        type: "history",
        key: "history",
        data: {
          loading: historyLoading,
          error: historyError === null ? null : threadErrorText(historyError, m),
          hasMore: hasMoreHistory,
        },
      });
    }
    // Retaining row versions alone still queues a UIKit snapshot.
    if (
      rows.itemCount !== listed.length ||
      listed.some((item, index) => {
        const previous = rows.getItem(index);
        if (previous.type !== item.type || previous.key !== item.key) return true;
        if (previous.type === "history" || item.type === "history") {
          return (
            previous.type !== "history" ||
            item.type !== "history" ||
            !sameHistoryRow(previous, item)
          );
        }
        return !sameEntryRow(previous, item);
      })
    ) {
      if (rows.itemCount > 0 && isListScrolling()) {
        let cancelled = false;
        void waitForScrollIdle().then(() => {
          if (!cancelled) rows.replaceData(listed);
        });
        return () => {
          cancelled = true;
        };
      }
      rows.replaceData(listed);
    }
    // Pre-parse and warm-layout nearby assistant messages (newest first) off the scroll critical path.
    if (embedWidth > 0) {
      let prewarmed = 0;
      for (let index = presented.length - 1; index >= 0 && prewarmed < 30; index -= 1) {
        const entry = presented[index]!;
        if (
          entry.type === "message" &&
          entry.message.role === "assistant" &&
          !entry.message.streaming &&
          entry.message.text.trim().length > 0
        ) {
          prewarmMarkdown(entry.message.text, theme, m, { splitImages: true, width: embedWidth });
          prewarmed += 1;
        }
      }
    }
  }, [
    activeWorkStartedAt,
    embedWidth,
    expandedGroups,
    expandedRows,
    expandedRuns,
    feedCache,
    hasMoreHistory,
    historyError,
    historyLoading,
    items,
    latestRun,
    locale,
    m,
    projection,
    rows,
    runlessWorkStartedAt,
    theme,
  ]);

  const actions = useMemo<TimelineActions>(
    () => ({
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
    }),
    [environmentId, threadId, threadRef],
  );

  const timeline = useMemo(
    () => (
      <List
        dataSource={rows}
        renderers={renderers}
        estimatedItemSize={140}
        // UIKit insets top/bottom safe area; KeyboardInset covers the composer up to its top edge.
        contentPadding={{
          left: insets.left,
          right: insets.right,
          top: 8,
          bottom: 12,
        }}
        layout={{ flex: 1 }}
      />
    ),
    [rows, insets.left, insets.right],
  );

  return (
    <TimelineContext.Provider value={actions}>
      {/* Native keyboard avoidance: the composer (last child) rides the keyboard, the list gains inset. */}
      <KeyboardInset anchorsToEnd layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <NavigationBar
          minimization="automatic"
          title={{
            text: shell?.title ?? params.title,
            // A running git action shows here, like apps/mobile's progress toast.
            subtitle:
              gitMenu.busy ??
              (environmentLabel !== undefined
                ? `${params.subtitle} · ${environmentLabel}`
                : params.subtitle),
          }}
          menu={{
            title: gitMenu.title,
            items: [...gitMenu.items, ...terminalMenuItems, ...threadMenuItems],
          }}
          {...(headerActions.length === 0
            ? {}
            : {
                actions: {
                  items: headerActions,
                  onSelect: (id) => {
                    if (id === "devices") openDevicePreview();
                    else if (id === "browser") openBrowserPreview();
                    else navigation.push("ThreadFiles", { environmentId, threadId });
                  },
                },
              })}
        />
        {timeline}
        <ThreadBrowserFloat
          environmentId={environmentId}
          threadId={threadId}
          enabled={serverBrowserEnabled}
          onOpen={openBrowserPreview}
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
              <ThreadInlineWorkflowCards threadRef={threadRef} />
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
