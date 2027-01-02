import {
  type CaptainStatus,
  canRemoveFromCaptain,
  captainCounts,
  composerQuestions,
  captainStatus,
  captainStatusText,
  selectCaptainConversation,
} from "@t3tools/client-runtime/state/captain";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { resolveThreadRequest } from "@t3tools/client-runtime/state/thread-status";
import { cutOffRun } from "@t3tools/client-runtime/state/thread-history-merge";
import { hasPendingMergeBack } from "@t3tools/client-runtime/state/thread-workflows";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import {
  resolveThreadWorkingStartedAt,
  type ThreadStructure,
  threadRuntimeCanArchive,
} from "@t3tools/client-runtime/state/models";
import {
  threadCanChangeProject,
  threadHandoffClosesComposer,
} from "@t3tools/client-runtime/state/peerLinks";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  finishThreadMessageJump,
  pendingThreadMessageJump,
  subscribeThreadMessageJump,
  threadMessageJumpStep,
} from "@t3tools/client-runtime/thread-message-jump";
import {
  connectionRetryLabel,
  connectionUnavailableLabel,
  projectThreadContentPresentation,
  threadSyncStatusLabel,
} from "@t3tools/client-runtime/thread-connection-status";
import { iosThreadMenuTitle } from "@t3tools/client-runtime/mobile-thread-title";
import { resolveProjectDisplayTitle } from "@t3tools/client-runtime/state/project-grouping";
import { scratchProjectDefaultLabel } from "@t3tools/client-runtime/state/scratch-project-title";
import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import {
  type EnvironmentProject,
  SYNCING_SHOW_DELAY_MS,
} from "@t3tools/client-runtime/state/shell";
import {
  backgroundWorkRefusedRunId,
  deriveProviderSubagentStatus,
  deriveRunlessWorkStartedAt,
  deriveThreadActivityRun,
  deriveThreadRuntime,
  deriveThreadStructureRuntime,
  formatModelSelectionEffort,
  isBackgroundWorkRefusal,
  threadRuntimeHasInterruptibleRun,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadStatus,
  threadErrorText,
} from "@t3tools/client-runtime/state/threads";
import { workspacePreparationRetryRunIds } from "@t3tools/client-runtime/state/turn-item-presentation";
import {
  buildThreadFeed,
  createThreadFeedCache,
  createWorkRowCopyCoordinator,
  type ThreadFeedCache,
  deriveThreadFeedPresentation,
  failedFeedRunIds,
  feedReplyIsInProgress,
  isContextCompactionActivityGroup,
  terminalAnswerIds,
  type ThreadFeedEntry,
  type ThreadFeedLatestRun,
  type WorkRowCopyCoordinator,
  threadFeedRunIsUnsettled,
  workGroupDetailsId,
} from "@t3tools/client-runtime/work-log/thread-feed";
import { resolveUserMessageGrouping } from "@t3tools/client-runtime/user-message";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadGuestMessage } from "@t3tools/contracts/guestShare";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import { formatModelSlugName } from "@t3tools/shared/model";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { appThreadOpens } from "@t3tools/client-runtime/state/thread-search";
import { createThreadVisitTracker } from "@t3tools/client-runtime/state/thread-visits";
import * as Atom from "effect/reactivity/Atom";
import { msg, part, plural } from "gt-i18n";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import {
  ListDataSource,
  List,
  type ListItem,
  type ListRenderers,
  Text,
  View,
} from "nitro-ui-renderer";

import { type MessageResolver, m as mNow, useLocale, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import { environmentCatalog } from "../../state/environmentCatalog.ts";
import { useDelayedStatus } from "../../lib/useDelayedStatus.ts";
import { reviewPrompt } from "../appStore/reviewPrompt.ts";
import {
  SplitInspector,
  type SplitInspectorConfig,
  useCanUseInspectorSheet,
  useCanUseSplitInspector,
  useOptionalSplitView,
} from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useDeviceSupportEnabled, useThreadDevicePreviewCount } from "../../state/device.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { usePromptSuggestion } from "./usePromptSuggestion.ts";
import { useCanMoveThreads } from "../../state/peerLinks.ts";
import { useServerBrowserEnabled, useThreadServerBrowserTabCount } from "../../state/preview.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import {
  environmentSession,
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import { shellEnvironment } from "../../state/shell.ts";
import {
  resumeThreadRun,
  stopThread,
  useComposerNotice,
  useThreadRunControls,
} from "../../state/threadRun.ts";
import {
  editQueuedReply,
  type PendingThreadMessage,
  retireDeliveredReplies,
  threadPendingMessageAtom,
  threadPendingRepliesAtom,
} from "../../state/threadOutbox.ts";
import {
  captainRequestThreadsAtom,
  composerSettingsAtom,
  environmentProjects,
  environmentThreadDetails,
  environmentThreadShells,
  projectAtomOrNone,
  runningCaptainAtom,
  threadActiveAgentCountAtom,
  threadEnvironment,
  threadSendsInFlightAtom,
  threadStateAtom,
  unconfirmedEnvironmentAtom,
} from "../../state/threads.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { vcsEnvironment } from "../../state/vcs.ts";
import { notifyClipboardWriteStart, subscribeClipboardWriteStart } from "../../platform/native.ts";
import { useIOSChromePosture } from "../../ui/chromePosture.ts";
import { appearanceTypographyAtom } from "../../ui/fonts.ts";
import { GlassSurface } from "../../ui/GlassSurface.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { KeyboardInset } from "../../ui/KeyboardInset.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { type Theme, useTheme } from "../../ui/theme.ts";
import {
  confirm,
  copyText,
  isListScrolling,
  showAlert,
  waitForScrollIdle,
} from "../../ui/uikit.ts";
import { BrowserPreviewScreen, useOpenBrowserPreview } from "../browser/BrowserPreviewScreen.tsx";
import { LocalPreviewScreen } from "../browser/LocalPreviewScreen.tsx";
import { ThreadBrowserFloat } from "../browser/ThreadBrowserFloat.tsx";
import { DevicePreviewScreen } from "../devices/DevicePreviewScreen.tsx";
import { ThreadFilesInspectorPane } from "../files/FilesScreen.tsx";
import { useThreadWorkspace } from "../files/threadWorkspace.ts";
import { useHardwareKeyboardCommand } from "../keyboard/hardwareKeyboardCommands.ts";
import { prewarmMarkdown } from "../markdown/Markdown.tsx";
import { PendingReviewComments } from "../review/PendingReviewComments.tsx";
import { ThreadReviewScreen } from "../review/ThreadReviewScreen.tsx";
import { reconnectEnvironment } from "../settings/environmentActions.ts";
import { settingsTargetsAtom } from "../settings/EnvironmentPicker.tsx";
import { ThreadTerminalScreen } from "../terminal/ThreadTerminalScreen.tsx";
import { useThreadTerminalMenu } from "../terminal/useThreadTerminalMenu.ts";
import { CaptainRequests } from "./CaptainRequests.tsx";
import { CaptainWorkerBar } from "./CaptainWorkerBar.tsx";
import { ChildThreadApprovals } from "./ChildThreadApprovals.tsx";
import { ArtifactTemplateCard, renderArtifactTemplate } from "./ArtifactTemplateCard.tsx";
import {
  appendComposerTemplate,
  Composer,
  insertComposerCitation,
  useComposerQuoteLocked,
} from "./Composer.tsx";
import { useThreadContentInsets, useTimelineEmbedWidth } from "./embedWidth.ts";
import { GitOverviewScreen } from "./git/GitOverviewScreen.tsx";
import { useThreadGitMenu } from "./git/useThreadGitMenu.ts";
import { useThreadTitleMenu } from "./useThreadTitleMenu.ts";
import { LinkedThreadScreen } from "./LinkedThreadScreen.tsx";
import { threadLinkStep } from "./messageLinks.ts";
import { ProviderSubagentBar } from "./ProviderSubagentBar.tsx";
import { QueuedPill } from "./QueueSheet.tsx";
import { PendingApprovalCard } from "./RequestCards.tsx";
import { ThreadAgentsScreen, useThreadHasSubagents } from "./ThreadAgentsScreen.tsx";
import {
  ThreadInspectorPreviewContext,
  type ThreadInspectorPreviewTarget,
} from "./threadInspectorContext.ts";
import { BackgroundWorkLines } from "./ThreadBackgroundWorkScreen.tsx";
import { ThreadGuestShareBar, useThreadGuestShare } from "./ThreadGuestShareBar.tsx";
import { useCanShareWithGuest } from "./ThreadGuestShareScreen.tsx";
import { ThreadHandoffCard } from "./ThreadHandoffCard.tsx";
import {
  showThreadHostPressureNote,
  useThreadHostPressureNote,
} from "./ThreadHostPressureIcon.tsx";
import { PendingMergeBackRow } from "./ThreadHandoffRow.tsx";
import {
  ThreadLifecycleRow,
  type ThreadLifecycle,
  useThreadLifecycle,
} from "./ThreadLifecycleRow.tsx";
import { ThreadSideChatsRow } from "./ThreadSideChatsRow.tsx";
import { MissingWorkspaceCard } from "./ThreadWorkspaceSheet.tsx";
import { useCanMoveThreadWorkspace, useMissingWorkspace } from "./useThreadWorkspace.ts";
import {
  createRunFoldExpansionController,
  INITIAL_RUN_FOLD_EXPANSION_STATE,
  isRunFoldLoadFailed,
} from "./runFoldExpansion.ts";
import { moveThreadToCaptain } from "./threadCaptainActions.ts";
import { threadStreamHaptics } from "./threadStreamHaptics.ts";
import {
  automationRowId,
  isAutomationMessage,
  LoadEarlier,
  CaptainStatusRow,
  PendingGuestMessageRow,
  type TimelineActions,
  TimelineContext,
  TimelineEntry,
  type TimelineRow,
} from "./Timeline.tsx";
import { UsageLimitRecoveryCard } from "./UsageLimitRecoveryCard.tsx";
import {
  syncWorktreeSetupDetails,
  useWorktreeSetup,
  WorktreePreparingHeader,
  WorktreeSetupCard,
  type WorktreeSetupCardProps,
  worktreeSetupHandedOff,
} from "./WorktreeSetupCard.tsx";
import { resolveWorktreeSetupAnchorIndex } from "./worktreeSetupState.ts";

// UIKit reuses a cell only for items of its type. One type per entry kind hands a scrolled-in
// message a cell that already holds a message tree, so React updates it instead of rebuilding
// every native view (markdown text views included) on the main thread.
const ENTRY_CELL_TYPES = [
  "user-message",
  "automation-message",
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

interface JumpAnchor {
  readonly type: EntryCellType;
  readonly key: string;
  readonly alignment: number;
  readonly sourceId: MessageId;
  readonly lastUserMessageKey: string | undefined;
}

/**
 * The thought opened from a live group's preview. Once its group closes `rowId` is null, which
 * still keeps an older anchor from moving the list back.
 */
interface ThoughtAnchor {
  readonly groupId: string;
  readonly rowId: string | null;
  readonly lastUserMessageKey: string | undefined;
}

const thoughtCellKey = (groupId: string) => `${workGroupDetailsId(groupId)}:thought`;

type ActivityGroupEntry = Extract<ThreadFeedEntry, { type: "activity-group" }>;

// Cells are skipped while their entry is the same object, so an unchanged group keeps its split.
const thoughtSplits = new WeakMap<
  ActivityGroupEntry,
  { readonly rowId: string; readonly cells: ReadonlyArray<ActivityGroupEntry> }
>();

/** The list can only hold whole cells in view, so an opened thought starts a cell of its own. */
function splitAtThought(
  entry: ActivityGroupEntry,
  groupId: string,
  rowId: string,
): ReadonlyArray<ActivityGroupEntry> {
  const known = thoughtSplits.get(entry);
  if (known?.rowId === rowId) return known.cells;
  const index = entry.activities.findIndex((activity) => activity.id === rowId);
  const thought = {
    ...entry,
    id: thoughtCellKey(groupId),
    activities: entry.activities.slice(index),
  };
  const before = {
    ...entry,
    activities: entry.activities.slice(0, index),
    continuesWorkLog: true as const,
  };
  const cells = index < 0 ? [entry] : index === 0 ? [thought] : [before, thought];
  thoughtSplits.set(entry, { rowId, cells });
  return cells;
}

function entryCellType(entry: TimelineRow["entry"]): EntryCellType {
  switch (entry.type) {
    case "message":
      if (entry.message.role !== "user") return "assistant-message";
      return isAutomationMessage(entry.message) ? "automation-message" : "user-message";
    case "run-fold":
    case "thinking":
    case "work-toggle":
    case "activity-group":
    case "sent-message":
      return entry.type;
    case "viewed-images":
    case "html-render":
    case "home-widget":
    case "mcp-app":
      return "embed";
    default:
      return "entry";
  }
}

type Rows = { [Type in EntryCellType]: TimelineRow } & {
  history: { readonly loading: boolean; readonly error: string | null; readonly hasMore: boolean };
  worktreeSetup: { readonly setup: WorktreeSetupCardProps | null; readonly chipCarried: boolean };
  pendingGuest: { readonly guestName: string; readonly message: ThreadGuestMessage };
  captainStatus: {
    readonly kind: CaptainStatus["kind"];
    readonly needsYou: boolean;
    readonly text: string;
  };
  mergeBack: null;
  lifecycle: { readonly threadRef: ScopedThreadRef; readonly lifecycle: ThreadLifecycle };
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
  left.data.continuesSteer === right.data.continuesSteer &&
  left.data.compactionActive === right.data.compactionActive &&
  left.data.foldLoadFailed === right.data.foldLoadFailed &&
  left.data.worktreeSetupFold?.snapshot === right.data.worktreeSetupFold?.snapshot &&
  left.data.worktreeSetupFold?.turnStarted === right.data.worktreeSetupFold?.turnStarted &&
  left.data.dimmed === right.data.dimmed &&
  left.data.waiting === right.data.waiting &&
  left.data.editable === right.data.editable &&
  sameIds(left.data.expandedRowIds, right.data.expandedRowIds);

const sameHistoryRow = (
  left: { readonly data: Rows["history"] },
  right: { readonly data: Rows["history"] },
) =>
  left.data.loading === right.data.loading &&
  left.data.error === right.data.error &&
  left.data.hasMore === right.data.hasMore;

const sameWorktreeSetupRow = (
  left: { readonly data: Rows["worktreeSetup"] },
  right: { readonly data: Rows["worktreeSetup"] },
) =>
  left.data.setup?.snapshot === right.data.setup?.snapshot &&
  left.data.setup?.turnStarted === right.data.setup?.turnStarted &&
  left.data.chipCarried === right.data.chipCarried;

const samePendingGuestRow = (
  left: { readonly data: Rows["pendingGuest"] },
  right: { readonly data: Rows["pendingGuest"] },
) => left.data.guestName === right.data.guestName && left.data.message === right.data.message;

const sameCaptainStatusRow = (
  left: { readonly data: Rows["captainStatus"] },
  right: { readonly data: Rows["captainStatus"] },
) =>
  left.data.kind === right.data.kind &&
  left.data.needsYou === right.data.needsYou &&
  left.data.text === right.data.text;

const renderers = {
  ...(Object.fromEntries(ENTRY_CELL_TYPES.map((type) => [type, renderEntry])) as Record<
    EntryCellType,
    typeof renderEntry
  >),
  history: ({ item }: { readonly item: { readonly data: Rows["history"] } }) => (
    <LoadEarlier {...item.data} />
  ),
  worktreeSetup: ({ item }: { readonly item: { readonly data: Rows["worktreeSetup"] } }) =>
    item.data.setup === null ? (
      <WorktreePreparingHeader />
    ) : (
      <WorktreeSetupCard {...item.data.setup} chipCarried={item.data.chipCarried} />
    ),
  pendingGuest: ({ item }: { readonly item: { readonly data: Rows["pendingGuest"] } }) => (
    <PendingGuestMessageRow guestName={item.data.guestName} message={item.data.message} />
  ),
  captainStatus: ({ item }: { readonly item: { readonly data: Rows["captainStatus"] } }) => (
    <CaptainStatusRow {...item.data} />
  ),
  mergeBack: () => <PendingMergeBackRow />,
  lifecycle: ({ item }: { readonly item: { readonly data: Rows["lifecycle"] } }) => (
    <ThreadLifecycleRow {...item.data} />
  ),
} satisfies ListRenderers<Rows>;

const MAX_RETAINED_FEED_CACHES = 8;
const threadFeedCaches = new Map<string, ThreadFeedCache>();

/** Reuses a thread's feed cache across reopens, so a recently viewed thread rebuilds incrementally. */
function acquireThreadFeedCache(threadRef: ScopedThreadRef): ThreadFeedCache {
  const key = `${threadRef.environmentId}:${threadRef.threadId}`;
  const existing = threadFeedCaches.get(key);
  if (existing !== undefined) {
    threadFeedCaches.delete(key);
    threadFeedCaches.set(key, existing);
    return existing;
  }
  if (threadFeedCaches.size >= MAX_RETAINED_FEED_CACHES) {
    threadFeedCaches.delete(threadFeedCaches.keys().next().value!);
  }
  const created = createThreadFeedCache();
  threadFeedCaches.set(key, created);
  return created;
}

const sameIds = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left === right ||
  (left.length === right.length && left.every((id, index) => id === right[index]));

const NO_REQUEST_THREADS_ATOM = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([]);
const NO_EXPANDED_ROWS: ReadonlyArray<string> = [];
const NO_APPROVALS: ReadonlyArray<never> = [];

/** A new thread's first message as its feed row, until the server lists the real one. */
function pendingMessageEntry(pending: PendingThreadMessage): TimelineRow["entry"] {
  const local = pending.attachments.filter((file) => "path" in file);
  return {
    type: "message",
    id: pending.messageId,
    createdAt: pending.createdAt,
    pendingRecordings: local.filter((file) => voiceMessageDuration(file) !== null),
    pendingFiles: local.filter((file) => voiceMessageDuration(file) === null),
    message: {
      id: pending.messageId,
      role: "user",
      text: pending.text,
      attachments: pending.attachments.filter((file) => "type" in file),
      ...(pending.context ? { context: pending.context } : {}),
      runId: null,
      streaming: false,
      visibility: "local",
      sourceThreadId: pending.threadId,
      createdAt: pending.createdAt,
      updatedAt: pending.createdAt,
    },
  };
}

function expandedIdsForEntry(
  entry: ThreadFeedEntry,
  expandedRows: ReadonlySet<string>,
): ReadonlyArray<string> {
  if (expandedRows.size === 0) return NO_EXPANDED_ROWS;
  if (entry.type === "message") {
    const rowId = automationRowId(entry.message.id);
    return expandedRows.has(rowId) ? [rowId] : NO_EXPANDED_ROWS;
  }
  if (entry.type !== "activity-group") return NO_EXPANDED_ROWS;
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

type ThreadInspectorMode =
  | "files"
  | "git"
  | "review"
  | "terminal"
  | "agents"
  | "browser"
  | "device"
  | "preview";

export type ThreadInspectorPreviewProps = DetailRoutes["Thread"] & {
  readonly onMaximize: () => void;
  readonly onBackToAgents?: () => void;
};

const RECONNECT_ERROR_DELAY_MS = 5_000;

/**
 * apps/mobile's thread status: what the header says while the environment reconnects or the
 * messages check in, and the label above the composer when it is not connecting at all. A thread
 * that reads live can still be behind while its socket has not answered since the app came back.
 */
function useThreadStatus(threadRef: ScopedThreadRef, hasDetail: boolean) {
  const { environmentId, threadId } = threadRef;
  const m = useMessages();
  const { status, failed } = useAtomValue(threadStateAtom(environmentId, threadId), selectSync);
  const unconfirmed = useAtomValue(unconfirmedEnvironmentAtom(environmentId));
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const connection = presentation?.connection ?? null;
  // A thread whose environment is gone closes by itself; until then it has no connection to report.
  const phase = connection?.phase ?? "connected";
  const retrying = phase === "connecting" || phase === "reconnecting";
  const failedAttempt = retrying && connection !== null && connection.error !== null;
  // Each attempt clears and sets the error again, so only one that lasts changes the label.
  const retryError = useDelayedStatus(
    `${environmentId}:${failedAttempt}`,
    failedAttempt ? "failed" : null,
    RECONNECT_ERROR_DELAY_MS,
  );
  // A machine that keeps failing to answer is as good as disconnected, though it is still retried.
  const settledPhase = retryError === null ? phase : "available";
  const connectionLabel = connectionRetryLabel(
    {
      connectionError: retryError,
      connectionState: phase,
      connectionAwaitingApproval: connection?.awaitingApproval === true,
    },
    m,
  );
  const content = projectThreadContentPresentation(
    {
      hasDetail,
      detailError: null,
      detailDeleted: status === "deleted",
      connectionState: settledPhase,
    },
    m,
  );
  const syncLabel =
    connectionLabel === null && (phase === "connected" || !hasDetail || failed)
      ? threadSyncStatusLabel(
          unconfirmed && status === "live" ? "synchronizing" : status,
          content.kind,
          failed,
          m,
        )
      : null;
  const key = `${environmentId}:${threadId}`;
  const shownConnection = useDelayedStatus(key, connectionLabel);
  const shownSync = useDelayedStatus(key, syncLabel, SYNCING_SHOW_DELAY_MS);
  return {
    headerLabel: shownConnection ?? shownSync,
    syncingMessages: shownConnection === null && shownSync !== null && hasDetail && !failed,
    // The environment's page has the error; a raw one does not fit one line.
    unavailableLabel: connectionUnavailableLabel(
      {
        connectionError: null,
        connectionState: settledPhase,
        environmentLabel: presentation?.entry.target.label ?? null,
      },
      m,
    ),
    uncached: content.kind === "unavailable" ? content : null,
  };
}

// Held while equal, so a streamed update does not render the screen.
const selectSync = (() => {
  const values = new Map<string, { readonly status: EnvironmentThreadStatus; failed: boolean }>();
  return (result: Atom.Type<ReturnType<typeof threadStateAtom>>) => {
    const state = AsyncResult.getOrElse(result, () => EMPTY_ENVIRONMENT_THREAD_STATE);
    const failed = Option.isSome(state.error);
    const key = `${state.status}:${failed}`;
    let value = values.get(key);
    if (value === undefined) values.set(key, (value = { status: state.status, failed }));
    return value;
  };
})();

/** apps/mobile's floating connection status: why the thread is not updating; a tap reconnects. */
function ThreadConnectionPill(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { environmentId, label } = props;
  if (label === null) return null;
  return (
    <View layout={{ alignItems: "center" }}>
      <Pressable
        onPress={() => reconnectEnvironment(environmentId)}
        accessibilityTitle={`${label}. ${m(msg("Reconnect"))}`}
      >
        <GlassSurface
          cornerRadius={22}
          interactive
          layout={{
            height: 44,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 12,
            paddingRight: 12,
          }}
        >
          <Icon name="wifi.slash" size={13} color={theme.foreground} />
          <Text fontSize={12} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
            {label}
          </Text>
        </GlassSurface>
      </Pressable>
    </View>
  );
}

// apps/mobile's createScreenVisitTracker: a result that lands in the background or under another
// screen is still unread, and its phone alert must go out.
function createScreenVisitTracker(screen: {
  readonly isFocused: () => boolean;
  readonly addListener: (type: "focus" | "blur", listener: () => void) => () => void;
}) {
  return createThreadVisitTracker({
    threadOpens: appThreadOpens,
    threadShellAtom: environmentThreadShells.threadShellAtom,
    sessionGenerationAtom: environmentCatalog.sessionGenerationAtom,
    visit: threadEnvironment.visit,
    viewingAtom: Atom.make((get) => {
      const isViewed = () => screen.isFocused() && currentAppState() === "active";
      const update = () => get.setSelf(isViewed());
      get.addFinalizer(onAppStateChange(update));
      get.addFinalizer(screen.addListener("focus", update));
      get.addFinalizer(screen.addListener("blur", update));
      return isViewed();
    }).pipe(Atom.withLabel("nitro:thread-viewed")),
  });
}

export function ThreadScreen(props?: { readonly inspectorPreview?: ThreadInspectorPreviewProps }) {
  const theme = useTheme();
  const bottomInset = useBottomInset();
  const contentSides = useThreadContentInsets();
  const posture = useIOSChromePosture();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const routeParams = useRoute().params as DetailRoutes["Thread"];
  const inspectorPreview = props?.inspectorPreview;
  const params = inspectorPreview ?? routeParams;
  const { environmentId, threadId } = params;
  const canUseInspectorColumn = useCanUseSplitInspector() && inspectorPreview === undefined;
  const canUseInspector = useCanUseInspectorSheet() && inspectorPreview === undefined;
  const split = useOptionalSplitView();
  const [chosenInspectorMode, setChosenInspectorMode] = useState<ThreadInspectorMode | null>(null);
  const [inspectorTerminalId, setInspectorTerminalId] = useState<string | undefined>(undefined);
  const [previewTarget, setPreviewTarget] = useState<ThreadInspectorPreviewTarget | null>(null);
  const environmentLabel = useAtomValue(
    settingsTargetsAtom,
    (targets) => targets.find((entry) => entry.environmentId === environmentId)?.label,
  );
  const [threadRef] = useState<ScopedThreadRef>(() => ({ environmentId, threadId }));
  useAtomMount(threadStreamHaptics(threadRef));

  const thread = useAtomValue(environmentThreadDetails.threadOutlineAtom(threadRef));
  const { headerLabel, syncingMessages, unavailableLabel, uncached } = useThreadStatus(
    threadRef,
    thread !== null,
  );
  const shell = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef));
  const titleMenu = useThreadTitleMenu(environmentId, inspectorPreview ? null : shell);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const requests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const approval = requests?.approvals[0] ?? null;
  const questions = requests?.userInputs ?? [];
  const userInput = (shell?.captain ? composerQuestions(questions) : questions)[0] ?? null;
  const runControls = useThreadRunControls(threadRef);
  const guestShare = useThreadGuestShare(threadRef);

  // This screen shows one thread of one environment for its lifetime, so the run names the target.
  const confirmedStopRunIds = useRef(new Set<RunId>());
  const stop = async () => {
    const runId = runControls.interruptibleRunId;
    if (runId === null) return;
    if (!confirmedStopRunIds.current.has(runId)) {
      const confirmed = await confirm({
        title: m(msg("Stop agent?")),
        message: m(msg`Stop ${{ label: shell?.title ?? params.title }}?`),
        confirmText: m(msg({ context: "verb, confirm button" })`Stop`),
        destructive: true,
      });
      if (!confirmed) return;
      // The run can end, or another start, while the alert is up.
      const current = appAtomRegistry.get(environmentThreadDetails.threadAtom(threadRef));
      const runtime = current === null ? null : deriveThreadRuntime(current.projection);
      if (!threadRuntimeHasInterruptibleRun(runtime) || runtime?.activeRunId !== runId) return;
      confirmedStopRunIds.current.add(runId);
    }
    void stopThread(threadRef, runId);
  };
  const missingWorkspace = useMissingWorkspace(shell);
  const resume = async () => {
    if (missingWorkspace !== null) return;
    const result = await resumeThreadRun(
      threadRef,
      appAtomRegistry.get(composerSettingsAtom(threadRef)).modelSelection ?? null,
    );
    if (result?._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    if (isBackgroundWorkRefusal(error)) {
      showBackgroundWork();
      return;
    }
    // The composer already says that this connection cannot control the task.
    const session = appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId));
    if (sessionDeniesScope(session, AuthOrchestrationOperateScope)) return;
    void showAlert(
      m(msg("Could not resume thread")),
      errorDisplayMessage(error, m) ?? m(msg("Try again.")),
    );
  };

  const projectId = shell?.projectId ?? thread?.projection.thread.projectId ?? null;
  const project = useAtomValue(projectAtomOrNone(environmentId, projectId));
  const projectGroupingMode = useAtomValue(preferencesAtom, (p) => p.projectGroupingMode);
  const m = useMessages();
  // A stable selector runs once per change to the project list, not once per render.
  const selectProjectTitle = useCallback(
    (projects: ReadonlyArray<EnvironmentProject>) =>
      project === null
        ? null
        : (scratchProjectDefaultLabel(project, m) ??
          resolveProjectDisplayTitle(project, projects, {
            sidebarProjectGroupingMode: projectGroupingMode,
            sidebarProjectGroupingOverrides: {},
          })),
    [m, project, projectGroupingMode],
  );
  // The route's subtitle stands in until the project reaches this client.
  const projectTitle =
    useAtomValue(environmentProjects.projectsAtom, selectProjectTitle) ?? params.subtitle;

  // The tracker follows focus and the app state itself, so returning is not a new open, and a
  // result that lands while the thread is on screen is read.
  const [threadVisitTracker] = useState(() => createScreenVisitTracker(navigation));
  useAtomMount(threadVisitTracker(inspectorPreview === undefined ? threadRef : null));

  const focused = useIsFocused();
  const shellRun = shell?.latestRun ?? null;
  useEffect(() => {
    if (focused && inspectorPreview === undefined) reviewPrompt.threadShown(shellRun);
  }, [focused, inspectorPreview, shellRun]);

  useEffect(() => {
    if (projectId === null) return;
    const project = appAtomRegistry.get(
      environmentProjects.projectAtom({ environmentId, projectId }),
    );
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
    if (
      project === null ||
      config === null ||
      isScratchProject(project, config.scratchWorkspaceRoot)
    ) {
      return;
    }
    const last = readPreferences().lastThreadProject;
    if (last?.environmentId === environmentId && last.projectId === projectId) return;
    void savePreferences({ lastThreadProject: { environmentId, projectId } });
  }, [environmentId, projectId]);

  const projection = thread?.projection ?? null;
  const promptSuggestion = usePromptSuggestion(environmentId, shell, projection?.runs ?? []);
  const isProviderSubagent = shell !== null && isProviderNativeSubagentThread(shell.source);
  const runningCaptain = useAtomValue(runningCaptainAtom(threadRef));
  const isCaptain = shell?.captain != null;
  const captainRequestThreads = useAtomValue(
    isCaptain ? captainRequestThreadsAtom(threadRef) : NO_REQUEST_THREADS_ATOM,
  );
  const counts =
    shell === null
      ? { asks: false, needsYou: 0, working: 0 }
      : captainCounts(shell, captainRequestThreads);
  const handoffClosesComposer = shell !== null && threadHandoffClosesComposer(shell.handoff);
  const canMoveThreads = useCanMoveThreads(environmentId);
  const canMoveWorkspace =
    useCanMoveThreadWorkspace(environmentId) &&
    shell !== null &&
    shell.archivedAt === null &&
    threadCanChangeProject(shell);
  const hostPressure = useThreadHostPressureNote(environmentId, threadId);

  const { cwd } = useThreadWorkspace(threadRef);
  const activeInspectorMode: ThreadInspectorMode = (() => {
    if (chosenInspectorMode !== null) {
      if (chosenInspectorMode === "files" && cwd === null) return "git";
      if (chosenInspectorMode === "preview" && previewTarget === null) {
        return cwd === null ? "git" : "files";
      }
      return chosenInspectorMode;
    }
    return cwd === null ? "git" : "files";
  })();

  const openInspectorMode = useCallback(
    (mode: ThreadInspectorMode) => {
      if (!canUseInspector || split === null) return;
      setChosenInspectorMode(mode);
      split.showInspector();
    },
    [canUseInspector, split],
  );
  const toggleInspectorMode = useCallback(
    (mode: ThreadInspectorMode) => {
      if (!canUseInspector || split === null) return;
      if (split.isInspectorVisible && activeInspectorMode === mode) {
        split.hideInspector();
      } else {
        setChosenInspectorMode(mode);
        split.showInspector();
      }
    },
    [activeInspectorMode, canUseInspector, split],
  );
  const openInspectorPreview = useCallback(
    (target: ThreadInspectorPreviewTarget) => {
      if (!canUseInspectorColumn || split === null) return;
      if (
        target.type === "thread" &&
        target.environmentId === environmentId &&
        target.threadId === threadId
      ) {
        split.hideInspector();
        return;
      }
      setPreviewTarget(target);
      setChosenInspectorMode("preview");
      split.showInspector();
    },
    [canUseInspectorColumn, environmentId, split, threadId],
  );

  const threadInspectorShortcuts = useMemo(
    () =>
      canUseInspectorColumn ? (["agents", "files", "terminal", "review"] as const) : ([] as const),
    [canUseInspectorColumn],
  );
  useHardwareKeyboardCommand(threadInspectorShortcuts, (command) => {
    if (!canUseInspectorColumn) return false;
    if (command === "agents") {
      toggleInspectorMode("agents");
      return true;
    }
    if (command === "files") {
      if (cwd === null) return false;
      toggleInspectorMode("files");
      return true;
    }
    if (command === "terminal") {
      toggleInspectorMode("terminal");
      return true;
    }
    if (command === "review") {
      toggleInspectorMode("review");
      return true;
    }
    return false;
  });

  const gitMenu = useThreadGitMenu({
    threadRef,
    projection,
    navigation,
    ...(canUseInspector
      ? {
          ...(canUseInspectorColumn ? { onOpenReview: () => openInspectorMode("review") } : {}),
          onOpenGitOverview: () => openInspectorMode("git"),
        }
      : {}),
  });
  const terminalMenuItems = useThreadTerminalMenu({
    threadRef,
    navigation,
    ...(canUseInspectorColumn
      ? {
          onOpenTerminal: (terminalId?: string) => {
            setInspectorTerminalId(terminalId);
            openInspectorMode("terminal");
          },
        }
      : {}),
  });
  const canShareWithGuest = useCanShareWithGuest(environmentId);
  const { totalCount: linkedPullRequests, hasOverflow: hasLinkedPullRequestOverflow } =
    gitMenu.linkedPullRequests;
  const hasSubagents = useThreadHasSubagents(threadRef);
  const openAgents = useCallback(() => {
    if (canUseInspectorColumn) toggleInspectorMode("agents");
    else navigation.push("ThreadAgents", threadRef);
  }, [canUseInspectorColumn, navigation, threadRef, toggleInspectorMode]);
  const hasDevin = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.availableEditors.includes("devin") === true,
  );
  const worktreePath = useAtomValue(environmentThreadDetails.worktreePathAtom(threadRef));
  // A thread bound for a worktree opens there or not at all, never in the project's own checkout.
  const requiresWorktreePath = useMemo(
    () =>
      projection === null ||
      projection.runs.findLast((run) => run.workspacePreparation !== undefined)
        ?.workspacePreparation?.type === "worktree",
    [projection],
  );
  const editorCwd = requiresWorktreePath ? (worktreePath ?? shell?.worktreePath ?? null) : cwd;
  const openInDevin = async () => {
    if (editorCwd === null || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
      return;
    }
    const result = await runAtomCommand(
      appAtomRegistry,
      shellEnvironment.openInEditor,
      { environmentId, input: { cwd: editorCwd, editor: "devin" } },
      { reportFailure: false },
    );
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    void showAlert(
      m(msg`Open in ${{ editor: "Devin" }}`),
      errorDisplayMessage(error, m) ?? String(error),
    );
  };

  const canContinueElsewhere =
    canMoveThreads &&
    shell !== null &&
    !isProviderSubagent &&
    shell.handoff?.state !== "departed" &&
    shell.handoff?.state !== "departing";

  const sideChats = useAtomValue(environmentThreadShells.sideChatsAtom(threadRef));
  const pendingSideChats = sideChats.filter(resolveThreadRequest);
  const backgroundTasks = shell?.pendingBackgroundTasks ?? [];
  const hasComposer = !isProviderSubagent && !handoffClosesComposer;
  // Work waiting on the user always shows its own line; the toggle is for the rest.
  const canShowBackground =
    hasComposer && backgroundTasks.some((task) => task.needsUserAction !== true);
  const canShowSideChats = hasComposer && sideChats.length > pendingSideChats.length;
  const [accessory, setAccessory] = useState<"side-chats" | "background" | null>(null);
  if (
    (accessory === "side-chats" && !canShowSideChats) ||
    (accessory === "background" && !canShowBackground)
  ) {
    setAccessory(null);
  }
  // A refused message says to press Stop, which only the background line has.
  const refusedRunId = canShowBackground ? backgroundWorkRefusedRunId(shell) : null;
  const [seenRefusedRunId, setSeenRefusedRunId] = useState<string | null>(null);
  if (refusedRunId !== seenRefusedRunId) {
    setSeenRefusedRunId(refusedRunId);
    if (refusedRunId !== null) setAccessory("background");
  }
  const showBackgroundWork = useCallback(() => setAccessory("background"), []);
  // So does a refused message that came back to the composer.
  const notice = useComposerNotice(threadRef);
  const [seenNotice, setSeenNotice] = useState<typeof notice>(null);
  if (notice !== seenNotice) {
    setSeenNotice(notice);
    if (notice?.blockedByBackgroundWork) setAccessory("background");
  }
  const hideAccessory = useCallback(() => setAccessory(null), []);
  const activityMenuItems = [
    ...(canShowSideChats
      ? [
          {
            id: "thread-side-chats",
            title: m(msg("Side chats")),
            icon: "bubble.left.and.bubble.right",
            selected: accessory === "side-chats",
            onPress: () => setAccessory(accessory === "side-chats" ? null : "side-chats"),
          },
        ]
      : []),
    ...(canShowBackground
      ? [
          {
            id: "thread-background-work",
            title: m(msg("Background work")),
            icon: "terminal",
            selected: accessory === "background",
            onPress: () => setAccessory(accessory === "background" ? null : "background"),
          },
        ]
      : []),
  ];

  // apps/mobile reaches these from its command palette and the thread row; Nitro has no palette.
  const threadMenuItems = [
    ...activityMenuItems,
    ...(hasDevin && editorCwd !== null
      ? [
          {
            id: "thread-open-in-devin",
            title: m(msg`Open in ${{ editor: "Devin" }}`),
            icon: "desktopcomputer",
            ...(environmentLabel === undefined ? {} : { subtitle: environmentLabel }),
            disabled: !canOperate,
            onPress: () => void openInDevin(),
          },
        ]
      : []),
    ...(hasSubagents
      ? [
          {
            id: "thread-agents",
            title: isCaptain ? m(msg("Threads")) : m(msg("Agents")),
            icon: "person.2",
            onPress: openAgents,
          },
        ]
      : []),
    ...(linkedPullRequests > 0 && !hasLinkedPullRequestOverflow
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
    ...(canMoveWorkspace
      ? [
          {
            id: "thread-move-workspace",
            title: m(msg("Move to project…")),
            icon: "folder",
            disabled: !threadRuntimeCanArchive(shell.runtime),
            onPress: () => navigation.push("ThreadWorkspace", { ...threadRef, mode: "project" }),
          },
        ]
      : []),
    ...(canContinueElsewhere
      ? [
          {
            id: "thread-handoff",
            title: m(msg("Continue on another machine")),
            icon: "arrow.up.right",
            disabled: !threadRuntimeCanArchive(shell.runtime),
            onPress: () => navigation.push("ThreadHandoff", threadRef),
          },
        ]
      : []),
  ];
  const serverBrowserEnabled = useServerBrowserEnabled(environmentId);
  const browserTabCount = useThreadServerBrowserTabCount({
    environmentId,
    threadId,
    enabled: serverBrowserEnabled,
  });
  const deviceSupportEnabled = useDeviceSupportEnabled(environmentId);
  const devicePreviewCount = useThreadDevicePreviewCount({
    environmentId,
    threadId,
    enabled: deviceSupportEnabled,
  });
  const openBrowserPreviewScreen = useOpenBrowserPreview(environmentId, threadId);
  const openBrowserPreview = () => {
    if (canUseInspectorColumn) toggleInspectorMode("browser");
    else openBrowserPreviewScreen();
  };
  const openDevicePreview = () => {
    if (canUseInspectorColumn) toggleInspectorMode("device");
    else navigation.push("ThreadDevicePreview", { environmentId, threadId });
  };
  const previewRevision =
    previewTarget === null
      ? ""
      : previewTarget.type === "localPreview"
        ? `local:${previewTarget.environmentId}:${previewTarget.url}`
        : previewTarget.type === "linkedThread"
          ? `linked:${previewTarget.viaEnvironmentId}:${previewTarget.environmentId}:${previewTarget.threadId}:${previewTarget.fromAgents ? "agents" : ""}`
          : `thread:${previewTarget.environmentId}:${previewTarget.threadId}:${previewTarget.fromAgents ? "agents" : ""}`;
  const shouldMountInspector =
    canUseInspector &&
    (canUseInspectorColumn || chosenInspectorMode !== null || split?.isInspectorVisible === true);
  const inspectorConfig: SplitInspectorConfig | null = !shouldMountInspector
    ? null
    : {
        active: activeInspectorMode,
        revision: `${cwd ?? ""}|${inspectorTerminalId ?? ""}|${previewRevision}`,
        panes: [
          ...(cwd === null
            ? []
            : [
                {
                  key: "files",
                  title: m(msg({ context: "screen title, workspace files" })`Files`),
                  render: () => (
                    <ThreadFilesInspectorPane
                      environmentId={environmentId}
                      threadId={threadId}
                      onSelectFile={(path) =>
                        navigation.push("ThreadFile", { environmentId, threadId, path })
                      }
                    />
                  ),
                },
              ]),
          {
            key: "git",
            title: m(msg({ context: "screen title" })`Git`),
            render: () => (
              <GitOverviewScreen
                inspector={{
                  environmentId,
                  threadId,
                  onReviewChanges: () => {
                    if (canUseInspectorColumn) {
                      openInspectorMode("review");
                    } else {
                      navigation.push("ThreadReview", { environmentId, threadId });
                    }
                  },
                }}
              />
            ),
          },
          {
            key: "review",
            title: m(msg({ context: "screen title, thread code review" })`Review`),
            render: () => (
              <ThreadReviewScreen
                inspector={{
                  environmentId,
                  threadId,
                  onMaximize: () => {
                    navigation.push("ThreadReview", { environmentId, threadId });
                  },
                }}
              />
            ),
          },
          {
            key: "terminal",
            title: m(msg({ context: "screen title" })`Terminal`),
            render: () => (
              <ThreadTerminalScreen
                inspector={{
                  environmentId,
                  threadId,
                  terminalId: inspectorTerminalId,
                  onSelectTerminalId: setInspectorTerminalId,
                  onMaximize: (activeTerminalId) => {
                    navigation.push("ThreadTerminal", {
                      environmentId,
                      threadId,
                      terminalId: activeTerminalId,
                    });
                  },
                  onClose: () => split?.hideInspector(),
                }}
              />
            ),
          },
          {
            key: "agents",
            title: m(msg("Agents")),
            render: () => (
              <ThreadInspectorPreviewContext.Provider
                value={canUseInspectorColumn ? openInspectorPreview : null}
              >
                <ThreadAgentsScreen
                  key={`${environmentId}:${threadId}`}
                  inspector={{ environmentId, threadId }}
                />
              </ThreadInspectorPreviewContext.Provider>
            ),
          },
          {
            key: "browser",
            title: m(msg({ context: "screen title" })`Browser`),
            headerShown: false,
            render: () => (
              <BrowserPreviewScreen
                inspector={{
                  environmentId,
                  threadId,
                  onClose: () => split?.hideInspector(),
                  onMaximize: (tabId) => {
                    navigation.push("ThreadBrowserPreview", {
                      environmentId,
                      threadId,
                      ...(tabId === null ? {} : { tabId }),
                    });
                  },
                }}
              />
            ),
          },
          {
            key: "device",
            title: m(msg({ context: "screen title" })`Devices`),
            headerShown: false,
            render: () => (
              <DevicePreviewScreen
                inspector={{
                  environmentId,
                  threadId,
                  onClose: () => split?.hideInspector(),
                  onMaximize: (deviceKey) => {
                    navigation.push("ThreadDevicePreview", {
                      environmentId,
                      threadId,
                      ...(deviceKey === null ? {} : { deviceKey }),
                    });
                  },
                }}
              />
            ),
          },
          ...(previewTarget === null
            ? []
            : [
                {
                  key: "preview",
                  title:
                    previewTarget.type === "localPreview"
                      ? m(msg({ context: "screen title" })`Browser`)
                      : (previewTarget.title ?? m(msg("Thread"))),
                  headerShown: previewTarget.type !== "localPreview",
                  render: () => {
                    if (previewTarget.type === "localPreview") {
                      return (
                        <LocalPreviewScreen
                          key={`${previewTarget.environmentId}:${previewTarget.url}`}
                          inspector={{
                            environmentId: previewTarget.environmentId,
                            url: previewTarget.url,
                            onClose: () => split?.hideInspector(),
                            onMaximize: (url) => {
                              navigation.push("ThreadLocalPreview", {
                                environmentId: previewTarget.environmentId,
                                url,
                              });
                            },
                          }}
                        />
                      );
                    }
                    if (previewTarget.type === "linkedThread") {
                      return (
                        <LinkedThreadScreen
                          key={`${previewTarget.viaEnvironmentId}:${previewTarget.environmentId}:${previewTarget.threadId}`}
                          inspector={{
                            viaEnvironmentId: previewTarget.viaEnvironmentId,
                            environmentId: previewTarget.environmentId,
                            threadId: previewTarget.threadId,
                            label: previewTarget.label,
                            ...(previewTarget.title === undefined
                              ? {}
                              : { title: previewTarget.title }),
                            ...(previewTarget.fromAgents
                              ? { onBackToAgents: () => openInspectorMode("agents") }
                              : {}),
                            onMaximize: () => {
                              navigation.push("LinkedThread", {
                                viaEnvironmentId: previewTarget.viaEnvironmentId,
                                environmentId: previewTarget.environmentId,
                                threadId: previewTarget.threadId,
                                label: previewTarget.label,
                                ...(previewTarget.title === undefined
                                  ? {}
                                  : { title: previewTarget.title }),
                              });
                            },
                          }}
                        />
                      );
                    }
                    return (
                      <ThreadScreen
                        key={`${previewTarget.environmentId}:${previewTarget.threadId}`}
                        inspectorPreview={{
                          environmentId: previewTarget.environmentId,
                          threadId: previewTarget.threadId,
                          title: previewTarget.title,
                          subtitle: "",
                          ...(previewTarget.fromAgents
                            ? { onBackToAgents: () => openInspectorMode("agents") }
                            : {}),
                          onMaximize: () => {
                            navigation.push("Thread", {
                              environmentId: previewTarget.environmentId,
                              threadId: previewTarget.threadId,
                              title: previewTarget.title,
                              subtitle: "",
                            });
                          },
                        }}
                      />
                    );
                  },
                },
              ]),
        ],
      };

  // apps/mobile shows these beside its floating working control; here they are header buttons.
  const headerActions = [
    ...(inspectorPreview?.onBackToAgents === undefined
      ? []
      : [
          {
            id: "back-to-agents",
            title: m(msg("Agents")),
            systemImage: "chevron.left",
          },
        ]),
    ...(inspectorPreview === undefined
      ? []
      : [
          {
            id: "maximize",
            title: m(msg("Expand")),
            systemImage: "arrow.up.left.and.arrow.down.right",
          },
        ]),
    ...(hostPressure === null
      ? []
      : [
          {
            id: "host-pressure",
            title: hostPressure.title,
            systemImage: "exclamationmark.triangle",
          },
        ]),
    ...(devicePreviewCount > 0 && inspectorPreview === undefined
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
    ...(browserTabCount > 0 && inspectorPreview === undefined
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
    ...(cwd === null || inspectorPreview !== undefined
      ? []
      : [
          { id: "files", title: m(msg("Files")), systemImage: "folder" },
          ...(Platform.OS === "android"
            ? [
                {
                  id: "git",
                  title: m(msg({ context: "screen title" })`Git`),
                  systemImage: "arrow.triangle.branch",
                },
                {
                  id: "terminal",
                  title: m(msg({ context: "screen title" })`Terminal`),
                  systemImage: "terminal",
                },
              ]
            : []),
        ]),
    ...(canUseInspectorColumn && cwd === null
      ? [{ id: "inspector", title: m(msg("Toggle inspector")), systemImage: "sidebar.right" }]
      : []),
  ];

  // Held while equal, so a tool call's start and finish renders the timeline pane alone.
  const selectActivity = useMemo(
    () => (projection: ThreadStructure | null) => {
      if (projection === null) {
        return {
          latestRun: null,
          runlessWorkStartedAt: null,
          activeWorkStartedAt: null,
          providerSubagentStatus: null,
        };
      }
      const latestRun = deriveThreadActivityRun(projection, providers ?? undefined);
      const runtime = deriveThreadStructureRuntime(projection);
      const runlessWorkStartedAt = deriveRunlessWorkStartedAt(projection);
      return {
        latestRun,
        runlessWorkStartedAt,
        activeWorkStartedAt:
          resolveThreadWorkingStartedAt({ latestRun, runtime }) ?? runlessWorkStartedAt,
        providerSubagentStatus: deriveProviderSubagentStatus(projection),
      };
    },
    [providers],
  );
  const { latestRun, runlessWorkStartedAt, activeWorkStartedAt, providerSubagentStatus } =
    useAtomValue(environmentThreadDetails.structureValueAtom(threadRef, selectActivity));

  const providerSubagentProvider =
    isProviderSubagent && shell
      ? (providers?.find((candidate) => candidate.instanceId === shell.modelSelection.instanceId) ??
        null)
      : null;
  const providerSubagentModel =
    providerSubagentProvider && shell
      ? (providerSubagentProvider.models.find(
          (candidate) => candidate.slug === shell.modelSelection.model,
        ) ?? null)
      : null;

  const title = shell?.title ?? params.title;
  // A running git action shows here, like apps/mobile's progress toast.
  const subtitle =
    gitMenu.busy ??
    headerLabel ??
    (environmentLabel !== undefined ? `${projectTitle} · ${environmentLabel}` : projectTitle);
  const header =
    titleMenu && Platform.OS === "ios" && !posture.startsWith("duo")
      ? iosThreadMenuTitle(
          title,
          subtitle,
          contentSides.contentWidth,
          headerActions.length + 1 + Number(terminalMenuItems.length > 0),
        )
      : { title, subtitle };

  const sideChatsShown = accessory === "side-chats" ? sideChats : pendingSideChats;
  const openThreadReview = useCallback(
    () =>
      canUseInspectorColumn
        ? openInspectorMode("review")
        : navigation.push("ThreadReview", { environmentId, threadId }),
    [canUseInspectorColumn, environmentId, navigation, openInspectorMode, threadId],
  );
  const openThread = useCallback(
    (target: ScopedThreadRef, targetTitle: string) => {
      const state = navigation.getState();
      if (
        inspectorPreview === undefined &&
        threadLinkStep(state.routes, state.index, target) === "pop"
      ) {
        navigation.goBack();
        return;
      }
      navigation.push("Thread", { ...target, title: targetTitle, subtitle: "" });
    },
    [inspectorPreview, navigation],
  );
  const runHandlersRef = useRef({ stop, resume });
  useLayoutEffect(() => {
    runHandlersRef.current = { stop, resume };
  });
  const stableStop = useCallback(() => runHandlersRef.current.stop(), []);
  const stableResume = useCallback(() => runHandlersRef.current.resume(), []);
  const composerApprovals =
    userInput === null ? (requests?.approvals ?? NO_APPROVALS) : NO_APPROVALS;
  const composerRun = useMemo(
    () => ({
      controls: runControls,
      userInput: approval === null ? userInput : null,
      approvals: composerApprovals,
      promptSuggestion: approval === null && userInput === null ? promptSuggestion : null,
      onStop: stableStop,
      onResume: stableResume,
    }),
    [
      approval,
      composerApprovals,
      promptSuggestion,
      runControls,
      stableResume,
      stableStop,
      userInput,
    ],
  );
  const composerAccessory = useMemo(
    () => (
      <>
        {shell && missingWorkspace ? (
          <MissingWorkspaceCard thread={shell} workspace={missingWorkspace} />
        ) : null}
        {shell ? <ThreadHandoffCard thread={shell} /> : null}
        {shell ? (
          <UsageLimitRecoveryCard
            key={shell.latestRun?.runId}
            thread={shell}
            environmentId={environmentId}
          />
        ) : null}
        {isCaptain ? (
          // The captain's own question takes the composer's place, so its threads' wait.
          userInput === null ? (
            <CaptainRequests threadRef={threadRef} onOpenThread={openThread} />
          ) : null
        ) : (
          <ChildThreadApprovals threadRef={threadRef} />
        )}
        {guestShare !== null ? (
          <ThreadGuestShareBar threadRef={threadRef} canOperateThread={canOperate} />
        ) : null}
        {sideChatsShown.length > 0 ? (
          <ThreadSideChatsRow
            sideChats={sideChatsShown}
            onClose={accessory === "side-chats" ? hideAccessory : null}
          />
        ) : null}
        {backgroundTasks.length > 0 ? (
          <BackgroundWorkLines
            threadRef={threadRef}
            canOperate={canOperate}
            showBackground={accessory === "background"}
            onClose={accessory === "background" ? hideAccessory : null}
          />
        ) : null}
        <ThreadConnectionPill environmentId={environmentId} label={unavailableLabel} />
        <QueuedPill target={threadRef} count={runControls.queuedCount} />
        <PendingReviewComments threadRef={threadRef} onOpenReview={openThreadReview} />
        {runningCaptain !== null && shell ? (
          <CaptainWorkerBar
            captainTitle={runningCaptain.title}
            onRemove={
              canOperate && canRemoveFromCaptain(shell.source, runningCaptain.id)
                ? () =>
                    void moveThreadToCaptain(threadRef, {
                      from: {
                        environmentId: runningCaptain.environmentId,
                        threadId: runningCaptain.id,
                      },
                    })
                : undefined
            }
            onOpenCaptain={() =>
              openThread(
                { environmentId: runningCaptain.environmentId, threadId: runningCaptain.id },
                runningCaptain.title,
              )
            }
          />
        ) : null}
        {approval ? (
          <PendingApprovalCard
            key={approval.requestId}
            threadRef={threadRef}
            approval={approval}
            canOperate={canOperate}
          />
        ) : null}
      </>
    ),
    [
      accessory,
      approval,
      backgroundTasks.length,
      canOperate,
      isCaptain,
      openThread,
      runningCaptain,
      userInput,
      environmentId,
      guestShare,
      hideAccessory,
      missingWorkspace,
      openThreadReview,
      runControls.queuedCount,
      shell,
      sideChatsShown,
      threadRef,
      unavailableLabel,
    ],
  );

  return (
    <ThreadInspectorPreviewContext.Provider
      value={canUseInspectorColumn ? openInspectorPreview : null}
    >
      {shouldMountInspector ? <SplitInspector config={inspectorConfig} /> : null}
      {/* Native keyboard avoidance: the composer (last child) rides the keyboard, the list gains inset. */}
      <KeyboardInset anchorsToEnd layout={{ flex: 1 }} style={{ background: theme.screen }}>
        <NavigationBar
          minimization="automatic"
          title={{
            text: header.title,
            subtitle: header.subtitle,
            ...(titleMenu ? { menu: titleMenu } : {}),
          }}
          {...(inspectorPreview !== undefined
            ? { menu: { title: m(msg("More actions")), items: activityMenuItems } }
            : {
                menus: [
                  {
                    id: "git",
                    title: gitMenu.title,
                    icon: "point.topleft.down.curvedto.point.bottomright.up",
                    items: [...gitMenu.items, ...threadMenuItems],
                  },
                  ...(terminalMenuItems.length === 0
                    ? []
                    : [
                        {
                          id: "terminal",
                          title: m(msg("Terminal")),
                          icon: "terminal",
                          items: terminalMenuItems,
                        },
                      ]),
                ],
              })}
          {...(headerActions.length === 0
            ? {}
            : {
                actions: {
                  items: headerActions,
                  onSelect: (id) => {
                    if (id === "back-to-agents") {
                      inspectorPreview?.onBackToAgents?.();
                    } else if (id === "maximize") {
                      inspectorPreview?.onMaximize();
                    } else if (id === "host-pressure" && hostPressure !== null) {
                      showThreadHostPressureNote(hostPressure);
                    } else if (id === "devices") {
                      openDevicePreview();
                    } else if (id === "browser") {
                      openBrowserPreview();
                    } else if (id === "git") {
                      if (canUseInspector) toggleInspectorMode("git");
                      else navigation.push("GitOverview", { environmentId, threadId });
                    } else if (id === "terminal") {
                      if (canUseInspectorColumn) toggleInspectorMode("terminal");
                      else navigation.push("ThreadTerminal", { environmentId, threadId });
                    } else if (id === "inspector") {
                      toggleInspectorMode(activeInspectorMode);
                    } else if (id === "files") {
                      if (canUseInspector) toggleInspectorMode("files");
                      else navigation.push("ThreadFiles", { environmentId, threadId });
                    }
                  },
                },
              })}
        />
        <ThreadTimelinePane
          threadRef={threadRef}
          guestShare={guestShare}
          shellPreparing={shell?.runtime?.status === "preparing"}
          hasWorktree={shell?.worktreePath != null}
          syncingMessages={syncingMessages}
          uncached={uncached}
          latestRun={latestRun}
          runlessWorkStartedAt={runlessWorkStartedAt}
          activeWorkStartedAt={activeWorkStartedAt}
          workingThreads={counts.working}
          threadsNeedingYou={counts.needsYou}
          captainAsks={counts.asks}
          hasSubagents={hasSubagents}
          cwd={cwd}
          canQuoteBase={hasComposer && canOperate}
          openAgents={openAgents}
          contentSidesLeft={contentSides.left}
          contentSidesRight={contentSides.right}
        />
        {inspectorPreview === undefined && serverBrowserEnabled ? (
          <ThreadBrowserFloat
            environmentId={environmentId}
            threadId={threadId}
            enabled={serverBrowserEnabled}
            onOpen={openBrowserPreview}
          />
        ) : null}
        {isProviderSubagent && shell ? (
          <View
            layout={{
              position: "absolute",
              left: contentSides.left + 12,
              right: contentSides.right + 12,
              bottom: bottomInset + 8,
              gap: 6,
            }}
          >
            <ThreadConnectionPill environmentId={environmentId} label={unavailableLabel} />
            <ThreadHandoffCard thread={shell} />
            <ChildThreadApprovals threadRef={threadRef} />
            <ProviderSubagentBar
              provider={providerSubagentProvider}
              modelLabel={
                providerSubagentModel?.name ?? formatModelSlugName(shell.modelSelection.model)
              }
              effortLabel={formatModelSelectionEffort(
                shell.modelSelection,
                providerSubagentProvider?.models,
              )}
              environmentId={environmentId}
              status={providerSubagentStatus}
              inspect={
                providerSubagentProvider?.driver === "antigravity"
                  ? { environmentId, threadId }
                  : null
              }
              onOpenParent={
                shell.lineage.parentThreadId === null
                  ? null
                  : () => openThread({ environmentId, threadId: shell.lineage.parentThreadId! }, "")
              }
            />
          </View>
        ) : handoffClosesComposer && shell ? (
          <View
            layout={{
              position: "absolute",
              left: contentSides.left + 12,
              right: contentSides.right + 12,
              bottom: bottomInset + 8,
              gap: 6,
            }}
          >
            <ThreadConnectionPill environmentId={environmentId} label={unavailableLabel} />
            <ThreadHandoffCard thread={shell} />
          </View>
        ) : (
          <Composer
            threadRef={threadRef}
            bottomInset={bottomInset}
            workspaceMissing={missingWorkspace !== null}
            run={composerRun}
            accessory={composerAccessory}
          />
        )}
      </KeyboardInset>
    </ThreadInspectorPreviewContext.Provider>
  );
}

interface ThreadTimelinePaneProps {
  readonly threadRef: ScopedThreadRef;
  readonly guestShare: ReturnType<typeof useThreadGuestShare>;
  readonly shellPreparing: boolean;
  readonly hasWorktree: boolean;
  readonly syncingMessages: boolean;
  /** Why this device has no messages to show, when it is not loading them. */
  readonly uncached: { readonly title: string; readonly detail: string } | null;
  readonly latestRun: ThreadFeedLatestRun | null;
  readonly runlessWorkStartedAt: string | null;
  readonly activeWorkStartedAt: string | null;
  /** Threads this one runs that are at work now. */
  readonly workingThreads: number;
  /** Threads this captain runs that wait for the user. */
  readonly threadsNeedingYou: number;
  readonly captainAsks: boolean;
  readonly hasSubagents: boolean;
  readonly cwd: string | null;
  readonly canQuoteBase: boolean;
  readonly openAgents: () => void;
  readonly contentSidesLeft: number;
  readonly contentSidesRight: number;
}

const NOT_CATCHING_UP_ATOM = Atom.make(false);

/**
 * Isolated timeline sibling so tool updates and fold/row toggles never re-render
 * ThreadScreen's NavigationBar, inspector pane closures, or Composer. Streamed assistant
 * and reasoning deltas stay inside their individual rows via assistantMessageTextAtom
 * and reasoningTextAtom.
 */
const ThreadTimelinePane = memo(function ThreadTimelinePane(props: ThreadTimelinePaneProps) {
  const {
    threadRef,
    guestShare,
    shellPreparing,
    hasWorktree,
    syncingMessages,
    uncached,
    latestRun,
    runlessWorkStartedAt,
    activeWorkStartedAt,
    workingThreads,
    threadsNeedingYou,
    captainAsks,
    hasSubagents,
    cwd,
    canQuoteBase,
    openAgents,
    contentSidesLeft,
    contentSidesRight,
  } = props;
  const projection =
    useAtomValue(environmentThreadDetails.quietThreadAtom(threadRef))?.projection ?? null;
  const { environmentId, threadId } = threadRef;
  const activeAgentCount = useAtomValue(threadActiveAgentCountAtom(threadRef));
  const workflowAgents = useAtomValue(environmentThreadDetails.workflowAgentCountsAtom(threadRef));
  const theme = useTheme();
  const m = useMessages();
  const locale = useLocale();
  const embedWidth = useTimelineEmbedWidth();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();

  const items = useAtomValue(
    environmentThreadDetails.isolatedTimelineVisibleTurnItemsAtom(threadRef),
  );
  const windowsHost =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.platform.os ===
    "windows";
  const windowsDrivePaths = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.windowsDrivePaths,
  );
  const {
    hasMoreHistory,
    loading: historyLoading,
    error: historyError,
  } = useAtomValue(environmentThreadDetails.historyAtom(threadRef));
  const threadError = useAtomValue(environmentThreadDetails.errorAtom(threadRef));
  const loadError =
    projection === null && threadError !== null ? threadErrorText(threadError, m) : null;
  const toolCallVisibility = useAtomValue(preferencesAtom, (p) => p.toolCallVisibility);
  const foldBackgroundUpdates = useAtomValue(preferencesAtom, (p) => p.foldBackgroundUpdates);
  const openAtLastUserMessage = useAtomValue(
    preferencesAtom,
    (p) => p.openThreadsAtLastUserMessage,
  );
  const childThreadInputs = useAtomValue(environmentThreadShells.childThreadInputsAtom(threadRef));
  const pendingGuestMessages = useMemo(
    () => guestShare?.messages.filter((message) => message.status === "pending") ?? [],
    [guestShare],
  );
  const lifecycle = useThreadLifecycle(threadRef);
  const [feedCache] = useState(() => acquireThreadFeedCache(threadRef));
  const [foldExpansionState, setFoldExpansionState] = useState(INITIAL_RUN_FOLD_EXPANSION_STATE);
  const [foldExpansion] = useState(() =>
    createRunFoldExpansionController({
      loadAnchor: async (workAnchorId) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          threadEnvironment.loadEarlierHistory,
          {
            environmentId: threadRef.environmentId,
            input: { threadId: threadRef.threadId, workAnchorId },
          },
          { reportFailure: false },
        );
        return result._tag === "Success" && result.value._tag !== "error";
      },
      onStateChange: setFoldExpansionState,
    }),
  );
  useEffect(() => {
    foldExpansion.activate();
    return () => foldExpansion.dispose();
  }, [foldExpansion]);
  const [previousLatestRun, setPreviousLatestRun] = useState(latestRun);
  if (previousLatestRun !== latestRun) {
    setPreviousLatestRun(latestRun);
    if (latestRun && previousLatestRun) {
      foldExpansion.latestRunChanged(previousLatestRun, latestRun);
    }
  }
  const { expandedRuns, failedAnchorsByRun } = foldExpansionState;
  const threadKey = scopedThreadKey(threadRef);
  const jumpId = useSyncExternalStore(subscribeThreadMessageJump, () =>
    pendingThreadMessageJump(threadKey),
  );
  // Read only for a jump, so a plain open does not rebuild the rows when its sync answers.
  const catchingUp = useAtomValue(
    jumpId === null ? NOT_CATCHING_UP_ATOM : environmentThreadDetails.catchingUpAtom(threadRef),
  );
  const [jumpAnchor, setJumpAnchor] = useState<JumpAnchor | null>(null);
  const [thoughtAnchor, setThoughtAnchor] = useState<ThoughtAnchor | null>(null);
  const revealedMessageId = jumpId ?? jumpAnchor?.sourceId ?? null;
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(new Set());
  const [expandedRows, setExpandedRows] = useState<ReadonlySet<string>>(new Set());
  // Latched from the first rows: the user message the thread opens at, or null for its end.
  const [openAnchorKey, setOpenAnchorKey] = useState<string | null | undefined>(() =>
    openAtLastUserMessage ? undefined : null,
  );
  const [rows] = useState(
    () =>
      new ListDataSource<Rows>({
        isContentEqualByType: {
          ...(Object.fromEntries(ENTRY_CELL_TYPES.map((type) => [type, sameEntryRow])) as Record<
            EntryCellType,
            typeof sameEntryRow
          >),
          history: sameHistoryRow,
          worktreeSetup: sameWorktreeSetupRow,
          pendingGuest: samePendingGuestRow,
          captainStatus: sameCaptainStatusRow,
          mergeBack: () => true,
          lifecycle: (left, right) => left.data.lifecycle === right.data.lifecycle,
        },
      }),
  );

  const pendingMessage = useAtomValue(threadPendingMessageAtom(scopedThreadKey(threadRef)));
  const queuedCount = useAtomValue(environmentThreadDetails.queuedCountAtom(threadRef));
  // A message on its way is already taking the merged context along.
  const sendsInFlight = useAtomValue(threadSendsInFlightAtom(scopedThreadKey(threadRef)));
  const pendingReplies = useAtomValue(threadPendingRepliesAtom(scopedThreadKey(threadRef)));
  const sequence = useAtomValue(environmentThreadDetails.sequenceAtom(threadRef), (value) =>
    pendingReplies.length === 0 ? 0 : value,
  );
  const messages = pendingReplies.length === 0 ? undefined : projection?.messages;
  useEffect(() => {
    if (pendingReplies.length === 0) return;
    retireDeliveredReplies(scopedThreadKey(threadRef), { sequence, messages });
  }, [pendingReplies, sequence, messages, threadRef]);
  const mergeBackPending =
    pendingReplies.length === 0 &&
    queuedCount === 0 &&
    pendingMessage === null &&
    sendsInFlight === 0 &&
    hasPendingMergeBack(threadId, projection?.contextTransfers);
  const outboxEntry = useMemo(
    () => (pendingMessage === null ? null : pendingMessageEntry(pendingMessage)),
    [pendingMessage],
  );
  const userMessages = useMemo(
    () =>
      items.flatMap((row) =>
        row.item.type === "user_message"
          ? [
              {
                id: row.item.messageId,
                createdAt: DateTime.formatIso(row.item.startedAt ?? row.item.updatedAt),
              },
            ]
          : [],
      ),
    [items],
  );
  const replyEntries = useMemo(() => {
    const listed = new Set<string>(userMessages.map(({ id }) => id));
    return pendingReplies
      .filter(({ reply }) => !listed.has(reply.messageId))
      .map(({ reply, ...state }) => ({ entry: pendingMessageEntry(reply), ...state }));
  }, [pendingReplies, userMessages]);
  // The outbox retires its stand-in once the thread list counts the message, which lands before
  // this thread's own detail does; keep showing it until the detail lists a message too.
  const listsMessage = userMessages.length > 0;
  const [heldEntry, setHeldEntry] = useState(outboxEntry);
  if (listsMessage ? heldEntry !== null : outboxEntry !== null && heldEntry !== outboxEntry) {
    setHeldEntry(listsMessage ? null : outboxEntry);
  }
  const pendingEntry = listsMessage ? null : (outboxEntry ?? heldEntry);
  const retryablePreparation = useMemo(
    () =>
      projection !== null &&
      workspacePreparationRetryRunIds(projection.runs, projection.turnItems).size > 0,
    [projection],
  );
  const { visible: worktreeSetupSnapshot } = useWorktreeSetup({
    environmentId,
    threadId,
    preparing: latestRun?.status === "preparing" || shellPreparing,
    hasWorktree,
    retryablePreparation,
    runs: projection?.runs ?? [],
    userMessages,
  });
  const setupTurnStarted = latestRun?.startedAt != null;
  const worktreeSetupProps = useMemo<WorktreeSetupCardProps | null>(
    () =>
      worktreeSetupSnapshot === null
        ? null
        : {
            environmentId,
            snapshot: worktreeSetupSnapshot,
            turnStarted: setupTurnStarted,
            onCancel: () =>
              void runAtomCommand(
                appAtomRegistry,
                vcsEnvironment.cancelWorktreeSetup,
                { environmentId, input: { threadId } },
                { reportFailure: false },
              ),
            onWorkLocally: null,
          },
    [worktreeSetupSnapshot, setupTurnStarted, environmentId, threadId],
  );
  const preparingWorktree =
    worktreeSetupProps === null && (latestRun?.status === "preparing" || shellPreparing);

  useEffect(() => {
    syncWorktreeSetupDetails(worktreeSetupProps);
  }, [worktreeSetupProps]);

  const prewarmedEntriesRef = useRef<{
    readonly environmentId: string;
    readonly threadId: string;
    readonly embedWidth: number;
    readonly theme: Theme;
    readonly m: MessageResolver;
    readonly typographyKey: string;
    readonly windowsDrivePaths: boolean | undefined;
    readonly entries: ReadonlyMap<string, string>;
  } | null>(null);

  // The native List owns its rows outside React; the feed builder reuses its unchanged prefix.
  useEffect(() => {
    const captain = projection?.thread.captain ?? null;
    const shownItems = selectCaptainConversation(items, captain);
    const working = activeWorkStartedAt !== null || threadFeedRunIsUnsettled(latestRun);
    const captainLine =
      captain === null
        ? null
        : captainStatus(
            {
              rows: items,
              shown: shownItems,
              sending: false,
              working,
              counts: { asks: captainAsks, needsYou: threadsNeedingYou, working: workingThreads },
            },
            m,
          );
    const feed = buildThreadFeed(shownItems, {
      ...(projection ? { attempts: projection.attempts, nodes: projection.nodes } : {}),
      cache: feedCache,
      resolve: m,
      locale,
    });
    const runlessWorkActive = runlessWorkStartedAt !== null;
    const presented = deriveThreadFeedPresentation(
      feed,
      latestRun,
      expandedRuns,
      expandedGroups,
      // A captain's turns are hidden, so its status row stands in for the feed's working row.
      captain !== null || (worktreeSetupProps !== null && !setupTurnStarted)
        ? null
        : activeWorkStartedAt,
      captain === null && runlessWorkActive,
      feedCache,
      {
        toolCallVisibility,
        foldBackgroundUpdates,
        revealedMessageId,
        windowsHost,
        cutOffRun: cutOffRun(hasMoreHistory ? items[0]?.item : undefined, projection?.runs ?? []),
        // The captain's status row opens its threads.
        hasSubagents: hasSubagents && captain === null,
        activeAgentCount,
        workflowAgents,
        environmentId,
        childThreadInputs,
      },
      m,
      locale,
    );
    foldExpansion.syncPresentedFolds(presented);
    const unsettledRunId = threadFeedRunIsUnsettled(latestRun) ? latestRun.runId : null;
    const failedRunIds = failedFeedRunIds(feed, latestRun, feedCache);
    const terminalAnswers = terminalAnswerIds(feed);
    const showSetupFoldChip =
      worktreeSetupProps !== null &&
      worktreeSetupHandedOff(worktreeSetupProps) &&
      worktreeSetupProps.snapshot.phase === "running";
    const setupFoldRowId = showSetupFoldChip
      ? presented.find((entry) => entry.type === "run-fold" && entry.workingSince !== undefined)?.id
      : undefined;
    const setupAnchorIndex = resolveWorktreeSetupAnchorIndex(
      presented,
      worktreeSetupProps !== null && worktreeSetupHandedOff(worktreeSetupProps)
        ? worktreeSetupProps.snapshot
        : null,
    );

    const toRow = (
      entry: ThreadFeedEntry,
      previous: ThreadFeedEntry | undefined,
    ): ListItem<Rows> => {
      const message = entry.type === "message" ? entry.message : null;
      const continuesSteer =
        message !== null &&
        message.role === "user" &&
        previous?.type === "message" &&
        resolveUserMessageGrouping(message, previous.message, undefined).continuesSteer;
      const showAssistantMeta =
        message !== null &&
        message.role === "assistant" &&
        terminalAnswers.has(message.id) &&
        !feedReplyIsInProgress(message, { unsettledRunId, runlessWorkActive }) &&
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
          ...(continuesSteer ? { continuesSteer } : {}),
          compactionActive,
          foldLoadFailed: isRunFoldLoadFailed(entry, failedAnchorsByRun),
          dimmed: syncingMessages,
          ...(entry.id === setupFoldRowId ? { worktreeSetupFold: worktreeSetupProps } : {}),
        },
      };
    };

    const heldThought = thoughtAnchor?.rowId
      ? {
          groupId: thoughtAnchor.groupId,
          rowId: thoughtAnchor.rowId,
          entryId: workGroupDetailsId(thoughtAnchor.groupId),
        }
      : null;
    const listed: Array<ListItem<Rows>> = [];
    for (let index = 0; index < presented.length; index += 1) {
      // The worktree setup card sits between two messages, so the second starts a group of its own.
      const previous = index - 1 === setupAnchorIndex ? undefined : presented[index - 1];
      const entry = presented[index]!;
      if (entry.type === "activity-group" && entry.id === heldThought?.entryId) {
        for (const cell of splitAtThought(entry, heldThought.groupId, heldThought.rowId)) {
          listed.push(toRow(cell, previous));
        }
      } else {
        listed.push(toRow(entry, previous));
      }
      if (index === setupAnchorIndex && (worktreeSetupProps !== null || preparingWorktree)) {
        listed.push({
          type: "worktreeSetup",
          key: `worktree-setup:${threadId}`,
          data: { setup: worktreeSetupProps, chipCarried: setupFoldRowId !== undefined },
        });
      }
    }
    if (setupAnchorIndex < 0 && (worktreeSetupProps !== null || preparingWorktree)) {
      listed.push({
        type: "worktreeSetup",
        key: `worktree-setup:${threadId}`,
        data: { setup: worktreeSetupProps, chipCarried: setupFoldRowId !== undefined },
      });
    }
    if (pendingEntry !== null && presented.length === 0) {
      listed.unshift({
        type: "user-message",
        key: pendingEntry.id,
        data: {
          entry: pendingEntry,
          expandedRowIds: NO_EXPANDED_ROWS,
          showAssistantMeta: false,
          compactionActive: false,
        },
      });
      if (loadError !== null) {
        listed.splice(1, 0, {
          type: "history",
          key: "load-error",
          data: {
            loading: false,
            error: `${m(msg("Could not load conversation"))}\n${loadError}`,
            hasMore: false,
          },
        });
      }
    }
    for (const { entry, waiting, editable } of replyEntries) {
      listed.push({
        type: "user-message",
        key: entry.id,
        data: {
          entry,
          expandedRowIds: NO_EXPANDED_ROWS,
          showAssistantMeta: false,
          compactionActive: false,
          waiting,
          editable,
        },
      });
    }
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
    if (mergeBackPending) {
      listed.push({ type: "mergeBack", key: `merge-back:${threadId}`, data: null });
    }
    for (const pending of pendingGuestMessages) {
      listed.push({
        type: "pendingGuest",
        key: `pending-guest:${pending.id}`,
        data: {
          guestName: guestShare?.guestName ?? m(msg("Guest")),
          message: pending,
        },
      });
    }
    if (captainLine !== null) {
      listed.push({
        type: "captainStatus",
        key: `captain-status:${threadId}`,
        data: {
          kind: captainLine.kind,
          needsYou: captainLine.kind === "threads" && captainLine.needsYou,
          text: captainStatusText(captainLine, m),
        },
      });
    }
    if (lifecycle !== null && projection !== null) {
      listed.push({
        type: "lifecycle",
        key: `lifecycle:${threadId}`,
        data: { threadRef, lifecycle },
      });
    }

    const lastUserMessage = listed.findLast((item) => item.type === "user-message");
    // Setup and pending rows can arrive before the feed; only its own rows decide the anchor.
    if (openAnchorKey === undefined && presented.length > 0) {
      const anchor = openAtLastUserMessage ? lastUserMessage : undefined;
      // oxlint-disable-next-line react/set-state-in-effect -- The feed is built here for the native List; its first rows decide the opening anchor once.
      setOpenAnchorKey(anchor?.key ?? null);
      // The anchor reaches the list before its first rows, so it never paints the end first.
      if (anchor) return;
    } else if (
      typeof openAnchorKey === "string" &&
      lastUserMessage !== undefined &&
      lastUserMessage.key !== openAnchorKey
    ) {
      // A message sent after opening takes the anchor, so its turn comes into view.
      setOpenAnchorKey(lastUserMessage.key);
    }
    if (thoughtAnchor !== null && lastUserMessage?.key !== thoughtAnchor.lastUserMessageKey) {
      // A sent message takes the view back from the thought, wherever the thread opens.
      setThoughtAnchor(null);
    } else if (
      thoughtAnchor?.rowId != null &&
      !presented.findLast(
        (entry) =>
          entry.type === "work-toggle" && entry.live && entry.groupId === thoughtAnchor.groupId,
      )
    ) {
      // Release before publishing the reply, without restoring an older opening or jump anchor.
      setThoughtAnchor((current) =>
        current === thoughtAnchor ? { ...current, rowId: null } : current,
      );
      return;
    }
    if (jumpId !== null) {
      const step = threadMessageJumpStep({
        sourceId: jumpId,
        feed,
        presented,
        latestRun,
        display: { toolCallVisibility, foldBackgroundUpdates, hasSubagents },
      });
      if (step._tag === "show") {
        const { id: key } = step.entry;
        setOpenAnchorKey(null);
        setThoughtAnchor(null);
        setJumpAnchor((previous) => ({
          type: entryCellType(step.entry),
          key,
          // The list only moves for a changed anchor, so a repeated jump to one row must differ.
          alignment: previous?.key === key && previous.alignment === 0 ? 0.001 : 0,
          sourceId: jumpId,
          lastUserMessageKey: lastUserMessage?.key,
        }));
        finishThreadMessageJump(threadKey);
      } else if (step._tag === "unfold") {
        foldExpansion.toggle(step.fold.runId, step.fold.deferredWorkItemIds);
      } else if (step._tag === "load" && (projection === null || historyLoading)) {
        // The rows that arrive run this again.
      } else if (
        step._tag === "load" &&
        historyError === null &&
        (hasMoreHistory || items.some((row) => row.item.deferredWork?.deferredTurn === true))
      ) {
        void runAtomCommand(appAtomRegistry, threadEnvironment.loadEarlierHistory, {
          environmentId,
          input: { threadId, throughEntryId: jumpId },
        });
      } else if (step._tag === "load" && catchingUp) {
        // The message can be newer than the saved copy on screen, so let the thread catch up first.
      } else {
        finishThreadMessageJump(threadKey);
      }
    } else if (jumpAnchor !== null && lastUserMessage?.key !== jumpAnchor.lastUserMessageKey) {
      // A sent message takes the view back from the jump.
      setJumpAnchor(null);
      if (openAtLastUserMessage && lastUserMessage) setOpenAnchorKey(lastUserMessage.key);
    }
    // Retaining row versions alone still queues a UIKit snapshot.
    let cancelled = false;
    let prewarmTimer: ReturnType<typeof setTimeout> | undefined;
    const schedulePrewarm = () => {
      if (embedWidth <= 0) return;
      // Defer markdown prewarm past the push animation so JS link scans don't compete with open.
      prewarmTimer = setTimeout(() => {
        if (cancelled) return;
        const typographyKey = appAtomRegistry.get(appearanceTypographyAtom).key;
        const previous = prewarmedEntriesRef.current;
        const previousEntries =
          previous !== null &&
          previous.environmentId === environmentId &&
          previous.threadId === threadId &&
          previous.embedWidth === embedWidth &&
          previous.theme === theme &&
          previous.m === m &&
          previous.typographyKey === typographyKey &&
          previous.windowsDrivePaths === windowsDrivePaths
            ? previous.entries
            : null;
        const nextEntries = new Map<string, string>();
        let prewarmed = 0;
        for (let index = presented.length - 1; index >= 0 && prewarmed < 32; index -= 1) {
          const entry = presented[index]!;
          const text =
            entry.type === "message" &&
            entry.message.role === "assistant" &&
            !entry.message.streaming
              ? entry.message.text
              : entry.type === "sent-message"
                ? entry.text
                : null;
          if (text === null || text.trim().length === 0) continue;
          nextEntries.set(entry.id, text);
          prewarmed += 1;
          if (previousEntries?.get(entry.id) !== text) {
            prewarmMarkdown(text, theme, m, {
              splitImages: true,
              width: embedWidth,
              windowsDrivePaths,
            });
          }
        }
        prewarmedEntriesRef.current = {
          environmentId,
          threadId,
          embedWidth,
          theme,
          m,
          typographyKey,
          windowsDrivePaths,
          entries: nextEntries,
        };
      }, 450);
    };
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
        if (previous.type === "worktreeSetup" || item.type === "worktreeSetup") {
          return (
            previous.type !== "worktreeSetup" ||
            item.type !== "worktreeSetup" ||
            !sameWorktreeSetupRow(previous, item)
          );
        }
        if (previous.type === "pendingGuest" || item.type === "pendingGuest") {
          return (
            previous.type !== "pendingGuest" ||
            item.type !== "pendingGuest" ||
            !samePendingGuestRow(previous, item)
          );
        }
        if (previous.type === "captainStatus" || item.type === "captainStatus") {
          return (
            previous.type !== "captainStatus" ||
            item.type !== "captainStatus" ||
            !sameCaptainStatusRow(previous, item)
          );
        }
        if (previous.type === "mergeBack" || item.type === "mergeBack") return false;
        if (previous.type === "lifecycle" || item.type === "lifecycle") {
          return (
            previous.type !== "lifecycle" ||
            item.type !== "lifecycle" ||
            previous.data.lifecycle !== item.data.lifecycle
          );
        }
        return !sameEntryRow(previous, item);
      })
    ) {
      if (rows.itemCount > 0 && isListScrolling()) {
        void waitForScrollIdle().then(() => {
          if (!cancelled) {
            rows.replaceData(listed);
            schedulePrewarm();
          }
        });
        return () => {
          cancelled = true;
          if (prewarmTimer !== undefined) clearTimeout(prewarmTimer);
        };
      }
      rows.replaceData(listed);
    }
    schedulePrewarm();
    return () => {
      cancelled = true;
      if (prewarmTimer !== undefined) clearTimeout(prewarmTimer);
    };
  }, [
    activeWorkStartedAt,
    workingThreads,
    threadsNeedingYou,
    captainAsks,
    catchingUp,
    embedWidth,
    environmentId,
    expandedGroups,
    expandedRows,
    expandedRuns,
    failedAnchorsByRun,
    feedCache,
    foldExpansion,
    guestShare?.guestName,
    hasMoreHistory,
    childThreadInputs,
    hasSubagents,
    activeAgentCount,
    workflowAgents,
    historyError,
    historyLoading,
    items,
    jumpAnchor,
    jumpId,
    openAnchorKey,
    openAtLastUserMessage,
    latestRun,
    lifecycle,
    loadError,
    locale,
    m,
    mergeBackPending,
    pendingEntry,
    pendingGuestMessages,
    preparingWorktree,
    projection,
    replyEntries,
    revealedMessageId,
    rows,
    runlessWorkStartedAt,
    setupTurnStarted,
    syncingMessages,
    theme,
    thoughtAnchor,
    threadId,
    threadKey,
    threadRef,
    toolCallVisibility,
    foldBackgroundUpdates,
    windowsDrivePaths,
    windowsHost,
    worktreeSetupProps,
  ]);

  const workRowCopyRef = useRef<WorkRowCopyCoordinator | null>(null);
  useEffect(() => () => workRowCopyRef.current?.cancel(), []);
  useEffect(
    () => navigation.addListener("blur", () => workRowCopyRef.current?.cancel()),
    [navigation],
  );
  useEffect(() => subscribeClipboardWriteStart(() => workRowCopyRef.current?.cancel()), []);

  const quoteLocked = useComposerQuoteLocked(threadRef);
  const canQuote = canQuoteBase && !quoteLocked;

  // Apart from `canQuote`, whose changes would redraw every reply for it.
  const renderTemplate = useMemo<TimelineActions["renderTemplate"]>(
    () =>
      canQuoteBase
        ? (template) => (
            <ArtifactTemplateCard
              template={template}
              onUse={() => appendComposerTemplate(threadRef, template)}
            />
          )
        : renderArtifactTemplate,
    [canQuoteBase, threadRef],
  );

  const actions = useMemo<TimelineActions>(
    () => ({
      threadRef,
      workspaceRoot: cwd,
      canQuote,
      canQuoteBase,
      onQuote: (citation) => insertComposerCitation(threadRef, citation),
      renderTemplate,
      copyWorkRow: (request, onCopied) => {
        let coordinator = workRowCopyRef.current;
        if (coordinator === null) {
          coordinator = createWorkRowCopyCoordinator({ onCopyStart: notifyClipboardWriteStart });
          workRowCopyRef.current = coordinator;
        }
        void coordinator.copy({
          ...request,
          resolve: mNow,
          fetchTurnItem: async (input, signal) => {
            const atom = orchestrationEnvironment.turnItem({ environmentId, input });
            const result = await executeAtomQuery(appAtomRegistry, atom, {
              label: atom.label?.[0] ?? "turn-item",
              reportFailure: false,
              signal,
            });
            return result._tag === "Success" ? result.value.item : null;
          },
          onCopy: (rowId, value) => {
            copyText(value);
            onCopied?.(rowId);
          },
        });
      },
      editPending: (messageId) =>
        void editQueuedReply(messageId).catch((error: unknown) =>
          showAlert(mNow(msg("Edit pending message")), errorDisplayMessage(error, mNow) ?? ""),
        ),
      toggleRow: (rowId, groupId) => {
        setExpandedRows((current) => toggled(current, rowId));
        // A lone call stands in for its group: they open and close together.
        if (groupId !== undefined) setExpandedGroups((current) => toggled(current, groupId));
      },
      toggleGroup: (groupId, thoughtRowId) => {
        setExpandedGroups((current) => toggled(current, groupId));
        if (thoughtRowId === undefined) {
          setThoughtAnchor((current) =>
            current?.groupId === groupId ? { ...current, rowId: null } : current,
          );
          return;
        }
        setExpandedRows((current) => new Set(current).add(thoughtRowId));
        let index = rows.itemCount - 1;
        while (index >= 0 && rows.getItem(index).type !== "user-message") index -= 1;
        setThoughtAnchor({
          groupId,
          rowId: thoughtRowId,
          lastUserMessageKey: index < 0 ? undefined : rows.getItem(index).key,
        });
      },
      openAgents,
      toggleFold: (runId, deferredWorkItemIds) => foldExpansion.toggle(runId, deferredWorkItemIds),
      loadEarlier: () =>
        void runAtomCommand(appAtomRegistry, threadEnvironment.loadEarlierHistory, {
          environmentId,
          input: { threadId },
        }),
    }),
    [
      canQuote,
      canQuoteBase,
      cwd,
      environmentId,
      foldExpansion,
      openAgents,
      renderTemplate,
      rows,
      threadId,
      threadRef,
    ],
  );

  const timeline = useMemo(
    () => (
      <List
        dataSource={rows}
        renderers={renderers}
        estimatedItemSize={140}
        {...(thoughtAnchor
          ? thoughtAnchor.rowId === null
            ? {}
            : {
                anchorItem: {
                  type: "activity-group" as const,
                  key: thoughtCellKey(thoughtAnchor.groupId),
                },
              }
          : jumpAnchor
            ? { anchorItem: jumpAnchor }
            : openAnchorKey
              ? { anchorItem: { type: "user-message" as const, key: openAnchorKey } }
              : {})}
        // UIKit insets top/bottom safe area; KeyboardInset covers the composer up to its top edge.
        contentPadding={{
          left: contentSidesLeft,
          right: contentSidesRight,
          top: 8,
          bottom: 12,
        }}
        layout={{ flex: 1 }}
      />
    ),
    [rows, thoughtAnchor, jumpAnchor, openAnchorKey, contentSidesLeft, contentSidesRight],
  );

  const showEmptyPlaceholder =
    projection !== null &&
    items.length === 0 &&
    !preparingWorktree &&
    worktreeSetupProps === null &&
    activeWorkStartedAt === null &&
    pendingGuestMessages.length === 0 &&
    pendingEntry === null &&
    replyEntries.length === 0 &&
    !historyLoading &&
    !hasMoreHistory;

  return (
    <TimelineContext.Provider value={actions}>
      {timeline}
      {loadError !== null && pendingEntry === null ? (
        <ThreadPlaceholder
          title={m(msg("Could not load conversation"))}
          detail={loadError}
          left={contentSidesLeft}
          right={contentSidesRight}
        />
      ) : null}
      {uncached !== null &&
      loadError === null &&
      pendingEntry === null &&
      replyEntries.length === 0 ? (
        <ThreadPlaceholder {...uncached} left={contentSidesLeft} right={contentSidesRight} />
      ) : null}
      {showEmptyPlaceholder ? (
        <ThreadPlaceholder
          title={m(msg("No conversation yet"))}
          detail={m(
            msg("Ask the agent to inspect the repo, run a command, or continue the active thread."),
          )}
          left={contentSidesLeft}
          right={contentSidesRight}
        />
      ) : null}
    </TimelineContext.Provider>
  );
});

/** Mounted only when the thread has no messages to show, so reading top safe area never runs during timeline scroll. */
function ThreadPlaceholder(props: {
  readonly title: string;
  readonly detail: string;
  readonly left: number;
  readonly right: number;
}) {
  const theme = useTheme();
  const vertical = useSafeArea("top");
  const bottomInset = useBottomInset();
  return (
    <View
      layout={{
        position: "absolute",
        top: vertical.top,
        left: props.left + 24,
        right: props.right + 24,
        bottom: bottomInset + 84,
        justifyContent: "center",
        alignItems: "center",
        gap: 6,
      }}
    >
      <Text
        fontSize={18}
        fontWeight="bold"
        color={theme.foreground}
        textAlign="center"
        numberOfLines={0}
      >
        {props.title}
      </Text>
      <Text
        fontSize={14}
        color={theme.secondary}
        textAlign="center"
        numberOfLines={0}
        layout={{ maxWidth: 320 }}
      >
        {props.detail}
      </Text>
    </View>
  );
}
