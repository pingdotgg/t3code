import { graphemePrefix } from "@t3tools/shared/graphemes";
import { serializeCodeBlockToMarkdown } from "@t3tools/shared/markdownClipboard";
import {
  RuntimeRequestId,
  type MessageId,
  type NodeId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import {
  isDeliveredProviderTurn,
  latestProviderTurnForAttempt,
  ORCHESTRATION_V2_BACKGROUND_WORK_RUNNING_CODE,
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
import { latestRootProviderFailure, runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";

import { originalTaskId } from "./captain.ts";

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

/** The roster's entry for work that also has a turn item, listed under the item's native id or its own. */
export function rosterTaskOfItem(
  item: Pick<OrchestrationV2TurnItem, "nativeItemRef">,
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
): OrchestrationV2PendingBackgroundTask | undefined {
  const nativeId = item.nativeItemRef?.nativeId;
  if (nativeId == null) return undefined;
  return tasks.find((task) => task.taskId === nativeId || task.nativeItemId === nativeId);
}

/** One entry for work that has both: the item describes it, and only the roster may know it is awaited. */
export function withRosterTask(
  work: Work,
  task: OrchestrationV2PendingBackgroundTask | undefined,
): Work {
  return {
    ...(task?.runId === undefined ? {} : { runId: task.runId }),
    ...work,
    ...(task?.awaited === true ? { awaited: true as const } : {}),
  };
}

const RESTART_APPROVAL_PREFIX = "restart-approval:";
const MAX_APPROVAL_PROMPT_LENGTH = 1_000;

/** The question that stands in for an approval whose provider callback a restart lost. */
export function restartApprovalQuestion(
  request: Pick<OrchestrationV2RuntimeRequest, "id" | "kind">,
  card: Extract<OrchestrationV2TurnItem, { readonly type: "approval_request" }>,
) {
  const prompt = card.prompt?.trim() || request.kind;
  const shown =
    prompt.length <= MAX_APPROVAL_PROMPT_LENGTH
      ? prompt
      : `${graphemePrefix(prompt, MAX_APPROVAL_PROMPT_LENGTH - 1)}…`;
  return {
    requestId: RuntimeRequestId.make(`${RESTART_APPROVAL_PREFIX}${request.id}`),
    // The reply quotes this, so it also tells the agent what happened. Answering grants nothing.
    question: {
      id: "ask-again",
      header: "Approval",
      question: `T3 Code restarted before this approval was answered, so it was neither approved nor declined:\n\n${serializeCodeBlockToMarkdown(shown, null)}Part of it may already have run. Should the agent ask for approval again?`,
      options: [
        {
          label: "Yes, check what already ran, then request approval again",
          description: "The agent continues and asks you before it runs this.",
        },
        {
          label: "No, continue without it",
          description: "The agent continues and leaves this out.",
        },
      ],
    },
  };
}

/** Only the user decides on a lost approval, so it never wakes a parent agent. */
export function isRestartApprovalRequest(id: RuntimeRequestId): boolean {
  return id.startsWith(RESTART_APPROVAL_PREFIX);
}

const MAX_NOTE_ENTRIES = 10;

/** Why background work stopped: a T3 server restart, or the provider process exiting under a live server. */
export type BackgroundWorkLossCause = "server_restart" | "provider_exit";

// After a restart T3 cannot know: work in a process it does not own, such as an external server, goes on.
const LOSS_NOTES: Record<BackgroundWorkLossCause, string> = {
  server_restart:
    "Note: the T3 server restarted and lost track of this background work. It may have stopped or may still be running, and it may not report back on its own. Check whether it is still running before you start any of it again, then resume or restart only what stopped and you still need, and wait for its result:",
  provider_exit:
    "Note: the agent runtime process exited, and this background work was cancelled before it finished. It will not report back on its own, so resume or restart what you still need and wait for its result:",
};

/** Bounds entries and labels to protect the context budget. */
export function restartCancelledBackgroundWorkNote(
  work: ReadonlyArray<Work>,
  cause: BackgroundWorkLossCause = "server_restart",
): string {
  const omitted = work.length - MAX_NOTE_ENTRIES;
  return [
    LOSS_NOTES[cause],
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

function awaitedWorkOwners(
  source: Pick<OrchestrationV2Run, "id" | "restartCancelledBackgroundWork">,
): ReadonlyArray<RunId> {
  return (source.restartCancelledBackgroundWork ?? [])
    .filter(isAwaitedWork)
    .map((work) => work.runId ?? source.id);
}

/** The runs whose awaited work a continuation of `source` redoes, or none when `source` has its own. */
export function otherLostWorkOwners(
  source: Pick<OrchestrationV2Run, "id" | "restartCancelledBackgroundWork">,
): ReadonlyArray<RunId> {
  const owners = awaitedWorkOwners(source);
  return owners.includes(source.id) ? [] : owners;
}

/**
 * The runs whose work the continuation of `source` carries on. Lost work is recorded on the
 * thread's latest run, so a completed source can be linked only to restart an earlier run's work.
 */
export function restartContinuedRunIds(
  source: Pick<OrchestrationV2Run, "id" | "status" | "restartCancelledBackgroundWork">,
): ReadonlyArray<RunId> {
  const owners = awaitedWorkOwners(source);
  return source.status === "completed" && owners.length > 0 ? owners : [source.id, ...owners];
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

/**
 * A follow-up another agent's message started on a finished child. The parent tracks it and can
 * read it, but its result wakes the parent only after the parent opts into wakes. It has no wake
 * policy: restart recovery turns "settled_only", a blocking wait, into a wake.
 */
export function isQuietFollowup(
  task: Pick<OrchestrationV2Subagent, "id" | "completionWake">,
  child: Pick<OrchestrationV2AppThread, "forkedFrom" | "takenOver">,
): boolean {
  return (
    task.completionWake === undefined &&
    (child.takenOver != null || child.forkedFrom?.type === "node") &&
    task.id !== originalTaskId(child)
  );
}

/** The parent or the user also wrote into a follow-up's runs, so the parent is owed its result. */
export function parentJoinedFollowup(
  messages: ReadonlyArray<
    Pick<
      OrchestrationV2ConversationMessage,
      "role" | "createdBy" | "senderThreadId" | "notification" | "delegatedCompletion"
    >
  >,
  parentThreadId: OrchestrationV2AppThread["id"],
): boolean {
  return messages.some(
    (message) =>
      message.role === "user" &&
      message.notification === undefined &&
      message.delegatedCompletion === undefined &&
      (message.createdBy === "user" || message.senderThreadId === parentThreadId),
  );
}

/** A follow-up task's runs: those tagged with it, and the untagged wakes for subagents they started. */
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
 * A follow-up task's latest run, passing over queued work it no longer waits on, held or blocked
 * by a usage limit, as the original task does. A held answer to its question is still its next
 * work; a cancelled task passes no messages, as it waits for none.
 */
export function delegatedTaskResultRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
  messages: ReadonlyArray<Pick<OrchestrationV2ConversationMessage, "id" | "runId">>,
  limitedRunIds: ReadonlySet<RunId>,
): OrchestrationV2Run | undefined {
  const answerRunIds = new Set(
    messages.flatMap((message) => (message.id.startsWith("async-answer:") ? [message.runId] : [])),
  );
  const taskRuns = runs.toSorted((a, b) => b.ordinal - a.ordinal);
  const awaited = taskRuns.filter(
    (run) =>
      !cancelledBeforeStart(run) &&
      !(
        run.status === "queued" &&
        (run.queueHeld === true || limitedRunIds.has(run.id)) &&
        !answerRunIds.has(run.id)
      ),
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
  /** Absent once a background-work refusal has used up the timed retries. */
  readonly delayMs?: number;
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
  const failure = latestRootProviderFailure(deliveryRun, projection.turnItems);
  const failureClass = failure?.class;
  if (
    failureClass === "usage_limit" ||
    failureClass === "permission_error" ||
    failureClass === "validation_error"
  ) {
    return;
  }
  const blockedByBackgroundWork = failure?.code === ORCHESTRATION_V2_BACKGROUND_WORK_RUNNING_CODE;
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
  let delayMs: number | undefined;
  for (const taskId of deliveryTaskIds) {
    const failedStarts = failedStartsByTaskId.get(taskId) ?? 0;
    const taskDelay = DELEGATED_DELIVERY_START_RETRY_DELAYS_MS[failedStarts - 1];
    if (taskDelay === undefined && !blockedByBackgroundWork) continue;
    retryTaskIds.add(taskId);
    if (taskDelay !== undefined) delayMs = Math.max(delayMs ?? 0, taskDelay);
  }
  if (retryTaskIds.size === 0) return;
  return { retryTaskIds, ...(delayMs === undefined ? {} : { delayMs }) };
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

/** The run that answers for `run`: stopping a continuation that only redid other runs' work does not stop it. */
export function answeringRestartContinuation(
  runs: ReadonlyArray<OrchestrationV2Run>,
  run: OrchestrationV2Run,
): OrchestrationV2Run {
  const latest = latestRestartContinuation(runs, run);
  if (latest.status !== "interrupted" && latest.status !== "cancelled") return latest;
  let current = run;
  while (current.id !== latest.id) {
    if (current.status === "completed" && otherLostWorkOwners(current).length > 0) return current;
    const next = runs.find((candidate) => candidate.restartContinuationOfRunId === current.id);
    if (next === undefined) break;
    current = next;
  }
  return latest;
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

/**
 * Running does not prove prompt acceptance; carry continuation notes until a completed turn, or
 * `restartNoteRead` on a cut one, proves delivery.
 */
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
    current.restartNoteRead !== true &&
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

/**
 * A note the agent read in a request the provider then dropped is lost with it. `restored` is the
 * work to record on those runs, so later restarts still owe it; `missing` is what the message of
 * `run`, written before the drop was known, leaves out.
 */
export function restoreDroppedRestartNotes(input: {
  readonly run: Pick<OrchestrationV2Run, "restartContinuationOfRunId">;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly droppedRunIds: ReadonlySet<RunId>;
  readonly providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>;
  readonly attempts: ReadonlyArray<Attempt>;
}): {
  readonly restored: ReadonlyArray<{
    readonly run: OrchestrationV2Run;
    readonly work: ReadonlyArray<Work>;
  }>;
  readonly missing: ReadonlyArray<Work>;
} {
  const isLost = (run: OrchestrationV2Run) =>
    run.restartNoteRead === true && input.droppedRunIds.has(run.id);
  if (!input.runs.some(isLost)) return { restored: [], missing: [] };
  const unreadRuns = input.runs.map((run) =>
    isLost(run) ? { ...run, restartNoteRead: undefined } : run,
  );
  const owedBy = (id: RunId | undefined, runs: ReadonlyArray<OrchestrationV2Run>) => {
    const source = runs.find((run) => run.id === id);
    return source === undefined
      ? []
      : restartContinuationNote(source, runs, input.providerTurns, input.attempts).work;
  };
  const sourceId = input.run.restartContinuationOfRunId;
  const told = owedBy(sourceId, input.runs);
  return {
    restored: input.runs.filter(isLost).flatMap((run) => {
      const work = owedBy(run.id, unreadRuns);
      return work.length === (run.restartCancelledBackgroundWork?.length ?? 0)
        ? []
        : [{ run, work }];
    }),
    missing: mergeRestartCancelledBackgroundWork(told, owedBy(sourceId, unreadRuns)).slice(
      told.length,
    ),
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
      (candidate.restartNoteRead === true ||
        deliveredAttemptIds.has(candidate.activeAttemptId) ||
        deliveredRunIds.has(candidate.id)) &&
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
