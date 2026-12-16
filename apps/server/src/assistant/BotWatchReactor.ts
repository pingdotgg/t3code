import {
  type BotRouterInboxItemKind,
  type ChatAttachment,
  CommandId,
  MessageId,
  type MilestoneEvent,
  type OrchestrationMessageContext,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Notification,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadShell,
  type RunId,
  type ServerSettings as ServerSettingsType,
  type ThreadId,
  type ThreadPullRequestLink,
  TrimmedNonEmptyString,
  TurnItemId,
  botLaneTargetThreadId,
  botLaneThreadIdFor,
  effectiveBotName,
  isBotLaneThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  botMentionReceiptTurnItemId,
  messageMentionsBot,
  parseLeadingBotMention,
} from "@t3tools/shared/botMention";
import {
  backgroundWorkHoldsCompletion,
  monitorHoldsWakeCompletion,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { latestUnheldRun } from "@t3tools/shared/orchestrationV2ThreadError";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { IDLE_COMPACTION_MESSAGE_ID_PREFIX } from "../orchestration-v2/IdleCompaction.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as BotService from "./BotService.ts";
import * as BotSupervisionLaneService from "./BotSupervisionLaneService.ts";
import * as BotWatchdogService from "./BotWatchdogService.ts";

const COALESCE_WINDOW = "2 seconds";
const MAX_CONSECUTIVE_FAILURE_WAKES = 3;
const ESCALATION_FAILURE_WAKE = MAX_CONSECUTIVE_FAILURE_WAKES + 1;
const MAX_CONSECUTIVE_LANE_COMPLETION_WAKES = 4;
const MAX_TRACKED_MENTION_IDS = 500;
const MAX_TRACKED_COMPLETED_WAKE_RECEIVERS = 500;
const MAX_HELD_COMPLETED_RUN_MILESTONES = 500;
const MENTION_EXCERPT_MAX_CHARS = 600;

const ACTIVE_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

const SUPERVISION_THREAD_INBOX_KINDS: ReadonlyArray<BotRouterInboxItemKind> = [
  "milestone_ready",
  "approval",
  "user_input",
  "watchdog_circuit_open",
  "watchdog_confirmation",
  "lane_attention",
  "mention",
];

type CompletedRunSettledMilestoneEvent = Extract<MilestoneEvent, { type: "thread.run_settled" }>;
type MonitorCompletedRunStamp = NonNullable<
  Extract<OrchestrationV2Notification["source"], { readonly kind: "monitor" }>["completedRuns"]
>[number];

interface PendingWakeItem {
  readonly event: MilestoneEvent;
  readonly thread: OrchestrationV2ThreadShell;
  readonly escalation: boolean;
  readonly laneCycleLimit?: boolean | undefined;
  /** Thread that actually owns a `thread.needs_input` request (the lane when it is a lane wake). */
  readonly requestThreadId?: ThreadId | undefined;
}

interface PendingLaneItem {
  readonly event: MilestoneEvent;
  readonly thread: OrchestrationV2ThreadShell;
}

export interface RouteLeadingBotMentionInput<E = never> {
  readonly commandId: CommandId;
  readonly messageId: MessageId;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly hasExistingReceipt?: () => Effect.Effect<boolean>;
  readonly prepareAttachments?: (botThreadId: ThreadId) => Effect.Effect<
    {
      readonly attachments: ReadonlyArray<ChatAttachment>;
      readonly context?: OrchestrationMessageContext | undefined;
      readonly releaseOnFailure?: (error: Orchestrator.OrchestratorV2Error) => Effect.Effect<void>;
    },
    E
  >;
}

export interface RouteLeadingBotMentionResult {
  readonly sequence: number;
  readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
}

export class BotWatchReactor extends Context.Service<
  BotWatchReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Lightweight check for whether a user message starts with a leading `@<bot>` mention. */
    readonly isLeadingMention: (input: {
      readonly threadId?: ThreadId | undefined;
      readonly text: string;
      readonly context?: OrchestrationMessageContext | undefined;
    }) => Effect.Effect<boolean>;
    /**
     * Routes a user message that begins with `@<bot>` directly to Bot, enabling supervision and
     * persisting a non-context `system_notice` receipt on the source thread. Returns `null` when
     * the message should continue through normal thread dispatch.
     */
    readonly routeLeadingMention: <E = never>(
      input: RouteLeadingBotMentionInput<E>,
    ) => Effect.Effect<RouteLeadingBotMentionResult | null, E | Orchestrator.OrchestratorV2Error>;
  }
>()("t3/assistant/BotWatchReactor") {}

function formatMentionExcerpt(text: string): string {
  const normalized = text.trim().replace(/\r\n/g, "\n");
  const chars = Array.from(normalized);
  if (chars.length <= MENTION_EXCERPT_MAX_CHARS) return normalized;
  return `${chars.slice(0, MENTION_EXCERPT_MAX_CHARS).join("")}…`;
}

function outcomeForItems(
  items: ReadonlyArray<PendingWakeItem>,
): OrchestrationV2Notification["outcome"] {
  if (
    items.some(
      (item) =>
        item.escalation ||
        item.laneCycleLimit === true ||
        (item.event.type === "thread.run_settled" && item.event.outcome === "failed") ||
        (item.event.type === "pr.watch_wake" && item.event.outcome === "failed"),
    )
  ) {
    return "failed";
  }
  if (items.some((item) => item.event.type === "thread.needs_input")) {
    return "updated";
  }
  return "completed";
}

function summaryForItems(items: ReadonlyArray<PendingWakeItem>): typeof TrimmedNonEmptyString.Type {
  if (items.length === 1) {
    const item = items[0]!;
    if (item.laneCycleLimit === true) {
      return TrimmedNonEmptyString.make(
        `Supervision lane cycle limit reached on "${item.thread.title}"`,
      );
    }
    if (item.escalation) {
      return TrimmedNonEmptyString.make(`Auto-remediation limit reached on "${item.thread.title}"`);
    }
    switch (item.event.type) {
      case "thread.run_settled":
        return TrimmedNonEmptyString.make(`Thread "${item.thread.title}" ${item.event.outcome}`);
      case "thread.needs_input":
        return TrimmedNonEmptyString.make(
          item.event.kind === "approval"
            ? `Thread "${item.thread.title}" awaits approval`
            : `Thread "${item.thread.title}" asked a question`,
        );
      case "pr.watch_wake":
        return TrimmedNonEmptyString.make(
          item.event.summary.trim() || `Watched PR update on "${item.thread.title}"`,
        );
      default:
        return TrimmedNonEmptyString.make(`Update on "${item.thread.title}"`);
    }
  }
  return TrimmedNonEmptyString.make(`${items.length} supervised thread updates`);
}

function formatWakeItem(item: PendingWakeItem, threadLink: string, autoRemediate: boolean): string {
  const { event, thread } = item;
  if (item.laneCycleLimit === true) {
    return `- ${threadLink} (${thread.id}): Supervision lane cycle limit reached${event.type === "thread.run_settled" ? ` (runId: ${event.runId})` : ""}: the lane kept waking without human intervention. Stop automatic lane retries, summarize the pending work, and ask the user for direction.`;
  }
  if (item.escalation) {
    return `- ${threadLink} (${thread.id}): Run failed repeatedly: auto-remediation retry limit reached; stop automatic retries, summarize the failure, and ask the user for direction.`;
  }
  switch (event.type) {
    case "thread.run_settled":
      if (event.outcome === "failed") {
        const guidance = autoRemediate
          ? "Read its latest run with `t3_thread_read`; if the failure is actionable and unambiguous, instruct it via `t3_thread_send` (or launch a worktree fix thread) to remediate, otherwise report to the user."
          : "Read its latest run with `t3_thread_read`, summarize what failed, and ask the user how to proceed.";
        return `- ${threadLink} (${thread.id}): Run failed (runId: ${event.runId}). ${guidance}`;
      }
      return `- ${threadLink} (${thread.id}): Run completed (runId: ${event.runId}). Read the outcome with \`t3_thread_read\` and report concise results or follow up as needed.`;
    case "thread.needs_input": {
      const requestThreadId = item.requestThreadId ?? thread.id;
      const requestThreadHint =
        requestThreadId !== thread.id
          ? ` The supervision lane ${String(requestThreadId)} owns this request; pass threadId \`${String(requestThreadId)}\` to \`t3_pending_request\` (the link above is the supervised target thread).`
          : "";
      if (event.kind === "approval") {
        return `- ${threadLink} (${thread.id}): Waiting for human approval (requestId: ${event.requestId}). Surface this approval request immediately to the user with the thread link.${requestThreadHint}`;
      }
      return `- ${threadLink} (${thread.id}): Asked a question (requestId: ${event.requestId}). Read it with \`t3_pending_request\` (action \`read\`).${requestThreadHint} Answer via \`respond\` if unambiguous from instructions/context; otherwise ask the user.`;
    }
    case "pr.watch_wake": {
      const prs = event.pullRequests.map((pr) => `${pr.repository}#${pr.number}`).join(", ");
      const guidance = autoRemediate
        ? "Inspect the PR (`pull_request_read`) and remediate actionable CI/review issues before reporting to the user."
        : "Inspect the PR (`pull_request_read`) and report the update to the user.";
      return `- ${threadLink} (${thread.id}): PR watch update (${prs || "PR"}, outcome: ${event.outcome}${event.watchEnded ? ", watch ended" : ""}): ${event.summary}. ${guidance}`;
    }
    default:
      return `- ${threadLink} (${thread.id}): Supervised update received.`;
  }
}

/** A watched pull request whose watch has not ended still needs CI/review follow-up. */
function hasUnresolvedPullRequestFollowUp(shell: OrchestrationV2ThreadShell): boolean {
  return threadPullRequestsOf(shell).some((link) => link.watch != null && link.endedWatch == null);
}

/** Check whether a newer or active run has already superseded this completion milestone. */
function isRunCompletionSuperseded(thread: OrchestrationV2ThreadShell, runId: RunId): boolean {
  return (
    thread.activeRunId !== null || (thread.latestRunId !== null && thread.latestRunId !== runId)
  );
}

/** Suppress run-completion wakes/cards when background work, subagents, or a newer run still hold the thread. */
function isRunCompletionSupersededOrHeld(
  thread: OrchestrationV2ThreadShell,
  runId: RunId,
): boolean {
  return (
    backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []) ||
    monitorHoldsWakeCompletion(thread) ||
    (thread.runningSubagentCount ?? 0) > 0 ||
    thread.blockedOnThreadWait === true ||
    isRunCompletionSuperseded(thread, runId)
  );
}

function isSettledThread(
  thread: Pick<OrchestrationV2ThreadShell, "settledOverride" | "settledAt">,
): boolean {
  return (
    thread.settledOverride === "settled" ||
    (thread.settledOverride !== "active" && thread.settledAt !== null)
  );
}

function isCompletedRunTargetEligible(
  thread: OrchestrationV2ThreadShell | null,
  settings: ServerSettingsType | null,
): thread is OrchestrationV2ThreadShell {
  return (
    settings !== null &&
    settings.botEnabled &&
    settings.botThreadId !== null &&
    thread !== null &&
    thread.id !== settings.botThreadId &&
    thread.deletedAt === null &&
    thread.archivedAt === null &&
    !isSettledThread(thread) &&
    thread.lineage.relationshipToParent !== "subagent" &&
    thread.lineage.sideChat !== true &&
    !settings.botExcludedThreadIds.includes(thread.id) &&
    (settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(thread.id))
  );
}

function isThreadEligibleForWake(
  shell: OrchestrationV2ThreadShell | null,
  settings: ServerSettingsType,
): shell is OrchestrationV2ThreadShell {
  return (
    shell !== null &&
    shell.deletedAt === null &&
    shell.archivedAt === null &&
    !isSettledThread(shell) &&
    !settings.botExcludedThreadIds.includes(shell.id) &&
    (settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(shell.id))
  );
}

function applyLinkUpdateToList(
  existing: ReadonlyArray<ThreadPullRequestLink>,
  updatedLink: ThreadPullRequestLink,
): Array<ThreadPullRequestLink> {
  const merged: Array<ThreadPullRequestLink> = [];
  let replaced = false;
  for (const link of existing) {
    if (!threadPullRequestKeysEqual(link, updatedLink)) {
      merged.push(link);
      continue;
    }
    if (replaced) continue;
    replaced = true;
    merged.push(updatedLink);
  }
  if (!replaced) merged.push(updatedLink);
  return merged;
}

function isFresherPullRequestLink(
  candidate: ThreadPullRequestLink,
  current: ThreadPullRequestLink,
): boolean {
  if (candidate.snapshot === null) return false;
  if (current.snapshot === null) return true;
  const candidateTime = Date.parse(candidate.snapshot.syncedAt);
  const currentTime = Date.parse(current.snapshot.syncedAt);
  if (Number.isNaN(candidateTime) || Number.isNaN(currentTime)) {
    return candidate.snapshot.syncedAt.localeCompare(current.snapshot.syncedAt) > 0;
  }
  return candidateTime > currentTime;
}

function mergeVisiblePullRequests(
  primaryVisible: ReadonlyArray<ThreadPullRequestLink>,
  secondaryVisible: ReadonlyArray<ThreadPullRequestLink>,
): Array<ThreadPullRequestLink> {
  const merged: Array<ThreadPullRequestLink> = [...primaryVisible];
  for (const link of secondaryVisible) {
    const existingIndex = merged.findIndex((existing) =>
      threadPullRequestKeysEqual(existing, link),
    );
    if (existingIndex === -1) {
      merged.push(link);
      continue;
    }
    const existing = merged[existingIndex]!;
    if (isFresherPullRequestLink(link, existing)) {
      merged[existingIndex] = link;
    }
  }
  return merged;
}

function runSettledMilestoneDedupeKey(threadId: ThreadId): string {
  return `${String(threadId)}\0milestone_ready`;
}

function isSilentIdleCompactionRun(run: Pick<OrchestrationV2Run, "userMessageId">): boolean {
  return (
    typeof run.userMessageId === "string" &&
    run.userMessageId.startsWith(IDLE_COMPACTION_MESSAGE_ID_PREFIX)
  );
}

function isCompletedRunWakeStale(
  latest: OrchestrationV2ThreadShell | null,
  settings: ServerSettingsType,
  runId: RunId,
): boolean {
  return (
    latest === null ||
    latest.deletedAt !== null ||
    latest.archivedAt !== null ||
    isSettledThread(latest) ||
    settings.botExcludedThreadIds.includes(latest.id) ||
    (!settings.botGlobalSupervision && !settings.botWatchedThreadIds.includes(latest.id)) ||
    isRunCompletionSupersededOrHeld(latest, runId)
  );
}

function laneSummaryForItem(item: PendingLaneItem): string {
  switch (item.event.type) {
    case "thread.run_settled":
      if (item.event.outcome === "failed") {
        return `Run failed on "${item.thread.title}" (runId: ${item.event.runId})`;
      }
      return hasUnresolvedPullRequestFollowUp(item.thread)
        ? `Run completed on "${item.thread.title}" with a watched pull request still open`
        : `Run completed on "${item.thread.title}"`;
    case "pr.watch_wake":
      return item.event.summary.trim() || `Watched pull request update on "${item.thread.title}"`;
    default:
      return `Update on "${item.thread.title}"`;
  }
}

function laneOutcomeForItems(
  items: ReadonlyArray<PendingLaneItem>,
): "failed" | "updated" | "completed" {
  if (
    items.some(
      (item) =>
        (item.event.type === "thread.run_settled" && item.event.outcome === "failed") ||
        (item.event.type === "pr.watch_wake" && item.event.outcome === "failed"),
    )
  ) {
    return "failed";
  }
  // A watched PR merely changing state (review comments, new commits) is not a completion.
  if (
    items.some((item) => item.event.type === "pr.watch_wake" && item.event.outcome === "updated")
  ) {
    return "updated";
  }
  return "completed";
}

function formatLaneItem(item: PendingLaneItem, threadLink: string, autoRemediate: boolean): string {
  const { event, thread } = item;
  switch (event.type) {
    case "thread.run_settled":
      if (event.outcome === "failed") {
        return `- ${threadLink} (${thread.id}): Run failed (runId: ${event.runId}). Read the latest run with \`t3_thread_read\`. ${
          autoRemediate
            ? "If the failure is actionable and unambiguous, drive the coding thread with `t3_thread_send` (or launch a worktree fix thread on its branch) to fix and push. Never edit application code directly in this coordination workspace."
            : "Summarize the root cause and wait for the user's confirmation before any remediation; do not edit code or push."
        }`;
      }
      if (hasUnresolvedPullRequestFollowUp(thread)) {
        return `- ${threadLink} (${thread.id}): Run completed (runId: ${event.runId}) while a watched pull request is still open. Inspect the pull request and finish its CI/review follow-up. Stay silent while checks or reviews are still in progress; call \`t3_bot_lane_escalate\` (sourceRunId: "${event.runId}") only when it is ready (\`kind: "milestone_ready"\`) or blocked (\`kind: "blocker"\`) to report to the main Router.`;
      }
      return autoRemediate
        ? `- ${threadLink} (${thread.id}): Run completed (runId: ${event.runId}). Verify delivery gates with \`t3_thread_read\` (tests/checks, code review, PR creation, and \`watch_pull_request\` coverage). If required steps are missing or need fixes, drive the coding thread directly with \`t3_thread_send\` (or enable a PR watch) and end your turn silently without waking the main Router. Call \`t3_bot_lane_escalate\` once with \`kind: "milestone_ready"\` (sourceRunId: "${event.runId}") only after confirming the gates pass, or with \`kind: "blocker"\` when a human decision or confirmation is needed; otherwise end silently.`
        : `- ${threadLink} (${thread.id}): Run completed (runId: ${event.runId}). Verify the outcome with \`t3_thread_read\` only; do not edit code, push, or drive remediation automatically. Call \`t3_bot_lane_escalate\` once with \`kind: "milestone_ready"\` (sourceRunId: "${event.runId}") for a verified ready milestone, or with \`kind: "blocker"\` for an issue that needs the user's confirmation; otherwise end silently.`;
    case "pr.watch_wake": {
      const prs = event.pullRequests.map((pr) => `${pr.repository}#${pr.number}`).join(", ");
      return `- ${threadLink} (${thread.id}): Watched pull request update (${prs || "PR"}, outcome: ${event.outcome}${event.watchEnded ? ", watch ended" : ""}): ${event.summary}. ${
        autoRemediate
          ? "Inspect it (`pull_request_read`) and drive the coding thread with `t3_thread_send` (or launch a worktree fix thread on the PR branch) to remediate actionable CI or review issues. Never edit application code directly in this coordination workspace."
          : "Inspect it (`pull_request_read`), summarize the CI or review issue, and wait for the user's confirmation before any remediation; do not edit code or push."
      }`;
    }
    default:
      return `- ${threadLink} (${thread.id}): Supervised update received.`;
  }
}

const make = Effect.gen(function* () {
  const hub = yield* MilestoneHub.MilestoneHub;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const botService = yield* BotService.BotService;
  const watchdog = yield* Effect.serviceOption(BotWatchdogService.BotWatchdogService);
  const laneService = yield* Effect.serviceOption(
    BotSupervisionLaneService.BotSupervisionLaneService,
  );
  const eventSink = yield* Effect.serviceOption(EventSink.EventSinkV2);
  const ids = yield* Effect.serviceOption(IdAllocator.IdAllocatorV2);
  const random = yield* SecureRandom.SecureRandom;

  const failureWakeCounts = new Map<ThreadId, number>();
  const failureCircuitEscalated = new Set<ThreadId>();
  const laneCompletionWakeCounts = new Map<ThreadId, number>();
  const laneCycleLimitEscalated = new Set<ThreadId>();
  const activeLaneCompletionTokens = new Map<ThreadId, Set<object>>();
  const resetLaneCompletionWakeCount = (threadId: ThreadId) => {
    laneCompletionWakeCounts.delete(threadId);
    laneCycleLimitEscalated.delete(threadId);
    activeLaneCompletionTokens.delete(threadId);
  };
  const trackedCompletedWakeReceivers = new Map<ThreadId, Set<ThreadId>>();
  const notifiedMentionMessageIds = new Set<MessageId>();
  const pendingMentionWakes = new Map<
    MessageId,
    {
      readonly targetThreadId: ThreadId;
      readonly dedupeKey: string;
      readonly botThreadId: ThreadId;
      recordedAtMs: number;
      activeOrQueued: boolean;
    }
  >();
  const completedMentionWakeMessageIds = new Set<MessageId>();
  let activeBotRun: {
    readonly botThreadId: ThreadId;
    readonly runId: RunId;
    readonly userMessageId: MessageId;
    readonly startedAtMs: number;
  } | null = null;
  // Tracks leading mentions whose post-commit follow-up (attachment claiming and Bot wake) has
  // fully completed, so a retry after a committed receipt can still deliver a wake that failed.
  const completedLeadingMentionCommandIds = new Set<CommandId>();
  let pendingWakes: Array<PendingWakeItem> = [];
  let flushScheduled = false;
  // Lane dispatches coalesce per supervised thread, so two threads never share a message.
  const pendingLaneWakes = new Map<ThreadId, Array<PendingLaneItem>>();
  const laneFlushTokens = new Map<ThreadId, object>();
  const heldCompletedRunMilestones = new Map<ThreadId, CompletedRunSettledMilestoneEvent>();
  const lastAllTerminalPullRequestsByThread = new Map<ThreadId, string>();

  const rememberHeldCompletedRunMilestone = (
    threadId: ThreadId,
    event: CompletedRunSettledMilestoneEvent,
  ) => {
    heldCompletedRunMilestones.delete(threadId);
    heldCompletedRunMilestones.set(threadId, event);
    if (heldCompletedRunMilestones.size > MAX_HELD_COMPLETED_RUN_MILESTONES) {
      const oldest = heldCompletedRunMilestones.keys().next().value;
      if (oldest !== undefined) heldCompletedRunMilestones.delete(oldest);
    }
  };

  const rememberMentionMessageId = (id: MessageId) => {
    notifiedMentionMessageIds.add(id);
    if (notifiedMentionMessageIds.size > MAX_TRACKED_MENTION_IDS) {
      const oldest = notifiedMentionMessageIds.values().next().value;
      if (oldest !== undefined) notifiedMentionMessageIds.delete(oldest);
    }
  };

  const rememberPendingMentionWake = (
    id: MessageId,
    entry: {
      readonly targetThreadId: ThreadId;
      readonly dedupeKey: string;
      readonly botThreadId: ThreadId;
      readonly recordedAtMs: number;
      readonly activeOrQueued: boolean;
    },
  ) => {
    pendingMentionWakes.delete(id);
    pendingMentionWakes.set(id, entry);
    if (pendingMentionWakes.size > MAX_TRACKED_MENTION_IDS) {
      const oldest = pendingMentionWakes.keys().next().value;
      if (oldest !== undefined) pendingMentionWakes.delete(oldest);
    }
  };

  const rememberCompletedMentionWakeMessageId = (id: MessageId) => {
    completedMentionWakeMessageIds.add(id);
    if (completedMentionWakeMessageIds.size > MAX_TRACKED_MENTION_IDS) {
      const oldest = completedMentionWakeMessageIds.values().next().value;
      if (oldest !== undefined) completedMentionWakeMessageIds.delete(oldest);
    }
  };

  const rememberCompletedWakeReceiver = (targetThreadId: ThreadId, receiverThreadId: ThreadId) => {
    const existing = trackedCompletedWakeReceivers.get(targetThreadId);
    if (existing !== undefined) {
      trackedCompletedWakeReceivers.delete(targetThreadId);
      existing.add(receiverThreadId);
      trackedCompletedWakeReceivers.set(targetThreadId, existing);
      return;
    }
    trackedCompletedWakeReceivers.set(targetThreadId, new Set([receiverThreadId]));
    if (trackedCompletedWakeReceivers.size > MAX_TRACKED_COMPLETED_WAKE_RECEIVERS) {
      const oldest = trackedCompletedWakeReceivers.keys().next().value;
      if (oldest !== undefined) trackedCompletedWakeReceivers.delete(oldest);
    }
  };

  const rememberCompletedLeadingMentionCommandId = (id: CommandId) => {
    completedLeadingMentionCommandIds.add(id);
    if (completedLeadingMentionCommandIds.size > MAX_TRACKED_MENTION_IDS) {
      const oldest = completedLeadingMentionCommandIds.values().next().value;
      if (oldest !== undefined) completedLeadingMentionCommandIds.delete(oldest);
    }
  };

  const rememberLastAllTerminalPullRequests = (threadId: ThreadId, signature: string) => {
    lastAllTerminalPullRequestsByThread.delete(threadId);
    lastAllTerminalPullRequestsByThread.set(threadId, signature);
    if (lastAllTerminalPullRequestsByThread.size > MAX_TRACKED_MENTION_IDS) {
      const oldest = lastAllTerminalPullRequestsByThread.keys().next().value;
      if (oldest !== undefined) lastAllTerminalPullRequestsByThread.delete(oldest);
    }
  };

  const dispatchRouterWake = Effect.fnUntraced(function* (
    batch: ReadonlyArray<PendingWakeItem>,
    settings: ServerSettingsType,
    botThreadId: ThreadId,
  ) {
    const botShell = yield* projections
      .getThreadShell(botThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (botShell === null || botShell.deletedAt !== null || botShell.archivedAt !== null) {
      return;
    }

    const environmentId = yield* environment.getEnvironmentId;
    const botDisplayName = effectiveBotName(settings.botName);
    const lines = batch.map((item) =>
      formatWakeItem(
        item,
        formatThreadLink({ environmentId, threadId: item.thread.id }, item.thread.title),
        settings.botAutoRemediate,
      ),
    );
    const text = [`${botDisplayName} fleet supervision update:`, "", ...lines].join("\n");
    const completedRuns = batch.flatMap<MonitorCompletedRunStamp>((item) =>
      !item.escalation &&
      item.laneCycleLimit !== true &&
      item.event.type === "thread.run_settled" &&
      item.event.outcome === "completed"
        ? [{ threadId: item.thread.id, runId: item.event.runId }]
        : [],
    );
    const marksCompletedRuns = batch.length > 0 && completedRuns.length === batch.length;
    const uuid = yield* random.uuidV4().pipe(Effect.orDie);
    yield* engine
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:bot-wake:${botThreadId}:${uuid}`),
        threadId: botThreadId,
        messageId: MessageId.make(`message:bot-wake:${botThreadId}:${uuid}`),
        text,
        notification: {
          source: {
            kind: "monitor",
            ...(marksCompletedRuns ? { completedRuns } : {}),
          },
          outcome: outcomeForItems(batch),
          summary: summaryForItems(batch),
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("dispatching Bot wake failed", {
                botThreadId,
                cause,
              }),
        ),
      );
    if (marksCompletedRuns) {
      for (const stamp of completedRuns) {
        rememberCompletedWakeReceiver(stamp.threadId, botThreadId);
      }
    }
  });

  const completedRunStampsOf = (
    message: OrchestrationV2ConversationMessage | undefined,
  ): ReadonlyArray<MonitorCompletedRunStamp> => {
    const source = message?.notification?.source;
    return source?.kind === "monitor" ? (source.completedRuns ?? []) : [];
  };

  const cancelStaleQueuedCompletedWakes = Effect.fnUntraced(function* (input: {
    readonly targetThreadId: ThreadId;
    readonly keepRunId?: RunId | undefined;
    readonly receiverThreadId?: ThreadId | undefined;
  }) {
    const tracked = trackedCompletedWakeReceivers.get(input.targetThreadId);
    const receivers = new Set<ThreadId>(tracked ?? []);
    if (input.receiverThreadId !== undefined) receivers.add(input.receiverThreadId);
    if (receivers.size === 0) return;
    if (typeof projections.getThreadRecords !== "function") return;
    for (const receiverId of receivers) {
      const runRecords = yield* projections
        .getThreadRecords(receiverId, ["runs"], { runStatuses: ["queued"] })
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
          ),
        );
      if (runRecords === null) continue;
      if (runRecords.runs.length === 0) {
        tracked?.delete(receiverId);
        continue;
      }
      const messageRecords = yield* projections
        .getThreadRecords(receiverId, ["messages"], {
          messageIds: runRecords.runs.map((run) => run.userMessageId),
          monitorNotificationsOnly: true,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(null),
          ),
        );
      if (messageRecords === null) continue;
      const messagesById = new Map(
        messageRecords.messages.map((message) => [message.id, message] as const),
      );
      let keepReceiverTracked = false;
      for (const run of runRecords.runs) {
        if (run.status !== "queued") continue;
        const stamps = completedRunStampsOf(messagesById.get(run.userMessageId));
        if (stamps.length === 0) continue;
        if (!stamps.some((stamp) => stamp.threadId === input.targetThreadId)) continue;
        let allStale = true;
        for (const stamp of stamps) {
          if (stamp.threadId === input.targetThreadId) {
            if (input.keepRunId !== undefined && stamp.runId === input.keepRunId) {
              allStale = false;
              break;
            }
            continue;
          }
          const shellRead = yield* projections.getThreadShell(stamp.threadId).pipe(
            Effect.map((shell) => ({ ok: true as const, shell })),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.succeed({ ok: false as const }),
            ),
          );
          if (!shellRead.ok) {
            allStale = false;
            break;
          }
          const shell = shellRead.shell;
          const stale =
            shell === null ||
            shell.deletedAt !== null ||
            shell.archivedAt !== null ||
            isSettledThread(shell) ||
            shell.activeRunId !== null ||
            (shell.latestRunId !== null && shell.latestRunId !== stamp.runId) ||
            backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? []) ||
            monitorHoldsWakeCompletion(shell) ||
            (shell.runningSubagentCount ?? 0) > 0 ||
            shell.blockedOnThreadWait === true;
          if (!stale) {
            allStale = false;
            break;
          }
        }
        if (!allStale) {
          keepReceiverTracked = true;
          continue;
        }
        const uuid = yield* random.uuidV4().pipe(Effect.orDie);
        yield* engine
          .dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make(
              `server:bot-stale-completed-wake:${receiverId}:${run.id}:${uuid}`,
            ),
            threadId: receiverId,
            runId: run.id,
          })
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("cancelling stale queued completed-run wake failed", {
                    receiverId,
                    runId: run.id,
                    cause,
                  }),
            ),
          );
      }
      if (!keepReceiverTracked) tracked?.delete(receiverId);
    }
    if (tracked !== undefined && tracked.size === 0) {
      trackedCompletedWakeReceivers.delete(input.targetThreadId);
    }
  });

  const flushWakes = Effect.fn("BotWatchReactor.flushWakes")(function* () {
    yield* Effect.sleep(COALESCE_WINDOW);
    const batch = pendingWakes;
    pendingWakes = [];
    flushScheduled = false;
    if (batch.length === 0) return;

    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!settings?.botEnabled || settings.botThreadId === null) return;

    const lastCompletedIndexByThread = new Map<ThreadId, number>();
    for (const [index, item] of batch.entries()) {
      if (
        item.event.type === "thread.run_settled" &&
        item.event.outcome === "completed" &&
        !item.escalation &&
        item.laneCycleLimit !== true
      ) {
        lastCompletedIndexByThread.set(item.thread.id, index);
      }
    }
    const latestShells = new Map<ThreadId, OrchestrationV2ThreadShell | null>();
    const filteredBatch: Array<PendingWakeItem> = [];
    for (const [index, item] of batch.entries()) {
      const isCompletedRunWake =
        item.event.type === "thread.run_settled" &&
        item.event.outcome === "completed" &&
        !item.escalation &&
        item.laneCycleLimit !== true;
      if (isCompletedRunWake && lastCompletedIndexByThread.get(item.thread.id) !== index) continue;
      let latest = latestShells.get(item.thread.id);
      if (latest === undefined) {
        latest = yield* projections
          .getThreadShell(item.thread.id)
          .pipe(Effect.orElseSucceed(() => item.thread));
        latestShells.set(item.thread.id, latest);
      }
      if (isCompletedRunWake) {
        if (isCompletedRunWakeStale(latest, settings, item.event.runId)) {
          if (Option.isSome(laneService)) {
            const latestValid =
              latest !== null &&
              latest.deletedAt === null &&
              latest.archivedAt === null &&
              !isSettledThread(latest) &&
              !settings.botExcludedThreadIds.includes(latest.id) &&
              (settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(latest.id)) &&
              latest.activeRunId === null &&
              !backgroundWorkHoldsCompletion(latest.pendingBackgroundTasks ?? []) &&
              !monitorHoldsWakeCompletion(latest) &&
              (latest.runningSubagentCount ?? 0) === 0 &&
              latest.blockedOnThreadWait !== true;
            const excludeDetail =
              latest !== null &&
              latestValid &&
              latest.latestRunId !== null &&
              latest.latestRunId !== item.event.runId
                ? String(latest.latestRunId)
                : undefined;
            yield* laneService.value
              .resolveInboxItems({
                targetThreadId: item.thread.id,
                kinds: ["milestone_ready"],
                ...(excludeDetail === undefined ? {} : { excludeDetail }),
              })
              .pipe(Effect.ignore);
          }
          continue;
        }
        filteredBatch.push({ ...item, thread: latest! });
        continue;
      }
      if (!isThreadEligibleForWake(latest, settings)) continue;
      filteredBatch.push(item);
    }

    if (filteredBatch.length === 0) return;
    for (const item of filteredBatch) {
      if (item.event.type === "thread.run_settled" && item.event.outcome === "completed") {
        yield* cancelStaleQueuedCompletedWakes({
          targetThreadId: item.thread.id,
          keepRunId: item.event.runId,
          receiverThreadId: settings.botThreadId,
        });
      }
    }
    yield* dispatchRouterWake(filteredBatch, settings, settings.botThreadId);
  });

  const processLaneWakeBatch = Effect.fnUntraced(function* (
    targetThreadId: ThreadId,
    batch: ReadonlyArray<PendingLaneItem>,
  ) {
    if (batch.length === 0) return;
    if (Option.isNone(laneService)) return;

    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!settings?.botEnabled || settings.botThreadId === null) return;

    const latestTargetShell = yield* projections
      .getThreadShell(targetThreadId)
      .pipe(Effect.orElseSucceed(() => batch[0]!.thread));
    if (!isThreadEligibleForWake(latestTargetShell, settings)) return;

    let lastCompletedIndex = -1;
    for (const [index, item] of batch.entries()) {
      if (item.event.type === "thread.run_settled" && item.event.outcome === "completed") {
        lastCompletedIndex = index;
      }
    }
    let validCompletedIndex: number | null = null;
    let validCompletedItem: PendingLaneItem | null = null;
    if (lastCompletedIndex !== -1) {
      const latestCompleted = batch[lastCompletedIndex]!;
      if (
        latestTargetShell !== null &&
        latestCompleted.event.type === "thread.run_settled" &&
        !isCompletedRunWakeStale(latestTargetShell, settings, latestCompleted.event.runId)
      ) {
        validCompletedIndex = lastCompletedIndex;
        validCompletedItem = { ...latestCompleted, thread: latestTargetShell };
      }
    }
    const filteredBatch: Array<PendingLaneItem> = [];
    for (const [index, item] of batch.entries()) {
      if (item.event.type === "thread.run_settled" && item.event.outcome === "completed") {
        if (validCompletedItem !== null && index === validCompletedIndex) {
          filteredBatch.push(validCompletedItem);
        }
        continue;
      }
      if (
        validCompletedIndex !== null &&
        index < validCompletedIndex &&
        item.event.type === "thread.run_settled" &&
        item.event.outcome === "failed"
      ) {
        continue;
      }
      filteredBatch.push(item);
    }
    if (filteredBatch.length === 0) return;

    const completedIndex = filteredBatch.findIndex(
      (item) => item.event.type === "thread.run_settled" && item.event.outcome === "completed",
    );
    let completionWakeCount: number | null = null;
    if (completedIndex !== -1) {
      const completedItem = filteredBatch[completedIndex]!;
      const completedEvent = completedItem.event as CompletedRunSettledMilestoneEvent;
      const currentCount = laneCompletionWakeCounts.get(targetThreadId) ?? 0;
      if (laneCycleLimitEscalated.has(targetThreadId)) {
        filteredBatch.splice(completedIndex, 1);
        if (filteredBatch.length === 0) return;
      } else if (currentCount >= MAX_CONSECUTIVE_LANE_COMPLETION_WAKES) {
        laneCycleLimitEscalated.add(targetThreadId);
        filteredBatch.splice(completedIndex, 1);
        yield* laneService.value
          .recordEscalation({
            kind: "lane_attention",
            targetThreadId,
            targetTitle: completedItem.thread.title,
            summary: `Supervision lane cycle limit reached on "${completedItem.thread.title}"`,
            detail: String(completedEvent.runId),
            dedupeKey: `${String(targetThreadId)}\0lane_cycle_limit\0${String(completedEvent.runId)}`,
          })
          .pipe(Effect.ignore);
        yield* dispatchRouterWake(
          [{ ...completedItem, escalation: false, laneCycleLimit: true }],
          settings,
          settings.botThreadId,
        );
        if (filteredBatch.length === 0) return;
      } else {
        completionWakeCount = currentCount;
      }
    }

    const completedLaneItem = filteredBatch.find(
      (item) => item.event.type === "thread.run_settled" && item.event.outcome === "completed",
    );
    const completedLaneEvent =
      completedLaneItem?.event.type === "thread.run_settled" &&
      completedLaneItem.event.outcome === "completed"
        ? completedLaneItem.event
        : undefined;
    const allCompleted =
      filteredBatch.length > 0 &&
      filteredBatch.every(
        (item) => item.event.type === "thread.run_settled" && item.event.outcome === "completed",
      );
    const completedRun =
      allCompleted && completedLaneEvent !== undefined
        ? { threadId: targetThreadId, runId: completedLaneEvent.runId }
        : undefined;
    if (completedLaneEvent !== undefined) {
      yield* cancelStaleQueuedCompletedWakes({
        targetThreadId,
        keepRunId: completedLaneEvent.runId,
        receiverThreadId: botLaneThreadIdFor(targetThreadId),
      });
    }

    const environmentId = yield* environment.getEnvironmentId;
    const latest = filteredBatch[filteredBatch.length - 1]!;
    const lines = filteredBatch.map((item) =>
      formatLaneItem(
        item,
        formatThreadLink({ environmentId, threadId: item.thread.id }, item.thread.title),
        settings.botAutoRemediate,
      ),
    );
    const summary =
      filteredBatch.length === 1
        ? laneSummaryForItem(latest)
        : `${filteredBatch.length} updates for "${latest.thread.title}"`;
    const completionToken =
      completedLaneEvent !== undefined && completionWakeCount !== null ? {} : null;
    const releaseCompletionToken = () => {
      if (completionToken === null) return;
      const tokens = activeLaneCompletionTokens.get(targetThreadId);
      if (tokens === undefined) return;
      tokens.delete(completionToken);
      if (tokens.size === 0) activeLaneCompletionTokens.delete(targetThreadId);
    };
    if (completionToken !== null) {
      let tokens = activeLaneCompletionTokens.get(targetThreadId);
      if (tokens === undefined) {
        tokens = new Set<object>();
        activeLaneCompletionTokens.set(targetThreadId, tokens);
      }
      tokens.add(completionToken);
    }
    const delivered = yield* Effect.gen(function* () {
      const delivered = yield* laneService.value.dispatchToLane({
        targetThreadId,
        text: lines.join("\n"),
        summary,
        outcome: laneOutcomeForItems(filteredBatch),
        autoRemediate: settings.botAutoRemediate,
        ...(completedRun === undefined ? {} : { completedRun }),
      });
      if (
        delivered &&
        completionToken !== null &&
        activeLaneCompletionTokens.get(targetThreadId)?.has(completionToken) === true
      ) {
        laneCompletionWakeCounts.set(
          targetThreadId,
          (laneCompletionWakeCounts.get(targetThreadId) ?? 0) + 1,
        );
      }
      return delivered;
    }).pipe(Effect.ensuring(Effect.sync(releaseCompletionToken)));
    if (delivered) {
      yield* laneService.value
        .resolveInboxItems({
          targetThreadId,
          kinds: ["lane_attention"],
          dedupeKeyPrefixes: [
            BotSupervisionLaneService.botLaneDispatchFailedDedupeKey(targetThreadId),
          ],
        })
        .pipe(Effect.ignore);
      if (completedRun !== undefined) {
        rememberCompletedWakeReceiver(completedRun.threadId, botLaneThreadIdFor(targetThreadId));
      }
      return;
    }

    // The lane could not take the event: never drop a supervised failure or PR update. Record the
    // degraded delivery and forward the same events to the global router.
    yield* laneService.value
      .recordEscalation({
        kind: "lane_attention",
        targetThreadId,
        targetTitle: latest.thread.title,
        summary: `Supervision lane unavailable for "${latest.thread.title}"`,
        detail: "The lane dispatch failed; events were forwarded to the global Bot router.",
        dedupeKey: BotSupervisionLaneService.botLaneDispatchFailedDedupeKey(targetThreadId),
      })
      .pipe(Effect.ignore);
    if (
      completedLaneItem !== undefined &&
      completedLaneEvent !== undefined &&
      !hasUnresolvedPullRequestFollowUp(completedLaneItem.thread)
    ) {
      yield* laneService.value
        .recordEscalation({
          kind: "milestone_ready",
          targetThreadId,
          targetTitle: completedLaneItem.thread.title,
          summary: `Run completed on "${completedLaneItem.thread.title}"`,
          detail: String(completedLaneEvent.runId),
          dedupeKey: runSettledMilestoneDedupeKey(targetThreadId),
        })
        .pipe(Effect.ignore);
    }
    if (completedLaneEvent !== undefined) {
      yield* cancelStaleQueuedCompletedWakes({
        targetThreadId,
        keepRunId: completedLaneEvent.runId,
        receiverThreadId: settings.botThreadId,
      });
    }
    yield* dispatchRouterWake(
      filteredBatch.map((item) => ({ ...item, escalation: false })),
      settings,
      settings.botThreadId,
    );
  });

  // Serialize lane flushes per targetThreadId so concurrent completion wakes cannot race on wake counts.
  const flushLaneWakes = Effect.fn("BotWatchReactor.flushLaneWakes")(function* (
    targetThreadId: ThreadId,
    flushToken: object,
  ) {
    yield* Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(COALESCE_WINDOW);
        const batch = yield* Effect.sync(() => {
          const queued = pendingLaneWakes.get(targetThreadId) ?? [];
          pendingLaneWakes.delete(targetThreadId);
          return queued;
        });
        if (batch.length > 0) {
          yield* processLaneWakeBatch(targetThreadId, batch).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Bot supervision lane flush failed", {
                    targetThreadId,
                    cause,
                  }),
            ),
          );
        }
        const hasMore = yield* Effect.sync(() => {
          const queued = pendingLaneWakes.get(targetThreadId);
          if (queued !== undefined && queued.length > 0) {
            return true;
          }
          if (laneFlushTokens.get(targetThreadId) === flushToken) {
            laneFlushTokens.delete(targetThreadId);
          }
          return false;
        });
        if (!hasMore) break;
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (laneFlushTokens.get(targetThreadId) === flushToken) {
            laneFlushTokens.delete(targetThreadId);
          }
        }),
      ),
    );
  });

  const scheduleLaneWake = Effect.fnUntraced(function* (item: PendingLaneItem, scope: Scope.Scope) {
    const targetThreadId = item.thread.id;
    const queued = pendingLaneWakes.get(targetThreadId) ?? [];
    queued.push(item);
    pendingLaneWakes.set(targetThreadId, queued);
    if (laneFlushTokens.has(targetThreadId)) return;
    const flushToken = {};
    laneFlushTokens.set(targetThreadId, flushToken);
    yield* flushLaneWakes(targetThreadId, flushToken).pipe(Effect.forkIn(scope));
  });

  const queueRouterWake = Effect.fnUntraced(function* (item: PendingWakeItem, scope: Scope.Scope) {
    pendingWakes.push(item);
    if (flushScheduled) return;
    flushScheduled = true;
    yield* flushWakes().pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Bot wake flush failed", { cause }),
      ),
      Effect.forkIn(scope),
    );
  });

  const hasActiveLane = Effect.fnUntraced(function* (targetThreadId: ThreadId) {
    const laneShell = yield* projections
      .getThreadShell(botLaneThreadIdFor(targetThreadId))
      .pipe(Effect.orElseSucceed(() => null));
    return (
      laneShell !== null &&
      laneShell.deletedAt === null &&
      laneShell.archivedAt === null &&
      !isSettledThread(laneShell)
    );
  });

  const deliverCompletedRunWake = Effect.fnUntraced(function* (
    event: CompletedRunSettledMilestoneEvent,
    thread: OrchestrationV2ThreadShell,
    scope: Scope.Scope,
    settings: ServerSettingsType | null,
  ) {
    if (Option.isSome(laneService)) {
      const recordMilestoneCard = () =>
        !hasUnresolvedPullRequestFollowUp(thread)
          ? laneService.value
              .resolveInboxItems({
                targetThreadId: thread.id,
                kinds: ["lane_attention"],
                dedupeKeyPrefixes: [
                  `${String(thread.id)}\0failed_run\0`,
                  `${String(thread.id)}\0pr_attention\0`,
                ],
              })
              .pipe(
                Effect.andThen(
                  laneService.value.recordEscalation({
                    kind: "milestone_ready",
                    targetThreadId: thread.id,
                    targetTitle: thread.title,
                    summary: `Run completed on "${thread.title}"`,
                    detail: String(event.runId),
                    dedupeKey: runSettledMilestoneDedupeKey(thread.id),
                  }),
                ),
                Effect.ignore,
              )
          : Effect.void;
      const activeLaneExists = yield* hasActiveLane(thread.id);
      if (!activeLaneExists || !settings?.botAutoRemediate) {
        yield* recordMilestoneCard();
        return;
      }
      const laneCircuitOpen =
        Option.isSome(watchdog) &&
        (yield* watchdog.value.isCircuitOpen(botLaneThreadIdFor(thread.id)));
      if (laneCircuitOpen) {
        yield* recordMilestoneCard();
        yield* queueRouterWake({ event, thread, escalation: false }, scope);
        return;
      }
      yield* scheduleLaneWake({ event, thread }, scope);
      return;
    }
    yield* queueRouterWake({ event, thread, escalation: false }, scope);
  });

  // Untraced: runs for every published milestone; most return before any work.
  const handleMilestone = Effect.fnUntraced(function* (event: MilestoneEvent, scope: Scope.Scope) {
    if (
      event.type.startsWith("workflow.") ||
      event.workflowRunId !== undefined ||
      event.threadId === null ||
      event.isSubagentChild
    ) {
      return;
    }
    if (event.type === "thread.input_resolved") {
      const targetThreadId = isBotLaneThreadId(event.threadId)
        ? (botLaneTargetThreadId(event.threadId) ?? event.threadId)
        : event.threadId;
      failureWakeCounts.delete(targetThreadId);
      resetLaneCompletionWakeCount(targetThreadId);
      if (Option.isSome(laneService)) {
        yield* laneService.value
          .resolveInboxItems({
            targetThreadId,
            requestId: event.requestId,
            kinds: ["approval", "user_input"],
          })
          .pipe(Effect.ignore);
      }
      return;
    }
    if (event.type === "thread.run_settled" && event.outcome === "completed") {
      const hadFailureWakes = failureWakeCounts.delete(event.threadId);
      const hadFailureCircuit = failureCircuitEscalated.delete(event.threadId);
      if (
        (hadFailureWakes || hadFailureCircuit) &&
        !isBotLaneThreadId(event.threadId) &&
        Option.isSome(laneService)
      ) {
        yield* laneService.value
          .resolveInboxItems({
            targetThreadId: event.threadId,
            kinds: ["watchdog_circuit_open"],
            dedupeKeyPrefixes: [`${String(event.threadId)}\0watchdog_circuit_open\0`],
          })
          .pipe(Effect.ignore);
      }
    }

    // The watchdog observes every terminal run, including the Bot's own, so it can recover
    // restart orphans even when the run settled before this reactor subscribed.
    if (event.type === "thread.run_settled" && Option.isSome(watchdog)) {
      yield* watchdog.value.handleThreadMilestone(event).pipe(Effect.ignore);
    }

    // A supervision lane is observed by the watchdog above and never re-enters a lane. Only a
    // decision it cannot make itself (a question/approval) or a finished watched PR reaches
    // the router, and it is reported against the thread the lane supervises.
    if (isBotLaneThreadId(event.threadId)) {
      if (event.type === "thread.run_settled" && Option.isSome(laneService)) {
        const targetThreadId = botLaneTargetThreadId(event.threadId);
        if (targetThreadId !== null) {
          yield* laneService.value.syncLaneModels(targetThreadId).pipe(Effect.ignore);
          if (event.outcome === "completed") {
            yield* laneService.value
              .resolveInboxItems({
                targetThreadId,
                kinds: ["lane_attention"],
                dedupeKeyPrefixes: [
                  BotSupervisionLaneService.botLaneDispatchFailedDedupeKey(targetThreadId),
                ],
              })
              .pipe(Effect.ignore);
          }
        }
      }
      const laneMilestoneReady =
        event.type === "pr.watch_wake" && event.watchEnded && event.outcome === "completed";
      const laneNeedsInput =
        event.type === "thread.needs_input" &&
        (event.kind === "user_input" || event.kind === "approval");
      if (Option.isSome(laneService) && (laneMilestoneReady || laneNeedsInput)) {
        const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
        if (settings?.botEnabled && settings.botThreadId !== null) {
          const targetThreadId = botLaneTargetThreadId(event.threadId) ?? event.threadId;
          const laneShell = yield* projections
            .getThreadShell(event.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          const targetShell = yield* projections
            .getThreadShell(targetThreadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (
            laneShell !== null &&
            targetShell !== null &&
            targetShell.deletedAt === null &&
            targetShell.archivedAt === null &&
            !isSettledThread(targetShell)
          ) {
            const summary =
              event.type === "thread.needs_input"
                ? event.kind === "approval"
                  ? `Waiting for human approval on "${targetShell.title}"`
                  : `Asked a question on "${targetShell.title}"`
                : event.summary.trim() || `Watched pull request ready on "${targetShell.title}"`;
            const prRefs =
              event.type === "pr.watch_wake"
                ? event.pullRequests.map((pr) => `${pr.repository}#${pr.number}`).join(", ")
                : "";
            yield* laneService.value
              .recordEscalation({
                kind: event.type === "thread.needs_input" ? event.kind : "milestone_ready",
                targetThreadId,
                targetTitle: targetShell.title,
                summary,
                requestId: event.type === "thread.needs_input" ? event.requestId : null,
                detail: prRefs.length === 0 ? null : prRefs,
                dedupeKey:
                  event.type === "thread.needs_input"
                    ? `${String(targetThreadId)}\0${event.kind}\0${String(event.requestId)}`
                    : `${String(targetThreadId)}\0milestone_ready\0${event.id}`,
              })
              .pipe(Effect.ignore);
            yield* queueRouterWake(
              {
                event,
                thread: { ...laneShell, id: targetThreadId, title: targetShell.title },
                escalation: false,
                requestThreadId: laneShell.id,
              },
              scope,
            );
          }
        }
      }
      return;
    }

    if (!isBotLaneThreadId(event.threadId) && event.type === "thread.run_settled") {
      heldCompletedRunMilestones.delete(event.threadId);
    }

    const laneEnabled = Option.isSome(laneService);
    const actionable =
      (event.type === "thread.run_settled" &&
        (event.outcome === "completed" || event.outcome === "failed")) ||
      (event.type === "thread.needs_input" &&
        (event.kind === "user_input" || event.kind === "approval")) ||
      (event.type === "pr.watch_wake" &&
        (laneEnabled || event.watchEnded || event.outcome === "completed"));
    if (!actionable) return;

    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!settings?.botEnabled || settings.botThreadId === null) return;
    if (event.threadId === settings.botThreadId) return;

    const thread = yield* projections
      .getThreadShell(event.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (
      thread === null ||
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      isSettledThread(thread) ||
      thread.lineage.relationshipToParent === "subagent" ||
      thread.lineage.sideChat === true
    ) {
      return;
    }

    if (settings.botExcludedThreadIds.includes(thread.id)) return;
    const supervised =
      settings.botGlobalSupervision || settings.botWatchedThreadIds.includes(thread.id);
    if (!supervised) return;

    if (event.type === "thread.run_settled" && event.outcome === "completed") {
      if (isRunCompletionSupersededOrHeld(thread, event.runId)) {
        if (!isRunCompletionSuperseded(thread, event.runId)) {
          rememberHeldCompletedRunMilestone(thread.id, event);
          // Re-read after storing so a delegated delivery settlement that raced ahead of this check still wakes.
          const [latestSettings, latestThread] = yield* Effect.all([
            serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null)),
            projections.getThreadShell(thread.id).pipe(Effect.orElseSucceed(() => null)),
          ]);
          if (
            !isCompletedRunTargetEligible(latestThread, latestSettings) ||
            isRunCompletionSuperseded(latestThread, event.runId)
          ) {
            if (heldCompletedRunMilestones.get(thread.id)?.runId === event.runId) {
              heldCompletedRunMilestones.delete(thread.id);
            }
            return;
          }
          if (
            !isRunCompletionSupersededOrHeld(latestThread, event.runId) &&
            heldCompletedRunMilestones.get(thread.id)?.runId === event.runId
          ) {
            heldCompletedRunMilestones.delete(thread.id);
            yield* deliverCompletedRunWake(event, latestThread, scope, latestSettings);
          }
        }
        return;
      }
      yield* deliverCompletedRunWake(event, thread, scope, settings);
      return;
    }

    if (laneEnabled) {
      const lane = laneService.value;
      // Ordinary failures, CI/review churn, and mid-run completions stay inside the thread's
      // own lane; only decisions and finished milestones reach the global router.
      if (event.type === "pr.watch_wake") {
        const prs = event.pullRequests.map((pr) => `${pr.repository}#${pr.number}`).join(", ");
        if (event.watchEnded && event.outcome === "completed") {
          yield* lane
            .recordEscalation({
              kind: "milestone_ready",
              targetThreadId: thread.id,
              targetTitle: thread.title,
              summary: event.summary.trim() || `Watched pull request ready on "${thread.title}"`,
              detail: prs.length === 0 ? null : prs,
              dedupeKey: `${String(thread.id)}\0milestone_ready\0${event.id}`,
            })
            .pipe(Effect.ignore);
          return;
        }
        if (!settings.botAutoRemediate) {
          yield* lane
            .recordEscalation({
              kind: "lane_attention",
              targetThreadId: thread.id,
              targetTitle: thread.title,
              summary: event.summary.trim() || `Watched pull request update on "${thread.title}"`,
              detail: prs.length === 0 ? null : prs,
              dedupeKey: `${String(thread.id)}\0pr_attention\0${event.id}`,
            })
            .pipe(Effect.ignore);
          return;
        }
        if (event.outcome !== "completed" || (yield* hasActiveLane(thread.id))) {
          yield* scheduleLaneWake({ event, thread }, scope);
        }
        return;
      }

      if (event.type === "thread.needs_input") {
        yield* lane
          .recordEscalation({
            kind: event.kind,
            targetThreadId: thread.id,
            targetTitle: thread.title,
            summary:
              event.kind === "approval"
                ? `Waiting for human approval on "${thread.title}"`
                : `Asked a question on "${thread.title}"`,
            requestId: event.requestId,
            dedupeKey: `${String(thread.id)}\0${event.kind}\0${String(event.requestId)}`,
          })
          .pipe(Effect.ignore);
        yield* queueRouterWake({ event, thread, escalation: false }, scope);
        return;
      }

      if (event.type === "thread.run_settled" && event.outcome === "failed") {
        if (Option.isSome(watchdog)) {
          if (yield* watchdog.value.isCircuitOpen(thread.id)) return;
          if (yield* watchdog.value.isMuted(thread.id)) return;
        }
        if (!settings.botAutoRemediate) {
          yield* lane
            .recordEscalation({
              kind: "lane_attention",
              targetThreadId: thread.id,
              targetTitle: thread.title,
              summary: `Run failed on "${thread.title}"`,
              detail: String(event.runId),
              dedupeKey: `${String(thread.id)}\0failed_run\0${String(event.runId)}`,
            })
            .pipe(Effect.ignore);
          return;
        }
        const nextCount = (failureWakeCounts.get(thread.id) ?? 0) + 1;
        failureWakeCounts.set(thread.id, nextCount);
        if (nextCount > ESCALATION_FAILURE_WAKE) {
          return;
        }
        if (nextCount === ESCALATION_FAILURE_WAKE) {
          failureCircuitEscalated.add(thread.id);
          yield* lane
            .recordEscalation({
              kind: "watchdog_circuit_open",
              targetThreadId: thread.id,
              targetTitle: thread.title,
              summary: `Auto-remediation retry limit reached on "${thread.title}"`,
              detail: String(event.runId),
              dedupeKey: `${String(thread.id)}\0watchdog_circuit_open\0${String(event.runId)}`,
            })
            .pipe(Effect.ignore);
          yield* queueRouterWake({ event, thread, escalation: true }, scope);
          return;
        }
        yield* scheduleLaneWake({ event, thread }, scope);
        return;
      }
      return;
    }

    let escalation = false;
    if (event.type === "thread.run_settled" && event.outcome === "failed") {
      if (Option.isSome(watchdog)) {
        if (yield* watchdog.value.isCircuitOpen(thread.id)) return;
        if (yield* watchdog.value.isMuted(thread.id)) return;
      }
      const nextCount = (failureWakeCounts.get(thread.id) ?? 0) + 1;
      failureWakeCounts.set(thread.id, nextCount);
      if (nextCount > ESCALATION_FAILURE_WAKE) {
        return;
      }
      if (nextCount === ESCALATION_FAILURE_WAKE) {
        escalation = true;
      }
    }

    yield* queueRouterWake({ event, thread, escalation }, scope);
  });

  const ensureBotThreadId = Effect.fnUntraced(function* (settings: ServerSettingsType) {
    let botThreadId = settings.botThreadId;
    if (botThreadId !== null) {
      const botShell = yield* projections
        .getThreadShell(botThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (botShell === null || botShell.deletedAt !== null || botShell.archivedAt !== null) {
        const ensured = yield* botService.ensure({}).pipe(Effect.orElseSucceed(() => null));
        botThreadId = ensured?.threadId ?? null;
      }
    } else {
      const ensured = yield* botService.ensure({}).pipe(Effect.orElseSucceed(() => null));
      botThreadId = ensured?.threadId ?? null;
    }
    return botThreadId;
  });

  const autoWatchThread = Effect.fnUntraced(function* (
    sourceThreadId: ThreadId,
    fallbackSettings: ServerSettingsType,
  ) {
    const latestSettings = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => fallbackSettings),
    );
    const alreadyWatched = latestSettings.botWatchedThreadIds.includes(sourceThreadId);
    const wasExcluded = latestSettings.botExcludedThreadIds.includes(sourceThreadId);
    if (!alreadyWatched || wasExcluded) {
      yield* serverSettings
        .updateSettings({
          botWatchedThreadIds: alreadyWatched
            ? latestSettings.botWatchedThreadIds
            : [...latestSettings.botWatchedThreadIds, sourceThreadId],
          botExcludedThreadIds: latestSettings.botExcludedThreadIds.filter(
            (id) => id !== sourceThreadId,
          ),
        })
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot mention auto-watch update failed", {
                  sourceThreadId,
                  cause,
                }),
          ),
        );
    }
    return latestSettings;
  });

  const isMentionSourceEligible = (
    thread: OrchestrationV2ThreadShell | null,
  ): thread is OrchestrationV2ThreadShell =>
    thread !== null &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    thread.handoff?.state !== "departing" &&
    thread.handoff?.state !== "departed" &&
    thread.lineage.relationshipToParent !== "subagent" &&
    thread.lineage.sideChat !== true;

  const readShellChecked = (threadId: ThreadId) =>
    projections.getThreadShell(threadId).pipe(
      Effect.map((shell) => ({ ok: true as const, shell })),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed({ ok: false as const }),
      ),
    );

  // Untraced: runs for every domain event; returns immediately for streaming/irrelevant events.
  const handleDomainEvent = Effect.fnUntraced(function* (
    event: OrchestrationV2DomainEvent,
    scope: Scope.Scope,
  ) {
    if (event.type === "message.updated" && event.payload.role === "user") {
      const source = event.payload.notification?.source;
      if (
        source?.kind === "monitor" &&
        source.completedRuns !== undefined &&
        source.completedRuns.length > 0
      ) {
        for (const stamp of source.completedRuns) {
          rememberCompletedWakeReceiver(stamp.threadId, event.threadId);
        }
        return;
      }
    }
    if (event.type === "run.created" || event.type === "run.updated") {
      const routerSettings = yield* serverSettings.getSettings.pipe(
        Effect.orElseSucceed(() => null),
      );
      const trackedMention = pendingMentionWakes.get(event.payload.userMessageId);
      const isBotRouterThread =
        (routerSettings?.botThreadId != null && event.threadId === routerSettings.botThreadId) ||
        (trackedMention !== undefined && trackedMention.botThreadId === event.threadId);
      if (isBotRouterThread) {
        if (
          ACTIVE_RUN_STATUSES.has(event.payload.status) &&
          !isSilentIdleCompactionRun(event.payload)
        ) {
          activeBotRun = {
            botThreadId: event.threadId,
            runId: event.payload.id,
            userMessageId: event.payload.userMessageId,
            startedAtMs:
              activeBotRun !== null && activeBotRun.runId === event.payload.id
                ? activeBotRun.startedAtMs
                : event.payload.startedAt !== null
                  ? DateTime.toEpochMillis(event.payload.startedAt)
                  : DateTime.toEpochMillis(event.occurredAt),
          };
          if (trackedMention?.botThreadId === event.threadId) {
            trackedMention.activeOrQueued = true;
          }
        }
        if (
          event.type === "run.updated" &&
          !ACTIVE_RUN_STATUSES.has(event.payload.status) &&
          event.payload.status !== "queued"
        ) {
          if (activeBotRun?.runId === event.payload.id) {
            activeBotRun = null;
          }
          if (trackedMention?.botThreadId === event.threadId) {
            if (event.payload.status === "completed") {
              pendingMentionWakes.delete(event.payload.userMessageId);
              rememberCompletedMentionWakeMessageId(event.payload.userMessageId);
              if (Option.isSome(laneService)) {
                yield* laneService.value
                  .resolveInboxItems({
                    targetThreadId: trackedMention.targetThreadId,
                    kinds: ["mention"],
                    dedupeKey: trackedMention.dedupeKey,
                  })
                  .pipe(Effect.ignore);
              }
            } else {
              trackedMention.activeOrQueued = false;
            }
          }
        }
        return;
      }
      if (!isBotLaneThreadId(event.threadId)) {
        if (event.type === "run.created" || ACTIVE_RUN_STATUSES.has(event.payload.status)) {
          heldCompletedRunMilestones.delete(event.threadId);
          if (!isSilentIdleCompactionRun(event.payload)) {
            const runId = typeof event.payload.id === "string" ? event.payload.id : undefined;
            yield* cancelStaleQueuedCompletedWakes({
              targetThreadId: event.threadId,
              ...(runId === undefined ? {} : { keepRunId: runId }),
            });
          }
        }
        if (
          ACTIVE_RUN_STATUSES.has(event.payload.status) &&
          !isSilentIdleCompactionRun(event.payload)
        ) {
          if (Option.isSome(laneService)) {
            const runId = typeof event.payload.id === "string" ? event.payload.id : undefined;
            yield* laneService.value
              .resolveInboxItems({
                targetThreadId: event.threadId,
                kinds: ["milestone_ready"],
                ...(runId === undefined ? {} : { excludeDetail: runId }),
              })
              .pipe(Effect.ignore);
            yield* laneService.value
              .resolveInboxItems({
                targetThreadId: event.threadId,
                kinds: ["lane_attention"],
                ...(runId === undefined
                  ? {}
                  : {
                      excludeDetail: runId,
                      excludeDedupeKeys: [
                        `${String(event.threadId)}\0lane_blocker\0${runId}`,
                        `${String(event.threadId)}\0lane_cycle_limit\0${runId}`,
                      ],
                    }),
              })
              .pipe(Effect.ignore);
          }
        } else if (
          event.type === "run.updated" &&
          !ACTIVE_RUN_STATUSES.has(event.payload.status) &&
          event.payload.delegatedCompletion?.delivery === null
        ) {
          const held = heldCompletedRunMilestones.get(event.threadId);
          if (held !== undefined) {
            const [settings, thread] = yield* Effect.all([
              serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null)),
              projections.getThreadShell(event.threadId).pipe(Effect.orElseSucceed(() => null)),
            ]);
            if (
              !isCompletedRunTargetEligible(thread, settings) ||
              isRunCompletionSuperseded(thread, held.runId)
            ) {
              if (heldCompletedRunMilestones.get(event.threadId)?.runId === held.runId) {
                heldCompletedRunMilestones.delete(event.threadId);
              }
            } else if (
              !isRunCompletionSupersededOrHeld(thread, held.runId) &&
              heldCompletedRunMilestones.get(event.threadId)?.runId === held.runId
            ) {
              heldCompletedRunMilestones.delete(event.threadId);
              yield* deliverCompletedRunWake(held, thread, scope, settings);
            }
          }
        }
      }
      return;
    }

    if (
      event.type === "thread.pull-request-synced" ||
      event.type === "thread.pull-request-link-updated"
    ) {
      const updatedLink: ThreadPullRequestLink | null =
        event.type === "thread.pull-request-link-updated" ? event.payload : null;
      const targetThreadId = isBotLaneThreadId(event.threadId)
        ? (botLaneTargetThreadId(event.threadId) ?? event.threadId)
        : event.threadId;
      if (
        updatedLink !== null &&
        updatedLink.source !== "stack-dismissed" &&
        updatedLink.snapshot?.state !== "merged" &&
        updatedLink.snapshot?.state !== "closed" &&
        !lastAllTerminalPullRequestsByThread.has(targetThreadId)
      ) {
        return;
      }
      if (Option.isNone(laneService)) return;
      const isTerminalPullRequest = (link: ThreadPullRequestLink) =>
        link.snapshot?.state === "merged" || link.snapshot?.state === "closed";
      const laneThreadId = botLaneThreadIdFor(targetThreadId);
      let visibleLinks: ReadonlyArray<ThreadPullRequestLink>;
      let canTrustAllTerminal = false;

      if (event.type === "thread.pull-request-synced") {
        const eventSideVisible = visibleThreadPullRequests(threadPullRequestsOf(event.payload));
        const readingLaneSide = event.threadId === laneThreadId;
        const otherThreadId = readingLaneSide ? targetThreadId : laneThreadId;
        const otherRead = yield* readShellChecked(otherThreadId);
        if (!otherRead.ok || (readingLaneSide && otherRead.shell === null)) {
          visibleLinks = eventSideVisible;
        } else {
          const otherVisible =
            otherRead.shell === null
              ? []
              : visibleThreadPullRequests(threadPullRequestsOf(otherRead.shell));
          visibleLinks = mergeVisiblePullRequests(eventSideVisible, otherVisible);
          canTrustAllTerminal = true;
        }
      } else {
        const link = updatedLink;
        if (link === null) return;
        const targetRead = yield* readShellChecked(targetThreadId);
        const laneRead = yield* readShellChecked(laneThreadId);
        if (!targetRead.ok || !laneRead.ok || targetRead.shell === null) {
          visibleLinks = [];
          if (isTerminalPullRequest(link)) {
            yield* laneService.value
              .resolveInboxItems({
                targetThreadId,
                kinds: ["milestone_ready"],
                dedupeKeyPrefixes: [`${String(targetThreadId)}\0milestone_ready\0`],
                terminalPullRequestRefs: [`${link.repository}#${link.number}`],
              })
              .pipe(Effect.ignore);
          }
          return;
        }
        const targetExisting = threadPullRequestsOf(targetRead.shell);
        const laneExisting = laneRead.shell === null ? [] : threadPullRequestsOf(laneRead.shell);
        const targetIsEventSide = event.threadId === targetThreadId;
        const eventSideList = applyLinkUpdateToList(
          targetIsEventSide ? targetExisting : laneExisting,
          link,
        );
        const otherSideList = targetIsEventSide ? laneExisting : targetExisting;
        visibleLinks = mergeVisiblePullRequests(
          visibleThreadPullRequests(eventSideList),
          visibleThreadPullRequests(otherSideList),
        );
        canTrustAllTerminal = true;
      }

      const terminalLinks = visibleLinks.filter(isTerminalPullRequest);
      if (
        canTrustAllTerminal &&
        (visibleLinks.length === 0 || terminalLinks.length < visibleLinks.length)
      ) {
        lastAllTerminalPullRequestsByThread.delete(targetThreadId);
      }
      if (terminalLinks.length === 0) return;
      const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (settings?.botThreadId === targetThreadId) return;
      if (
        canTrustAllTerminal &&
        visibleLinks.length > 0 &&
        terminalLinks.length === visibleLinks.length
      ) {
        const terminalSignature = visibleLinks
          .map(
            (link) =>
              `${link.host.toLowerCase()}/${link.repository.toLowerCase()}#${link.number}:${link.snapshot?.state ?? ""}`,
          )
          .toSorted()
          .join("|");
        const previousSignature = lastAllTerminalPullRequestsByThread.get(targetThreadId);
        rememberLastAllTerminalPullRequests(targetThreadId, terminalSignature);
        if (previousSignature === terminalSignature) {
          // A repeat sync of an already-terminal PR set is not a new transition: keep lane
          // blockers reported after the PR closed and only sweep stale PR-watch milestone cards.
          yield* laneService.value
            .resolveInboxItems({
              targetThreadId,
              kinds: ["milestone_ready"],
              dedupeKeyPrefixes: [`${String(targetThreadId)}\0milestone_ready\0`],
              terminalPullRequestRefs: terminalLinks.map(
                (link) => `${link.repository}#${link.number}`,
              ),
            })
            .pipe(Effect.ignore);
        } else {
          yield* laneService.value
            .resolveInboxItems({
              targetThreadId,
              kinds: ["milestone_ready"],
            })
            .pipe(Effect.ignore);
          yield* laneService.value
            .resolveInboxItems({
              targetThreadId,
              kinds: ["lane_attention"],
              createdAtOrBeforeMs: DateTime.toEpochMillis(event.occurredAt),
            })
            .pipe(Effect.ignore);
        }
      } else {
        yield* laneService.value
          .resolveInboxItems({
            targetThreadId,
            kinds: ["milestone_ready"],
            dedupeKeyPrefixes: [`${String(targetThreadId)}\0milestone_ready\0`],
            terminalPullRequestRefs: terminalLinks.map(
              (link) => `${link.repository}#${link.number}`,
            ),
          })
          .pipe(Effect.ignore);
      }
      return;
    }

    if (
      event.type === "thread.archived" ||
      event.type === "thread.deleted" ||
      event.type === "thread.settled"
    ) {
      if (event.type === "thread.deleted") {
        lastAllTerminalPullRequestsByThread.delete(event.threadId);
      }
      if (!isBotLaneThreadId(event.threadId)) {
        pendingLaneWakes.delete(event.threadId);
        pendingWakes = pendingWakes.filter((item) => item.thread.id !== event.threadId);
        failureWakeCounts.delete(event.threadId);
        failureCircuitEscalated.delete(event.threadId);
        resetLaneCompletionWakeCount(event.threadId);
        heldCompletedRunMilestones.delete(event.threadId);
        for (const [wakeMessageId, wake] of pendingMentionWakes) {
          if (wake.targetThreadId === event.threadId) pendingMentionWakes.delete(wakeMessageId);
        }
        yield* cancelStaleQueuedCompletedWakes({ targetThreadId: event.threadId });
        if (Option.isSome(laneService)) {
          const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
          if (settings?.botThreadId !== event.threadId) {
            yield* laneService.value
              .resolveInboxItems({
                targetThreadId: event.threadId,
                kinds: SUPERVISION_THREAD_INBOX_KINDS,
              })
              .pipe(Effect.ignore);
          }
        }
      }
      return;
    }

    if (
      event.type === "message.updated" &&
      event.payload.role === "user" &&
      event.payload.createdBy === "agent" &&
      !event.payload.streaming &&
      event.payload.notification === undefined &&
      event.payload.senderThreadId !== undefined &&
      !isBotLaneThreadId(event.payload.senderThreadId)
    ) {
      const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (
        settings?.botThreadId != null &&
        event.payload.senderThreadId === settings.botThreadId &&
        event.threadId !== settings.botThreadId
      ) {
        const targetThreadId = isBotLaneThreadId(event.threadId)
          ? (botLaneTargetThreadId(event.threadId) ?? event.threadId)
          : event.threadId;
        failureWakeCounts.delete(targetThreadId);
        resetLaneCompletionWakeCount(targetThreadId);
        if (Option.isSome(laneService)) {
          yield* laneService.value
            .resolveInboxItems({
              targetThreadId,
              kinds: ["lane_attention"],
            })
            .pipe(Effect.ignore);
          const activeTracked =
            activeBotRun !== null && activeBotRun.botThreadId === settings.botThreadId
              ? pendingMentionWakes.get(activeBotRun.userMessageId)
              : undefined;
          const queuedOtherDedupeKeys: Array<string> = [];
          for (const entry of pendingMentionWakes.values()) {
            if (
              entry.targetThreadId === targetThreadId &&
              entry.activeOrQueued &&
              (activeTracked === undefined || entry.dedupeKey !== activeTracked.dedupeKey)
            ) {
              queuedOtherDedupeKeys.push(entry.dedupeKey);
            }
          }
          if (activeBotRun !== null && activeBotRun.botThreadId === settings.botThreadId) {
            if (activeTracked !== undefined && activeTracked.targetThreadId === targetThreadId) {
              yield* laneService.value
                .resolveInboxItems({
                  targetThreadId,
                  kinds: ["mention"],
                  dedupeKey: activeTracked.dedupeKey,
                })
                .pipe(Effect.ignore);
              yield* laneService.value
                .resolveInboxItems({
                  targetThreadId,
                  kinds: ["mention"],
                  createdAtOrBeforeMs: activeTracked.recordedAtMs,
                  ...(queuedOtherDedupeKeys.length > 0
                    ? { excludeDedupeKeys: queuedOtherDedupeKeys }
                    : {}),
                })
                .pipe(Effect.ignore);
            } else {
              yield* laneService.value
                .resolveInboxItems({
                  targetThreadId,
                  kinds: ["mention"],
                  createdAtOrBeforeMs: activeBotRun.startedAtMs,
                  ...(queuedOtherDedupeKeys.length > 0
                    ? { excludeDedupeKeys: queuedOtherDedupeKeys }
                    : {}),
                })
                .pipe(Effect.ignore);
            }
          } else {
            yield* laneService.value
              .resolveInboxItems({
                targetThreadId,
                kinds: ["mention"],
                createdAtOrBeforeMs: DateTime.toEpochMillis(event.payload.createdAt),
                ...(queuedOtherDedupeKeys.length > 0
                  ? { excludeDedupeKeys: queuedOtherDedupeKeys }
                  : {}),
              })
              .pipe(Effect.ignore);
          }
        }
      }
      return;
    }

    if (
      event.type !== "message.updated" ||
      event.payload.role !== "user" ||
      event.payload.createdBy !== "user"
    ) {
      return;
    }

    const targetThreadId = isBotLaneThreadId(event.threadId)
      ? (botLaneTargetThreadId(event.threadId) ?? event.threadId)
      : event.threadId;
    failureWakeCounts.delete(targetThreadId);
    if (!event.payload.streaming && event.payload.notification === undefined) {
      resetLaneCompletionWakeCount(targetThreadId);
      if (Option.isSome(laneService)) {
        yield* laneService.value
          .resolveInboxItems({
            targetThreadId,
            kinds: ["lane_attention"],
          })
          .pipe(Effect.ignore);
      }
    }

    // A human message in a supervision lane stays in that lane; the router is not woken.
    if (isBotLaneThreadId(event.threadId)) return;

    if (event.payload.streaming || event.payload.notification !== undefined) {
      return;
    }
    if (notifiedMentionMessageIds.has(event.payload.id)) {
      return;
    }

    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!settings?.botEnabled) return;
    if (settings.botThreadId !== null && event.threadId === settings.botThreadId) return;

    const environmentId = yield* environment.getEnvironmentId;
    if (
      !messageMentionsBot({
        text: event.payload.text,
        context: event.payload.context,
        botName: settings.botName,
        botThreadId: settings.botThreadId,
        environmentId,
      })
    ) {
      return;
    }

    const sourceThread = yield* projections
      .getThreadShell(event.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (!isMentionSourceEligible(sourceThread)) {
      return;
    }

    const botThreadId = yield* ensureBotThreadId(settings);
    if (botThreadId === null || botThreadId === sourceThread.id) {
      return;
    }

    rememberMentionMessageId(event.payload.id);

    const latestSettings = yield* autoWatchThread(sourceThread.id, settings);

    const botDisplayName = effectiveBotName(latestSettings.botName);
    const threadLink = formatThreadLink(
      { environmentId, threadId: sourceThread.id },
      sourceThread.title,
    );
    const excerpt = formatMentionExcerpt(event.payload.text);
    const uuid = yield* random.uuidV4().pipe(Effect.orDie);
    const wakeMessageId = MessageId.make(`message:bot-mention:${botThreadId}:${uuid}`);
    const mentionDedupeKey = `${String(sourceThread.id)}\0mention\0${String(event.payload.id)}`;
    rememberPendingMentionWake(wakeMessageId, {
      targetThreadId: sourceThread.id,
      dedupeKey: mentionDedupeKey,
      botThreadId,
      recordedAtMs: DateTime.toEpochMillis(yield* DateTime.now),
      activeOrQueued: true,
    });
    if (Option.isSome(laneService)) {
      yield* laneService.value
        .recordEscalation({
          kind: "mention",
          targetThreadId: sourceThread.id,
          targetTitle: sourceThread.title,
          summary: `[${botDisplayName} Mentioned] in "${sourceThread.title}"`,
          detail: excerpt.slice(0, 600),
          requestId: null,
          dedupeKey: mentionDedupeKey,
        })
        .pipe(Effect.ignore);
    }
    const text = [
      `[${botDisplayName} Mentioned]`,
      "",
      `The user mentioned you in ${threadLink} (${sourceThread.id}). This thread is now watched.`,
      "",
      "User message excerpt:",
      ...excerpt.split("\n").map((line) => `> ${line}`),
      "",
      "Inspect the thread with `t3_thread_read` and respond or take action as requested.",
    ].join("\n");
    yield* engine
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:bot-mention:${botThreadId}:${uuid}`),
        threadId: botThreadId,
        messageId: wakeMessageId,
        text,
        notification: {
          source: { kind: "monitor" },
          outcome: "updated",
          summary: TrimmedNonEmptyString.make(
            `[${botDisplayName} Mentioned] in "${sourceThread.title}"`,
          ),
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      })
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.sync(() => {
                pendingMentionWakes.delete(wakeMessageId);
              }).pipe(
                Effect.andThen(
                  Effect.logWarning("dispatching Bot mention wake failed", {
                    botThreadId,
                    sourceThreadId: sourceThread.id,
                    cause,
                  }),
                ),
              ),
        ),
      );
  });

  const isLeadingMention: BotWatchReactor["Service"]["isLeadingMention"] = Effect.fnUntraced(
    function* (input) {
      if (input.threadId !== undefined && isBotLaneThreadId(input.threadId)) return false;
      const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
      if (!settings?.botEnabled) return false;
      if (
        input.threadId !== undefined &&
        settings.botThreadId !== null &&
        input.threadId === settings.botThreadId
      ) {
        return false;
      }
      const environmentId = yield* environment.getEnvironmentId;
      return (
        parseLeadingBotMention({
          text: input.text,
          context: input.context,
          botName: settings.botName,
          botThreadId: settings.botThreadId,
          environmentId,
        }) !== null
      );
    },
  );

  const routeLeadingMention: BotWatchReactor["Service"]["routeLeadingMention"] = Effect.fn(
    "BotWatchReactor.routeLeadingMention",
  )(function* <E = never>(input: RouteLeadingBotMentionInput<E>) {
    if (Option.isNone(eventSink) || Option.isNone(ids)) {
      yield* Effect.logWarning(
        "BotWatchReactor.routeLeadingMention skipped: EventSinkV2 or IdAllocatorV2 missing",
      );
      return null;
    }
    if (isBotLaneThreadId(input.threadId)) return null;

    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!settings?.botEnabled) return null;
    if (settings.botThreadId !== null && input.threadId === settings.botThreadId) return null;

    const environmentId = yield* environment.getEnvironmentId;
    const leading = parseLeadingBotMention({
      text: input.text,
      context: input.context,
      botName: settings.botName,
      botThreadId: settings.botThreadId,
      environmentId,
    });
    if (leading === null) return null;

    const sourceThread = yield* projections
      .getThreadShell(input.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (!isMentionSourceEligible(sourceThread)) return null;

    const botThreadId = yield* ensureBotThreadId(settings);
    if (botThreadId === null || botThreadId === sourceThread.id) return null;

    const latestSettings = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => settings),
    );
    const botDisplayName = effectiveBotName(latestSettings.botName);
    const excerpt = formatMentionExcerpt(leading.remainder);

    const alreadyCommitted =
      completedLeadingMentionCommandIds.has(input.commandId) ||
      (input.hasExistingReceipt !== undefined ? yield* input.hasExistingReceipt() : false);

    // Claim attachments and dispatch the Bot wake BEFORE committing the source-thread receipt
    // so attachment/dispatch errors surface cleanly instead of leaving a false "Sent to Bot".
    if (!alreadyCommitted) {
      const prepared: {
        readonly attachments: ReadonlyArray<ChatAttachment>;
        readonly context?: OrchestrationMessageContext | undefined;
        readonly releaseOnFailure?: (
          error: Orchestrator.OrchestratorV2Error,
        ) => Effect.Effect<void>;
      } =
        input.prepareAttachments !== undefined
          ? yield* input.prepareAttachments(botThreadId)
          : { attachments: [], context: input.context };

      const threadLink = formatThreadLink(
        { environmentId, threadId: sourceThread.id },
        sourceThread.title,
      );
      const wakeLines = [
        `[${botDisplayName} Mentioned]`,
        "",
        `The user addressed you directly from ${threadLink} (${sourceThread.id}). This message was not added to that thread's context, and that thread is now watched.`,
        ...(excerpt.length > 0
          ? ["", "User message:", ...excerpt.split("\n").map((line) => `> ${line}`)]
          : []),
        "",
        "Inspect the thread with `t3_thread_read` and respond or take action as requested.",
      ];
      const wakeMessageId = MessageId.make(`message:bot-mention:${botThreadId}:${input.commandId}`);
      const mentionDedupeKey = `${String(sourceThread.id)}\0mention\0${String(input.messageId)}`;
      rememberPendingMentionWake(wakeMessageId, {
        targetThreadId: sourceThread.id,
        dedupeKey: mentionDedupeKey,
        botThreadId,
        recordedAtMs: DateTime.toEpochMillis(yield* DateTime.now),
        activeOrQueued: true,
      });
      yield* engine
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:bot-mention:${botThreadId}:${input.commandId}`),
          threadId: botThreadId,
          messageId: wakeMessageId,
          text: wakeLines.join("\n"),
          ...(prepared.context !== undefined ? { context: prepared.context } : {}),
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: TrimmedNonEmptyString.make(
              `[${botDisplayName} Mentioned] in "${sourceThread.title}"`,
            ),
          },
          attachments: [...prepared.attachments],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.tapError((error) =>
            prepared.releaseOnFailure !== undefined
              ? prepared.releaseOnFailure(error)
              : Effect.void,
          ),
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              pendingMentionWakes.delete(wakeMessageId);
            }).pipe(Effect.andThen(Effect.failCause(cause))),
          ),
        );

      rememberCompletedLeadingMentionCommandId(input.commandId);
      yield* autoWatchThread(sourceThread.id, latestSettings);
      if (Option.isSome(laneService) && !completedMentionWakeMessageIds.has(wakeMessageId)) {
        yield* laneService.value
          .recordEscalation({
            kind: "mention",
            targetThreadId: sourceThread.id,
            targetTitle: sourceThread.title,
            summary: `[${botDisplayName} Mentioned] in "${sourceThread.title}"`,
            detail: (excerpt || input.text).slice(0, 600),
            requestId: null,
            dedupeKey: mentionDedupeKey,
          })
          .pipe(Effect.ignore);
        const trackedWake = pendingMentionWakes.get(wakeMessageId);
        if (trackedWake !== undefined) {
          trackedWake.recordedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
        }
      }
    }

    // Anchor the receipt to the latest visible run (excluding rolled_back and queued runs) so
    // it renders after that turn and is never dropped by rolled-back visibility filtering.
    const latestRunId = yield* projections.getThreadRecords(sourceThread.id, ["runs"]).pipe(
      Effect.map((records) => {
        const visibleRuns = records.runs.filter(
          (run) => run.status !== "rolled_back" && run.status !== "queued",
        );
        return latestUnheldRun(visibleRuns)?.id ?? null;
      }),
      Effect.orElseSucceed(() => null),
    );

    const now = yield* DateTime.now;
    const eventId = yield* ids.value.allocate
      .event({
        threadId: sourceThread.id,
        commandId: input.commandId,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Bot leading mention event id allocation failed", {
                sourceThreadId: sourceThread.id,
                cause,
              }).pipe(Effect.as(null)),
        ),
      );
    if (eventId === null) return null;
    const noticeMessage =
      excerpt.length > 0
        ? `${botDisplayName} is now supervising this thread. Sent to ${botDisplayName} without adding to this thread's context: "${excerpt}"`
        : `${botDisplayName} is now supervising this thread and has been notified without adding to this thread's context.`;

    const commit = yield* eventSink.value
      .commitCommand({
        commandId: input.commandId,
        threadId: sourceThread.id,
        commandType: "message.dispatch",
        acceptedAt: now,
        events: [
          {
            id: eventId,
            type: "turn-item.updated",
            threadId: sourceThread.id,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(botMentionReceiptTurnItemId(input.messageId)),
              threadId: sourceThread.id,
              runId: latestRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              // EventSink allocates the real position after the latest run's items.
              ordinal: 0,
              status: "completed",
              title: `Sent to ${botDisplayName}`,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              level: "info",
              message: noticeMessage,
              botMentionReceipt: {
                botName: TrimmedNonEmptyString.make(botDisplayName),
                botThreadId,
                excerpt,
              },
            },
          },
        ],
        effects: [],
      })
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Bot leading mention receipt commit failed", {
                sourceThreadId: sourceThread.id,
                cause,
              }).pipe(Effect.as(null)),
        ),
      );

    if (commit === null) return null;

    return {
      sequence: commit.receipt.resultSequence,
      storedEvents: commit.storedEvents,
    };
  });

  const start: BotWatchReactor["Service"]["start"] = Effect.fn("BotWatchReactor.start")(
    function* () {
      const scope = yield* Effect.scope;
      const milestones = yield* hub.subscribe();
      yield* forkParked(
        Stream.runForEach(milestones, (event) =>
          handleMilestone(event, scope).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Bot milestone handling failed", { cause }),
            ),
          ),
        ).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot milestone watch stream failed", { cause }),
          ),
        ),
      );
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) =>
          handleDomainEvent(event, scope).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Bot mention event handling failed", { cause }),
            ),
          ),
        ).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot domain event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return BotWatchReactor.of({ start, isLeadingMention, routeLeadingMention });
});

export const layer = Layer.effect(BotWatchReactor, make);
