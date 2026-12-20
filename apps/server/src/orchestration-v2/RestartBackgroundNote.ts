import { graphemePrefix } from "@t3tools/shared/graphemes";
import type { MessageId, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isDeliveredProviderTurn,
  isOrchestrationV2WorkActive,
  latestProviderTurnForAttempt,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RestartCancelledBackgroundWork,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { subagentHoldsCompletion } from "@t3tools/provider-core/server/subagentProjection";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { latestRootProviderFailure, runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";

type Work = OrchestrationV2RestartCancelledBackgroundWork;
type Attempt = Pick<OrchestrationV2RunAttempt, "id" | "runId">;

const MAX_LABEL_LENGTH = 160;

function compactLabel(value: unknown, maxLength = MAX_LABEL_LENGTH): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replaceAll(/\s+/g, " ").trim();
  if (text.length === 0) return undefined;
  if (text.length <= maxLength) return text;
  return `${graphemePrefix(text, maxLength - 1)}…`;
}

/** A bounded label that keeps its id suffix whole whenever it fits. */
function labelWithId(name: unknown, fallback: string, suffix: string): string {
  const budget = MAX_LABEL_LENGTH - suffix.length;
  if (budget < 2) return compactLabel(`${fallback}${suffix}`) ?? fallback;
  return `${compactLabel(name, budget) ?? compactLabel(fallback, budget)}${suffix}`;
}

/** resumeId overrides the item id for native resume, such as Codex's child provider-thread id. */
export function cancelledTurnItemWork(
  item: OrchestrationV2TurnItem,
  resumeId?: string,
): Work | undefined {
  const owner = item.runId === null ? {} : { runId: item.runId };
  switch (item.type) {
    case "subagent": {
      const nativeId =
        item.origin === "provider_native" ? (resumeId ?? item.nativeItemRef?.nativeId) : undefined;
      return {
        kind: "subagent",
        label: labelWithId(
          compactLabel(item.title) === undefined ? item.prompt : item.title,
          "subagent",
          nativeId == null
            ? ""
            : item.nativeItemRef?.driver === "claudeAgent"
              ? ` (id ${nativeId}; resume it with SendMessage to '${nativeId}')`
              : ` (id ${nativeId})`,
        ),
        // Resuming a native child can give it a new turn item on each restart.
        id:
          item.origin === "provider_native" && resumeId !== undefined
            ? `resume:${item.driver}:${resumeId}`
            : item.id,
        ...owner,
      };
    }
    case "command_execution":
      return {
        kind: item.monitor === true ? "monitor" : "shell",
        label: compactLabel(item.input) ?? compactLabel(item.title) ?? "background command",
        id: item.id,
        ...(item.completionWake === "always" ? { awaited: true as const } : {}),
        ...owner,
      };
    case "dynamic_tool": {
      const monitor =
        item.input !== null &&
        typeof item.input === "object" &&
        Reflect.get(item.input, "persistent") === true;
      return {
        kind: monitor ? "monitor" : "task",
        label: compactLabel(item.title) ?? compactLabel(item.toolName) ?? "background tool",
        id: item.id,
        ...owner,
      };
    }
    default:
      return undefined;
  }
}

/** Returns the awaiting provider thread; native subagents can run on children while their launching turn awaits them. */
export function awaitingProviderThreadId(
  item: OrchestrationV2TurnItem,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "providerThreadId">>,
): OrchestrationV2Run["providerThreadId"] | undefined {
  const runProviderThreadId = runs.find((run) => run.id === item.runId)?.providerThreadId;
  return item.type === "subagent" && item.origin === "provider_native"
    ? (runProviderThreadId ?? item.providerThreadId)
    : (item.providerThreadId ?? runProviderThreadId);
}

function restartWorkKind(task: OrchestrationV2PendingBackgroundTask): Work["kind"] {
  switch (task.kind) {
    case "command":
      return "shell";
    case "subagent":
      return "subagent";
    case "monitor":
      return "monitor";
    case "background_task":
      return "task";
    default:
      task satisfies never;
      return "task";
  }
}

export function cancelledRosterTaskWork(task: OrchestrationV2PendingBackgroundTask): Work {
  const owner = task.runId === undefined ? {} : { runId: task.runId };
  if (task.parentTaskId !== undefined) {
    return {
      kind: "subagent",
      label: labelWithId(task.description, "background task", ` (subagent ${task.parentTaskId})`),
      id: task.parentTaskId,
      ...owner,
    };
  }
  const kind = restartWorkKind(task);
  const description = compactLabel(task.description);
  return {
    kind,
    label:
      compactLabel(
        description === undefined ? task.taskId : `${description} (id ${task.taskId})`,
      ) ?? "background task",
    id: task.taskId,
    ...(task.awaited === true ? { awaited: true as const } : {}),
    ...owner,
  };
}

const MAX_NOTE_ENTRIES = 10;

/** Why background work stopped: a T3 server restart, or the provider process exiting under a live server. */
export type BackgroundWorkLossCause = "server_restart" | "provider_exit";

/** Bounds entries and labels to protect the context budget. */
export function restartCancelledBackgroundWorkNote(
  work: ReadonlyArray<Work>,
  cause: BackgroundWorkLossCause = "server_restart",
): string {
  const omitted = work.length - MAX_NOTE_ENTRIES;
  return [
    `Note: ${cause === "provider_exit" ? "the agent runtime process exited" : "the T3 server restarted"}, and this background work was cancelled before it finished. It will not report back on its own, so resume or restart what you still need and wait for its result:`,
    ...work.slice(0, MAX_NOTE_ENTRIES).map((entry) => `- ${entry.kind}: ${entry.label}`),
    ...(omitted > 0 ? [`- and ${omitted} more`] : []),
  ].join("\n");
}

/** The run's delegated tasks may include ones a Stop interrupted. */
function cohortWasStopped(run: Pick<OrchestrationV2Run, "delegatedCompletion">): boolean {
  return (
    run.delegatedCompletion?.disposition === "stopped" ||
    run.delegatedCompletion?.reopenedAfterStop === true
  );
}

/** Runs on this provider thread whose Stop may have interrupted delegated tasks; a rewind erases them. */
export function stoppedRunIdsOnProviderThread(
  runs: ReadonlyArray<OrchestrationV2Run>,
  providerThreadId: OrchestrationV2Run["providerThreadId"],
): ReadonlyArray<OrchestrationV2Run["id"]> {
  return runs
    .filter(
      (run) =>
        run.providerThreadId === providerThreadId &&
        run.status !== "rolled_back" &&
        cohortWasStopped(run),
    )
    .map((run) => run.id);
}

function lastCompletedTurnRequestMs(input: {
  readonly providerThreadId: OrchestrationV2Run["providerThreadId"];
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>;
  readonly attempts: ReadonlyArray<Attempt>;
  readonly compactionMessageIds: ReadonlySet<string>;
}): number {
  const completedAttemptIds = new Set(
    input.providerTurns
      .filter((turn) => turn.status === "completed")
      .map((turn) => turn.runAttemptId),
  );
  const completedRunIds = new Set<OrchestrationV2Run["id"]>();
  for (const attempt of input.attempts) {
    if (completedAttemptIds.has(attempt.id)) completedRunIds.add(attempt.runId);
  }
  let lastToldRequest = Number.NEGATIVE_INFINITY;
  for (const run of input.runs) {
    if (
      run.providerThreadId === input.providerThreadId &&
      run.status !== "rolled_back" &&
      !input.compactionMessageIds.has(run.userMessageId) &&
      completedRunIds.has(run.id)
    ) {
      lastToldRequest = Math.max(lastToldRequest, DateTime.toEpochMillis(run.requestedAt));
    }
  }
  return lastToldRequest;
}

/**
 * Delegated tasks a Stop on this provider thread interrupted, until a turn requested after they
 * ended completes. A run's turn start reads tasks after its request, but can record startedAt
 * later. A fresh context starts a new provider thread, so it never inherits the note.
 */
export function pendingStoppedDelegatedTasks(input: {
  readonly providerThreadId: OrchestrationV2Run["providerThreadId"];
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>;
  readonly attempts: ReadonlyArray<Attempt>;
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly compactionMessageIds: ReadonlySet<string>;
}): ReadonlyArray<OrchestrationV2Subagent> {
  const stoppedRunIds = new Set(stoppedRunIdsOnProviderThread(input.runs, input.providerThreadId));
  if (stoppedRunIds.size === 0) return [];
  const lastToldRequest = lastCompletedTurnRequestMs(input);
  return input.subagents.filter(
    (task) =>
      task.origin === "app_owned" &&
      task.runId !== null &&
      stoppedRunIds.has(task.runId) &&
      task.status === "interrupted" &&
      task.cancelledRunId === undefined &&
      task.completionDelivery?.state === "disposed" &&
      task.completedAt !== null &&
      lastToldRequest <= DateTime.toEpochMillis(task.completedAt),
  );
}

export function stoppedDelegatedTasksNote(tasks: ReadonlyArray<OrchestrationV2Subagent>): string {
  const omitted = tasks.length - MAX_NOTE_ENTRIES;
  return [
    "Note: Stop on this thread also stopped these delegated tasks before they finished. They will not report back on their own, so check them with task_status and start again what you still need:",
    ...tasks
      .slice(0, MAX_NOTE_ENTRIES)
      .map(
        (task) =>
          `- ${labelWithId(
            compactLabel(task.title) === undefined ? task.prompt : task.title,
            "delegated task",
            ` (task ${task.id})`,
          )}`,
      ),
    ...(omitted > 0 ? [`- and ${omitted} more`] : []),
  ].join("\n");
}

/**
 * Pull request watches a Stop on this provider thread ended, until a turn requested after Stop
 * completes. A fresh context starts a new provider thread, so it never inherits the note.
 */
export function pendingStoppedPullRequestWatches(input: {
  readonly providerThreadId: OrchestrationV2Run["providerThreadId"];
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>;
  readonly attempts: ReadonlyArray<Attempt>;
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly compactionMessageIds: ReadonlySet<string>;
}): ReadonlyArray<ThreadPullRequestLink> {
  const candidates = (input.pullRequests ?? []).filter(
    (link) =>
      link.watch === undefined &&
      link.source !== "stack-dismissed" &&
      link.snapshot?.state !== "merged" &&
      link.snapshot?.state !== "closed" &&
      link.endedWatch?.stoppedAt !== undefined,
  );
  if (candidates.length === 0) return [];
  let earliestRequest = Number.POSITIVE_INFINITY;
  for (const run of input.runs) {
    if (run.providerThreadId === input.providerThreadId && run.status !== "rolled_back") {
      earliestRequest = Math.min(earliestRequest, DateTime.toEpochMillis(run.requestedAt));
    }
  }
  if (!Number.isFinite(earliestRequest)) return [];
  const lastToldRequest = lastCompletedTurnRequestMs(input);
  return candidates.filter((link) => {
    const stoppedAtIso = link.endedWatch?.stoppedAt;
    if (stoppedAtIso === undefined) return false;
    const stoppedAt = Date.parse(stoppedAtIso);
    return (
      Number.isFinite(stoppedAt) && earliestRequest <= stoppedAt && lastToldRequest <= stoppedAt
    );
  });
}

export function stoppedPullRequestWatchesNote(links: ReadonlyArray<ThreadPullRequestLink>): string {
  const omitted = links.length - MAX_NOTE_ENTRIES;
  return [
    "Note: Stop on this thread also stopped watching these pull requests. T3 Code will not wake you on their changes unless you call watch_pull_request again:",
    ...links.slice(0, MAX_NOTE_ENTRIES).map((link) => `- #${link.number} (${link.url})`),
    ...(omitted > 0 ? [`- and ${omitted} more`] : []),
  ].join("\n");
}

/**
 * Whether the run before this one on its provider thread failed and T3 interrupted its turn.
 * Claude records that interrupt as the user rejecting the running tool, so the next turn corrects it.
 */
export function previousTurnInterruptedOnFailure(input: {
  readonly run: Pick<OrchestrationV2Run, "id" | "providerThreadId">;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly providerTurns: ReadonlyArray<
    Pick<OrchestrationV2ProviderTurn, "runAttemptId" | "ordinal" | "status">
  >;
}): boolean {
  const previous = latestStartedRun(
    input.runs.filter((candidate) => candidate.id !== input.run.id),
    input.run.providerThreadId,
  );
  return (
    previous?.status === "failed" &&
    latestProviderTurnForAttempt(input.providerTurns, previous.activeAttemptId)?.status ===
      "interrupted"
  );
}

export const SERVER_FAILURE_INTERRUPT_NOTE =
  "Note: T3 Code stopped your previous turn because of a server error, not because of the user. A tool call reported as rejected or interrupted by the user in that turn was cut short by that error; no person asked you to stop.";

type ProviderTurnState = Pick<
  OrchestrationV2ProviderTurn,
  "runAttemptId" | "providerThreadId" | "status" | "promptDropped"
>;

export function isRestartNoteSource(
  source: Pick<OrchestrationV2Run, "status" | "activeAttemptId" | "restartCancelledBackgroundWork">,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>,
): boolean {
  return isNoteSource(source, (attemptId) =>
    providerTurns.some((turn) => turn.runAttemptId === attemptId && turn.status === "cancelled"),
  );
}

function isNoteSource(
  source: Pick<OrchestrationV2Run, "status" | "activeAttemptId" | "restartCancelledBackgroundWork">,
  attemptCancelled: (attemptId: OrchestrationV2Run["activeAttemptId"]) => boolean,
): boolean {
  return (
    // Failed and interrupted turns never continue; recovery-cancelled waiting runs still qualify.
    (source.status === "completed" ||
      source.status === "waiting" ||
      source.status === "cancelled") &&
    (source.restartCancelledBackgroundWork?.length ?? 0) > 0 &&
    !attemptCancelled(source.activeAttemptId)
  );
}

/**
 * Matches the Working-section hold: a shell or monitor wakes it only when the agent said it
 * waits on it. Most are dev servers and their watchdogs, so their note waits for the next
 * user message.
 */
export function isAwaitedWork(work: Pick<Work, "kind" | "awaited">): boolean {
  return work.awaited === true || (work.kind !== "shell" && work.kind !== "monitor");
}

/**
 * Lost work is recorded on the latest run, whose continuation restarts it. This tells whether that
 * continuation restarts awaited work of the given runs, so their wait stays open for it.
 */
export function carriesAwaitedWorkOf(
  source: Pick<OrchestrationV2Run, "restartCancelledBackgroundWork">,
  owns: (runId: RunId) => boolean,
): boolean {
  return (source.restartCancelledBackgroundWork ?? []).some(
    (work) => work.runId !== undefined && isAwaitedWork(work) && owns(work.runId),
  );
}

export function runOutcome(
  run: Pick<OrchestrationV2Run, "status" | "restartCancelledBackgroundWork">,
): OrchestrationV2Run["status"] {
  return (run.status === "completed" || run.status === "cancelled") &&
    (run.restartCancelledBackgroundWork ?? []).some(isAwaitedWork)
    ? "interrupted"
    : run.status;
}

/** The run whose continuation carries a provider thread's lost background work. */
export function latestStartedRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
  providerThreadId: OrchestrationV2Run["providerThreadId"],
): OrchestrationV2Run | undefined {
  return runs.reduce<OrchestrationV2Run | undefined>(
    (latest, run) =>
      run.providerThreadId === providerThreadId &&
      run.status !== "queued" &&
      run.status !== "rolled_back" &&
      !neverStarted(run) &&
      (latest === undefined || runRanAfter(run, latest))
        ? run
        : latest,
    undefined,
  );
}

/** Unstarted runs have no lost work to continue, except prepared continuations carrying a source run. */
export function neverStarted(
  run: Pick<OrchestrationV2Run, "startedAt" | "restartContinuationOfRunId">,
): boolean {
  return run.startedAt === null && run.restartContinuationOfRunId === undefined;
}

/** Restart-cancelled unstarted runs supersede nothing; user-stopped unstarted runs do. */
export function cancelledBeforeStart(
  run: Pick<OrchestrationV2Run, "status" | "startedAt" | "restartContinuationOfRunId">,
): boolean {
  return run.status === "cancelled" && neverStarted(run);
}

/** Resolves a run's owning follow-up task id, tracing untagged delegated-completion wakes and continuations. */
/** Builds an O(N) memoized resolver for the follow-up task id owning each run in `projection`. */
export function createDelegatedTaskIdResolver(projection: {
  readonly runs: ReadonlyArray<
    Pick<
      OrchestrationV2Run,
      "id" | "delegatedTaskId" | "restartContinuationOfRunId" | "usageLimitContinuationOfRunId"
    > & { readonly userMessageId?: MessageId | null }
  >;
  readonly messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "runId" | "delegatedCompletion"> & {
      readonly id?: MessageId;
    }
  >;
}): (runId: RunId) => NodeId | undefined {
  const runsById = new Map(projection.runs.map((run) => [run.id, run] as const));
  let wakeParentByMessageId: Map<MessageId, RunId> | undefined;
  let wakeParentByRunId: Map<RunId, RunId> | undefined;
  const ensureWakeMaps = () => {
    if (wakeParentByMessageId !== undefined) return;
    wakeParentByMessageId = new Map();
    wakeParentByRunId = new Map();
    for (const message of projection.messages) {
      if (message.delegatedCompletion === undefined) continue;
      if (message.id !== undefined && !wakeParentByMessageId.has(message.id)) {
        wakeParentByMessageId.set(message.id, message.delegatedCompletion.parentRunId);
      }
      if (message.runId !== null && !wakeParentByRunId.has(message.runId)) {
        wakeParentByRunId.set(message.runId, message.delegatedCompletion.parentRunId);
      }
    }
  };
  const resolved = new Map<RunId, NodeId | undefined>();
  return (runId: RunId): NodeId | undefined => {
    if (resolved.has(runId)) return resolved.get(runId);
    const first = runsById.get(runId);
    if (first === undefined) return undefined;
    if (first.delegatedTaskId !== undefined) {
      resolved.set(runId, first.delegatedTaskId);
      return first.delegatedTaskId;
    }
    ensureWakeMaps();
    const seen = new Set<RunId>();
    const path: Array<RunId> = [];
    let currentId: RunId | undefined = runId;
    let outcome: NodeId | undefined;
    while (currentId !== undefined && !seen.has(currentId)) {
      if (resolved.has(currentId)) {
        outcome = resolved.get(currentId);
        break;
      }
      seen.add(currentId);
      path.push(currentId);
      const run = runsById.get(currentId);
      if (run === undefined) break;
      if (run.delegatedTaskId !== undefined) {
        outcome = run.delegatedTaskId;
        break;
      }
      const wakeParentRunId =
        (run.userMessageId != null ? wakeParentByMessageId!.get(run.userMessageId) : undefined) ??
        wakeParentByRunId!.get(run.id);
      currentId =
        wakeParentRunId ?? run.restartContinuationOfRunId ?? run.usageLimitContinuationOfRunId;
    }
    for (const id of path) resolved.set(id, outcome);
    return outcome;
  };
}

export function delegatedTaskIdForRun(
  projection: {
    readonly runs: ReadonlyArray<
      Pick<
        OrchestrationV2Run,
        "id" | "delegatedTaskId" | "restartContinuationOfRunId" | "usageLimitContinuationOfRunId"
      > & { readonly userMessageId?: MessageId | null }
    >;
    readonly messages: ReadonlyArray<
      Pick<OrchestrationV2ConversationMessage, "runId" | "delegatedCompletion"> & {
        readonly id?: MessageId;
      }
    >;
  },
  runId: RunId,
): NodeId | undefined {
  const target = projection.runs.find((run) => run.id === runId);
  if (target === undefined) return undefined;
  if (target.delegatedTaskId !== undefined) return target.delegatedTaskId;
  return createDelegatedTaskIdResolver(projection)(runId);
}

/**
 * Resolves a run's owning follow-up task id against in-memory records first, falling back to point
 * reads only when an untagged run's wake or continuation source is absent from `loaded`.
 * Untraced: shares its caller's dispatch or reactor span.
 */
export const resolveDelegatedTaskIdForRun = Effect.fnUntraced(function* <E>(
  store: {
    readonly getRun: (
      threadId: ThreadId,
      runId: RunId,
    ) => Effect.Effect<OrchestrationV2Run | undefined, E>;
    readonly getRunMessage: (
      threadId: ThreadId,
      runId: RunId,
      userMessageId: OrchestrationV2Run["userMessageId"],
    ) => Effect.Effect<OrchestrationV2ConversationMessage | undefined, E>;
  },
  threadId: ThreadId,
  run: Pick<
    OrchestrationV2Run,
    | "id"
    | "userMessageId"
    | "delegatedTaskId"
    | "restartContinuationOfRunId"
    | "usageLimitContinuationOfRunId"
  >,
  loaded?: {
    readonly runs: ReadonlyArray<
      Pick<
        OrchestrationV2Run,
        | "id"
        | "userMessageId"
        | "delegatedTaskId"
        | "restartContinuationOfRunId"
        | "usageLimitContinuationOfRunId"
      >
    >;
    readonly messages: ReadonlyArray<
      Pick<OrchestrationV2ConversationMessage, "id" | "runId" | "delegatedCompletion">
    >;
  },
) {
  if (run.delegatedTaskId !== undefined) return run.delegatedTaskId;
  const loadedRuns =
    loaded === undefined ? undefined : new Map(loaded.runs.map((row) => [row.id, row] as const));
  const seen = new Set<RunId>();
  let current:
    | Pick<
        OrchestrationV2Run,
        | "id"
        | "userMessageId"
        | "delegatedTaskId"
        | "restartContinuationOfRunId"
        | "usageLimitContinuationOfRunId"
      >
    | undefined = run;
  while (current !== undefined && !seen.has(current.id)) {
    seen.add(current.id);
    if (current.delegatedTaskId !== undefined) return current.delegatedTaskId;
    const loadedMessage =
      loaded === undefined
        ? undefined
        : (loaded.messages.find((message) => message.id === current!.userMessageId) ??
          loaded.messages.find(
            (message) => message.runId === current!.id && message.delegatedCompletion !== undefined,
          ));
    const message: Pick<OrchestrationV2ConversationMessage, "delegatedCompletion"> | undefined =
      loadedMessage !== undefined
        ? loadedMessage
        : yield* store.getRunMessage(threadId, current.id, current.userMessageId);
    const nextRunId: RunId | undefined =
      message?.delegatedCompletion?.parentRunId ??
      current.restartContinuationOfRunId ??
      current.usageLimitContinuationOfRunId;
    if (nextRunId === undefined || seen.has(nextRunId)) return undefined;
    current = loadedRuns?.get(nextRunId) ?? (yield* store.getRun(threadId, nextRunId));
  }
  return undefined;
});

/** A follow-up task's runs: those tagged with it, and untagged wakes or continuations they started. */
export function delegatedTaskRuns(
  projection: {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly messages: ReadonlyArray<
      Pick<OrchestrationV2ConversationMessage, "runId" | "delegatedCompletion">
    >;
  },
  taskId: NodeId,
): ReadonlyArray<OrchestrationV2Run> {
  const owned = new Set(
    projection.runs.filter((run) => run.delegatedTaskId === taskId).map((run) => run.id),
  );
  const untagged = new Set(
    projection.runs.filter((run) => run.delegatedTaskId === undefined).map((run) => run.id),
  );
  for (let grew = owned.size > 0; grew;) {
    grew = false;
    for (const run of projection.runs) {
      if (!untagged.has(run.id) || owned.has(run.id)) continue;
      const continuationOf = run.restartContinuationOfRunId ?? run.usageLimitContinuationOfRunId;
      if (continuationOf !== undefined && owned.has(continuationOf)) {
        owned.add(run.id);
        grew = true;
      }
    }
    for (const { runId, delegatedCompletion } of projection.messages) {
      if (
        runId === null ||
        !untagged.has(runId) ||
        owned.has(runId) ||
        delegatedCompletion === undefined ||
        !owned.has(delegatedCompletion.parentRunId)
      )
        continue;
      owned.add(runId);
      grew = true;
    }
  }
  return projection.runs.filter((run) => owned.has(run.id));
}

/** Runs belonging to the child's original delegated task (excluding follow-up tasks and their wakes). */
export function originalTaskRuns(projection: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "runId" | "delegatedCompletion"> & {
      readonly id?: MessageId;
    }
  >;
}): ReadonlyArray<OrchestrationV2Run> {
  const resolveTaskId = createDelegatedTaskIdResolver(projection);
  return projection.runs.filter((run) => resolveTaskId(run.id) === undefined);
}

/** Partitions a shared child's runs and pending work between `ownerThreadId` and any foreign owner. */
export function classifyChildWorkForOwner(
  child: {
    readonly thread: Pick<
      OrchestrationV2AppThread,
      "lineage" | "limitRecovery" | "pullRequests" | "forkedFrom"
    >;
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly messages: ReadonlyArray<
      Pick<OrchestrationV2ConversationMessage, "runId" | "delegatedCompletion"> & {
        readonly id?: MessageId;
      }
    >;
    readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
    readonly providerThreads: ReadonlyArray<
      Pick<OrchestrationV2ProviderThread, "pendingBackgroundTasks">
    >;
    readonly turnItems?: ReadonlyArray<Pick<OrchestrationV2TurnItem, "runId" | "status">>;
  },
  ownerThreadId: ThreadId,
  ownedTaskIds: ReadonlySet<NodeId>,
) {
  const resolveTaskId = createDelegatedTaskIdResolver(child);
  const ownsOriginalTask =
    child.thread.forkedFrom?.type === "node"
      ? ownedTaskIds.has(child.thread.forkedFrom.nodeId)
      : child.thread.lineage.parentThreadId === ownerThreadId;
  const foreignOriginal =
    child.thread.lineage.relationshipToParent === "subagent" &&
    child.thread.lineage.parentThreadId !== null &&
    !ownsOriginalTask;
  const ownedRunIds = new Set<RunId>();
  const foreignRunIds = new Set<RunId>();
  const foreignRuns: Array<OrchestrationV2Run> = [];
  for (const run of child.runs) {
    const taskId = resolveTaskId(run.id);
    const foreign = taskId !== undefined ? !ownedTaskIds.has(taskId) : foreignOriginal;
    if (foreign) {
      foreignRunIds.add(run.id);
      foreignRuns.push(run);
    } else {
      ownedRunIds.add(run.id);
    }
  }
  const latestNonQueuedRun = child.runs.findLast((run) => run.status !== "queued");
  const hasForeignWork =
    foreignRuns.some(
      (run) =>
        run.status === "preparing" ||
        run.status === "starting" ||
        run.status === "running" ||
        run.status === "waiting" ||
        run.status === "queued" ||
        run.delegatedCompletion?.delivery != null,
    ) ||
    child.subagents.some(
      (task) =>
        (task.runId !== null ? foreignRunIds.has(task.runId) : foreignOriginal) &&
        ((task.origin === "provider_native" && isOrchestrationV2WorkActive(task.status)) ||
          (task.origin === "app_owned" &&
            (isOrchestrationV2WorkActive(task.status) ||
              (task.completionDelivery?.state !== "acknowledged" &&
                task.completionDelivery?.state !== "delivered" &&
                task.completionDelivery?.state !== "disposed")))),
    ) ||
    child.providerThreads.some((thread) =>
      (thread.pendingBackgroundTasks ?? []).some((task) =>
        task.runId !== undefined ? foreignRunIds.has(task.runId) : foreignOriginal,
      ),
    ) ||
    (child.turnItems ?? []).some(
      (item) =>
        (item.runId !== null ? foreignRunIds.has(item.runId) : foreignOriginal) &&
        (item.status === "pending" || item.status === "running" || item.status === "waiting"),
    ) ||
    (foreignOriginal &&
      (child.thread.pullRequests ?? []).some((link) => link.watch !== undefined)) ||
    (child.thread.limitRecovery?.autoResume === true &&
      foreignRunIds.has(child.thread.limitRecovery.runId)) ||
    (latestNonQueuedRun !== undefined &&
      foreignRunIds.has(latestNonQueuedRun.id) &&
      (latestNonQueuedRun.status === "cancelled" ||
        (latestNonQueuedRun.status === "failed" &&
          (latestNonQueuedRun.restartContinuationOfRunId !== undefined ||
            child.thread.limitRecovery?.runId !== latestNonQueuedRun.id ||
            child.thread.limitRecovery.autoResume !== false))));

  return {
    ownsOriginalTask,
    ownedRunIds,
    foreignRunIds,
    ownedLiveRuns: child.runs.filter(
      (run) =>
        ownedRunIds.has(run.id) &&
        (run.status === "preparing" || run.status === "starting" || run.status === "running"),
    ),
    ownedQueuedRuns: child.runs.filter((run) => ownedRunIds.has(run.id) && run.status === "queued"),
    ownedAppOwnedSubagents: child.subagents.filter(
      (task) => task.origin === "app_owned" && task.runId !== null && ownedRunIds.has(task.runId),
    ),
    hasForeignWork,
  };
}

/**
 * A follow-up task's runs still owe a subagent they started its result, or still await
 * background work they started, as the original task waits on both.
 */
export function delegatedTaskAwaitsWork(
  runs: ReadonlyArray<OrchestrationV2Run>,
  child: {
    readonly subagents: ReadonlyArray<
      Pick<OrchestrationV2Subagent, "runId" | "status" | "completionDelivery">
    >;
    readonly providerThreads: ReadonlyArray<
      Pick<OrchestrationV2ProviderThread, "pendingBackgroundTasks">
    >;
  },
): boolean {
  const runIds = new Set<string | null>(runs.map((run) => run.id));
  return (
    child.subagents.some((task) => runIds.has(task.runId) && subagentHoldsCompletion(task)) ||
    child.providerThreads.some((thread) =>
      backgroundWorkHoldsCompletion(
        (thread.pendingBackgroundTasks ?? []).filter(
          (task) => task.runId !== undefined && runIds.has(task.runId),
        ),
      ),
    )
  );
}

/**
 * A follow-up task's latest run, passing over queued work it no longer waits on, as the original
 * task does. A held answer to its question is still its next work; a cancelled task passes no
 * messages, as it waits for none.
 */
export function delegatedTaskResultRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
  messages: ReadonlyArray<Pick<OrchestrationV2ConversationMessage, "id" | "runId">>,
): OrchestrationV2Run | undefined {
  const answerRunIds = new Set(
    messages.flatMap((message) => (message.id.startsWith("async-answer:") ? [message.runId] : [])),
  );
  const taskRuns = runs.toSorted((a, b) => b.ordinal - a.ordinal);
  const awaited = taskRuns.filter(
    (run) =>
      !cancelledBeforeStart(run) &&
      !(run.status === "queued" && run.queueHeld === true && !answerRunIds.has(run.id)),
  );
  // Executing work reports the task's state; a reordered queue can finish a newer run before an older one.
  const executing = awaited.find((run) =>
    ["preparing", "starting", "running", "waiting"].includes(run.status),
  );
  return executing ?? awaited.find((run) => run.status === "queued") ?? awaited[0] ?? taskRuns[0];
}

/** The provider never accepted this continuation's prompt, so starting it again repeats nothing. */
export function continuationFailedBeforePrompt(
  run: Pick<OrchestrationV2Run, "status" | "activeAttemptId" | "restartContinuationOfRunId">,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "promptDropped">>,
): boolean {
  return (
    run.status === "failed" &&
    run.restartContinuationOfRunId !== undefined &&
    !providerTurns.some(
      (turn) => turn.runAttemptId === run.activeAttemptId && isDeliveredProviderTurn(turn),
    )
  );
}

const CONTINUATION_START_RETRY_DELAYS_MS = [60_000, 180_000];

/** Backoff before restarting a continuation that failed to start, or undefined to let it fail. */
export function continuationStartRetryDelayMs(
  run: OrchestrationV2Run,
  projection: {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly providerTurns: ReadonlyArray<
      Pick<ProviderTurnState, "runAttemptId" | "promptDropped">
    >;
    readonly turnItems: Parameters<typeof latestRootProviderFailure>[1];
  },
): number | undefined {
  if (!continuationFailedBeforePrompt(run, projection.providerTurns)) return;
  // These fail the same way however often they start.
  const failureClass = latestRootProviderFailure(run, projection.turnItems)?.class;
  if (
    failureClass === "usage_limit" ||
    failureClass === "permission_error" ||
    failureClass === "validation_error"
  )
    return;
  let failedStarts = 0;
  for (
    let current: OrchestrationV2Run | undefined = run;
    current !== undefined && continuationFailedBeforePrompt(current, projection.providerTurns);
    current = projection.runs.find(
      (candidate) => candidate.id === current?.restartContinuationOfRunId,
    )
  )
    failedStarts += 1;
  return CONTINUATION_START_RETRY_DELAYS_MS[failedStarts - 1];
}

const DELEGATED_DELIVERY_START_RETRY_DELAYS_MS = [5_000, 30_000];

export interface DelegatedDeliveryStartRetryPlan {
  readonly retryTaskIds: ReadonlySet<NodeId>;
  readonly delayMs: number;
}

/** The provider never accepted this delegated completion wake's prompt, so retrying repeats nothing. */
export function delegatedDeliveryFailedBeforePrompt(
  run: Pick<OrchestrationV2Run, "status" | "activeAttemptId">,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "promptDropped">>,
): boolean {
  if (run.status === "failed") {
    return !providerTurns.some(
      (turn) => turn.runAttemptId === run.activeAttemptId && isDeliveredProviderTurn(turn),
    );
  }
  return (
    run.status === "interrupted" &&
    providerTurns.some(
      (turn) => turn.runAttemptId === run.activeAttemptId && turn.promptDropped === true,
    )
  );
}

/** Backoff and remaining retryable tasks for a delegated completion wake that failed before its prompt landed. */
export function delegatedDeliveryStartRetry(
  deliveryRun: OrchestrationV2Run,
  parentRunId: RunId,
  deliveryTaskIds: ReadonlyArray<NodeId>,
  projection: {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly messages: ReadonlyArray<
      Pick<OrchestrationV2ConversationMessage, "id" | "delegatedCompletion">
    >;
    readonly providerTurns: ReadonlyArray<
      Pick<ProviderTurnState, "runAttemptId" | "promptDropped">
    >;
    readonly turnItems: Parameters<typeof latestRootProviderFailure>[1];
  },
): DelegatedDeliveryStartRetryPlan | undefined {
  if (!delegatedDeliveryFailedBeforePrompt(deliveryRun, projection.providerTurns)) return;
  // These fail the same way however often they start.
  const failureClass = latestRootProviderFailure(deliveryRun, projection.turnItems)?.class;
  if (
    failureClass === "usage_limit" ||
    failureClass === "permission_error" ||
    failureClass === "validation_error"
  ) {
    return;
  }
  const messageTaskIdsById = new Map<MessageId, ReadonlySet<NodeId>>();
  for (const message of projection.messages) {
    if (message.delegatedCompletion?.parentRunId === parentRunId) {
      messageTaskIdsById.set(message.id, new Set(message.delegatedCompletion.taskIds));
    }
  }
  const failedStartsByTaskId = new Map<NodeId, number>();
  for (const candidate of projection.runs) {
    if (
      candidate.ordinal > deliveryRun.ordinal ||
      !delegatedDeliveryFailedBeforePrompt(candidate, projection.providerTurns)
    ) {
      continue;
    }
    const taskIds = messageTaskIdsById.get(candidate.userMessageId);
    if (taskIds === undefined) continue;
    for (const taskId of taskIds) {
      failedStartsByTaskId.set(taskId, (failedStartsByTaskId.get(taskId) ?? 0) + 1);
    }
  }
  const retryTaskIds = new Set<NodeId>();
  let delayMs = 0;
  for (const taskId of deliveryTaskIds) {
    const failedStarts = failedStartsByTaskId.get(taskId) ?? 0;
    const taskDelay = DELEGATED_DELIVERY_START_RETRY_DELAYS_MS[failedStarts - 1];
    if (taskDelay === undefined) continue;
    retryTaskIds.add(taskId);
    if (taskDelay > delayMs) delayMs = taskDelay;
  }
  return retryTaskIds.size === 0 ? undefined : { retryTaskIds, delayMs };
}

export function latestRestartContinuation(
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: OrchestrationV2Run,
): OrchestrationV2Run {
  let current = run;
  for (let hops = 0; hops < runs.length; hops++) {
    const next = runs.find((candidate) => candidate.restartContinuationOfRunId === current.id);
    if (next === undefined) break;
    current = next;
  }
  return current;
}

export function restartContinuationBlockReason(
  projection: {
    readonly thread: Pick<
      OrchestrationV2AppThread,
      "archivedAt" | "deletedAt" | "settledOverride" | "snoozedUntil"
    >;
    readonly runtimeRequests: ReadonlyArray<
      Pick<
        OrchestrationV2RuntimeRequest,
        "kind" | "responseCapability" | "status" | "providerTurnId"
      >
    >;
    readonly providerTurns: ReadonlyArray<
      Pick<
        OrchestrationV2ProviderTurn,
        "id" | "runAttemptId" | "ordinal" | "status" | "promptDropped"
      >
    >;
    readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  },
  source: Pick<OrchestrationV2Run, "id" | "activeAttemptId" | "completedAt">,
  now: DateTime.Utc,
  settled: boolean,
) {
  const { thread } = projection;
  if (thread.archivedAt !== null) return "archived";
  if (thread.deletedAt !== null) return "deleted";
  if (thread.settledOverride === "settled") return "settled";
  if (thread.snoozedUntil != null && DateTime.isGreaterThan(thread.snoozedUntil, now))
    return "snoozed";
  const turn = latestProviderTurnForAttempt(projection.providerTurns, source.activeAttemptId);
  if (
    !settled &&
    turn !== undefined &&
    isDeliveredProviderTurn(turn) &&
    (turn.status === "completed" || turn.status === "failed" || turn.status === "interrupted")
  )
    return "provider-turn-ended";
  const waitingRequest = projection.runtimeRequests.some(
    (request) =>
      request.kind !== "dynamic_tool_call" &&
      request.kind !== "auth_refresh" &&
      request.responseCapability.type !== "message" &&
      (request.status === "pending" ||
        ((request.status === "expired" || request.status === "cancelled") &&
          request.responseCapability.type === "not_resumable" &&
          turn !== undefined &&
          turn.id === request.providerTurnId)),
  );
  if (waitingRequest) return "runtime-request";
  const waitingSecret = projection.turnItems.some(
    (item) =>
      item.type === "secret_request" &&
      item.runId === source.id &&
      (item.secretStatus === "pending" ||
        (item.secretStatus === "cancelled" &&
          item.completedAt !== null &&
          source.completedAt !== null &&
          DateTime.Equivalence(item.completedAt, source.completedAt))),
  );
  if (waitingSecret) return "secret-request";
}

export function isRestartContinuationSource(
  source: Pick<OrchestrationV2Run, "status" | "activeAttemptId" | "restartCancelledBackgroundWork">,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>,
): boolean {
  return isRestartNoteSource(source, providerTurns)
    ? (source.restartCancelledBackgroundWork ?? []).some(isAwaitedWork)
    : source.status === "cancelled";
}

/** Built once per call so long threads are read a bounded number of times, not once per run. */
function continuationLookup(
  runs: ReadonlyArray<OrchestrationV2Run>,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>,
  attempts: ReadonlyArray<Attempt>,
) {
  const runsById = new Map<string, OrchestrationV2Run>();
  for (const run of runs) if (!runsById.has(run.id)) runsById.set(run.id, run);
  const completedAttempts = new Set<string | null>();
  const cancelledAttempts = new Set<string | null>();
  for (const turn of providerTurns) {
    if (turn.status === "completed") completedAttempts.add(turn.runAttemptId);
    else if (turn.status === "cancelled") cancelledAttempts.add(turn.runAttemptId);
  }
  const completedRuns = new Set<string>();
  for (const attempt of attempts)
    if (completedAttempts.has(attempt.id)) completedRuns.add(attempt.runId);
  return { runsById, completedAttempts, cancelledAttempts, completedRuns };
}

type ContinuationLookup = ReturnType<typeof continuationLookup>;

/** Running does not prove prompt acceptance; carry continuation notes until a completed turn proves delivery. */
export function restartContinuationNote(
  source: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>,
  attempts: ReadonlyArray<Attempt>,
): { readonly work: ReadonlyArray<Work>; readonly settled: boolean } {
  return continuationNote(source, continuationLookup(runs, providerTurns, attempts));
}

function continuationNote(
  source: OrchestrationV2Run,
  { runsById, completedAttempts, cancelledAttempts, completedRuns }: ContinuationLookup,
): { readonly work: ReadonlyArray<Work>; readonly settled: boolean } {
  let current = source;
  const work = [current.restartCancelledBackgroundWork ?? []];
  const visited = new Set([current.id]);
  while (
    current.restartContinuationOfRunId !== undefined &&
    !completedRuns.has(current.id) &&
    !(current.activeAttemptId !== null && completedAttempts.has(current.activeAttemptId))
  ) {
    const previous = runsById.get(current.restartContinuationOfRunId);
    if (previous === undefined || visited.has(previous.id)) break;
    visited.add(previous.id);
    current = previous;
    work.push(current.restartCancelledBackgroundWork ?? []);
  }
  return {
    work: mergeRestartCancelledBackgroundWork(...work.reverse()),
    settled: isNoteSource(current, (attemptId) => cancelledAttempts.has(attemptId)),
  };
}

export function isRestartNoteContinuation(
  run: Pick<OrchestrationV2Run, "restartContinuationOfRunId">,
  runs: ReadonlyArray<OrchestrationV2Run>,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>,
  attempts: ReadonlyArray<Attempt>,
): boolean {
  return (
    run.restartContinuationOfRunId !== undefined &&
    isNoteContinuation(run, continuationLookup(runs, providerTurns, attempts))
  );
}

function isNoteContinuation(
  run: Pick<OrchestrationV2Run, "restartContinuationOfRunId">,
  lookup: ContinuationLookup,
): boolean {
  const source =
    run.restartContinuationOfRunId === undefined
      ? undefined
      : lookup.runsById.get(run.restartContinuationOfRunId);
  return source !== undefined && continuationNote(source, lookup).work.length > 0;
}

/** Derive delivery from later completed turns on the same provider thread, excluding compactions, resumes, and rolled-back runs. */
export function pendingRestartCancelledBackgroundWork(input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly providerTurns: ReadonlyArray<ProviderTurnState>;
  /** Called only when an earlier run on the provider thread carries restart-note work. */
  readonly compactionMessageIds: () => ReadonlySet<string>;
  readonly run: Pick<
    OrchestrationV2Run,
    | "id"
    | "ordinal"
    | "completedAt"
    | "userMessageId"
    | "providerThreadId"
    | "restartContinuationOfRunId"
    | "activeAttemptId"
  >;

  readonly attempts: ReadonlyArray<Attempt>;
}): ReadonlyArray<Work> {
  if (input.run.providerThreadId === null || input.run.restartContinuationOfRunId !== undefined)
    return [];
  const providerThreadId = input.run.providerThreadId;
  const sameThread = input.runs.filter((run) => run.providerThreadId === providerThreadId);
  const sources = sameThread.filter(
    (source) =>
      (source.restartCancelledBackgroundWork?.length ?? 0) > 0 && runRanAfter(input.run, source),
  );
  // Threads whose server never restarted carry no notes; skip every other lookup for them.
  if (sources.length === 0) return [];
  const compactionMessageIds = input.compactionMessageIds();
  const isCompaction = (run: typeof input.run) => compactionMessageIds.has(run.userMessageId);
  if (isCompaction(input.run)) return [];
  const deliveredAttemptIds = new Set(
    input.providerTurns
      .filter((turn) => turn.providerThreadId === providerThreadId && turn.status === "completed")
      .map((turn) => turn.runAttemptId),
  );
  // Earlier attempts may already have delivered the note; a steer's replacement attempt must not repeat it.
  const alreadyDelivered = input.attempts.some(
    (attempt) =>
      attempt.runId === input.run.id &&
      attempt.id !== input.run.activeAttemptId &&
      deliveredAttemptIds.has(attempt.id),
  );
  if (alreadyDelivered) return [];
  const deliveredRunIds = new Set<string>();
  for (const attempt of input.attempts)
    if (deliveredAttemptIds.has(attempt.id)) deliveredRunIds.add(attempt.runId);
  let lookup: ContinuationLookup | undefined;
  // runRanAfter is a total order, so a source precedes some prompted run iff it precedes the latest one.
  let latestPrompted: OrchestrationV2Run | undefined;
  for (const candidate of sameThread) {
    if (
      candidate.id !== input.run.id &&
      candidate.activeAttemptId !== null &&
      candidate.status !== "rolled_back" &&
      (deliveredAttemptIds.has(candidate.activeAttemptId) || deliveredRunIds.has(candidate.id)) &&
      !isCompaction(candidate) &&
      (candidate.restartContinuationOfRunId === undefined ||
        isNoteContinuation(
          candidate,
          (lookup ??= continuationLookup(input.runs, input.providerTurns, input.attempts)),
        )) &&
      (latestPrompted === undefined || runRanAfter(candidate, latestPrompted))
    )
      latestPrompted = candidate;
  }
  return sources
    .filter((source) => latestPrompted === undefined || !runRanAfter(latestPrompted, source))
    .reduce<ReadonlyArray<Work>>(
      (work, source) =>
        mergeRestartCancelledBackgroundWork(work, source.restartCancelledBackgroundWork ?? []),
      [],
    );
}

export function mergeRestartCancelledBackgroundWork(
  ...groups: ReadonlyArray<ReadonlyArray<Work>>
): ReadonlyArray<Work> {
  const identity = ({ kind, id, label }: Work) => {
    if (id === undefined) return `label:${kind}:${label}`;
    if (kind !== "subagent") return `work:${id}`;
    // Older Codex records stored the turn item for "<call id>:<child thread id>".
    const subagentId = id.replace(
      /^turn-item:provider:codex:native-item:[^:]+%3A([\w-]+)$/,
      "resume:codex:$1",
    );
    return `subagent:${subagentId}`;
  };
  const seen = new Set<string>();
  const merged: Work[] = [];
  for (const group of groups) {
    for (const entry of group) {
      const key = identity(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(entry);
    }
  }
  return merged;
}
