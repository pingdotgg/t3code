import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  AUTOMATIC_RETRY_LOOP_WINDOW_MS,
  continuationSourceRunId,
  isSwarmLeadMessage,
  MANUAL_RETRY_PROMPT,
  rootContinuationRun,
} from "@t3tools/shared/orchestrationV2ManualContinuation";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  idleCompactionOf,
  isCompactionCommandMessage,
  isOrchestrationV2WorkActive,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
  ProjectionRecords,
  ProjectionRuntimeRecoveryState,
} from "./ProjectionStore.ts";

import * as ServerSettings from "../serverSettings.ts";
import { isNativeMaintenanceCommand } from "./CommandPolicy.ts";
import { isPromptCacheWarm } from "./IdleCompaction.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import {
  type BackgroundWorkLossCause,
  awaitingProviderThreadId,
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  continuationFailedBeforePrompt,
  delegatedCompletionOriginRun,
  isAwaitedWork,
  isAutomaticFailureRetrySource,
  isRestartContinuationSource,
  cancelledBeforeStart,
  isSettledContinuationSource,
  neverStarted,
  restartCancelledBackgroundWorkNote,
  restartContinuationBlockReason,
  restartContinuationNote,
} from "./RestartBackgroundNote.ts";

const CONTINUE_PROMPT =
  "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.";

const MAX_CONTINUATION_CHAIN = 3;

export function restartContinuationBlocked(
  ...args: Parameters<typeof restartContinuationBlockReason>
) {
  return restartContinuationBlockReason(...args) !== undefined;
}

/** A Stop from the user, or from the parent that delegated the task, that a restart cut short. */
export const restartStopRequested = Effect.fn("RestartContinuation.restartStopRequested")(
  function* <E>(
    getThreadRecords: <K extends ProjectionRecordField>(
      threadId: ThreadId,
      fields: ReadonlyArray<K>,
      filter: ProjectionRecordFilter,
    ) => Effect.Effect<ProjectionRecords<K>, E>,
    thread: Pick<ProjectionRuntimeRecoveryState["thread"], "id" | "lineage" | "forkedFrom">,
    source: Pick<OrchestrationV2Run, "id" | "delegatedTaskId">,
  ) {
    const { turnItems } = yield* getThreadRecords(thread.id, ["turnItems"], {
      turnItemRunIds: [source.id],
      turnItemTypes: ["run_interrupt_request"],
      turnItemStatuses: ["completed"],
    });
    if (turnItems.some((item) => item.runId === source.id && item.type === "run_interrupt_request"))
      return true;
    const { lineage, forkedFrom } = thread;
    const taskId =
      source.delegatedTaskId ?? (forkedFrom?.type === "node" ? forkedFrom.nodeId : undefined);
    if (
      lineage.relationshipToParent !== "subagent" ||
      lineage.parentThreadId === null ||
      taskId === undefined
    )
      return false;
    const task = (yield* getThreadRecords(lineage.parentThreadId, ["subagents"], {
      subagentIds: [taskId],
    })).subagents.find((candidate) => candidate.id === taskId);
    // A settled task no longer owns later work in its thread.
    if (
      task === undefined ||
      task.runId === null ||
      task.result !== null ||
      !isOrchestrationV2WorkActive(task.status)
    )
      return false;
    return (
      (yield* getThreadRecords(lineage.parentThreadId, ["turnItems"], {
        turnItemTypes: ["run_interrupt_request"],
        turnItemStatuses: ["completed"],
        turnItemRunIds: [task.runId],
      })).turnItems.length > 0
    );
  },
);

/** App-owned delegations continue in their own threads and report back. */
function hasOpenAwaitedWork(
  projection: Pick<ProjectionRuntimeRecoveryState, "runs" | "turnItems">,
  providerThread: ProjectionRuntimeRecoveryState["providerThreads"][number],
): boolean {
  const openItem = projection.turnItems.some((item) => {
    if (item.status !== "pending" && item.status !== "running" && item.status !== "waiting")
      return false;
    if (
      item.type === "subagent" &&
      item.origin === "app_owned" &&
      (item.childThreadId !== null || item.remoteChild !== undefined)
    )
      return false;
    const work = cancelledTurnItemWork(item);
    return (
      work !== undefined &&
      isAwaitedWork(work) &&
      awaitingProviderThreadId(item, projection.runs) === providerThread.id
    );
  });
  return (
    openItem ||
    (providerThread.ownerNodeId === null &&
      (providerThread.pendingBackgroundTasks ?? []).some((task) =>
        isAwaitedWork(cancelledRosterTaskWork(task)),
      ))
  );
}

/** Settled runs require a live session so stale crash records cannot wake them. */
export function restartContinuationRun(
  projection: Pick<
    ProjectionRuntimeRecoveryState,
    | "thread"
    | "runs"
    | "providerThreads"
    | "providerSessions"
    | "providerTurns"
    | "runtimeRequests"
    | "turnItems"
  >,
  now: DateTime.Utc,
): OrchestrationV2Run | undefined {
  const run = projection.runs.reduce<OrchestrationV2Run | undefined>(
    (latest, candidate) =>
      candidate.status !== "queued" &&
      !neverStarted(candidate) &&
      (!latest || runRanAfter(candidate, latest))
        ? candidate
        : latest,
    undefined,
  );
  if (!run) return;
  const preparedContinuation =
    run.status === "starting" && run.restartContinuationOfRunId !== undefined;
  const settled = run.status === "completed" || run.status === "waiting";
  if (run.status !== "running" && !preparedContinuation && !settled) return;
  if (restartContinuationBlocked(projection, run, now, settled)) return;
  const liveTurnRequired = !preparedContinuation && !settled;
  if (projection.thread.providerInstanceId !== run.providerInstanceId) return;
  const providerThread = projection.providerThreads.find(
    (thread) => thread.id === run.providerThreadId,
  );
  if (
    !providerThread ||
    providerThread.appThreadId !== projection.thread.id ||
    providerThread.ownerNodeId !== null ||
    providerThread.providerInstanceId !== run.providerInstanceId ||
    providerThread.nativeThreadRef?.nativeId == null ||
    providerThread.nativeThreadRef.strength !== "strong" ||
    providerThread.nativeThreadRef.driver !== providerThread.driver ||
    (liveTurnRequired && providerThread.status !== "active") ||
    providerThread.status === "closed" ||
    providerThread.status === "archived"
  )
    return;
  const session = projection.providerSessions.find(
    (candidate) => candidate.id === providerThread.providerSessionId,
  );
  // Adapters remain ready during turns; only stopped or failed sessions rule out liveness.
  if (
    session === undefined ||
    session.providerInstanceId !== run.providerInstanceId ||
    session.driver !== providerThread.driver ||
    (!preparedContinuation && (session.status === "stopped" || session.status === "error"))
  )
    return;
  if (settled) return hasOpenAwaitedWork(projection, providerThread) ? run : undefined;
  if (
    liveTurnRequired &&
    !projection.providerTurns.some(
      (turn) =>
        turn.providerThreadId === providerThread.id &&
        turn.runAttemptId === run.activeAttemptId &&
        turn.status === "running",
    )
  )
    return;
  return run;
}

export const continueRestartedRun = Effect.fn("RestartContinuation.continueRestartedRun")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly sourceRunId: RunId;
    readonly processLossCount?: number;
    readonly unheldQueuedRunIds?: ReadonlyArray<RunId>;
    readonly cause?: BackgroundWorkLossCause;
  }) {
    const ids = { threadId: input.threadId, sourceRunId: input.sourceRunId };
    const skip = (reason: string) =>
      Effect.logInfo("orchestration-v2.restart-continuation.skipped", { ...ids, reason });
    const settings = yield* ServerSettings.ServerSettingsService;
    const enabled = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!enabled) return yield* skip("settings-unavailable");
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const messageId = MessageId.make(`message:restart-continuation:${input.sourceRunId}`);
    const projection = yield* threads.getThreadRecords(
      input.threadId,
      ["messages", "runs", "providerTurns", "attempts", "runtimeRequests", "turnItems"],
      { messageIds: [messageId], turnItemTypes: ["secret_request", "error"] },
    );
    if (projection.messages.some((message) => message.id === messageId))
      return yield* skip("already-dispatched");
    const source = projection.runs.find((run) => run.id === input.sourceRunId);
    if (!source) return yield* skip("source-not-found");
    const rootRun = rootContinuationRun(source, projection.runs);
    const lookupMessageIds =
      rootRun.userMessageId === source.userMessageId
        ? [source.userMessageId]
        : [source.userMessageId, rootRun.userMessageId];
    const loadedMessages = (yield* threads.getThreadRecords(input.threadId, ["messages"], {
      messageIds: lookupMessageIds,
    })).messages;
    const sourceMessage = loadedMessages.find((message) => message.id === source.userMessageId);
    const rootMessage = loadedMessages.find((message) => message.id === rootRun.userMessageId);
    const delegatedOriginRun = delegatedCompletionOriginRun(rootMessage, projection.runs);
    const delegatedOriginMessage =
      delegatedOriginRun === undefined
        ? undefined
        : (yield* threads.getThreadRecords(input.threadId, ["messages"], {
            messageIds: [delegatedOriginRun.userMessageId],
          })).messages.find((message) => message.id === delegatedOriginRun.userMessageId);
    const autoFailureRetry = isAutomaticFailureRetrySource(
      source,
      projection,
      rootMessage,
      delegatedOriginMessage,
    );
    const isSwarmLead =
      isSwarmLeadMessage(rootMessage) || isSwarmLeadMessage(delegatedOriginMessage);
    if (
      !autoFailureRetry &&
      !resolveProjectSettings(enabled, projection.thread.projectId).settings
        .continueThreadsAfterServerUpdate
    )
      return yield* skip("disabled");
    if (
      !autoFailureRetry &&
      !isRestartContinuationSource(source, projection.providerTurns) &&
      !continuationFailedBeforePrompt(source, projection.providerTurns)
    )
      return yield* skip("source-ineligible");
    const settled = isSettledContinuationSource(source, projection.providerTurns, autoFailureRetry);
    const reason = restartContinuationBlockReason(projection, source, yield* DateTime.now, settled);
    if (reason) return yield* skip(reason);
    if (
      projection.runs.some(
        (run) =>
          run.id !== source.id &&
          run.status !== "queued" &&
          !cancelledBeforeStart(run) &&
          runRanAfter(run, source),
      )
    )
      return yield* skip("newer-run");
    if (projection.thread.providerInstanceId !== source.providerInstanceId)
      return yield* skip("provider-changed");
    // A turn that keeps crashing or failing must not retry forever, even across mixed manual/usage hops.
    let chainLength = 0;
    const loopWindowStart =
      DateTime.toEpochMillis(source.completedAt ?? source.requestedAt) -
      AUTOMATIC_RETRY_LOOP_WINDOW_MS;
    const visited = new Set<RunId>([source.id]);
    for (
      let run: OrchestrationV2Run | undefined = source;
      run !== undefined && chainLength < MAX_CONTINUATION_CHAIN;
    ) {
      if (DateTime.toEpochMillis(run.requestedAt) < loopWindowStart) break;
      if (run.restartContinuationOfRunId !== undefined) chainLength += 1;
      const prevId = continuationSourceRunId(run);
      if (prevId === undefined || visited.has(prevId)) break;
      visited.add(prevId);
      run = projection.runs.find((candidate) => candidate.id === prevId);
    }
    if (
      input.processLossCount === undefined
        ? chainLength >= MAX_CONTINUATION_CHAIN
        : input.processLossCount > MAX_CONTINUATION_CHAIN
    ) {
      return yield* Effect.logWarning("orchestration-v2.restart-continuation.skipped", {
        ...ids,
        reason: "restart-limit",
      });
    }
    if (yield* restartStopRequested(threads.getThreadRecords, projection.thread, source))
      return yield* skip("stop-requested");
    const compact =
      sourceMessage && isCompactionCommandMessage(sourceMessage) ? sourceMessage : undefined;
    if (
      sourceMessage !== undefined &&
      isNativeMaintenanceCommand(sourceMessage) &&
      (!compact || settled)
    )
      return yield* skip("maintenance-command");
    // With nothing waiting, this /compact only pays off while the cache it was sent to beat is warm.
    if (
      compact &&
      idleCompactionOf(compact) === "beforeCacheExpires" &&
      !projection.runs.some(
        (run) => run.status === "queued" && input.unheldQueuedRunIds?.includes(run.id),
      ) &&
      !isPromptCacheWarm(
        projection.providerTurns,
        source.providerThreadId,
        DateTime.toEpochMillis(yield* DateTime.now),
      )
    )
      return yield* skip("prompt-cache-expired");
    const note = restartContinuationNote(
      source,
      projection.runs,
      projection.providerTurns,
      projection.attempts,
    );
    const noteText =
      note.work.length === 0
        ? undefined
        : restartCancelledBackgroundWorkNote(note.work, input.cause);
    const promptText = autoFailureRetry ? MANUAL_RETRY_PROMPT : CONTINUE_PROMPT;
    const text =
      noteText === undefined
        ? promptText
        : note.settled && !autoFailureRetry
          ? noteText
          : `${noteText}\n\n${promptText}`;
    const compactKind = compact && idleCompactionOf(compact);
    yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:restart-continuation:${input.sourceRunId}`),
        threadId: input.threadId,
        messageId,
        text: compact?.text ?? text,
        idleCompaction:
          compactKind === "beforeCacheExpires" || compactKind === "onReturn"
            ? compactKind
            : undefined,
        notification: compact
          ? undefined
          : {
              source: { kind: "system" },
              outcome: "updated",
              summary:
                input.cause === "lead_retry" ||
                (autoFailureRetry && input.cause !== "provider_exit")
                  ? isSwarmLead
                    ? "Retrying swarm lead after a retryable error"
                    : "Retrying after a retryable error"
                  : input.cause === "provider_exit"
                    ? "The agent runtime exited and stopped background work"
                    : note.settled
                      ? "T3 Code restarted and stopped background work"
                      : "T3 Code restarted and resumed this turn",
              detail: text,
            },
        attachments: [],
        modelSelection: source.modelSelection,
        dispatchMode: { type: "start_immediately" },
        createdBy: compact?.createdBy ?? "agent",
        // A client send would release all holds. An agent's source distinguishes manual and idle compactions.
        creationSource: compact?.createdBy === "agent" ? compact.creationSource : "server",
        restartContinuationOfRunId: input.sourceRunId,
      })
      .pipe(
        Effect.flatMap(({ storedEvents, replayed }) => {
          if (replayed) return skip("command-replayed");
          // A stale command can be accepted with only a metadata update.
          const created = storedEvents.find(
            ({ event }) =>
              event.type === "run.created" &&
              event.payload.restartContinuationOfRunId === source.id,
          );
          if (!created) return skip("no-run-created");
          return Effect.logInfo("orchestration-v2.restart-continuation.dispatched", {
            ...ids,
            runId: created.event.runId,
          });
        }),
        // Disabled instances, and threads above a policy ceiling, cannot resume; still run success
        // cleanup so delegated children recover without futile retries.
        Effect.catchTags({
          ThreadManagementProviderInstanceDisabledError: () => skip("instance-disabled"),
          OrchestratorRuntimeModeAboveCeilingError: () => skip("above-ceiling"),
        }),
      );
  },
  // Declined child continuations still owe parent results; existing continuation runs settle them instead.
  (effect, input) =>
    effect.pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          yield* threads.recoverDelegatedTask(input.threadId, { sourceRunId: input.sourceRunId });
        }),
      ),
    ),
);
