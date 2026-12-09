import { toServerClock } from "@t3tools/client-runtime/clock";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { msg, plural, part } from "gt-react";
import { m, type MessageResolver } from "../i18n/messages";
import {
  findProviderHandoffAtRewindBoundary,
  type OrchestrationV2ProviderTurn,
  type RunAttemptId,
} from "@t3tools/contracts";
import {
  deriveLatestThreadRun,
  deriveThreadRuntime,
} from "@t3tools/client-runtime/state/thread-execution";
import { findRevertCheckpoint } from "@t3tools/client-runtime/state/thread-checkpoints";
import { turnChanges } from "@t3tools/client-runtime/state/thread-repositories";
import {
  COMPACT_COMMAND_PATTERN,
  deriveLatestContextWindowSnapshot,
} from "@t3tools/client-runtime/state/context-window";
import { turnItemIsWorkspacePreparation } from "@t3tools/client-runtime/state/turn-item-presentation";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  latestUnheldRun,
  usageLimitRunPresentedAsLatest,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as Option from "effect/Option";
import type { SetStateAction } from "react";
import {
  applyClaudePromptEffortPrefix,
  resolvePromptInjectedEffort,
  trimMessageText,
} from "@t3tools/shared/model";
import { getProviderModelCapabilities } from "../providerModels";
import { sanitizeThreadErrorMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type {
  EnvironmentThread,
  EnvironmentThreadShell,
  ThreadStructure,
} from "@t3tools/client-runtime/state/shell";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type AssetCreateUrlInput,
  type AssetCreateUrlResult,
  type ChatFileAttachment,
  type CommandId,
  type EnvironmentId,
  isProviderDriverKind,
  ProjectId,
  type MessageId,
  type ModelSelection,
  type OrchestrationMessageContext,
  type PreviewAnnotationPayload,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderThreadId,
  type ServerProvider,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type ThreadContextRecord,
  type EnvironmentContextRecord,
  type ResponseContextRecord,
  type ThreadId,
  type ThreadLinkedPullRequest,
  type RunId,
  type WorktreeSetupSnapshot,
} from "@t3tools/contracts";
import { worktreeSetupAgentStarted } from "@t3tools/client-runtime/worktree-setup";
import * as DateTime from "effect/DateTime";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { readComposerImageBytes } from "./chat/composerAttachmentFiles";
import { videoMimeType } from "@t3tools/shared/video";
import {
  appendCodexArtifactTemplateUsePrompt,
  codexArtifactTemplateUsePrompt,
  type CodexArtifactTemplate,
} from "@t3tools/shared/codexArtifactTemplates";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  type ChatMessage,
  isImageAttachment,
  type SessionPhase,
  type Thread,
  type TurnDiffSummary,
} from "../types";
import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type DraftId,
  type DraftThreadState,
} from "../composerDraftStore";
import * as Schema from "effect/Schema";
import { threadHasStarted } from "../lib/chatThreadActions";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadDetails } from "../state/threads";
import {
  filterTerminalContextsWithText,
  terminalContextDisplayLabels,
  type TerminalContextDraft,
} from "../lib/terminalContext";
import {
  formatInlineContextReference,
  removeInlineContextReference,
  stripInlineContextReferences,
} from "~/lib/composerContextReferences";
import {
  previewAnnotationContextLabel,
  reviewCommentContextLabel,
  terminalContextReference,
} from "../lib/composerContextRecords";
import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import type { DraftThreadEnvMode } from "../composerDraftStore";
import { type ComposerSubmissionIntent } from "../composer-logic";
import type { ReviewCommentContext } from "../reviewCommentContext";
import { derivePhase, type TimelineEntry } from "../session-logic";
import type { PreviewMiniPlayerSource } from "../previewMiniPlayerStore";
import type { DesktopPreviewOverlay } from "../previewStateStore";
import type { RightPanelSurface } from "../rightPanelStore";
import {
  NO_PROVIDER_MODEL_SELECTION,
  resolveSelectableProviderInstanceEntry,
  type ProviderInstanceEntry,
} from "../providerInstances";

type ThreadProjection = EnvironmentThread["projection"];
type ThreadStructureRow = ThreadStructure["visibleTurnItems"][number];

export const LAST_INVOKED_SCRIPT_BY_PROJECT_KEY = "t3code:last-invoked-script-by-project";
export const MAX_HIDDEN_MOUNTED_TERMINAL_THREADS = 10;

export const ENVIRONMENT_RECONNECT_WARNING_GRACE_MS = 2_000;

export function agentControlledBrowserCloseConfirmation(
  surfaces: readonly RightPanelSurface[],
  desktopByTabId: Readonly<Record<string, Pick<DesktopPreviewOverlay, "controller"> | undefined>>,
  resolve: MessageResolver = m,
): string | null {
  const activeBrowserCount = surfaces.filter(
    (surface) =>
      surface.kind === "preview" &&
      surface.resourceId !== null &&
      desktopByTabId[surface.resourceId]?.controller === "agent",
  ).length;
  if (activeBrowserCount === 0) return null;
  if (activeBrowserCount === 1) {
    return [
      resolve(msg("Close browser while the agent is using it?")),
      resolve(
        msg(
          "The agent is actively controlling this browser. Closing it may interrupt the current browser action.",
        ),
      ),
    ].join("\n");
  }
  return [
    resolve(
      msg`${plural(
        { count: activeBrowserCount },
        {
          one: part`Close ${{ count: activeBrowserCount }} browsers while the agent is using them?`,
          other: part`Close ${{ count: activeBrowserCount }} browsers while the agent is using them?`,
        },
      )}`,
    ),
    resolve(
      msg(
        "The agent is actively controlling these browsers. Closing them may interrupt the current browser actions.",
      ),
    ),
  ].join("\n");
}

export function shouldRenderPreviewMiniPlayer(
  source: PreviewMiniPlayerSource | null,
  renderedRightPanelSurface: RightPanelSurface | null,
): boolean {
  if (source === null) return false;
  if (source.kind === "browser") {
    return !(
      renderedRightPanelSurface?.kind === "preview" &&
      renderedRightPanelSurface.resourceId === source.tabId
    );
  }
  return !(
    renderedRightPanelSurface?.kind === "device" &&
    renderedRightPanelSurface.target?.hostId === source.hostId &&
    renderedRightPanelSurface.target.deviceId === source.deviceId
  );
}

export function shouldOpenProactivePullRequest(
  previousTargetKey: string | null | undefined,
  targetKey: string | null,
): boolean {
  return targetKey !== null && targetKey !== previousTargetKey;
}

export function shouldOpenProactiveSubagents(
  previousSubagentsKey: string | null | undefined,
  subagentsKey: string | null,
): boolean {
  return subagentsKey !== null && subagentsKey !== previousSubagentsKey;
}

export function resolveProactiveSubagentsOfferRevision(input: {
  readonly previousSubagentsKey: string | null | undefined;
  readonly nextSubagentsKey: string;
  readonly activeSubagentsKey: string | null;
  readonly panelIsOpen: boolean;
  readonly observedUserActionRevision: number;
  readonly currentUserActionRevision: number;
}): number {
  if (
    input.previousSubagentsKey == null ||
    input.panelIsOpen ||
    input.activeSubagentsKey === null ||
    input.nextSubagentsKey === input.previousSubagentsKey
  ) {
    return input.observedUserActionRevision;
  }
  const previousIds = new Set(input.previousSubagentsKey.split(",").filter((id) => id.length > 0));
  const activeIds = new Set(input.activeSubagentsKey.split(",").filter((id) => id.length > 0));
  const hasNewActiveId = input.nextSubagentsKey
    .split(",")
    .some((id) => id.length > 0 && !previousIds.has(id) && activeIds.has(id));
  return hasNewActiveId ? input.currentUserActionRevision : input.observedUserActionRevision;
}

interface ProactivePanelObservation {
  threadKey: string;
  runningTurnId: RunId | null | undefined;
  targetKey: string | null | undefined;
  subagentsKey: string | null | undefined;
  userActionTurnId: RunId | null;
  userActionRevision: number;
}

export function observeProactivePanelUserChoice(
  previous: ProactivePanelObservation | null,
  input: { threadKey: string; runningTurnId: RunId | null; userActionRevision: number },
): ProactivePanelObservation {
  const sameThread = previous?.threadKey === input.threadKey;
  const newTurn =
    sameThread && input.runningTurnId !== null && input.runningTurnId !== previous.userActionTurnId;
  return {
    threadKey: input.threadKey,
    runningTurnId: sameThread ? previous.runningTurnId : undefined,
    targetKey: sameThread ? previous.targetKey : undefined,
    subagentsKey: sameThread ? previous.subagentsKey : undefined,
    userActionTurnId: input.runningTurnId ?? (sameThread ? previous.userActionTurnId : null),
    userActionRevision:
      !sameThread || newTurn ? input.userActionRevision : previous.userActionRevision,
  };
}

export function shouldRetargetThreadPullRequestPanel(
  previous: ThreadLinkedPullRequest | null,
  current: ThreadLinkedPullRequest | null,
  surface: RightPanelSurface | null,
): boolean {
  if (previous === null || current === null || surface?.kind !== "pull-request") return false;
  const previousRepository = previous.repository.toLowerCase();
  return (
    (previous.projectId !== current.projectId ||
      previousRepository !== current.repository.toLowerCase() ||
      previous.number !== current.number) &&
    surface.projectId === previous.projectId &&
    surface.repository.toLowerCase() === previousRepository &&
    surface.number === previous.number
  );
}

export function shouldOpenProactiveTurnDiff(input: {
  previousRunningTurnId: RunId | null | undefined;
  runningTurnId: RunId | null;
  settledTurnId: RunId | null;
  turnCompleted: boolean;
}): boolean {
  return (
    input.runningTurnId === null &&
    input.turnCompleted &&
    input.settledTurnId !== null &&
    (input.previousRunningTurnId === undefined ||
      input.settledTurnId === input.previousRunningTurnId)
  );
}

export function resolveProactiveTurnDiffAction(input: {
  checkpoint: Pick<TurnDiffSummary, "status" | "files" | "filesTotal" | "repositories"> | undefined;
  isGitRepo: boolean | undefined;
}): "defer" | "ignore" | "open" {
  // A turn that changed tracked repositories has a diff whatever the thread's own folder is.
  if (input.checkpoint?.repositories === undefined) {
    if (input.checkpoint === undefined || input.checkpoint.status === "missing") return "defer";
    if (input.isGitRepo === undefined) return "defer";
    if (
      !input.isGitRepo ||
      input.checkpoint.status !== "ready" ||
      input.checkpoint.files.length === 0
    ) {
      return "ignore";
    }
  }
  const { totals } = turnChanges(input.checkpoint);
  return totals.count >= 3 || totals.additions + totals.deletions >= 50 ? "open" : "ignore";
}

export function codexArtifactTemplatePromptToAppend(
  currentDraft: string,
  template: CodexArtifactTemplate,
): string | null {
  return appendCodexArtifactTemplateUsePrompt(currentDraft, template) === currentDraft
    ? null
    : codexArtifactTemplateUsePrompt(template);
}

export const LastInvokedScriptByProjectSchema = Schema.Record(ProjectId, Schema.String);

export function shouldDockDraftHeroForSubmission(input: {
  isDraftHeroState: boolean;
  activeThreadKey: string | null;
  submissionIntent: ComposerSubmissionIntent;
}): boolean {
  return (
    input.submissionIntent === "foreground" &&
    input.isDraftHeroState &&
    input.activeThreadKey !== null
  );
}

export function shouldReleaseTimelineAnchorForToolActivity(input: {
  anchorMessageId: MessageId | null;
  liveFollowEnabled: boolean;
  runningTurnId: RunId | null;
  timelineEntries: ReadonlyArray<TimelineEntry>;
}): boolean {
  if (input.anchorMessageId === null || !input.liveFollowEnabled || input.runningTurnId === null) {
    return false;
  }

  return input.timelineEntries.some((timelineEntry) => {
    if (timelineEntry.kind !== "work" || timelineEntry.entry.runId !== input.runningTurnId) {
      return false;
    }

    const entry = timelineEntry.entry;
    return (
      entry.tone === "tool" ||
      entry.itemType !== undefined ||
      entry.requestKind !== undefined ||
      (entry.command?.trim().length ?? 0) > 0
    );
  });
}

export {
  holdWorktreeSetupSnapshot,
  resolveVisibleWorktreeSetup,
  type HeldWorktreeSetup,
} from "@t3tools/client-runtime/worktree-setup";

export function resolveWorktreeSetupProgress(input: {
  threadId: ThreadId;
  localPreparing: boolean;
  runStatus: NonNullable<Thread["latestRun"]>["status"] | undefined;
  latest: WorktreeSetupSnapshot | null | undefined;
  held: WorktreeSetupSnapshot | null;
}) {
  const latest = input.latest?.threadId === input.threadId ? input.latest : null;
  const held = input.held?.threadId === input.threadId ? input.held : null;
  const snapshot = latest && (!held || latest.sequence >= held.sequence) ? latest : held;
  return {
    snapshot,
    isPreparingWorktree:
      input.localPreparing ||
      input.runStatus === "preparing" ||
      (snapshot?.phase === "running" && !worktreeSetupAgentStarted(snapshot)),
  };
}

export function resolveDraftHeroState(input: {
  isLocalDraftThread: boolean;
  hasTimelineEntries: boolean;
  isWorking: boolean;
  draftHeroDockRequested: boolean;
  backgroundSubmissionPending: boolean;
  hasWorktreeSetupCard?: boolean;
}): boolean {
  if (input.hasWorktreeSetupCard) {
    return false;
  }
  if (input.backgroundSubmissionPending) {
    return true;
  }
  return (
    input.isLocalDraftThread &&
    !input.hasTimelineEntries &&
    !input.isWorking &&
    !input.draftHeroDockRequested
  );
}

/** Remounting or initially emptying LegendList flashes the chat pane, even for cached threads. */
export type HeldThreadTimeline<T extends readonly unknown[]> = {
  threadKey: string | null;
  entries: T;
};

const MAX_REMEMBERED_THREAD_TIMELINES = 16;

let rememberedThreadTimelines = new Map<string, HeldThreadTimeline<readonly unknown[]>>();
let rememberedThreadTimelineOrder: string[] = [];

function rememberThreadTimelineEntries(held: HeldThreadTimeline<readonly unknown[]>): void {
  if (held.threadKey === null) {
    return;
  }
  rememberedThreadTimelines.set(held.threadKey, held);
  rememberedThreadTimelineOrder = [
    ...rememberedThreadTimelineOrder.filter((key) => key !== held.threadKey),
    held.threadKey,
  ];
  while (rememberedThreadTimelineOrder.length > MAX_REMEMBERED_THREAD_TIMELINES) {
    const evicted = rememberedThreadTimelineOrder.shift();
    if (evicted !== undefined) {
      rememberedThreadTimelines.delete(evicted);
    }
  }
}

export function rememberReadyThreadTimeline<T extends readonly unknown[]>(
  held: HeldThreadTimeline<T>,
): void {
  if (held.threadKey === null || held.entries.length === 0) {
    return;
  }
  rememberThreadTimelineEntries(held);
}

export function peekRememberedThreadTimeline<T extends readonly unknown[]>(
  threadKey: string | null,
): T | null {
  if (threadKey === null) {
    return null;
  }
  return (rememberedThreadTimelines.get(threadKey)?.entries as T | undefined) ?? null;
}

export function resetHeldThreadTimeline(): void {
  rememberedThreadTimelines = new Map();
  rememberedThreadTimelineOrder = [];
}

export function resolveThreadSwitchTimeline<T extends readonly unknown[]>(input: {
  loading: boolean;
  activeThreadKey: string | null;
  nextEntries: T;
  rememberedForActive?: T | null;
}): T {
  if (input.nextEntries.length > 0) {
    return input.nextEntries;
  }

  const rememberedForActive =
    input.rememberedForActive ?? peekRememberedThreadTimeline<T>(input.activeThreadKey);
  if (input.loading && rememberedForActive !== null && rememberedForActive.length > 0) {
    return rememberedForActive;
  }

  return input.nextEntries;
}

export function startNewThreadForProject(
  projectRef: ScopedProjectRef | null,
  handleNewThread: (projectRef: ScopedProjectRef) => Promise<unknown>,
): boolean {
  if (projectRef === null) return false;
  void handleNewThread(projectRef);

  return true;
}

export function resolveThreadMetadataUpdateForNextTurn(input: {
  currentModelSelection: ModelSelection;
  nextModelSelection?: ModelSelection;
  currentBranch: string | null;
  nextBranch?: string;
}): {
  modelSelection?: ModelSelection;
  branch?: string;
  worktreePath?: null;
} | null {
  const nextModelSelection = input.nextModelSelection;
  const modelSelectionChanged =
    nextModelSelection !== undefined &&
    (nextModelSelection.model !== input.currentModelSelection.model ||
      nextModelSelection.instanceId !== input.currentModelSelection.instanceId ||
      JSON.stringify(nextModelSelection.options ?? null) !==
        JSON.stringify(input.currentModelSelection.options ?? null));
  const branchChanged = input.nextBranch !== undefined && input.nextBranch !== input.currentBranch;
  if (!modelSelectionChanged && !branchChanged) {
    return null;
  }
  return {
    ...(modelSelectionChanged ? { modelSelection: nextModelSelection } : {}),
    ...(branchChanged ? { branch: input.nextBranch, worktreePath: null } : {}),
  };
}

export function buildLocalDraftThread(
  threadId: ThreadId,
  draftThread: DraftThreadState,
  fallbackModelSelection: ModelSelection,
  resolve: MessageResolver = m,
): Thread {
  const timestamp = DateTime.makeUnsafe(draftThread.createdAt);
  return presentThreadShell(draftThread.environmentId, {
    id: threadId,
    projectId: draftThread.projectId,
    title: resolve(msg("New thread")),
    providerInstanceId: fallbackModelSelection.instanceId,
    modelSelection: fallbackModelSelection,
    runtimeMode: draftThread.runtimeMode,
    interactionMode: draftThread.interactionMode,
    branch: draftThread.branch,
    worktreePath: draftThread.worktreePath,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
  });
}

export function resolveComposerProviderSelection(input: {
  entries: ReadonlyArray<ProviderInstanceEntry>;
  candidateInstanceIds: ReadonlyArray<ProviderInstanceId | null | undefined>;
  lockedProvider: ProviderDriverKind | null;
  lockedInstanceId: ProviderInstanceId | null | undefined;
}) {
  const requestedInstanceId = input.candidateInstanceIds.find(
    (candidate) => candidate != null && candidate !== NO_PROVIDER_MODEL_SELECTION.instanceId,
  );
  const requestedDriverKind =
    input.lockedProvider ??
    input.entries.find((entry) => entry.instanceId === requestedInstanceId)?.driverKind ??
    input.entries[0]?.driverKind ??
    ProviderDriverKind.make("unconfigured");
  const lockedContinuationGroupKey = input.lockedProvider
    ? (input.entries.find((entry) => entry.instanceId === input.lockedInstanceId)
        ?.continuationGroupKey ?? null)
    : null;
  // Missing metadata must not move Antigravity history into another Google profile.
  const requiresExactInstance =
    input.lockedProvider === "antigravity" &&
    input.lockedInstanceId != null &&
    lockedContinuationGroupKey === null;
  const compatibleEntries = input.entries.filter(
    (entry) =>
      (!input.lockedProvider || entry.driverKind === input.lockedProvider) &&
      (!lockedContinuationGroupKey || entry.continuationGroupKey === lockedContinuationGroupKey) &&
      (!requiresExactInstance || entry.instanceId === input.lockedInstanceId),
  );
  const selectedProviderEntry =
    input.candidateInstanceIds
      .map((candidate) =>
        compatibleEntries.find(
          (entry) => entry.instanceId === candidate && entry.enabled && entry.isAvailable,
        ),
      )
      .find((entry) => entry !== undefined) ??
    resolveSelectableProviderInstanceEntry(
      compatibleEntries.filter((entry) => entry.driverKind === requestedDriverKind),
      undefined,
    ) ??
    resolveSelectableProviderInstanceEntry(compatibleEntries, undefined);
  const unavailableProviderInstanceId = selectedProviderEntry
    ? undefined
    : input.lockedProvider
      ? (input.lockedInstanceId ?? requestedInstanceId)
      : requestedInstanceId;
  return {
    selectedProviderEntry,
    requestedInstanceId,
    requestedDriverKind,
    lockedContinuationGroupKey,
    unavailableProviderInstanceId,
  };
}

export function getAntigravitySendBlockReason(
  provider:
    | Pick<ServerProvider, "driver" | "installed" | "auth" | "models" | "status">
    | null
    | undefined,
  model: string,
  resolve: MessageResolver = m,
): string | null {
  if (provider?.driver !== "antigravity") return null;
  if (!provider.installed) {
    return resolve(msg("Install Antigravity in provider settings before sending."));
  }
  if (provider.auth.status === "unauthenticated") {
    return resolve(msg("Sign in to Antigravity in provider settings before sending."));
  }
  const slug = model.trim();
  if (slug.length === 0) return resolve(msg("Choose an Antigravity model before sending."));
  if (provider.auth.status === "unknown") return null;
  if (provider.models.length === 0) {
    return resolve(msg("Refresh Antigravity models in provider settings before sending."));
  }
  if (
    provider.status === "ready" &&
    slug !== ANTIGRAVITY_DEFAULT_MODEL &&
    !provider.models.some((entry) => entry.slug === slug || entry.aliases?.includes(slug))
  ) {
    return resolve(msg("That Antigravity model is no longer available. Choose another model."));
  }
  return null;
}

export function reconcileMountedTerminalThreadIds(input: {
  currentThreadIds: ReadonlyArray<string>;
  openThreadIds: ReadonlyArray<string>;
  activeThreadId: string | null;
  activeThreadTerminalOpen: boolean;
  maxHiddenThreadCount?: number;
}): string[] {
  const openThreadIdSet = new Set(input.openThreadIds);
  const hiddenThreadIds = input.currentThreadIds.filter(
    (threadId) => threadId !== input.activeThreadId && openThreadIdSet.has(threadId),
  );
  const maxHiddenThreadCount = Math.max(
    0,
    input.maxHiddenThreadCount ?? MAX_HIDDEN_MOUNTED_TERMINAL_THREADS,
  );
  const nextThreadIds =
    hiddenThreadIds.length > maxHiddenThreadCount
      ? hiddenThreadIds.slice(-maxHiddenThreadCount)
      : hiddenThreadIds;

  if (
    input.activeThreadId &&
    input.activeThreadTerminalOpen &&
    !nextThreadIds.includes(input.activeThreadId)
  ) {
    nextThreadIds.push(input.activeThreadId);
  }

  return nextThreadIds;
}

// Null identifies the project checkout when a launch or session is known.
export function resolveTerminalWorktreePath(input: {
  launchContext: { readonly worktreePath: string | null } | null;
  summary: { readonly worktreePath: string | null } | null;
  threadWorktreePath: string | null;
}): string | null {
  if (input.launchContext !== null) return input.launchContext.worktreePath;
  if (input.summary !== null) return input.summary.worktreePath;
  return input.threadWorktreePath;
}

export async function resolveFileAttachmentUrl(input: {
  attachment: ChatFileAttachment;
  environmentId: EnvironmentId;
  httpBaseUrl: string;
  createAssetUrl: (input: {
    environmentId: EnvironmentId;
    input: AssetCreateUrlInput;
  }) => Promise<AtomCommandResult<AssetCreateUrlResult, unknown>>;
}): Promise<string> {
  const { attachment } = input;
  const result = await input.createAssetUrl({
    environmentId: input.environmentId,
    input: {
      resource: {
        _tag: "attachment",
        attachmentId: attachment.id,
        fileName: attachment.name,
        mimeType: videoMimeType(attachment) ?? attachment.mimeType,
      },
    },
  });
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  const url = resolveAssetUrl(input.httpBaseUrl, result.value.relativeUrl);
  if (url === null) throw new Error(m(msg("The environment returned an invalid attachment URL.")));
  return url;
}

export async function prepareRevertedMessageAttachments(input: {
  message: ChatMessage;
  environmentId: EnvironmentId;
  httpBaseUrl: string;
  createAssetUrl: Parameters<typeof resolveFileAttachmentUrl>[0]["createAssetUrl"];
}): Promise<File[]> {
  return Promise.all(
    (input.message.attachments ?? []).map(async (attachment) => {
      if (attachment.type !== "image" && attachment.type !== "file") {
        throw new Error(m(msg("This message has an attachment that cannot be restored.")));
      }
      const result = await input.createAssetUrl({
        environmentId: input.environmentId,
        input: {
          resource: {
            _tag: "attachment",
            attachmentId: attachment.id,
            fileName: attachment.name,
            mimeType: attachment.mimeType,
          },
        },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      const url = resolveAssetUrl(input.httpBaseUrl, result.value.relativeUrl);
      if (url === null)
        throw new Error(m(msg("The environment returned an invalid attachment URL.")));
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok)
        throw new Error(m(msg`Could not restore attachment: ${{ name: attachment.name }}`));
      const file = new File([await response.blob()], attachment.name, {
        type: attachment.mimeType,
      });
      if (attachment.type === "image") await readComposerImageBytes(file);
      return file;
    }),
  );
}

const timelineEphemeralPreviewUrlsCache = new WeakMap<
  ReadonlyArray<Pick<TimelineEntry, "kind"> & { message?: ChatMessage }>,
  boolean
>();

export function timelineHasEphemeralPreviewUrls(
  entries: ReadonlyArray<Pick<TimelineEntry, "kind"> & { message?: ChatMessage }>,
): boolean {
  const cached = timelineEphemeralPreviewUrlsCache.get(entries);
  if (cached !== undefined) return cached;
  let hasBlob = false;
  for (const entry of entries) {
    if (entry.kind !== "message" || entry.message === undefined) continue;
    const message = entry.message;
    if (message.role !== "user" || !message.attachments || message.attachments.length === 0) {
      continue;
    }
    for (const attachment of message.attachments) {
      if (isImageAttachment(attachment) && attachment.previewUrl?.startsWith("blob:")) {
        hasBlob = true;
        break;
      }
    }
    if (hasBlob) break;
  }
  timelineEphemeralPreviewUrlsCache.set(entries, hasBlob);
  return hasBlob;
}

export function collectUserMessageBlobPreviewUrls(message: ChatMessage): string[] {
  if (message.role !== "user" || !message.attachments) {
    return [];
  }
  const previewUrls: string[] = [];
  for (const attachment of message.attachments) {
    if (!isImageAttachment(attachment)) continue;
    if (!attachment.previewUrl || !attachment.previewUrl.startsWith("blob:")) continue;
    previewUrls.push(attachment.previewUrl);
  }
  return previewUrls;
}

export { readFileAsDataUrl } from "../lib/imageCompression";

export { resolveSendEnvMode } from "@t3tools/shared/projectSettings";

export function resolveBackgroundDraftWorkspaceOptions(input: {
  envMode: DraftThreadEnvMode;
  branch: string | null;
  startFromOrigin: boolean;
}): {
  envMode: DraftThreadEnvMode;
  branch: string | null;
  worktreePath: null;
  startFromOrigin: boolean;
} {
  return {
    envMode: input.envMode,
    branch: input.branch,
    worktreePath: null,
    startFromOrigin: input.envMode === "worktree" && input.startFromOrigin,
  };
}

export function cloneComposerImageForRetry(
  image: ComposerImageAttachment,
): ComposerImageAttachment {
  if (typeof URL === "undefined" || !image.previewUrl.startsWith("blob:")) {
    return image;
  }
  try {
    return {
      ...image,
      previewUrl: URL.createObjectURL(image.file),
    };
  } catch {
    return image;
  }
}

export function deriveComposerSendState(options: {
  prompt: string;
  imageCount: number;
  existingAttachmentCount?: number;
  terminalContexts: ReadonlyArray<TerminalContextDraft>;
  elementContextCount?: number;
}): {
  trimmedPrompt: string;
  sendableTerminalContexts: TerminalContextDraft[];
  expiredTerminalContextCount: number;
  hasSendableContent: boolean;
} {
  const trimmedPrompt = stripInlineContextReferences(options.prompt).trim();
  const sendableTerminalContexts = filterTerminalContextsWithText(options.terminalContexts);
  const expiredTerminalContextCount =
    options.terminalContexts.length - sendableTerminalContexts.length;
  const elementContextCount = options.elementContextCount ?? 0;
  return {
    trimmedPrompt,
    sendableTerminalContexts,
    expiredTerminalContextCount,
    hasSendableContent:
      trimmedPrompt.length > 0 ||
      options.imageCount > 0 ||
      (options.existingAttachmentCount ?? 0) > 0 ||
      sendableTerminalContexts.length > 0 ||
      elementContextCount > 0,
  };
}

export function buildExpiredTerminalContextToastCopy(
  expiredTerminalContextCount: number,
  variant: "omitted" | "empty",
  resolve: MessageResolver = m,
): { title: string; description: string } {
  const count = Math.max(1, Math.floor(expiredTerminalContextCount));
  if (variant === "empty") {
    return {
      title: resolve(
        msg`${plural(
          { count },
          {
            "=1": "Expired terminal context won't be sent",
            other: "Expired terminal contexts won't be sent",
          },
        )}`,
      ),
      description: resolve(
        msg`${plural(
          { count },
          {
            "=1": "Remove it or re-add it to include terminal output.",
            other: "Remove them or re-add them to include terminal output.",
          },
        )}`,
      ),
    };
  }
  return {
    title: resolve(
      msg`${plural(
        { count },
        {
          "=1": "Expired terminal context omitted from message",
          other: "Expired terminal contexts omitted from message",
        },
      )}`,
    ),
    description: resolve(
      msg`${plural(
        { count },
        {
          "=1": "Re-add it if you want that terminal output included.",
          other: "Re-add them if you want that terminal output included.",
        },
      )}`,
    ),
  };
}

export function branchMismatchKey(
  threadId: string | null,
  mismatch: { threadBranch: string; currentBranch: string } | null,
): string | null {
  if (!threadId || !mismatch) {
    return null;
  }
  return `${threadId}:${mismatch.threadBranch}:${mismatch.currentBranch}`;
}

// Composer autofocus makes focus unreliable as draft intent.
export function shouldShowBranchMismatchBanner(input: {
  hasMismatch: boolean;
  isDismissed: boolean;
  composerHasContent: boolean;
  wasShownForCurrentMismatch: boolean;
}): boolean {
  if (!input.hasMismatch || input.isDismissed) {
    return false;
  }
  return input.composerHasContent || input.wasShownForCurrentMismatch;
}

const sessionDismissedBranchMismatchKeys = new Set<string>();

export function dismissBranchMismatchForSession(key: string): void {
  sessionDismissedBranchMismatchKeys.add(key);
}

export function isBranchMismatchDismissedForSession(key: string | null): boolean {
  return key !== null && sessionDismissedBranchMismatchKeys.has(key);
}

const VCS_CHECKOUT_HINT_STORAGE_KEY = "t3code:vcs-checkout-hint-v1";
const MAX_VCS_CHECKOUT_HINTS = 64;

interface CheckoutHint {
  readonly isRepo: boolean;
  readonly refName: string | null;
}

// Persist recent checkout repo/branch hints so Frame 0 renders the branch strip before live VCS status arrives.
let sessionCheckoutHints = new Map<string, CheckoutHint>();
let syncedCheckoutHintsRaw: string | null | undefined;
// Track live observations from the current session separately so persisted non-repo hints never override send decisions.
const inSessionCheckoutIsRepo = new Map<string, boolean>();

function checkoutHintKey(environmentId: EnvironmentId, cwd: string): string {
  return JSON.stringify([environmentId, cwd]);
}

function getCheckoutHintStorage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") {
      return null;
    }
    return typeof localStorage.getItem === "function" && typeof localStorage.setItem === "function"
      ? localStorage
      : null;
  } catch {
    return null;
  }
}

function normalizeCheckoutHint(hint: CheckoutHint): CheckoutHint {
  return {
    isRepo: hint.isRepo,
    refName: hint.isRepo && hint.refName !== null && hint.refName.length > 0 ? hint.refName : null,
  };
}

function parseCheckoutHints(raw: string | null): Map<string, CheckoutHint> {
  const hints = new Map<string, CheckoutHint>();
  if (raw === null) {
    return hints;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return hints;
    }
    for (const entry of parsed) {
      if (!Array.isArray(entry) || entry.length !== 2) {
        continue;
      }
      const [key, value]: readonly unknown[] = entry;
      if (
        typeof key === "string" &&
        value !== null &&
        typeof value === "object" &&
        "isRepo" in value &&
        "refName" in value &&
        typeof value.isRepo === "boolean" &&
        (value.refName === null || typeof value.refName === "string")
      ) {
        hints.set(key, normalizeCheckoutHint({ isRepo: value.isRepo, refName: value.refName }));
      }
    }
  } catch {
    return hints;
  }
  while (hints.size > MAX_VCS_CHECKOUT_HINTS) {
    const oldestKey = hints.keys().next().value;
    if (oldestKey === undefined) break;
    hints.delete(oldestKey);
  }
  return hints;
}

function readCheckoutHints(): Map<string, CheckoutHint> {
  const storage = getCheckoutHintStorage();
  if (!storage) {
    return sessionCheckoutHints;
  }
  let raw: string | null;
  try {
    raw = storage.getItem(VCS_CHECKOUT_HINT_STORAGE_KEY);
  } catch {
    return sessionCheckoutHints;
  }
  if (raw === syncedCheckoutHintsRaw) {
    return sessionCheckoutHints;
  }
  sessionCheckoutHints = parseCheckoutHints(raw);
  syncedCheckoutHintsRaw = raw;
  return sessionCheckoutHints;
}

function isLatestCheckoutHint(
  hints: Map<string, CheckoutHint>,
  key: string,
  next: CheckoutHint,
): boolean {
  const existing = hints.get(key);
  if (!existing || existing.isRepo !== next.isRepo || existing.refName !== next.refName) {
    return false;
  }
  let lastKey: string | undefined;
  for (const entryKey of hints.keys()) {
    lastKey = entryKey;
  }
  return lastKey === key;
}

function writeCheckoutHint(key: string, hint: CheckoutHint): void {
  const next = normalizeCheckoutHint(hint);
  const hints = readCheckoutHints();
  if (isLatestCheckoutHint(hints, key, next)) {
    return;
  }
  hints.delete(key);
  hints.set(key, next);
  while (hints.size > MAX_VCS_CHECKOUT_HINTS) {
    const oldestKey = hints.keys().next().value;
    if (oldestKey === undefined) break;
    hints.delete(oldestKey);
  }
  const storage = getCheckoutHintStorage();
  if (!storage) {
    return;
  }
  try {
    const serialized = JSON.stringify([...hints.entries()]);
    storage.setItem(VCS_CHECKOUT_HINT_STORAGE_KEY, serialized);
    syncedCheckoutHintsRaw = serialized;
  } catch {
    // Keep the in-memory cache when localStorage writes fail.
  }
}

export function rememberCheckoutIsRepo(
  environmentId: EnvironmentId,
  cwd: string,
  isRepo: boolean,
  refName?: string | null | undefined,
): void {
  const key = checkoutHintKey(environmentId, cwd);
  inSessionCheckoutIsRepo.delete(key);
  inSessionCheckoutIsRepo.set(key, isRepo);
  while (inSessionCheckoutIsRepo.size > MAX_VCS_CHECKOUT_HINTS) {
    const oldestKey = inSessionCheckoutIsRepo.keys().next().value;
    if (oldestKey === undefined) break;
    inSessionCheckoutIsRepo.delete(oldestKey);
  }
  const existing = readCheckoutHints().get(key);
  const nextRefName = isRepo
    ? refName !== undefined
      ? refName
      : (existing?.refName ?? null)
    : null;
  writeCheckoutHint(key, { isRepo, refName: nextRefName });
}

export function recallCheckoutIsRepo(
  environmentId: EnvironmentId,
  cwd: string | null,
  options?: { readonly sessionOnly?: boolean },
): boolean | undefined {
  if (cwd === null) return undefined;
  const key = checkoutHintKey(environmentId, cwd);
  if (options?.sessionOnly) {
    return inSessionCheckoutIsRepo.get(key);
  }
  return inSessionCheckoutIsRepo.get(key) ?? readCheckoutHints().get(key)?.isRepo;
}

// Imported history lacks a session until its first prompt; resolve its instance before locking the driver.
export function deriveLockedProvider(input: {
  thread: Thread | null | undefined;
  selectedProvider: string | null;
  threadProvider: string | null;
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">>;
}): ProviderDriverKind | null {
  if (!threadHasStarted(input.thread)) {
    return null;
  }
  const sessionProvider = input.thread?.runtime?.providerName ?? null;
  if (sessionProvider && isProviderDriverKind(sessionProvider)) {
    return sessionProvider;
  }
  // Missing catalog entries must not switch a started thread's driver.
  const threadProvider =
    input.providers.find((provider) => provider.instanceId === input.threadProvider)?.driver ??
    input.threadProvider;
  const selectedProvider =
    input.providers.find((provider) => provider.instanceId === input.selectedProvider)?.driver ??
    input.selectedProvider;
  const narrowedThreadProvider =
    threadProvider && isProviderDriverKind(threadProvider) ? threadProvider : null;
  const narrowedSelectedProvider =
    selectedProvider && isProviderDriverKind(selectedProvider) ? selectedProvider : null;
  return narrowedThreadProvider ?? narrowedSelectedProvider ?? null;
}

export function getStartedThreadModelChangeBlockReason(
  input: {
    hasStartedSession: boolean;
    supportsProviderSwitchingViaHandoff?: boolean;
    currentModelSelection: ModelSelection;
    currentProviderInstanceId?: ModelSelection["instanceId"] | null | undefined;
    nextModelSelection: ModelSelection;
  },
  resolve: MessageResolver = m,
): { title: string; description: string } | null {
  if (!input.hasStartedSession) {
    return null;
  }
  const currentModelSelection = {
    ...input.currentModelSelection,
    instanceId: input.currentProviderInstanceId ?? input.currentModelSelection.instanceId,
  };
  if (
    currentModelSelection.instanceId === input.nextModelSelection.instanceId ||
    input.supportsProviderSwitchingViaHandoff === true
  ) {
    return null;
  }
  return {
    title: resolve(msg("Start a new chat to switch providers")),
    description: resolve(
      msg("This thread does not support switching providers after it has started."),
    ),
  };
}

export async function waitForRevertedMessage(
  threadRef: ScopedThreadRef,
  turnCount: number,
  requestId: CommandId,
  revert: () => Promise<void>,
  timeoutMs = 120_000,
): Promise<ReadonlyArray<string>> {
  const threadAtom = environmentThreadDetails.stateAtom(threadRef);
  const readProjection = () => Option.getOrNull(appAtomRegistry.get(threadAtom).data);
  const initial = readProjection();
  const providerThreadId = initial?.thread.activeProviderThreadId;
  const initialProviderThread = initial?.providerThreads.find(
    (providerThread) => providerThread.id === providerThreadId,
  );
  const initialProviderThreadIds = new Set(initial?.providerThreads.map((thread) => thread.id));
  // Paging can omit the source run. Rollback commits the entire settled suffix atomically.
  const witness = initial?.runs.reduce<(typeof initial.runs)[number] | undefined>((latest, run) => {
    if (
      run.ordinal <= turnCount ||
      (run.status !== "completed" &&
        run.status !== "interrupted" &&
        run.status !== "failed" &&
        run.status !== "cancelled")
    )
      return latest;
    return latest === undefined || run.ordinal > latest.ordinal ? run : latest;
  }, undefined);
  if (witness === undefined) {
    throw new Error(m(msg("The thread has changed. Select a message to rewind again.")));
  }
  return new Promise<ReadonlyArray<string>>((resolve, reject) => {
    let settled = false;
    let accepted = false;
    let unsubscribe = () => {};
    let timeout: ReturnType<typeof globalThis.setTimeout> | undefined;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      if (timeout !== undefined) globalThis.clearTimeout(timeout);
      unsubscribe();
      if (error !== undefined) return reject(error);
      const unrestored = readProjection()?.thread.rollbackUnrestored;
      resolve(unrestored?.requestId === requestId ? unrestored.repositories : []);
    };
    const inspect = () => {
      const thread = readProjection();
      if (!thread) return;
      const failure = thread.thread.rollbackFailure;
      if (failure?.requestId === requestId) {
        finish(new Error(failure.message));
        return;
      }
      if (
        accepted &&
        thread.providerThreads.some(
          (providerThread) =>
            (providerThread.id === providerThreadId ||
              // Claude resets to a fresh root session when rewinding to thread start.
              ((turnCount === 0 || initialProviderThread?.firstRunOrdinal === turnCount + 1) &&
                providerThread.ownerNodeId === null &&
                providerThread.appThreadId === initial?.thread.id &&
                providerThread.providerInstanceId === initialProviderThread?.providerInstanceId &&
                !initialProviderThreadIds.has(providerThread.id))) &&
            providerThread.lastRunOrdinal === (turnCount === 0 ? null : turnCount),
        ) &&
        thread.runs.some((run) => run.id === witness.id && run.status === "rolled_back")
      )
        finish();
    };
    unsubscribe = appAtomRegistry.subscribe(threadAtom, inspect);
    timeout = globalThis.setTimeout(() => {
      finish(new Error(m(msg("Timed out waiting for the thread to rewind."))));
    }, timeoutMs);
    Promise.resolve()
      .then(revert)
      .then(() => {
        accepted = true;
        inspect();
      }, finish);
  });
}

export interface LocalDispatchSnapshot {
  startedAt: string;
  preparingWorktree: boolean;
  submissionIntent: ComposerSubmissionIntent;
  /** The send's provider; the thread still names the previous one until the server switches. */
  providerInstanceId: ProviderInstanceId | null;
  latestUserMessageId: ChatMessage["id"] | null;
  latestRunId: RunId | null;
  latestRunRequestedAt: string | null;
  latestRunStartedAt: string | null;
  latestRunCompletedAt: string | null;
  runtimeStatus: NonNullable<Thread["runtime"]>["status"] | null;
  runtimeUpdatedAt: string | null;
}

export function createLocalDispatchSnapshot(
  activeThread: Thread | undefined,
  options?: {
    environmentId?: EnvironmentId;
    preparingWorktree?: boolean;
    latestUserMessageId?: ChatMessage["id"] | null;
    submissionIntent?: ComposerSubmissionIntent;
    providerInstanceId?: ProviderInstanceId;
  },
): LocalDispatchSnapshot {
  const environmentId = options?.environmentId ?? activeThread?.environmentId;
  const latestRun = activeThread?.latestRun ?? null;
  const runtime = activeThread?.runtime ?? null;
  return {
    startedAt: new Date(
      environmentId === undefined ? Date.now() : toServerClock(environmentId, Date.now()),
    ).toISOString(),
    preparingWorktree: Boolean(options?.preparingWorktree),
    submissionIntent: options?.submissionIntent ?? "foreground",
    providerInstanceId: options?.providerInstanceId ?? null,
    latestUserMessageId: options?.latestUserMessageId ?? null,
    latestRunId: latestRun?.runId ?? null,
    latestRunRequestedAt: latestRun?.requestedAt ?? null,
    latestRunStartedAt: latestRun?.startedAt ?? null,
    latestRunCompletedAt: latestRun?.completedAt ?? null,
    runtimeStatus: runtime?.status ?? null,
    runtimeUpdatedAt: runtime?.updatedAt ?? null,
  };
}

export interface ServerVisibleTurnItemsSummary {
  readonly committedUserMessageIds: ReadonlySet<MessageId>;
  readonly latestUserItem:
    | Extract<ThreadStructureRow["item"], { type: "user_message" }>
    | undefined;
  readonly hasCompactableUserMessage: boolean;
  readonly hasStreamedRows: boolean;
  readonly hasVisibleTimelineEntry: boolean;
  readonly compactionSettledRunIds: ReadonlySet<RunId>;
  readonly compactionRunningRunIds: ReadonlySet<RunId>;
  readonly userMessages: ReadonlyArray<ChatMessage>;
  readonly userMessageEntries: ReadonlyArray<{
    readonly message: ChatMessage;
    readonly ordinal: number;
  }>;
}

const serverVisibleTurnItemsSummaryCache = new WeakMap<
  ReadonlyArray<ThreadStructureRow>,
  ServerVisibleTurnItemsSummary
>();

/** Single WeakMap-memoized pass over visibleTurnItems for all ChatView metadata scans. */
export function summarizeServerVisibleTurnItems(
  visibleTurnItems: ReadonlyArray<ThreadStructureRow>,
): ServerVisibleTurnItemsSummary {
  const cached = serverVisibleTurnItemsSummaryCache.get(visibleTurnItems);
  if (cached !== undefined) return cached;

  const committedUserMessageIds = new Set<MessageId>();
  const compactionSettledRunIds = new Set<RunId>();
  const compactionRunningRunIds = new Set<RunId>();
  const foldedAnswerRunIdByMessageId = new Map<string, RunId | null>();
  const userMessageCandidates: Array<{
    readonly message: ChatMessage;
    readonly ordinal: number;
    readonly runId: RunId | null;
  }> = [];
  let latestUserItem: Extract<ThreadStructureRow["item"], { type: "user_message" }> | undefined;
  let hasCompactableUserMessage = false;
  let hasStreamedRows = false;
  let hasNonUserVisibleEntry = false;

  for (const row of visibleTurnItems) {
    const { item } = row;
    if (item.type === "assistant_message" || item.type === "reasoning") {
      hasStreamedRows = true;
      hasNonUserVisibleEntry = true;
      continue;
    }
    if (item.type === "checkpoint") continue;
    if (turnItemIsWorkspacePreparation(item) && !item.deferredWork) continue;
    if (item.type === "compaction") {
      hasNonUserVisibleEntry = true;
      if (item.runId !== null) {
        if (item.status === "running") {
          compactionRunningRunIds.add(item.runId);
        } else if (
          item.status === "completed" ||
          item.status === "failed" ||
          item.status === "interrupted" ||
          item.status === "cancelled"
        ) {
          compactionSettledRunIds.add(item.runId);
        }
      }
      continue;
    }
    if (item.type === "user_input_request") {
      hasNonUserVisibleEntry = true;
      if (item.questionAnswer) {
        foldedAnswerRunIdByMessageId.set(
          `async-answer:${item.questionAnswer.requestId}`,
          item.runId,
        );
      }
      continue;
    }
    if (item.type !== "user_message") {
      hasNonUserVisibleEntry = true;
      continue;
    }

    committedUserMessageIds.add(item.messageId);
    latestUserItem = item;
    if (
      !hasCompactableUserMessage &&
      (item.text.trim().toLowerCase() !== "/compact" || item.attachments.length > 0)
    ) {
      hasCompactableUserMessage = true;
    }
    if (item.inputIntent === "queued_turn" && item.status === "pending") continue;
    const message: ChatMessage = {
      id: item.messageId,
      role: "user",
      text: item.text,
      ...(item.context ? { context: item.context } : {}),
      ...(item.attachments.length > 0 ? { attachments: item.attachments } : {}),
      runId: item.runId,
      streaming: false,
      createdBy: item.createdBy,
      creationSource: item.creationSource,
      ...(item.senderThreadId !== undefined ? { senderThreadId: item.senderThreadId } : {}),
      ...(item.linkedSender !== undefined ? { linkedSender: item.linkedSender } : {}),
      ...(item.idleCompaction !== undefined ? { idleCompaction: item.idleCompaction } : {}),
      ...(item.scheduledTaskId !== undefined ? { scheduledTaskId: item.scheduledTaskId } : {}),
      createdAt: DateTime.formatIso(item.startedAt ?? item.updatedAt),
      updatedAt: DateTime.formatIso(item.updatedAt),
      inputIntent: item.inputIntent,
    };
    userMessageCandidates.push({ message, ordinal: item.ordinal, runId: item.runId });
  }

  const userMessageEntries =
    foldedAnswerRunIdByMessageId.size === 0
      ? userMessageCandidates
      : userMessageCandidates.filter(
          (candidate) => foldedAnswerRunIdByMessageId.get(candidate.message.id) !== candidate.runId,
        );
  const userMessages = userMessageEntries.map((entry) => entry.message);
  const summary: ServerVisibleTurnItemsSummary = {
    committedUserMessageIds,
    latestUserItem,
    hasCompactableUserMessage,
    hasStreamedRows,
    hasVisibleTimelineEntry: hasNonUserVisibleEntry || userMessageEntries.length > 0,
    compactionSettledRunIds,
    compactionRunningRunIds,
    userMessages,
    userMessageEntries,
  };
  serverVisibleTurnItemsSummaryCache.set(visibleTurnItems, summary);
  return summary;
}

const latestProjectionUserMessageIdCache = new WeakMap<
  ThreadStructure["messages"],
  MessageId | null
>();

export function deriveLatestProjectionUserMessageId(
  messages: ThreadStructure["messages"] | undefined,
): MessageId | null {
  if (messages === undefined || messages.length === 0) return null;
  if (latestProjectionUserMessageIdCache.has(messages)) {
    return latestProjectionUserMessageIdCache.get(messages) ?? null;
  }
  let latest: MessageId | null = null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "user") {
      latest = message.id;
      break;
    }
  }
  latestProjectionUserMessageIdCache.set(messages, latest);
  return latest;
}

const acknowledgedUserMessageIdsCache = new WeakMap<
  ReadonlySet<MessageId>,
  WeakMap<ThreadStructure["messages"], ReadonlySet<MessageId>>
>();

export function deriveAcknowledgedUserMessageIds(
  committedIds: ReadonlySet<MessageId>,
  messages: ThreadStructure["messages"] | undefined,
): ReadonlySet<MessageId> {
  if (messages === undefined || messages.length === 0) return committedIds;
  let byMessages = acknowledgedUserMessageIdsCache.get(committedIds);
  const cached = byMessages?.get(messages);
  if (cached !== undefined) return cached;
  let ids: Set<MessageId> | null = null;
  for (const message of messages) {
    if (message.role === "user" && !committedIds.has(message.id)) {
      ids ??= new Set(committedIds);
      ids.add(message.id);
    }
  }
  const result: ReadonlySet<MessageId> = ids ?? committedIds;
  if (byMessages === undefined) {
    byMessages = new WeakMap();
    acknowledgedUserMessageIdsCache.set(committedIds, byMessages);
  }
  byMessages.set(messages, result);
  return result;
}

const latestContextWindowSnapshotCache = new WeakMap<
  ReadonlyArray<ThreadStructureRow>,
  {
    readonly liveTokenUsage: Parameters<typeof deriveLatestContextWindowSnapshot>[1];
    readonly providerThread: Parameters<typeof deriveLatestContextWindowSnapshot>[2];
    readonly value: ReturnType<typeof deriveLatestContextWindowSnapshot>;
  }
>();

export function deriveMemoizedLatestContextWindowSnapshot(
  visibleTurnItems: ReadonlyArray<ThreadStructureRow>,
  liveTokenUsage: Parameters<typeof deriveLatestContextWindowSnapshot>[1],
  providerThread: Parameters<typeof deriveLatestContextWindowSnapshot>[2],
): ReturnType<typeof deriveLatestContextWindowSnapshot> {
  const cached = latestContextWindowSnapshotCache.get(visibleTurnItems);
  if (
    cached !== undefined &&
    cached.liveTokenUsage === liveTokenUsage &&
    cached.providerThread === providerThread
  ) {
    return cached.value;
  }
  const value = deriveLatestContextWindowSnapshot(visibleTurnItems, liveTokenUsage, providerThread);
  latestContextWindowSnapshotCache.set(visibleTurnItems, {
    liveTokenUsage,
    providerThread,
    value,
  });
  return value;
}

const stabilizedComposerRunsBySource = new WeakMap<
  ThreadStructure["runs"],
  ThreadStructure["runs"]
>();
const stabilizedComposerRunsBySig = new Map<string, ThreadStructure["runs"]>();
const MAX_STABILIZED_COMPOSER_RUNS = 3;

export function stabilizeComposerRuns(runs: ThreadStructure["runs"]): ThreadStructure["runs"] {
  if (runs.length === 0) return runs;
  const cached = stabilizedComposerRunsBySource.get(runs);
  if (cached !== undefined) return cached;
  let signature = "";
  for (const run of runs) {
    signature += `${run.id}\u0001${run.status}\u0001${run.ordinal}\u0001${run.startedAt === null ? "0" : "1"}\u0001${run.completedAt === null ? "" : DateTime.formatIso(run.completedAt)}\u0000`;
  }
  const existing = stabilizedComposerRunsBySig.get(signature);
  if (existing !== undefined) {
    stabilizedComposerRunsBySig.delete(signature);
    stabilizedComposerRunsBySig.set(signature, existing);
    stabilizedComposerRunsBySource.set(runs, existing);
    return existing;
  }
  stabilizedComposerRunsBySig.set(signature, runs);
  if (stabilizedComposerRunsBySig.size > MAX_STABILIZED_COMPOSER_RUNS) {
    const oldest = stabilizedComposerRunsBySig.keys().next().value;
    if (oldest !== undefined) stabilizedComposerRunsBySig.delete(oldest);
  }
  stabilizedComposerRunsBySource.set(runs, runs);
  return runs;
}

/**
 * The server checks the full history, but the first page of an
 * agent-started thread or a long turn can hold no user message.
 */
export function hasCompactableConversation(input: {
  readonly visibleTurnItems: ReadonlyArray<ThreadStructureRow>;
  readonly hasMoreHistory: boolean;
  readonly latestUserMessageAt: string | null;
}): boolean {
  return (
    summarizeServerVisibleTurnItems(input.visibleTurnItems).hasCompactableUserMessage ||
    (input.hasMoreHistory && input.latestUserMessageAt !== null)
  );
}

export function hasServerAcknowledgedLocalDispatch(input: {
  localDispatch: LocalDispatchSnapshot | null;
  phase: SessionPhase;
  latestRun: Thread["latestRun"] | null;
  latestUserMessageId?: ChatMessage["id"] | null;
  runtime: Thread["runtime"] | null;
  hasPendingApproval: boolean;
  hasPendingUserInput: boolean;
  threadError: string | null | undefined;
}): boolean {
  if (!input.localDispatch) {
    return false;
  }
  if (input.hasPendingApproval || input.hasPendingUserInput || Boolean(input.threadError)) {
    return true;
  }
  const latestUserMessageChanged =
    input.localDispatch.latestUserMessageId !== (input.latestUserMessageId ?? null);
  if (input.phase === "connecting" || derivePhase(input.runtime ?? null) === "connecting") {
    // A message queued behind other work, such as an idle compaction the shell hides, has landed.
    return input.runtime?.status === "queued" && latestUserMessageChanged;
  }

  const latestRun = input.latestRun ?? null;
  const runtime = input.runtime ?? null;
  const latestRunChanged =
    input.localDispatch.latestRunId !== (latestRun?.runId ?? null) ||
    input.localDispatch.latestRunRequestedAt !== (latestRun?.requestedAt ?? null) ||
    input.localDispatch.latestRunStartedAt !== (latestRun?.startedAt ?? null) ||
    input.localDispatch.latestRunCompletedAt !== (latestRun?.completedAt ?? null);

  if (input.phase === "running") {
    if (latestUserMessageChanged) {
      return true;
    }
    if (!latestRunChanged) {
      return false;
    }
    if (latestRun?.startedAt === null || latestRun === null) {
      return false;
    }
    if (
      runtime?.activeRunId !== null &&
      runtime?.activeRunId !== undefined &&
      latestRun?.runId !== runtime.activeRunId
    ) {
      return false;
    }
    return true;
  }

  return (
    latestRunChanged ||
    input.localDispatch.runtimeStatus !== (runtime?.status ?? null) ||
    input.localDispatch.runtimeUpdatedAt !== (runtime?.updatedAt ?? null)
  );
}

// Window return puts the caret in the composer unless focus or a selection is deliberate: another
// text field, a terminal, an open dialog, menu, or popup, a region, timeline, or sidebar row reached
// from the keyboard, a region with its own keys (aria-keyshortcuts), or selected text the composer
// would clear. A plain focused button or a clicked row yields to the composer.
export function shouldRefocusComposerOnWindowFocus(
  activeElement:
    | (Pick<Element, "tagName" | "closest" | "getAttribute"> & { isContentEditable?: boolean })
    | null,
  selection: Pick<Selection, "isCollapsed"> | null,
): boolean {
  if (selection !== null && !selection.isCollapsed) return false;
  if (activeElement === null || activeElement.tagName === "BODY") return true;
  if (
    activeElement.tagName === "INPUT" ||
    activeElement.tagName === "TEXTAREA" ||
    activeElement.tagName === "SELECT" ||
    activeElement.tagName === "IFRAME" ||
    activeElement.tagName === "WEBVIEW" ||
    activeElement.isContentEditable === true ||
    activeElement.getAttribute("role") === "textbox"
  ) {
    return false;
  }
  return (
    activeElement.closest(
      '[data-workspace-keyboard-focus], [data-sidebar-row]:focus-visible, [role="dialog"], [role="alertdialog"], [role="application"], [role="menu"], [role="listbox"], [data-slot$="-popup"], [data-terminal-owner], [aria-keyshortcuts]',
    ) === null
  );
}

/** Includes the annotation screenshot only within the attachment cap; exceeding it rejects the whole turn. */
export function mergeDirectPreviewAnnotation(input: {
  readonly images: ReadonlyArray<ComposerImageAttachment>;
  readonly fileCount: number;
  readonly previewAnnotations: ReadonlyArray<PreviewAnnotationPayload>;
  readonly direct:
    | {
        readonly annotation: PreviewAnnotationPayload;
        readonly image: ComposerImageAttachment | null;
      }
    | undefined;
}): {
  readonly images: ReadonlyArray<ComposerImageAttachment>;
  readonly previewAnnotations: ReadonlyArray<PreviewAnnotationPayload>;
} {
  const { direct } = input;
  if (!direct) return { images: input.images, previewAnnotations: input.previewAnnotations };
  const imageAlreadyAttached =
    direct.image !== null && input.images.some((image) => image.id === direct.image?.id);
  const imageAppended =
    direct.image !== null &&
    !imageAlreadyAttached &&
    input.images.length + input.fileCount < PROVIDER_SEND_TURN_MAX_ATTACHMENTS;
  const images = direct.image && imageAppended ? [...input.images, direct.image] : input.images;
  const previewAnnotations = input.previewAnnotations.some(
    (annotation) => annotation.id === direct.annotation.id,
  )
    ? input.previewAnnotations
    : [
        ...input.previewAnnotations,
        {
          ...direct.annotation,
          screenshot:
            direct.annotation.screenshot && (imageAppended || imageAlreadyAttached)
              ? { ...direct.annotation.screenshot, dataUrl: "" }
              : null,
        },
      ];
  return { images, previewAnnotations };
}

export { isThreadWokeUnseen } from "@t3tools/client-runtime/state/thread-settled";

export function formatOutgoingPrompt(params: {
  provider: ProviderDriverKind;
  model: string | null;
  models: ReadonlyArray<ServerProvider["models"][number]>;
  effort: string | null;
  text: string;
}): string {
  const caps = getProviderModelCapabilities(params.models, params.model, params.provider);
  const promptEffort = resolvePromptInjectedEffort(caps, params.effort);
  return applyClaudePromptEffortPrefix(params.text, promptEffort);
}

export function isCompactCommandMessage(message: ChatMessage): boolean {
  const text = message.text.trim().toLowerCase();
  return message.role === "user" && text === "/compact" && !message.attachments?.length;
}

// Errors surface through two maps (draft-keyed and thread-keyed) whose entries
// can race around promotion, so each write carries its time to let the latest
// one win when they collide.
export type LocalThreadErrorEntry = {
  readonly message: string | null;
  readonly at: number;
};

export function chatActionErrorMessage(error: unknown, resolve: MessageResolver = m): string {
  return thrownErrorMessage(error, resolve) ?? resolve(msg("An error occurred."));
}

/** A local copy of the runtime's error shares the runtime's key, so one dismissal covers both. */
function threadErrorIsServerRuntime(input: {
  readonly isServerThread: boolean;
  readonly localServerError: string | null;
  readonly runtimeError: string | null;
}): boolean {
  return (
    input.isServerThread &&
    (input.localServerError === null || input.localServerError === input.runtimeError)
  );
}

// Only server runtime errors get a session dismissal: they persist in projections across
// remounts. Local and draft errors are cleared on dismiss, so a repeat shows again.
export function resolveThreadErrorBanner(input: {
  readonly isServerThread: boolean;
  readonly localServerError: string | null;
  readonly localDraftError: string | null;
  readonly runtimeError: string | null;
  readonly runtimeErrorSource: string | null;
}): {
  readonly threadError: string | null;
  readonly sessionDismissal: {
    readonly error: string;
    readonly source: string | null;
  } | null;
} {
  const threadError = input.isServerThread
    ? (input.localServerError ?? input.runtimeError ?? null)
    : input.localDraftError;
  if (
    threadError === null ||
    !threadErrorIsServerRuntime({
      isServerThread: input.isServerThread,
      localServerError: input.localServerError,
      runtimeError: input.runtimeError,
    })
  ) {
    return { threadError, sessionDismissal: null };
  }
  return {
    threadError,
    sessionDismissal: {
      error: threadError,
      source: input.runtimeErrorSource,
    },
  };
}

export function releaseChatTimelineAnchor<T extends { readonly messageId: MessageId | null }>(
  current: T,
): T {
  return current.messageId === null ? current : { ...current, messageId: null };
}

// The factories below build functions ChatView calls during render, or hands
// to ChatComposer, which can call them after an await. They live outside the
// component so each closure keeps only its inputs, not a whole render scope
// (see useStableCallback), while still acting on the render that made them.

/** Records a thread error in local state, keyed by the route the making render saw. */
export function makeThreadErrorSetter(input: {
  readonly routeThreadRef: ScopedThreadRef;
  readonly routeThreadKey: string;
  readonly draftId: DraftId | null;
  readonly serverThreadRef: ScopedThreadRef | null;
  readonly setLocalServerErrorsByThreadKey: (
    update: SetStateAction<Record<string, LocalThreadErrorEntry>>,
  ) => void;
  readonly setLocalDraftErrorsByDraftId: (
    update: SetStateAction<Record<string, LocalThreadErrorEntry>>,
  ) => void;
}) {
  return (targetThreadId: ThreadId | null, error: string | null) => {
    if (!targetThreadId) return;
    const nextError = sanitizeThreadErrorMessage(error);
    const nextEntry: LocalThreadErrorEntry = { message: nextError, at: Date.now() };
    const { routeThreadRef, serverThreadRef } = input;
    if (
      serverThreadRef &&
      targetThreadId === routeThreadRef.threadId &&
      serverThreadRef.environmentId === routeThreadRef.environmentId &&
      serverThreadRef.threadId === targetThreadId
    ) {
      input.setLocalServerErrorsByThreadKey((existing) => {
        if ((existing[input.routeThreadKey]?.message ?? null) === nextError) {
          return existing;
        }
        return { ...existing, [input.routeThreadKey]: nextEntry };
      });
      return;
    }
    const localDraftErrorKey = input.draftId ?? targetThreadId;
    input.setLocalDraftErrorsByDraftId((existing) => {
      if ((existing[localDraftErrorKey]?.message ?? null) === nextError) {
        return existing;
      }
      return { ...existing, [localDraftErrorKey]: nextEntry };
    });
  };
}

/** Why the model picker should disable a model, or null when it can be chosen. */
export function makeModelDisabledReason(
  context: Omit<
    Parameters<typeof getStartedThreadModelChangeBlockReason>[0],
    "nextModelSelection"
  > | null,
  resolve: MessageResolver = m,
) {
  return (instanceId: ProviderInstanceId, model: string): string | null => {
    if (!context) return null;
    const reason = getStartedThreadModelChangeBlockReason(
      { ...context, nextModelSelection: { instanceId, model } },
      resolve,
    );
    return reason
      ? resolve(msg`${{ reason: reason.description }} Start a new thread to use this model.`)
      : null;
  };
}

/** What the composer held when the user pressed send, after a direct annotation merged in. */
export interface ComposerSendContents {
  readonly prompt: string;
  readonly images: ReadonlyArray<ComposerImageAttachment>;
  readonly files: ReadonlyArray<ComposerFileAttachment>;
  readonly terminalContexts: ReadonlyArray<TerminalContextDraft>;
  readonly sendableTerminalContexts: ReadonlyArray<TerminalContextDraft>;
  readonly previewAnnotations: ReadonlyArray<PreviewAnnotationPayload>;
  readonly reviewComments: ReadonlyArray<ReviewCommentContext>;
  readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
  readonly environmentContexts: ReadonlyArray<EnvironmentContextRecord>;
  /** The response the message replies to. `prompt` already leads with its reference. */
  readonly replyTo: ResponseContextRecord | null;
}

/**
 * Copies the composer contents a send dispatches, so a failed send can put the
 * same draft back. Terminal contexts that lost their text are dropped from both
 * the contexts and the prompt's inline references.
 */
export function snapshotComposerSend(contents: ComposerSendContents) {
  const images = [...contents.images];
  const files = [...contents.files];
  const terminalContexts = [...contents.sendableTerminalContexts];
  const messageText = trimMessageText(
    contents.terminalContexts
      .filter((context) => !terminalContexts.includes(context))
      .reduce(
        (text, context) =>
          removeInlineContextReference(text, terminalContextReference(context).contextId).prompt,
        contents.prompt,
      ),
  );
  return {
    images,
    files,
    attachments: [...images, ...files],
    terminalContexts,
    previewAnnotations: [...contents.previewAnnotations],
    reviewComments: [...contents.reviewComments],
    threadContexts: [...contents.threadContexts],
    environmentContexts: [...contents.environmentContexts],
    replyTo: contents.replyTo,
    messageText,
    /** What a failed send puts back in the composer: the reply returns above it, not in the text. */
    draftText: contents.replyTo
      ? removeInlineContextReference(messageText, contents.replyTo.contextId).prompt.trimStart()
      : messageText,
  };
}

export type ComposerSendSnapshot = ReturnType<typeof snapshotComposerSend>;

/** Derived from the persisted run phase, so a starting run still reads as work after a reload. */
export function deriveTimelineWorking(input: {
  readonly phase: SessionPhase;
  readonly isSendBusy: boolean;
  readonly isCompacting: boolean;
  readonly runlessWorkStartedAt: string | null;
}): boolean {
  return (
    input.phase === "connecting" ||
    input.phase === "running" ||
    input.isSendBusy ||
    input.isCompacting ||
    input.runlessWorkStartedAt !== null
  );
}

/** How a composer send dispatches: where it runs and whether it waits behind other work. */
export function planComposerTurn(input: {
  readonly messageText: string;
  readonly sendQueuesBehindSetup: boolean;
  readonly isServerThread: boolean;
  readonly activeMessageCount: number;
  readonly sendEnvMode: DraftThreadEnvMode;
  readonly worktreePath: string | null;
  readonly activeThreadBranch: string | null;
  /** False for a plain folder that tracks repositories: each starts from its own default branch. */
  readonly projectIsGitRepo: boolean;
  /** For such a plain folder: the branch its repositories start from where they have it. */
  readonly plainProjectBaseBranch?: string | undefined;
  /** The server launches a No project worktree request at its root, so it needs no base. */
  readonly isScratchProject: boolean;
  readonly resumeCompactionTokens: number | null;
  readonly keepFullHistory: boolean;
  readonly phase: SessionPhase;
  readonly dispatchMode: ComposerDispatchMode;
  /** The turn starts a new provider session, so it neither compacts first nor steers. */
  readonly freshContext: boolean;
}) {
  const isFirstMessage =
    !input.sendQueuesBehindSetup && (!input.isServerThread || input.activeMessageCount === 0);
  const shouldCreateWorktree =
    isFirstMessage && input.sendEnvMode === "worktree" && !input.worktreePath;
  // A stale Claude session compacts before this message so the turn does not re-read the
  // old history. The message queues behind the /compact run, since steering into it is
  // rejected.
  const compactBeforeSend =
    !input.freshContext &&
    input.resumeCompactionTokens !== null &&
    !input.keepFullHistory &&
    !COMPACT_COMMAND_PATTERN.test(input.messageText);
  const dispatchMode =
    input.freshContext && (input.dispatchMode === "steer" || input.dispatchMode === "restart")
      ? "queue"
      : input.dispatchMode;
  return {
    // In worktree mode, require an explicit base branch so we don't silently
    // fall back to local execution when branch selection is missing.
    missingWorktreeBaseBranch:
      shouldCreateWorktree &&
      input.projectIsGitRepo &&
      !input.activeThreadBranch &&
      !input.isScratchProject,
    // The launch schema requires a base ref; `HEAD` leaves each repository on its default branch.
    baseBranchForWorktree: !shouldCreateWorktree
      ? null
      : input.projectIsGitRepo
        ? input.activeThreadBranch
        : input.plainProjectBaseBranch || "HEAD",
    compactBeforeSend,
    turnDispatchMode:
      compactBeforeSend || (input.sendQueuesBehindSetup && dispatchMode !== "steer")
        ? ("queue" as const)
        : dispatchMode,
    shouldQueueBehindActiveRun:
      compactBeforeSend ||
      input.sendQueuesBehindSetup ||
      (input.phase === "running" && dispatchMode === "queue"),
  };
}

/**
 * The attachment ids a message's context records bind to: the upload id the
 * server returned, or the local id on the data-URL path.
 */
export function boundAttachmentIds(
  turnAttachments: ReadonlyArray<{ readonly id?: string | undefined }>,
  attachments: ReadonlyArray<{ readonly id: string }>,
): string[] {
  return turnAttachments.map((attachment, index) =>
    "id" in attachment && attachment.id !== undefined ? attachment.id : attachments[index]!.id,
  );
}

export function withMessageContext(input: {
  readonly text: string;
  readonly context: OrchestrationMessageContext | undefined;
}): { readonly text: string; readonly context?: OrchestrationMessageContext } {
  const { text, context } = input;
  if (context === undefined) return { text };
  return { text, context };
}

/** The attachments the optimistic user row shows before the server echoes the message. */
export function optimisticMessageAttachments(
  attachments: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>,
) {
  return attachments.map((attachment) =>
    attachment.type === "image"
      ? {
          type: "image" as const,
          id: attachment.id,
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
          previewUrl: attachment.previewUrl,
          ...(attachment.source ? { source: attachment.source } : {}),
        }
      : {
          type: "file" as const,
          id: attachment.id,
          name: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
          downloadable: false,
          ...(attachment.source ? { source: attachment.source } : {}),
        },
  );
}

export function deriveComposerSendTitle(
  snapshot: ComposerSendSnapshot,
  resolve: MessageResolver = m,
) {
  const terminalLabels = terminalContextDisplayLabels(snapshot.terminalContexts, resolve);
  const text = replaceComposerContextReferences(snapshot.messageText, (reference) => {
    const label = terminalLabels.get(reference.contextId);
    return reference.kind === "terminal" && label !== undefined
      ? formatInlineContextReference({ ...reference, label })
      : reference.source;
  });
  const reviewComment = snapshot.reviewComments[0];
  const previewAnnotation = snapshot.previewAnnotations[0];
  const fallbackLabels = [
    terminalLabels.values().next().value,
    reviewComment
      ? resolve(
          msg({
            context: "title seed for a new thread started from a review comment",
          })`Review: ${{ label: reviewCommentContextLabel(reviewComment, resolve) }}`,
        )
      : undefined,
    previewAnnotation ? previewAnnotationContextLabel(previewAnnotation, resolve) : undefined,
  ];
  return deriveThreadTitleSeed(
    { text, attachments: snapshot.attachments, fallbackLabels },
    resolve,
  );
}

/**
 * A thread shell built from its loaded detail, for direct links that hydrate the detail first.
 * `updatedAt` and `lastVisitedAt` are passed live: the thread structure leaves them out.
 */
export function presentThreadShellFromProjection(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  projection: ThreadStructure,
  live: {
    readonly updatedAt: ThreadProjection["updatedAt"];
    readonly lastVisitedAt: ThreadProjection["thread"]["lastVisitedAt"];
  },
) {
  const { updatedAt, lastVisitedAt } = live;
  const latestRun = deriveLatestThreadRun(projection);
  const runtime = deriveThreadRuntime({ ...projection, updatedAt });
  const pendingRuntimeRequest =
    projection.runtimeRequests.findLast((request) => request.status === "pending") ?? null;
  // Direct links can hydrate detail before the thread enters the shell index.
  return {
    ...presentThreadShell(environmentId, {
      ...projection.thread,
      lastVisitedAt,
      latestRunId: latestRun?.runId ?? null,
      activeRunId: runtime?.activeRunId ?? null,
      status: runtime?.status ?? "idle",
      pendingRuntimeRequest,
      latestVisibleMessage: null,
      latestUserMessageAt:
        projection.messages.findLast((message) => message.role === "user")?.updatedAt ?? null,
      hasActionableProposedPlan: projection.plans.some(
        (plan) => plan.kind === "proposed_plan" && plan.status === "active",
      ),
      providerInstanceHistory: [
        ...new Set(
          projection.providerThreads
            .filter((thread) => thread.appThreadId === threadId && thread.ownerNodeId === null)
            .map((thread) => thread.providerInstanceId),
        ),
      ],
      goal:
        projection.providerThreads.find(
          (thread) => thread.id === projection.thread.activeProviderThreadId,
        )?.goal ?? null,
      itemCount: projection.turnItems.length,
      visibleItemCount: projection.visibleTurnItems.length,
      updatedAt,
    }),
    latestRun,
    runtime,
  };
}

// Excludes `waiting`: that is post-terminal checkpoint drain, so its agent turn is over.
const LIVE_RUN_STATUSES = new Set(["queued", "preparing", "starting", "running"]);

/**
 * Background work the provider still runs after an earlier run ended. It
 * stays listed while a later run is live; that live run's own items are its
 * foreground work, so they never count as background. The provider roster is
 * not run-tied, so it drops entries naming a live run's item by native id.
 */
export function deriveThreadPendingBackgroundTasks(
  projection: ThreadStructure | null,
  shell: Pick<EnvironmentThreadShell, "pendingBackgroundTasks" | "runtime"> | null = null,
) {
  // The shell tracks work outside the history window but suppresses the roster during a live run.
  if (shell !== null && shell.runtime?.activeRunId == null && shell.runtime?.status !== "queued") {
    return shell.pendingBackgroundTasks;
  }
  if (projection === null) return [];
  const sessionError =
    projection.providerSessions.findLast(
      (session) => session.providerInstanceId === projection.thread.providerInstanceId,
    )?.lastError ?? null;
  const liveRunIds = new Set(
    projection.runs.filter((run) => LIVE_RUN_STATUSES.has(run.status)).map((run) => run.id),
  );
  const foregroundTaskIds = new Set<string>();
  for (const item of projection.turnItems) {
    if (item.runId === null || !liveRunIds.has(item.runId)) continue;
    if (item.nativeItemRef?.nativeId) foregroundTaskIds.add(item.nativeItemRef.nativeId);
  }
  const latestRun =
    usageLimitRunPresentedAsLatest(projection.runs, projection.turnItems, sessionError) ??
    latestUnheldRun(projection.runs.filter((run) => !liveRunIds.has(run.id)));
  return derivePendingBackgroundWork({
    latestRun,
    providerThreads: projection.providerThreads.map((thread) => ({
      ...thread,
      pendingBackgroundTasks: thread.pendingBackgroundTasks?.filter(
        (task) => !foregroundTaskIds.has(task.taskId),
      ),
    })),
    turnItems: projection.turnItems.filter(
      (item) => item.runId === null || !liveRunIds.has(item.runId),
    ),
    activeProviderThreadId: projection.thread.activeProviderThreadId,
    hasActiveRun: false,
    runs: projection.runs,
    pullRequests: projection.thread.pullRequests,
  });
}

/** A visible predecessor pins a rewind through its provider turn or the first destination handoff. */
export function deriveAvailableRevertTurnCounts(projection: ThreadStructure | null) {
  const available = new Map<RunId | null, number>();
  const providerThread = projection?.providerThreads.find(
    (candidate) => candidate.id === projection.thread.activeProviderThreadId,
  );
  if (
    !providerThread?.providerSessionId ||
    providerThread.providerInstanceId !== projection?.thread.modelSelection.instanceId
  )
    return available;
  available.set(null, 0);
  const captured = new Set(
    projection.checkpoints.flatMap((checkpoint) =>
      checkpoint.runId !== null &&
      checkpoint.appRunOrdinal !== null &&
      checkpoint.status !== "stale"
        ? [checkpoint.runId]
        : [],
    ),
  );
  const attemptsById = new Map(projection.attempts.map((attempt) => [attempt.id, attempt]));
  const providerTurnsById = new Map<
    OrchestrationV2ProviderTurn["id"],
    OrchestrationV2ProviderTurn
  >();
  const latestTurnByAttempt = new Map<RunAttemptId, OrchestrationV2ProviderTurn>();
  for (const turn of projection.providerTurns) {
    providerTurnsById.set(turn.id, turn);
    if (turn.runAttemptId === null) continue;
    const latest = latestTurnByAttempt.get(turn.runAttemptId);
    if (latest === undefined || turn.ordinal > latest.ordinal) {
      latestTurnByAttempt.set(turn.runAttemptId, turn);
    }
  }
  for (const run of projection.runs) {
    if (
      providerThread.firstRunOrdinal === run.ordinal + 1 &&
      findProviderHandoffAtRewindBoundary(providerThread, run, projection.contextHandoffs)?.delivery
        ?.status === "inline" &&
      findRevertCheckpoint(projection, run.ordinal)?.conversationOnly
    ) {
      available.set(run.id, run.ordinal);
    }
    if (run.activeAttemptId === null || !captured.has(run.id)) continue;
    const attempt = attemptsById.get(run.activeAttemptId);
    const providerTurn =
      latestTurnByAttempt.get(run.activeAttemptId) ??
      (attempt?.providerTurnId == null ? undefined : providerTurnsById.get(attempt.providerTurnId));
    // A ready file checkpoint alone cannot restore the provider conversation.
    if (providerTurn?.providerThreadId === providerThread.id) available.set(run.id, run.ordinal);
  }
  return available;
}

/** An imported native session is bound before it has messages or runs, and its cwd is fixed. */
export function isThreadEnvironmentLocked(input: {
  readonly messageCount: number;
  readonly hasRuntime: boolean;
  readonly activeProviderThreadId: ProviderThreadId | null;
}): boolean {
  return input.messageCount > 0 || input.hasRuntime || input.activeProviderThreadId !== null;
}
