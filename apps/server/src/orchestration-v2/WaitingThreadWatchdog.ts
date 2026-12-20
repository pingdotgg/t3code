import {
  CommandId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  TrimmedNonEmptyString,
  isDelegatedAppThread,
  isProviderNativeSubagentThread,
  type EnvironmentId,
  type NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadWatchdog,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@t3tools/contracts";
import {
  backgroundWorkNeedsUserAction,
  monitoredWaitingBackgroundTasks,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

export const WATCHDOG_CHECK_MESSAGE_PREFIX = "message:watchdog-check:";
export const WATCHDOG_MANUAL_MESSAGE_PREFIX = "message:watchdog-manual:";
export const WATCHDOG_ALERT_MESSAGE_PREFIX = "message:watchdog-alert:";
const WATCHDOG_CHECK_SUMMARY_PREFIX = "Watchdog check (";
const WATCHDOG_MANUAL_SUMMARY = "Manual non-destructive watchdog check requested";

const SUBSTANTIVE_TOOL_TURN_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
  "approval_request",
  "user_input_request",
  "secret_request",
  "link_request",
  "handoff_request",
  "feedback_request",
]);

function isWatchdogCheckSummary(summary: string | null | undefined): boolean {
  if (typeof summary !== "string") return false;
  return summary === WATCHDOG_MANUAL_SUMMARY || summary.startsWith(WATCHDOG_CHECK_SUMMARY_PREFIX);
}

/** Deterministic 64-bit FNV-1a hex fingerprint of monitored awaited background tasks. */
export function monitoredTasksFingerprint(
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
): typeof TrimmedNonEmptyString.Type {
  const canonical = tasks
    .map((task) => ({
      taskId: task.taskId,
      kind: task.kind,
      description: task.description ?? "",
      command: task.command ?? "",
    }))
    .toSorted((left, right) => left.taskId.localeCompare(right.taskId));
  const serialized = JSON.stringify(canonical);
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let index = 0; index < serialized.length; index++) {
    const code = serialized.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + index), 0x85ebca6b);
  }
  const hex = `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
  return TrimmedNonEmptyString.make(hex);
}

export const DEFAULT_WATCHDOG_WAKE_THRESHOLDS_MS: ReadonlyArray<number> = [
  10 * 60_000,
  30 * 60_000,
  60 * 60_000,
];
export const DEFAULT_WATCHDOG_MAX_AUTO_WAKES = 3;
export const DEFAULT_WATCHDOG_ALERT_THRESHOLD_MS = 60 * 60_000;

export interface WaitingThreadWatchdogConfig {
  readonly wakeThresholdsMs: ReadonlyArray<number>;
  readonly maxAutoWakes: number;
  readonly alertThresholdMs: number;
}

export const DEFAULT_WAITING_THREAD_WATCHDOG_CONFIG: WaitingThreadWatchdogConfig = {
  wakeThresholdsMs: DEFAULT_WATCHDOG_WAKE_THRESHOLDS_MS,
  maxAutoWakes: DEFAULT_WATCHDOG_MAX_AUTO_WAKES,
  alertThresholdMs: DEFAULT_WATCHDOG_ALERT_THRESHOLD_MS,
};

const ACTIVE_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "preparing",
  "starting",
  "running",
  "queued",
]);

const TERMINAL_STOPPED_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);

export function isWatchdogCheckMessageId(messageId: string | null | undefined): boolean {
  if (typeof messageId !== "string") return false;
  return (
    messageId.startsWith(WATCHDOG_CHECK_MESSAGE_PREFIX) ||
    messageId.startsWith(WATCHDOG_MANUAL_MESSAGE_PREFIX)
  );
}

export function isWatchdogAlertMessageId(messageId: string | null | undefined): boolean {
  return typeof messageId === "string" && messageId.startsWith(WATCHDOG_ALERT_MESSAGE_PREFIX);
}

export function isWatchdogMonitoredThread(
  thread: Pick<
    OrchestrationV2AppThread,
    | "creationSource"
    | "lineage"
    | "delegatedFrom"
    | "archivedAt"
    | "deletedAt"
    | "settledOverride"
    | "settledAt"
  >,
): boolean {
  if (
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.settledAt !== null
  ) {
    return false;
  }
  return isDelegatedAppThread(thread) && !isProviderNativeSubagentThread(thread);
}

export function watchdogCheckCommandId(
  threadId: ThreadId,
  silentSince: string,
  round: number,
): CommandId {
  return CommandId.make(`server:watchdog-check:${threadId}:${silentSince}:${round}`);
}

export function watchdogCheckMessageId(
  threadId: ThreadId,
  silentSince: string,
  round: number,
): MessageId {
  return MessageId.make(`${WATCHDOG_CHECK_MESSAGE_PREFIX}${threadId}:${silentSince}:${round}`);
}

export function watchdogAlertCommandId(
  parentThreadId: ThreadId,
  childThreadId: ThreadId,
  silentSince: string,
): CommandId {
  return CommandId.make(`server:watchdog-alert:${parentThreadId}:${childThreadId}:${silentSince}`);
}

export function watchdogAlertMessageId(
  parentThreadId: ThreadId,
  childThreadId: ThreadId,
  silentSince: string,
): MessageId {
  return MessageId.make(
    `${WATCHDOG_ALERT_MESSAGE_PREFIX}${parentThreadId}:${childThreadId}:${silentSince}`,
  );
}

export function watchdogStateKey(
  watchdog: OrchestrationV2ThreadWatchdog | null | undefined,
): string {
  if (watchdog == null) return "none";
  return `${watchdog.silentSince}:${watchdog.wakeCount}:${watchdog.lastWakeAt ?? ""}:${watchdog.alertedAt ?? ""}:${watchdog.exhausted ? "1" : "0"}:${watchdog.tasksFingerprint ?? ""}`;
}

export function watchdogStateCommandId(
  threadId: ThreadId,
  watchdog: OrchestrationV2ThreadWatchdog | null,
  previous?: OrchestrationV2ThreadWatchdog | null,
): CommandId {
  if (watchdog === null) {
    return CommandId.make(`server:watchdog-state:${threadId}:clear:${watchdogStateKey(previous)}`);
  }
  return CommandId.make(`server:watchdog-state:${threadId}:${watchdogStateKey(watchdog)}`);
}

export function remoteWatchdogStateCommandId(
  parentThreadId: ThreadId,
  taskId: NodeId,
  watchdog: OrchestrationV2ThreadWatchdog | null,
  previous?: OrchestrationV2ThreadWatchdog | null,
): CommandId {
  if (watchdog === null) {
    return CommandId.make(
      `server:remote-watchdog:${parentThreadId}:${taskId}:clear:${watchdogStateKey(previous)}`,
    );
  }
  return CommandId.make(
    `server:remote-watchdog:${parentThreadId}:${taskId}:${watchdogStateKey(watchdog)}`,
  );
}

export function sameWatchdogState(
  left: OrchestrationV2ThreadWatchdog | null | undefined,
  right: OrchestrationV2ThreadWatchdog | null | undefined,
): boolean {
  const a = left ?? null;
  const b = right ?? null;
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.silentSince === b.silentSince &&
    a.wakeCount === b.wakeCount &&
    a.lastWakeAt === b.lastWakeAt &&
    a.alertedAt === b.alertedAt &&
    a.exhausted === b.exhausted &&
    a.tasksFingerprint === b.tasksFingerprint
  );
}

export interface WatchdogEvaluationInput {
  readonly thread: OrchestrationV2AppThread;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly nowMs: number;
  readonly config: WaitingThreadWatchdogConfig;
}

export type WatchdogDecision =
  | { readonly action: "noop" }
  | { readonly action: "clear" }
  | { readonly action: "track"; readonly nextState: OrchestrationV2ThreadWatchdog }
  | {
      readonly action: "wake";
      readonly round: number;
      readonly silentMinutes: number;
      readonly alertParent: boolean;
      readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
      readonly nextState: OrchestrationV2ThreadWatchdog;
    }
  | {
      readonly action: "alert";
      readonly silentMinutes: number;
      readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
      readonly nextState: OrchestrationV2ThreadWatchdog;
    };

function activeProviderTasks(
  thread: Pick<OrchestrationV2AppThread, "activeProviderThreadId">,
  providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>,
): ReadonlyArray<OrchestrationV2PendingBackgroundTask> {
  const scoped =
    thread.activeProviderThreadId === null
      ? providerThreads
      : providerThreads.filter((candidate) => candidate.id === thread.activeProviderThreadId);
  const byTaskId = new Map<string, OrchestrationV2PendingBackgroundTask>();
  for (const providerThread of scoped) {
    for (const task of providerThread.pendingBackgroundTasks ?? []) {
      if (task.taskId.length === 0 || byTaskId.has(task.taskId)) continue;
      byTaskId.set(task.taskId, task);
    }
  }
  return Array.from(byTaskId.values());
}

function latestNonWatchdogProgressMs(input: {
  readonly thread: OrchestrationV2AppThread;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): number {
  let latest = DateTime.toEpochMillis(input.thread.createdAt);
  const bump = (value: DateTime.Utc | null | undefined) => {
    if (value == null) return;
    const ms = DateTime.toEpochMillis(value);
    if (ms > latest) latest = ms;
  };
  const watchdogRunIds = new Set<string>();
  for (const run of input.runs) {
    if (isWatchdogCheckMessageId(run.userMessageId)) {
      watchdogRunIds.add(run.id);
      continue;
    }
    bump(run.completedAt ?? run.startedAt ?? run.requestedAt);
  }
  for (const message of input.messages) {
    if (message.role === "user") {
      if (isWatchdogCheckMessageId(message.id)) continue;
      bump(message.updatedAt);
      continue;
    }
    if (message.runId !== null && watchdogRunIds.has(message.runId)) {
      continue;
    }
    bump(message.updatedAt);
  }
  for (const item of input.turnItems) {
    if (item.type === "user_message" && isWatchdogCheckMessageId(item.messageId)) {
      continue;
    }
    if (
      item.type === "notification" &&
      item.source.kind === "system" &&
      isWatchdogCheckSummary(item.summary)
    ) {
      continue;
    }
    if (item.runId !== null && watchdogRunIds.has(item.runId)) {
      if (!SUBSTANTIVE_TOOL_TURN_ITEM_TYPES.has(item.type)) {
        continue;
      }
      bump(item.updatedAt);
      continue;
    }
    if (item.type === "system_notice" || item.type === "error" || item.type === "reasoning") {
      continue;
    }
    bump(item.updatedAt);
  }
  return latest;
}

export function isThreadEligibleForWatchdog(input: {
  readonly thread: OrchestrationV2AppThread;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
}):
  | { readonly eligible: false }
  | {
      readonly eligible: true;
      readonly monitoredTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
    } {
  if (!isWatchdogMonitoredThread(input.thread)) {
    return { eligible: false };
  }
  if (input.runtimeRequests.some((request) => request.status === "pending")) {
    return { eligible: false };
  }

  const nonWatchdogRuns = input.runs.filter((run) => !isWatchdogCheckMessageId(run.userMessageId));
  if (nonWatchdogRuns.some((run) => ACTIVE_RUN_STATUSES.has(run.status))) {
    return { eligible: false };
  }
  const latestNonWatchdogRun = nonWatchdogRuns.toSorted((a, b) => b.ordinal - a.ordinal)[0];
  if (
    latestNonWatchdogRun !== undefined &&
    TERMINAL_STOPPED_RUN_STATUSES.has(latestNonWatchdogRun.status)
  ) {
    return { eligible: false };
  }

  const allPendingTasks = activeProviderTasks(input.thread, input.providerThreads);
  if (backgroundWorkNeedsUserAction(allPendingTasks)) {
    return { eligible: false };
  }
  const monitoredTasks = monitoredWaitingBackgroundTasks(allPendingTasks);
  if (monitoredTasks.length === 0) {
    return { eligible: false };
  }
  return { eligible: true, monitoredTasks };
}

export function evaluateWatchdogDecision(input: WatchdogEvaluationInput): WatchdogDecision {
  const existing = input.thread.watchdog ?? null;
  const clearOrNoop = (): WatchdogDecision =>
    existing === null ? { action: "noop" } : { action: "clear" };

  const eligibility = isThreadEligibleForWatchdog(input);
  if (!eligibility.eligible) {
    return clearOrNoop();
  }
  const { monitoredTasks } = eligibility;
  const tasksFingerprint = monitoredTasksFingerprint(monitoredTasks);
  const tasksChanged =
    existing !== null &&
    existing.tasksFingerprint !== undefined &&
    existing.tasksFingerprint !== tasksFingerprint;

  const progressMs = latestNonWatchdogProgressMs(input);
  const storedSilentMs =
    existing !== null && Number.isFinite(Date.parse(existing.silentSince))
      ? Date.parse(existing.silentSince)
      : null;

  let silentSinceMs: number;
  let wakeCount: number;
  let lastWakeAt: IsoDateTime | undefined;
  let alertedAt: IsoDateTime | undefined;
  let exhausted: boolean | undefined;

  if (existing === null || storedSilentMs === null) {
    silentSinceMs = Math.min(
      input.nowMs,
      Math.max(progressMs, DateTime.toEpochMillis(input.thread.updatedAt)),
    );
    wakeCount = 0;
  } else if (tasksChanged) {
    silentSinceMs = input.nowMs;
    wakeCount = 0;
  } else if (progressMs > storedSilentMs) {
    silentSinceMs = Math.min(input.nowMs, progressMs);
    wakeCount = 0;
  } else {
    silentSinceMs = storedSilentMs;
    wakeCount = existing.wakeCount;
    lastWakeAt = existing.lastWakeAt;
    alertedAt = existing.alertedAt;
    exhausted = existing.exhausted;
  }

  const silentSince = IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(silentSinceMs)));
  const nowIso = IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(input.nowMs)));
  const elapsedMs = Math.max(0, input.nowMs - silentSinceMs);
  const silentMinutes = Math.max(1, Math.floor(elapsedMs / 60_000));
  const maxAutoWakes = Math.max(0, input.config.maxAutoWakes);
  const thresholds = input.config.wakeThresholdsMs
    .filter((value) => Number.isFinite(value) && value >= 0)
    .toSorted((left, right) => left - right)
    .slice(0, maxAutoWakes);
  const dueWakes = Math.min(
    maxAutoWakes,
    thresholds.filter((threshold) => elapsedMs >= threshold).length,
  );

  if (wakeCount < maxAutoWakes && dueWakes > wakeCount) {
    const nextRound = dueWakes;
    const nextExhausted = nextRound >= maxAutoWakes;
    const shouldAlert =
      alertedAt === undefined && (elapsedMs >= input.config.alertThresholdMs || nextExhausted);
    const nextState: OrchestrationV2ThreadWatchdog = {
      silentSince,
      wakeCount: NonNegativeInt.make(nextRound),
      lastWakeAt: nowIso,
      ...(alertedAt !== undefined ? { alertedAt } : shouldAlert ? { alertedAt: nowIso } : {}),
      ...(nextExhausted ? { exhausted: true } : {}),
      tasksFingerprint,
    };
    return {
      action: "wake",
      round: nextRound,
      silentMinutes,
      alertParent: shouldAlert,
      tasks: monitoredTasks,
      nextState,
    };
  }

  const nextExhausted = maxAutoWakes > 0 && wakeCount >= maxAutoWakes;
  const shouldAlert =
    alertedAt === undefined && (elapsedMs >= input.config.alertThresholdMs || nextExhausted);
  if (shouldAlert) {
    const nextState: OrchestrationV2ThreadWatchdog = {
      silentSince,
      wakeCount: NonNegativeInt.make(wakeCount),
      ...(lastWakeAt !== undefined ? { lastWakeAt } : {}),
      alertedAt: nowIso,
      ...(nextExhausted ? { exhausted: true } : {}),
      tasksFingerprint,
    };
    return {
      action: "alert",
      silentMinutes,
      tasks: monitoredTasks,
      nextState,
    };
  }

  const nextState: OrchestrationV2ThreadWatchdog = {
    silentSince,
    wakeCount: NonNegativeInt.make(wakeCount),
    ...(lastWakeAt !== undefined ? { lastWakeAt } : {}),
    ...(alertedAt !== undefined ? { alertedAt } : {}),
    ...(exhausted === true || nextExhausted ? { exhausted: true } : {}),
    tasksFingerprint,
  };
  return sameWatchdogState(existing, nextState)
    ? { action: "noop" }
    : { action: "track", nextState };
}

function summarizeMonitoredTasks(
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
): string {
  if (tasks.length === 0) return "an awaited background command";
  return tasks
    .slice(0, 3)
    .map((task) => {
      const label = task.description?.trim() || task.command?.trim() || task.taskId;
      return `${label} (${task.taskId})`;
    })
    .join(", ");
}

export function buildWatchdogCheckMessage(input: {
  readonly manual: boolean;
  readonly round?: number;
  readonly maxAutoWakes?: number;
  readonly silentMinutes?: number;
  readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
}): { readonly text: string; readonly summary: string } {
  const taskSummary = summarizeMonitoredTasks(input.tasks);
  if (input.manual) {
    return {
      summary: "Manual non-destructive watchdog check requested",
      text: [
        `[Watchdog check: manual] A manual health check was requested for this thread while awaiting ${taskSummary}.`,
        "No background process was terminated.",
        "Please inspect the active background task status and latest logs first:",
        "- If it is still making normal progress (e.g. compiling, testing, or training), continue waiting with a reasonable wake timeout.",
        "- Only if you confirm it is deadlocked or stuck should you stop that specific task and fix the underlying cause.",
      ].join("\n"),
    };
  }
  const round = input.round ?? 1;
  const maxAutoWakes = input.maxAutoWakes ?? DEFAULT_WATCHDOG_MAX_AUTO_WAKES;
  const silentMinutes = input.silentMinutes ?? 10;
  return {
    summary: `Watchdog check (${round}/${maxAutoWakes}) after ${silentMinutes}m silent`,
    text: [
      `[Watchdog check ${round}/${maxAutoWakes}] This thread has been waiting silently for about ${silentMinutes}m on ${taskSummary}.`,
      "No background process was terminated.",
      "Please inspect the background task status and recent output/logs first:",
      "- If it is still running normally (such as a long build, test suite, or training job), report its current progress briefly and continue waiting with an explicit wake timeout.",
      "- Only if you confirm a deadlock or hang should you stop the stuck task and fix the cause.",
    ].join("\n"),
  };
}

export function buildCoordinatorSilentAlertMessage(input: {
  readonly taskId: NodeId | null;
  readonly childThreadId: ThreadId;
  readonly remoteEnvironmentId?: EnvironmentId | null;
  readonly childTitle: string;
  readonly silentMinutes: number;
  readonly wakeCount: number;
  readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
}): { readonly text: string; readonly summary: string } {
  const taskRef = input.taskId ? `Delegated task ${input.taskId}` : "Delegated worker";
  const label = input.childTitle.trim() || input.childThreadId;
  const taskSummary = summarizeMonitoredTasks(input.tasks);
  const readTarget =
    input.remoteEnvironmentId != null
      ? `environmentId ${input.remoteEnvironmentId}, threadId ${input.childThreadId}`
      : `threadId ${input.childThreadId}`;
  return {
    summary: `Worker "${label}" may be stuck (silent ${input.silentMinutes}m)`,
    text: [
      `[Non-terminal watchdog alert] ${taskRef} ("${label}", ${readTarget}) has been waiting silently for about ${input.silentMinutes}m on ${taskSummary} with no new progress after ${input.wakeCount} automatic check wake(s).`,
      "No background process was killed and the task remains running.",
      `Inspect the child thread with t3_thread_read (${readTarget}) or send a follow-up check if needed.`,
    ].join("\n"),
  };
}

export function eventCanAffectWatchdog(event: OrchestrationV2DomainEvent): boolean {
  switch (event.type) {
    case "provider-thread.updated":
    case "runtime-request.updated":
    case "thread.archived":
    case "thread.deleted":
    case "thread.settled":
    case "thread.unsettled":
      return true;
    case "run.created":
    case "run.updated":
      return !isWatchdogCheckMessageId(event.payload.userMessageId);
    case "message.updated":
      return !(event.payload.role === "user" && isWatchdogCheckMessageId(event.payload.id));
    case "turn-item.updated":
      if (
        event.payload.type === "user_message" &&
        isWatchdogCheckMessageId(event.payload.messageId)
      ) {
        return false;
      }
      if (
        event.payload.type === "notification" &&
        event.payload.source.kind === "system" &&
        isWatchdogCheckSummary(event.payload.summary)
      ) {
        return false;
      }
      return SUBSTANTIVE_TOOL_TURN_ITEM_TYPES.has(event.payload.type);
    default:
      return false;
  }
}
