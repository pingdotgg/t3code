import { resolveThreadRequest } from "@t3tools/client-runtime/state/thread-status";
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
import { type HandoffEndpoints, resolvePendingHandoff } from "@t3tools/client-runtime/handoff";
import {
  connectionRetryLabel,
  type ThreadLifecyclePresentation,
} from "@t3tools/client-runtime/state/thread-notices";
import { iosThreadMenuTitle } from "@t3tools/client-runtime/mobile-thread-title";
import { resolveProjectDisplayTitle } from "@t3tools/client-runtime/state/project-grouping";
import { scratchProjectDefaultLabel } from "@t3tools/client-runtime/state/scratch-project-title";
import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentProject,
  SYNCING_SHOW_DELAY_MS,
} from "@t3tools/client-runtime/state/shell";
import {
  deriveProviderSubagentStatus,
  deriveRunlessWorkStartedAt,
  deriveLatestThreadRun,
  deriveThreadActivityRun,
  deriveThreadRuntime,
  deriveThreadStructureRuntime,
  formatModelSelectionEffort,
  threadRuntimeHasInterruptibleRun,
} from "@t3tools/client-runtime/state/thread-execution";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  historyGapSeamsByRow,
  threadErrorText,
} from "@t3tools/client-runtime/state/threads";
import { workspacePreparationRetryRunIds } from "@t3tools/client-runtime/state/turn-item-presentation";
import {
  buildThreadFeed,
  createThreadFeedCache,
  createWorkRowCopyCoordinator,
  type ThreadFeedCache,
  deriveThreadFeedPresentation,
  feedReplyIsInProgress,
  isContextCompactionActivityGroup,
  feedEntryHistoryEndOrdinal,
  terminalAnswerIds,
  threadFeedCompactionLabels,
  type ThreadFeedEntry,
  type ThreadFeedLatestRun,
  type WorkRowCopyCoordinator,
  threadFeedRunIsUnsettled,
} from "@t3tools/client-runtime/work-log/thread-feed";
import { resolveUserMessageGrouping } from "@t3tools/client-runtime/user-message";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadGuestMessage } from "@t3tools/contracts/guestShare";
import {
  announcedRun,
  isDetailBehindShell,
  threadActivityStatus,
  type ThreadActivityStatus,
} from "@t3tools/client-runtime/state/thread-activity-announcement";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import { imageMimeType } from "@t3tools/shared/image";
import { formatModelSlugName } from "@t3tools/shared/model";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { videoMimeType } from "@t3tools/shared/video";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural } from "gt-i18n";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import {
  preferencesAtom,
  projectGroupingAtom,
  readPreferences,
  savePreferences,
} from "../../state/preferences.ts";
import {
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import { shellEnvironment } from "../../state/shell.ts";
import { freshSessionAtom } from "../../state/composerDrafts.ts";
import {
  composerDraftKey,
  resumeThreadRun,
  stopThread,
  useThreadRunControls,
} from "../../state/threadRun.ts";
import { type PendingThreadMessage, threadPendingMessageAtom } from "../../state/threadOutbox.ts";
import {
  composerSettingsAtom,
  environmentProjects,
  environmentThreadDetails,
  environmentThreadShells,
  projectAtomOrNone,
  threadEnvironment,
  threadStateAtom,
  unconfirmedEnvironmentAtom,
  visitThread,
} from "../../state/threads.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { vcsEnvironment } from "../../state/vcs.ts";
import { notifyClipboardWriteStart, subscribeClipboardWriteStart } from "../../platform/native.ts";
import { useIOSChromePosture } from "../../ui/chromePosture.ts";
import { appearanceTypographyAtom } from "../../ui/fonts.ts";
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
import { settingsTargetsAtom } from "../settings/EnvironmentPicker.tsx";
import { ThreadTerminalScreen } from "../terminal/ThreadTerminalScreen.tsx";
import { useThreadTerminalMenu } from "../terminal/useThreadTerminalMenu.ts";
import { ChildThreadApprovals } from "./ChildThreadApprovals.tsx";
import { Composer, insertComposerCitation, useComposerQuoteLocked } from "./Composer.tsx";
import { useThreadContentInsets, useTimelineEmbedWidth } from "./embedWidth.ts";
import { GitOverviewScreen } from "./git/GitOverviewScreen.tsx";
import {
  useThreadStatusAnnouncements,
  useTurnDetailAnnouncements,
} from "./useThreadAnnouncements.ts";
import { useThreadGitMenu } from "./git/useThreadGitMenu.ts";
import { useThreadTitleMenu } from "./useThreadTitleMenu.ts";
import { LinkedThreadScreen } from "./LinkedThreadScreen.tsx";
import { threadLinkStep } from "./messageLinks.ts";
import { ProviderSubagentBar } from "./ProviderSubagentBar.tsx";
import { PendingApprovalCard } from "./RequestCards.tsx";
import {
  ThreadAgentsScreen,
  ThreadInlineWorkflowCards,
  useThreadHasSubagents,
} from "./ThreadAgentsScreen.tsx";
import {
  ThreadInspectorPreviewContext,
  type ThreadInspectorPreviewTarget,
} from "./threadInspectorContext.ts";
import { BackgroundWorkLines } from "./ThreadBackgroundWorkScreen.tsx";
import { isModelSelectionUnavailable } from "../modelPicker/modelOptions.ts";
import { useDelayedStatus } from "../../lib/useDelayedStatus.ts";
import { ThreadLifecycleLine, useThreadLifecycle } from "./ThreadLifecycleLine.tsx";
import { ThreadStatusPill } from "./ThreadStatusPill.tsx";
import { ThreadGuestShareBar, useThreadGuestShare } from "./ThreadGuestShareBar.tsx";
import { useCanShareWithGuest } from "./ThreadGuestShareScreen.tsx";
import { ThreadBranchControl } from "./ThreadBranchControl.tsx";
import { ThreadHandoffCard } from "./ThreadHandoffCard.tsx";
import {
  showThreadHostPressureNote,
  useThreadHostPressureNote,
} from "./ThreadHostPressureIcon.tsx";
import { PendingHandoffRow, PendingMergeBackRow } from "./ThreadHandoffRow.tsx";
import { ThreadSideChatsRow } from "./ThreadSideChatsRow.tsx";
import { MissingWorkspaceCard } from "./ThreadWorkspaceSheet.tsx";
import { useCanMoveThreadWorkspace, useMissingWorkspace } from "./useThreadWorkspace.ts";
import {
  createRunFoldExpansionController,
  INITIAL_RUN_FOLD_EXPANSION_STATE,
  isRunFoldLoadFailed,
} from "./runFoldExpansion.ts";
import { threadStreamHaptics } from "./threadStreamHaptics.ts";
import {
  foldedMessageRowId,
  type UserMessageKind,
  userMessageKind,
  LoadEarlier,
  SkippedActivity,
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
  "agent-message",
  "compaction-message",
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
type UserMessageCellType = `${Exclude<UserMessageKind, "compaction">}-message`;

const isUserMessageCell = (type: string): type is UserMessageCellType =>
  type === "user-message" || type === "automation-message" || type === "agent-message";

interface OpenAnchor {
  readonly type: UserMessageCellType;
  readonly key: string;
}

function entryCellType(entry: TimelineRow["entry"]): EntryCellType {
  switch (entry.type) {
    case "message":
      if (entry.message.role !== "user") return "assistant-message";
      return `${userMessageKind(entry.message)}-message`;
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
  mergeBack: null;
  /** Activity that is not loaded between the rows around it. */
  gap: { readonly seamItemId: string; readonly loading: boolean };
  pendingHandoff: { readonly environmentId: EnvironmentId; readonly endpoints: HandoffEndpoints };
  lifecycle: {
    readonly threadRef: ScopedThreadRef;
    readonly lifecycle: ThreadLifecyclePresentation;
  };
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
  left.data.compactionLabels?.title === right.data.compactionLabels?.title &&
  left.data.compactionLabels?.compacting === right.data.compactionLabels?.compacting &&
  left.data.foldLoadFailed === right.data.foldLoadFailed &&
  left.data.worktreeSetupFold?.snapshot === right.data.worktreeSetupFold?.snapshot &&
  left.data.worktreeSetupFold?.turnStarted === right.data.worktreeSetupFold?.turnStarted &&
  left.data.dimmed === right.data.dimmed &&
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

const sameGapRow = (left: { readonly data: Rows["gap"] }, right: { readonly data: Rows["gap"] }) =>
  left.data.seamItemId === right.data.seamItemId && left.data.loading === right.data.loading;

// The hooks that build these keep the object while nothing in it changed.
const samePendingHandoffRow = (
  left: { readonly data: Rows["pendingHandoff"] },
  right: { readonly data: Rows["pendingHandoff"] },
) => left.data.endpoints === right.data.endpoints;
const sameLifecycleRow = (
  left: { readonly data: Rows["lifecycle"] },
  right: { readonly data: Rows["lifecycle"] },
) => left.data.lifecycle === right.data.lifecycle;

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
  mergeBack: () => <PendingMergeBackRow />,
  gap: ({ item }: { readonly item: { readonly data: Rows["gap"] } }) => (
    <SkippedActivity {...item.data} />
  ),
  pendingHandoff: ({ item }: { readonly item: { readonly data: Rows["pendingHandoff"] } }) => (
    <PendingHandoffRow {...item.data} />
  ),
  lifecycle: ({ item }: { readonly item: { readonly data: Rows["lifecycle"] } }) => (
    <ThreadLifecycleLine {...item.data} />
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

const NO_EXPANDED_ROWS: ReadonlyArray<string> = [];
const NO_APPROVALS: ReadonlyArray<never> = [];

/** A new thread's first message as its feed row, until the server lists the real one. */
function pendingMessageEntry(pending: PendingThreadMessage): TimelineRow["entry"] {
  const recordings = pending.attachments.filter((file) => voiceMessageDuration(file) !== null);
  const media: string[] = [];
  const files: string[] = [];
  for (const file of pending.attachments) {
    if (voiceMessageDuration(file) !== null) continue;
    if (recordings.length > 0 && (imageMimeType(file) !== null || videoMimeType(file) !== null)) {
      media.push(file.name);
    } else {
      files.push(file.name);
    }
  }
  return {
    type: "message",
    id: pending.messageId,
    createdAt: pending.createdAt,
    pendingRecordings: recordings.filter((file) => "path" in file),
    pendingMediaLabel: media.join(", "),
    pendingFileLabel: recordings.length > 0 ? files.join(", ") : "",
    message: {
      id: pending.messageId,
      role: "user",
      text: recordings.length > 0 || pending.text.trim() ? pending.text : files.join(", "),
      attachments: recordings.filter((file) => "type" in file),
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
    const rowId = foldedMessageRowId(entry.message.id);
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

/**
 * apps/mobile's thread sync status: cached messages are checking in while the environment is
 * connected, shown once that has lasted `SYNCING_SHOW_DELAY_MS`. A thread that reads live can
 * still be behind while its socket has not answered since the app came back.
 */
/** The handoff the next message would start, with the model picked for it. */
function usePendingHandoff(threadRef: ScopedThreadRef): HandoffEndpoints | null {
  const { environmentId } = threadRef;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const picked = useAtomValue(composerSettingsAtom(threadRef)).modelSelection;
  const shell = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef));
  const freshSession = useAtomValue(freshSessionAtom(composerDraftKey(threadRef)));
  const wanted = picked ?? shell?.modelSelection ?? null;
  const selection = isModelSelectionUnavailable(config, wanted, shell?.projectId ?? null)
    ? null
    : wanted;
  const providers = config?.providers;
  const select = useMemo(
    () => (structure: ThreadStructure | null) =>
      resolvePendingHandoff(structure, selection, providers ?? [], freshSession),
    [selection, providers, freshSession],
  );
  return useAtomValue(environmentThreadDetails.structureValueAtom(threadRef, select));
}

const RECONNECT_ERROR_DELAY_MS = 5_000;

/** Says in the header that the connection is retrying, once that has lasted. */
function useConnectionRetryLabel(threadRef: ScopedThreadRef): string | null {
  const m = useMessages();
  const connection = useAtomValue(environmentPresentations.connectionAtom(threadRef.environmentId));
  const key = scopedThreadKey(threadRef);
  const retrying = connection?.phase === "connecting" || connection?.phase === "reconnecting";
  // A first failed retry often connects moments later, so its error waits longer.
  const error = useDelayedStatus(
    `${key}:error`,
    retrying ? connection.error : null,
    RECONNECT_ERROR_DELAY_MS,
  );
  return useDelayedStatus(
    key,
    connection === null
      ? null
      : connectionRetryLabel(
          {
            connectionError: error,
            connectionState: connection.phase,
            connectionAwaitingApproval: connection.awaitingApproval === true,
          },
          m,
        ),
  );
}

function useSyncingMessages(threadRef: ScopedThreadRef, hasDetail: boolean) {
  const { environmentId, threadId } = threadRef;
  // A stream error keeps `cached` but shows as an error, so it never reads as syncing.
  const status = useAtomValue(threadStateAtom(environmentId, threadId), (result) => {
    const state = AsyncResult.getOrElse(result, () => EMPTY_ENVIRONMENT_THREAD_STATE);
    return Option.isSome(state.error) ? null : state.status;
  });
  const unconfirmed = useAtomValue(unconfirmedEnvironmentAtom(environmentId));
  const connected =
    useAtomValue(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected";
  const checkingIn =
    hasDetail &&
    connected &&
    (status === "cached" || status === "synchronizing" || (unconfirmed && status === "live"));
  const [shown, setShown] = useState(false);
  if (!checkingIn && shown) setShown(false);
  useEffect(() => {
    if (!checkingIn) return;
    const timer = setTimeout(() => setShown(true), SYNCING_SHOW_DELAY_MS);
    return () => clearTimeout(timer);
  }, [checkingIn]);
  return checkingIn && shown;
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
  const syncingMessages = useSyncingMessages(threadRef, thread !== null);
  const connectionLabel = useConnectionRetryLabel(threadRef);
  const shell = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef));
  const titleMenu = useThreadTitleMenu(environmentId, inspectorPreview ? null : shell);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const requests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(threadRef));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const approval = requests?.approvals[0] ?? null;
  const userInput = requests?.userInputs[0] ?? null;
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
    await resumeThreadRun(
      threadRef,
      appAtomRegistry.get(composerSettingsAtom(threadRef)).modelSelection ?? null,
    );
  };

  const projectId = shell?.projectId ?? thread?.projection.thread.projectId ?? null;
  const project = useAtomValue(projectAtomOrNone(environmentId, projectId));
  const projectGrouping = useAtomValue(projectGroupingAtom);
  const m = useMessages();
  // A stable selector runs once per change to the project list, not once per render.
  const selectProjectTitle = useCallback(
    (projects: ReadonlyArray<EnvironmentProject>) =>
      project === null
        ? null
        : (scratchProjectDefaultLabel(project, m) ??
          resolveProjectDisplayTitle(project, projects, projectGrouping)),
    [m, project, projectGrouping],
  );
  // The route's subtitle stands in until the project reaches this client.
  const projectTitle =
    useAtomValue(environmentProjects.projectsAtom, selectProjectTitle) ?? params.subtitle;

  useEffect(() => {
    void visitThread(threadRef);
  }, [threadRef]);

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
            title: m(msg("Agents")),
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
          detailLatestRun: null,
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
        detailLatestRun: deriveLatestThreadRun(projection),
      };
    },
    [providers],
  );
  const {
    latestRun,
    runlessWorkStartedAt,
    activeWorkStartedAt,
    providerSubagentStatus,
    detailLatestRun,
  } = useAtomValue(environmentThreadDetails.structureValueAtom(threadRef, selectActivity));

  const spokenThreadKey = isProviderSubagent ? null : scopedThreadKey(threadRef);
  const working = activeWorkStartedAt !== null;
  const detailBehind = isDetailBehindShell(detailLatestRun, shellRun);
  const spokenActivity = {
    approvalRequestId: approval?.requestId ?? null,
    userInputRequestId: userInput?.requestId ?? null,
    shellPendingUserInput: shell?.hasPendingUserInput === true,
    working,
  };
  useThreadStatusAnnouncements({
    ...spokenActivity,
    threadKey: spokenThreadKey,
    // A preview beside its host names its thread, so the two threads' statuses can't be confused.
    subject: inspectorPreview?.onMaximize === undefined ? null : (shell?.title ?? null),
    detailBehind,
    shellRequestId: shell?.source.pendingRuntimeRequest?.id ?? null,
    run: announcedRun(latestRun, projection?.runs ?? []),
  });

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
    connectionLabel ??
    (syncingMessages
      ? m(msg("Syncing messages…"))
      : environmentLabel !== undefined
        ? `${projectTitle} · ${environmentLabel}`
        : projectTitle);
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
  const toggleAgentsInspector = useCallback(
    () => toggleInspectorMode("agents"),
    [toggleInspectorMode],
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
  const requestPending = approval !== null || userInput !== null;
  const statusPill = useMemo(
    () => (
      <ThreadStatusPill
        threadRef={threadRef}
        queuedCount={runControls.queuedCount}
        hasSubagents={hasSubagents}
        requestPending={requestPending}
        onOpenAgents={canUseInspectorColumn ? toggleAgentsInspector : undefined}
      />
    ),
    [
      canUseInspectorColumn,
      hasSubagents,
      requestPending,
      runControls.queuedCount,
      threadRef,
      toggleAgentsInspector,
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
        <ChildThreadApprovals threadRef={threadRef} />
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
        <ThreadInlineWorkflowCards threadRef={threadRef} />
        {statusPill}
        <PendingReviewComments threadRef={threadRef} onOpenReview={openThreadReview} />
        {approval ? (
          <PendingApprovalCard
            key={approval.requestId}
            threadRef={threadRef}
            approval={approval}
            canOperate={canOperate}
          />
        ) : null}
        <ThreadBranchControl threadRef={threadRef} />
      </>
    ),
    [
      accessory,
      approval,
      backgroundTasks.length,
      canOperate,
      environmentId,
      guestShare,
      hideAccessory,
      missingWorkspace,
      openThreadReview,
      shell,
      sideChatsShown,
      threadRef,
      statusPill,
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
          latestRun={latestRun}
          runlessWorkStartedAt={runlessWorkStartedAt}
          activeWorkStartedAt={activeWorkStartedAt}
          hasSubagents={hasSubagents}
          cwd={cwd}
          canQuoteBase={hasComposer && canOperate}
          openAgents={openAgents}
          contentSidesLeft={contentSides.left}
          contentSidesRight={contentSides.right}
          spokenThreadKey={spokenThreadKey}
          spokenStatus={threadActivityStatus(spokenActivity)}
          detailBehind={detailBehind}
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
            <ThreadHandoffCard thread={shell} />
            <ChildThreadApprovals threadRef={threadRef} />
            {statusPill}
            <ProviderSubagentBar
              provider={providerSubagentProvider}
              modelLabel={
                providerSubagentModel?.name ?? formatModelSlugName(shell.modelSelection.model)
              }
              effortLabel={formatModelSelectionEffort(
                shell.modelSelection,
                providerSubagentProvider?.models,
              )}
              status={providerSubagentStatus}
              inspect={
                providerSubagentProvider?.driver === "antigravity"
                  ? { environmentId, threadId }
                  : null
              }
              onOpenParent={
                shell.lineage.parentThreadId === null
                  ? null
                  : () => {
                      const parent = { environmentId, threadId: shell.lineage.parentThreadId! };
                      const state = navigation.getState();
                      if (
                        inspectorPreview === undefined &&
                        threadLinkStep(state.routes, state.index, parent) === "pop"
                      ) {
                        navigation.goBack();
                        return;
                      }
                      navigation.push("Thread", { ...parent, title: "", subtitle: "" });
                    }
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
            {statusPill}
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
  readonly latestRun: ThreadFeedLatestRun | null;
  readonly runlessWorkStartedAt: string | null;
  readonly activeWorkStartedAt: string | null;
  readonly hasSubagents: boolean;
  readonly cwd: string | null;
  readonly canQuoteBase: boolean;
  readonly openAgents: () => void;
  readonly contentSidesLeft: number;
  readonly contentSidesRight: number;
  /** Null when the thread is not read out. */
  readonly spokenThreadKey: string | null;
  readonly spokenStatus: ThreadActivityStatus;
  /** See isDetailBehindShell. */
  readonly detailBehind: boolean;
}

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
    latestRun,
    runlessWorkStartedAt,
    activeWorkStartedAt,
    hasSubagents,
    cwd,
    canQuoteBase,
    openAgents,
    contentSidesLeft,
    contentSidesRight,
    spokenThreadKey,
    spokenStatus,
    detailBehind,
  } = props;
  const projection =
    useAtomValue(environmentThreadDetails.quietThreadAtom(threadRef))?.projection ?? null;
  const { environmentId, threadId } = threadRef;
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
    gaps: historyGaps,
  } = useAtomValue(environmentThreadDetails.historyAtom(threadRef));
  const toolCallVisibility = useAtomValue(preferencesAtom, (p) => p.toolCallVisibility);
  const openAtLastUserMessage = useAtomValue(
    preferencesAtom,
    (p) => p.openThreadsAtLastUserMessage,
  );
  const childThreadInputs = useAtomValue(environmentThreadShells.childThreadInputsAtom(threadRef));
  const pendingGuestMessages = useMemo(
    () => guestShare?.messages.filter((message) => message.status === "pending") ?? [],
    [guestShare],
  );
  const pendingHandoff = usePendingHandoff(threadRef);
  const lifecycle = useThreadLifecycle(threadRef);
  const mergeBackPending = hasPendingMergeBack(threadId, projection?.contextTransfers);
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
  const { expandedRuns, failedAnchorsByRun } = foldExpansionState;
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(new Set());
  const [expandedRows, setExpandedRows] = useState<ReadonlySet<string>>(new Set());
  // Latched from the first rows: the user message the thread opens at, or null for its end.
  const [openAnchor, setOpenAnchor] = useState<OpenAnchor | null | undefined>(() =>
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
          mergeBack: () => true,
          gap: sameGapRow,
          pendingHandoff: samePendingHandoffRow,
          lifecycle: sameLifecycleRow,
        },
      }),
  );

  const pendingMessage = useAtomValue(threadPendingMessageAtom(scopedThreadKey(threadRef)));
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

  const buildFeed = useCallback(
    () =>
      buildThreadFeed(items, {
        ...(projection ? { attempts: projection.attempts, nodes: projection.nodes } : {}),
        cache: feedCache,
        resolve: m,
        locale,
      }),
    [items, projection, feedCache, m, locale],
  );
  useTurnDetailAnnouncements({
    threadKey: spokenThreadKey,
    detailBehind,
    status: spokenStatus,
    buildFeed,
    attempts: projection?.attempts,
    nodes: projection?.nodes,
    windowsHost,
  });

  // The native List owns its rows outside React; the feed builder reuses its unchanged prefix.
  useEffect(() => {
    const feed = buildThreadFeed(items, {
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
      worktreeSetupProps !== null && !setupTurnStarted ? null : activeWorkStartedAt,
      runlessWorkActive,
      feedCache,
      {
        toolCallVisibility,
        revealedMessageId: null,
        windowsHost,
        hasSubagents,
        environmentId,
        childThreadInputs,
      },
      m,
      locale,
    );
    foldExpansion.syncPresentedFolds(presented);
    const unsettledRunId = threadFeedRunIsUnsettled(latestRun) ? latestRun.runId : null;
    const terminalAnswers = terminalAnswerIds(feed);
    const compactionLabels = threadFeedCompactionLabels(feed, m);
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
        !feedReplyIsInProgress(message, { unsettledRunId, runlessWorkActive });
      const compactionActive =
        unsettledRunId !== null &&
        (entry.type === "activity-group"
          ? isContextCompactionActivityGroup(entry) &&
            entry.runId === unsettledRunId &&
            entry.activities[0]?.projectedItem.item.status === "running"
          : entry.type === "message" &&
            entry.message.runId === unsettledRunId &&
            userMessageKind(entry.message) === "compaction");
      const labels = compactionLabels.get(entry.id);
      return {
        type: entryCellType(entry),
        key: entry.id,
        data: {
          entry,
          expandedRowIds: expandedIdsForEntry(entry, expandedRows),
          showAssistantMeta,
          ...(continuesSteer ? { continuesSteer } : {}),
          compactionActive,
          ...(labels === undefined ? {} : { compactionLabels: labels }),
          foldLoadFailed: isRunFoldLoadFailed(entry, failedAnchorsByRun),
          dimmed: syncingMessages,
          ...(entry.id === setupFoldRowId ? { worktreeSetupFold: worktreeSetupProps } : {}),
        },
      };
    };

    const listed: Array<ListItem<Rows>> = [];
    const gapSeams = historyGapSeamsByRow(
      historyGaps,
      presented,
      feedEntryHistoryEndOrdinal,
      (entry) => (entry.type === "run-fold" && !entry.expanded ? entry.runId : undefined),
    );
    const listGapsBefore = (rowId: string | null) => {
      for (const seamItemId of gapSeams.get(rowId) ?? []) {
        listed.push({
          type: "gap",
          key: `history-gap:${seamItemId}`,
          data: { seamItemId, loading: historyLoading },
        });
      }
    };
    for (let index = 0; index < presented.length; index += 1) {
      listGapsBefore(presented[index]!.id);
      // The worktree setup card sits between two messages, so the second starts a group of its own.
      listed.push(
        toRow(presented[index]!, index - 1 === setupAnchorIndex ? undefined : presented[index - 1]),
      );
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
    listGapsBefore(null);
    if (pendingHandoff !== null) {
      listed.push({
        type: "pendingHandoff",
        key: `pending-handoff:${threadId}`,
        data: { environmentId, endpoints: pendingHandoff },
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
    if (lifecycle !== null) {
      listed.push({
        type: "lifecycle",
        key: `lifecycle:${threadId}`,
        data: { threadRef, lifecycle },
      });
    }

    // Setup and pending rows can arrive before the feed; only its own rows decide the anchor.
    if (openAnchor === undefined && presented.length > 0) {
      // As on the other clients, another agent's message or an automation's counts too.
      const anchor = openAtLastUserMessage
        ? listed.findLast((item) => isUserMessageCell(item.type))
        : undefined;
      // oxlint-disable-next-line react/set-state-in-effect -- The feed is built here for the native List; its first rows decide the opening anchor once.
      setOpenAnchor(
        anchor && isUserMessageCell(anchor.type) ? { type: anchor.type, key: anchor.key } : null,
      );
      // The anchor reaches the list before its first rows, so it never paints the end first.
      if (anchor) return;
    } else if (openAnchor) {
      // A message sent after opening takes the anchor, so its turn comes into view.
      const sentIndex = listed.findLastIndex((item) => item.type === "user-message");
      const sent = listed[sentIndex];
      if (
        sent !== undefined &&
        sentIndex > listed.findIndex((item) => item.key === openAnchor.key)
      ) {
        setOpenAnchor({ type: "user-message", key: sent.key });
      }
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
        if (previous.type === "gap" || item.type === "gap") {
          return previous.type !== "gap" || item.type !== "gap" || !sameGapRow(previous, item);
        }
        if (previous.type === "pendingHandoff" || item.type === "pendingHandoff") {
          return (
            previous.type !== "pendingHandoff" ||
            item.type !== "pendingHandoff" ||
            !samePendingHandoffRow(previous, item)
          );
        }
        if (previous.type === "lifecycle" || item.type === "lifecycle") {
          return (
            previous.type !== "lifecycle" ||
            item.type !== "lifecycle" ||
            !sameLifecycleRow(previous, item)
          );
        }
        if (previous.type === "mergeBack" || item.type === "mergeBack") return false;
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
    historyError,
    historyGaps,
    historyLoading,
    lifecycle,
    pendingHandoff,
    threadRef,
    items,
    openAnchor,
    openAtLastUserMessage,
    latestRun,
    locale,
    m,
    mergeBackPending,
    pendingEntry,
    pendingGuestMessages,
    preparingWorktree,
    projection,
    rows,
    runlessWorkStartedAt,
    setupTurnStarted,
    syncingMessages,
    theme,
    threadId,
    toolCallVisibility,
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

  const actions = useMemo<TimelineActions>(
    () => ({
      threadRef,
      workspaceRoot: cwd,
      canQuote,
      onQuote: (citation) => insertComposerCitation(threadRef, citation),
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
      toggleRow: (rowId, groupId) => {
        setExpandedRows((current) => toggled(current, rowId));
        // A lone call stands in for its group: they open and close together.
        if (groupId !== undefined) setExpandedGroups((current) => toggled(current, groupId));
      },
      toggleGroup: (groupId) => setExpandedGroups((current) => toggled(current, groupId)),
      openAgents,
      toggleFold: (runId, deferredWorkItemIds) => foldExpansion.toggle(runId, deferredWorkItemIds),
      loadEarlier: () =>
        void runAtomCommand(appAtomRegistry, threadEnvironment.loadEarlierHistory, {
          environmentId,
          input: { threadId },
        }),
      loadSkipped: (gapSeamItemId) =>
        void runAtomCommand(appAtomRegistry, threadEnvironment.loadEarlierHistory, {
          environmentId,
          input: { threadId, gapSeamItemId },
        }),
    }),
    [canQuote, cwd, environmentId, foldExpansion, openAgents, threadId, threadRef],
  );

  const timeline = useMemo(
    () => (
      <List
        dataSource={rows}
        renderers={renderers}
        estimatedItemSize={140}
        {...(openAnchor ? { anchorItem: openAnchor } : {})}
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
    [rows, openAnchor, contentSidesLeft, contentSidesRight],
  );

  const showEmptyPlaceholder =
    projection !== null &&
    items.length === 0 &&
    !preparingWorktree &&
    worktreeSetupProps === null &&
    activeWorkStartedAt === null &&
    pendingGuestMessages.length === 0 &&
    pendingEntry === null &&
    !historyLoading &&
    !hasMoreHistory;

  return (
    <TimelineContext.Provider value={actions}>
      {timeline}
      {showEmptyPlaceholder ? (
        <EmptyThreadPlaceholder left={contentSidesLeft} right={contentSidesRight} />
      ) : null}
    </TimelineContext.Provider>
  );
});

/** Mounted only when the thread is empty, so reading top safe area never runs during timeline scroll. */
function EmptyThreadPlaceholder(props: { readonly left: number; readonly right: number }) {
  const theme = useTheme();
  const m = useMessages();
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
        {m(msg("No conversation yet"))}
      </Text>
      <Text
        fontSize={14}
        color={theme.secondary}
        textAlign="center"
        numberOfLines={0}
        layout={{ maxWidth: 320 }}
      >
        {m(msg("Ask the agent to inspect the repo, run a command, or continue the active thread."))}
      </Text>
    </View>
  );
}
