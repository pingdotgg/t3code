import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  isProviderNativeSubagentThread,
  type NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type ProviderThreadId,
  type RunAttemptId,
  type RunId,
  type OrchestrationV2RestartCancelledBackgroundWork,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  isOrchestrationV2WorkActive,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  restartContinuationBlocked,
  restartContinuationRun,
  restartStopRequested,
} from "./RestartContinuation.ts";
import { isBufferedProviderNotification, isUnreadSteer } from "./NotificationMailbox.ts";
import { queuedRunsInDeliveryOrder } from "./QueuedRunOrder.ts";
import {
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
} from "@t3tools/provider-core/server/subagentProjection";
import {
  awaitingProviderThreadId,
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  mergeRestartCancelledBackgroundWork,
  latestStartedRun,
  neverStarted,
} from "./RestartBackgroundNote.ts";

export class ProviderRuntimeRecoveryError extends Schema.TaggedError<ProviderRuntimeRecoveryError>()(
  "ProviderRuntimeRecoveryError",
  {
    operation: Schema.Literals(["read-projections", "reconcile", "drain-outbox"]),
    threadId: Schema.optional(ThreadId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Provider runtime recovery failed during ${this.operation}.`;
  }
}

const isProviderRuntimeRecoveryError = Schema.is(ProviderRuntimeRecoveryError);

const MAX_RESENDS = 3;
// Planned Desktop/service update restarts finish within a minute; older shutdown resends come from a normal quit.
const MAX_USER_RESEND_AGE_MS = 5 * 60 * 1_000;

export interface ProviderRuntimeRecoverySummary {
  readonly terminalizedRuns: number;
  readonly stoppedSessions: number;
  readonly closedRequests: number;
  readonly retiredEffects: number;
  readonly requeuedEffects: number;
}

export interface ProviderRuntimeReconciliationSummary {
  readonly terminalizedRuns: number;
  readonly stoppedSessions: number;
  readonly closedRequests: number;
  readonly retiredEffects: number;
  readonly requeuedEffects: number;
}

export class ProviderRuntimeRecoveryService extends Context.Service<
  ProviderRuntimeRecoveryService,
  {
    readonly reconcile: (
      trigger: "startup" | "shutdown",
    ) => Effect.Effect<ProviderRuntimeReconciliationSummary, ProviderRuntimeRecoveryError>;
    readonly prepareForShutdown: Effect.Effect<void, ProviderRuntimeRecoveryError>;
    readonly recover: Effect.Effect<ProviderRuntimeRecoverySummary, ProviderRuntimeRecoveryError>;
  }
>()("t3/orchestration-v2/ProviderRuntimeRecoveryService") {}

function nonterminalRuns(projection: ProjectionStore.ProjectionRuntimeRecoveryState) {
  return projection.runs.filter((run) => {
    const status: string = run.status;
    return (
      status === "preparing" ||
      run.status === "starting" ||
      run.status === "running" ||
      run.status === "waiting"
    );
  });
}

function isBackgroundCapableTurnItemType(type: string): boolean {
  return type === "command_execution" || type === "dynamic_tool" || type === "subagent";
}

function isNonterminalTurnItemStatus(status: string): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

/**
 * A delegate_task child. Its own thread is reconciled and continued on its own
 * (here, or in the linked environment it runs in) and reports back through
 * the app, so it is not provider background work.
 */
function isAppOwnedDelegation(task: {
  readonly origin: OrchestrationV2Subagent["origin"];
  readonly childThreadId: ThreadId | null;
  readonly remoteChild?: OrchestrationV2Subagent["remoteChild"];
}): boolean {
  return (
    task.origin === "app_owned" && (task.childThreadId !== null || task.remoteChild !== undefined)
  );
}

function isAppOwnedDelegationItem(
  item: OrchestrationV2ThreadProjection["turnItems"][number],
): boolean {
  return item.type === "subagent" && isAppOwnedDelegation(item);
}

function providerThreadHasPendingBackgroundTasks(
  providerThread: OrchestrationV2ThreadProjection["providerThreads"][number],
): boolean {
  return (providerThread.pendingBackgroundTasks?.length ?? 0) > 0;
}

function resolveStaleBackgroundItemProviderInstanceId(
  item: OrchestrationV2ThreadProjection["turnItems"][number],
  projection: ProjectionStore.ProjectionRuntimeRecoveryState,
): OrchestrationV2ThreadProjection["thread"]["providerInstanceId"] {
  if (item.runId !== null) {
    const run = projection.runs.find((candidate) => candidate.id === item.runId);
    if (run !== undefined) {
      return run.providerInstanceId;
    }
  }
  if (item.type === "subagent") {
    return item.providerInstanceId;
  }
  if (item.providerThreadId !== null && item.providerThreadId !== undefined) {
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === item.providerThreadId,
    );
    if (providerThread !== undefined) {
      return providerThread.providerInstanceId;
    }
  }
  return projection.providerThreads[0]?.providerInstanceId ?? projection.thread.providerInstanceId;
}

const cancelledItem = (
  item: OrchestrationV2ThreadProjection["turnItems"][number],
  now: DateTime.Utc,
): OrchestrationV2ThreadProjection["turnItems"][number] =>
  item.type === "secret_request" && item.secretStatus === "pending"
    ? { ...item, status: "cancelled", secretStatus: "cancelled", completedAt: now, updatedAt: now }
    : {
        ...item,
        ...("streaming" in item ? { streaming: false } : {}),
        status: "cancelled",
        completedAt: now,
        updatedAt: now,
      };

export const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const launches = yield* Effect.serviceOption(DelegateLaunches.DelegateLaunches);
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  type RecoverySession = ProjectionStore.ProjectionRuntimeRecoveryState["providerSessions"][number];
  /** Shared sessions stop on their first recovered thread; later threads still decide wakes from pre-recovery liveness. */
  const sessionsLiveAtStart = (
    projection: ProjectionStore.ProjectionRuntimeRecoveryState,
    stoppedThisPass: ReadonlyMap<string, RecoverySession>,
  ) => {
    const sessions = new Map(projection.providerSessions.map((session) => [session.id, session]));
    for (const providerThread of projection.providerThreads) {
      const stopped =
        providerThread.providerSessionId === null
          ? undefined
          : stoppedThisPass.get(providerThread.providerSessionId);
      if (stopped !== undefined) sessions.set(stopped.id, stopped);
    }
    return [...sessions.values()];
  };

  /**
   * A run is marked running before its provider accepts the prompt, so only a provider turn of
   * one of its attempts proves the prompt arrived. Recovery treats the others as never started.
   */
  const rewindUnacceptedRuns = Effect.fn("ProviderRuntimeRecoveryService.rewindUnacceptedRuns")(
    function* (projection: ProjectionStore.ProjectionRuntimeRecoveryState) {
      const runIdByAttempt = new Map(
        projection.runs.flatMap((run) =>
          (run.status === "running" || (run.status === "starting" && run.startedAt !== null)) &&
          run.activeAttemptId !== null
            ? [[run.activeAttemptId, run.id] as const]
            : [],
        ),
      );
      if (runIdByAttempt.size === 0) return projection;
      const unaccepted = new Set(runIdByAttempt.values());
      const accept = (turns: ReadonlyArray<{ readonly runAttemptId: RunAttemptId | null }>) => {
        for (const turn of turns) {
          const runId =
            turn.runAttemptId === null ? undefined : runIdByAttempt.get(turn.runAttemptId);
          if (runId !== undefined) unaccepted.delete(runId);
        }
      };
      accept(projection.providerTurns);
      if (unaccepted.size === 0) return projection;
      for (const attempt of projection.attempts) {
        if (unaccepted.has(attempt.runId)) runIdByAttempt.set(attempt.id, attempt.runId);
      }
      // The recovery projection omits ended provider turns, such as one a steer replaced.
      accept(
        (yield* projections
          .getThreadRecords(projection.thread.id, ["providerTurns"], {
            providerTurnAttemptIds: [...runIdByAttempt].flatMap(([attemptId, runId]) =>
              unaccepted.has(runId) ? [attemptId] : [],
            ),
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeRecoveryError({
                  operation: "read-projections",
                  threadId: projection.thread.id,
                  cause,
                }),
            ),
          )).providerTurns,
      );
      return {
        ...projection,
        runs: projection.runs.map((run) =>
          unaccepted.has(run.id) ? { ...run, status: "starting" as const, startedAt: null } : run,
        ),
      };
    },
  );

  const reconcileProjection = Effect.fn("ProviderRuntimeRecoveryService.reconcileProjection")(
    function* (
      stored: ProjectionStore.ProjectionRuntimeRecoveryState,
      trigger: "startup" | "shutdown",
      continueAfterRestart: boolean,
      stoppedThisPass: ReadonlyMap<string, RecoverySession> = new Map(),
    ) {
      const now = yield* DateTime.now;
      const projection = yield* rewindUnacceptedRuns(stored);
      let runs = [] as Array<OrchestrationV2ThreadProjection["runs"][number]>;
      for (const run of nonterminalRuns(projection)) {
        if (run.status === "waiting") {
          const checkpointEffects = yield* outbox
            .listByCommandId(CommandId.make(`command:effect:checkpoint.capture:${run.id}`))
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderRuntimeRecoveryError({
                    operation: "reconcile",
                    threadId: projection.thread.id,
                    cause,
                  }),
              ),
            );
          const hasReplayableCheckpoint = checkpointEffects.some(
            (effect) =>
              effect.request.type === "checkpoint.capture" &&
              effect.request.runId === run.id &&
              (effect.status === "pending" || effect.status === "running"),
          );
          if (hasReplayableCheckpoint) continue;
        }
        runs.push(run);
      }
      const pendingRequests = projection.runtimeRequests.filter(
        (request) => request.status === "pending",
      );
      const questionItems = new Map(
        (projection.turnItems ?? []).flatMap((item) =>
          item.type === "user_input_request" ? [[item.requestId, item] as const] : [],
        ),
      );
      // The lost provider callback cannot resume; persisted questions can be
      // answered by a new user message in threads that accept messages.
      const questions = pendingRequests.filter((request) => {
        const item = questionItems.get(request.id);
        return (
          request.kind === "user_input" &&
          request.responseCapability.type === "live" &&
          item?.nodeId === request.nodeId &&
          item.questions.length > 0 &&
          item.questions.every((question) => question.question.trim().length > 0) &&
          !isProviderNativeSubagentThread(projection.thread)
        );
      });
      const recoveredRequestIds = new Set(questions.map((request) => request.id));
      // An orphaned message-mode question has no card to answer or dismiss.
      const messageRequests = pendingRequests.filter(
        (request) =>
          recoveredRequestIds.has(request.id) ||
          (request.responseCapability.type === "message" &&
            (request.kind !== "user_input" ||
              questionItems.get(request.id)?.nodeId === request.nodeId)),
      );
      const messageRequestIds = new Set(messageRequests.map((request) => request.id));
      const messageRequestNodeIds = new Set(messageRequests.map((request) => request.nodeId));
      const requests = pendingRequests.filter((request) => !messageRequestIds.has(request.id));
      // Delegated task rows, items and nodes stay open: the child settles them.
      const delegatedTaskNodeIds = new Set<string>([
        ...(projection.subagents ?? []).filter(isAppOwnedDelegation).map((subagent) => subagent.id),
        ...(projection.turnItems ?? []).flatMap((item) =>
          item.type === "subagent" && isAppOwnedDelegation(item) ? [item.subagentId] : [],
        ),
      ]);
      const detail = `Cancelled because the server ${trigger === "startup" ? "restarted" : "shut down"} before the provider work completed.`;
      const commandId = CommandId.make(
        `command:runtime-reconcile:${trigger}:${projection.thread.id}:${DateTime.formatIso(now)}`,
      );
      const allocateEventId = () =>
        ids.allocate.event({ threadId: projection.thread.id, commandId }).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderRuntimeRecoveryError({
                operation: "reconcile",
                threadId: projection.thread.id,
                cause,
              }),
          ),
        );
      const events: Array<OrchestrationV2DomainEvent> = [];
      const cancelledBackgroundWork = new Map<
        ProviderThreadId,
        Array<OrchestrationV2RestartCancelledBackgroundWork>
      >();
      const cancelledBackgroundNativeIds = new Set<string>();
      const recordCancelledBackgroundWork = (
        providerThreadId: ProviderThreadId | null | undefined,
        work: OrchestrationV2RestartCancelledBackgroundWork,
      ) => {
        if (providerThreadId == null) return;
        const existing = cancelledBackgroundWork.get(providerThreadId);
        if (existing === undefined) cancelledBackgroundWork.set(providerThreadId, [work]);
        else existing.push(work);
      };
      const recordCancelledBackgroundItem = (
        item: OrchestrationV2ThreadProjection["turnItems"][number],
      ) => {
        if (!isBackgroundCapableTurnItemType(item.type)) return;
        const awaitingId = awaitingProviderThreadId(item, projection.runs);
        const ownProviderThread =
          item.providerThreadId === awaitingId
            ? undefined
            : (projection.providerThreads ?? []).find(
                (candidate) => candidate.id === item.providerThreadId,
              );
        const work = cancelledTurnItemWork(
          item,
          ownProviderThread?.nativeThreadRef?.nativeId ?? undefined,
        );
        if (work === undefined) return;
        const nativeId = item.nativeItemRef?.nativeId;
        // The roster lists this shell too, by its own id or the item's: record it once, keeping its wait.
        const rosterTask =
          item.type === "command_execution" && nativeId != null
            ? projection.providerThreads
                ?.find((candidate) => candidate.id === awaitingId)
                ?.pendingBackgroundTasks?.find(
                  (task) => task.taskId === nativeId || task.nativeItemId === nativeId,
                )
            : undefined;
        recordCancelledBackgroundWork(
          awaitingId,
          rosterTask?.awaited === true ? { ...work, awaited: true } : work,
        );
        if (nativeId != null) {
          cancelledBackgroundNativeIds.add(nativeId);
        }
        if (rosterTask !== undefined) {
          cancelledBackgroundNativeIds.add(rosterTask.taskId);
        }
      };
      const unstartedRuns = runs.filter(
        (run) =>
          run.status === "starting" &&
          neverStarted(run) &&
          !projection.providerTurns.some((turn) => turn.runAttemptId === run.activeAttemptId) &&
          !projection.runtimeRequests.some(
            (request) =>
              request.status === "pending" &&
              projection.nodes.some((node) => node.id === request.nodeId && node.runId === run.id),
          ),
      );
      const queuedRuns = projection.runs.filter((run) => run.status === "queued");
      const pendingRuns = [...unstartedRuns, ...queuedRuns];
      const queuedMessages =
        pendingRuns.length === 0
          ? []
          : [
              ...(yield* projections
                .getMessagesById(
                  projection.thread.id,
                  pendingRuns.map((run) => run.userMessageId),
                )
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderRuntimeRecoveryError({
                        operation: "read-projections",
                        threadId: projection.thread.id,
                        cause,
                      }),
                  ),
                )).values(),
            ];
      const bufferedMessageIds = new Set(
        queuedMessages.filter(isBufferedProviderNotification).map((message) => message.id),
      );
      const retryableMessageIds = new Set(
        queuedMessages
          .filter(
            (message) =>
              message.createdBy === "user" &&
              message.scheduledTaskId === undefined &&
              message.notification === undefined &&
              message.delegatedCompletion === undefined,
          )
          .map((message) => message.id),
      );
      const resendCandidates = continueAfterRestart
        ? unstartedRuns.filter((run) => {
            if (retryableMessageIds.has(run.userMessageId)) {
              // Only the first send, before even a speculative start that recovery rewound.
              return (
                run.ordinal === 1 &&
                stored.runs.length === 1 &&
                stored.runs[0]?.status === "starting" &&
                stored.runs[0].startedAt === null &&
                run.queueHeld !== true &&
                pendingRequests.length === 0
              );
            }
            // Nobody reviews a delegated, agent-sent or scheduled prompt.
            return queuedMessages.some(
              (message) =>
                message.id === run.userMessageId &&
                message.notification === undefined &&
                message.delegatedCompletion === undefined &&
                (message.scheduledTaskId !== undefined || message.creationSource === "mcp"),
            );
          })
        : [];
      const resentRuns: Array<OrchestrationV2ThreadProjection["runs"][number]> = [];
      const resends: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
      for (const run of resendCandidates) {
        if (
          restartContinuationBlocked(projection, run, now, false) ||
          (yield* restartStopRequested(projections.getThreadRecords, projection.thread, run).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeRecoveryError({
                  operation: "read-projections",
                  threadId: projection.thread.id,
                  cause,
                }),
            ),
          ))
        )
          continue;
        const resendCommandId = CommandId.make(`command:restart-resend:${run.id}`);
        const earlierResends = yield* outbox.listByCommandId(resendCommandId).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderRuntimeRecoveryError({
                operation: "reconcile",
                threadId: projection.thread.id,
                cause,
              }),
          ),
        );
        // Shutdown leaves a recent unclaimed resend after the worker stops. Without that intent,
        // startup is recovering a crash or a stale quit and a user prompt still needs explicit review.
        if (
          trigger === "startup" &&
          retryableMessageIds.has(run.userMessageId) &&
          !earlierResends.some(
            (effect) =>
              effect.status === "pending" &&
              effect.attemptCount === 0 &&
              DateTime.toEpochMillis(now) - Date.parse(effect.createdAt) <= MAX_USER_RESEND_AGE_MS,
          )
        )
          continue;
        // A prompt whose start keeps crashing the server would otherwise be sent forever.
        if (earlierResends.filter((effect) => effect.attemptCount > 0).length >= MAX_RESENDS) {
          yield* Effect.logWarning("Not resending a prompt that restarts cut too many times", {
            threadId: projection.thread.id,
            runId: run.id,
          });
          continue;
        }
        resentRuns.push(run);
        resends.push({
          id: `effect:restart-resend:${run.id}:${commandId}`,
          commandId: resendCommandId,
          threadId: projection.thread.id,
          request: { type: "provider-turn.start", runId: run.id },
        });
      }
      for (const run of resentRuns) {
        events.push({
          id: yield* allocateEventId(),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: run,
        });
      }
      const retryableRuns = unstartedRuns.filter(
        (run) => retryableMessageIds.has(run.userMessageId) && !resentRuns.includes(run),
      );
      const keptRuns = [...retryableRuns, ...resentRuns];
      for (const run of keptRuns) {
        for (const attempt of projection.attempts.filter(
          (candidate) => candidate.id === run.activeAttemptId && candidate.status === "running",
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "run-attempt.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: attempt.rootNodeId,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...attempt, status: "pending", startedAt: null },
          });
        }
        for (const node of projection.nodes.filter(
          (candidate) => candidate.id === run.rootNodeId && candidate.status === "running",
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "node.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: node.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...node, status: "pending", startedAt: null },
          });
        }
      }
      const retryableItems =
        retryableRuns.length === 0
          ? []
          : (yield* projections
              .getThreadRecords(projection.thread.id, ["turnItems"], {
                turnItemTypes: ["user_message"],
                turnItemRunIds: retryableRuns.map((run) => run.id),
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderRuntimeRecoveryError({
                      operation: "read-projections",
                      threadId: projection.thread.id,
                      cause,
                    }),
                ),
              )).turnItems;
      for (const item of retryableItems) {
        if (item.type !== "user_message" || !retryableMessageIds.has(item.messageId)) continue;
        events.push({
          id: yield* allocateEventId(),
          type: "turn-item.updated",
          threadId: projection.thread.id,
          ...(item.runId === null ? {} : { runId: item.runId }),
          occurredAt: now,
          payload: {
            ...item,
            inputIntent: "queued_turn",
            status: "pending",
            startedAt: null,
            completedAt: null,
            updatedAt: now,
          },
        });
      }
      runs = runs.filter((run) => !keptRuns.some((kept) => kept.id === run.id));
      const heldRuns = [
        ...retryableRuns,
        ...queuedRunsInDeliveryOrder({ runs: queuedRuns, messages: queuedMessages }),
      ];
      for (const [index, run] of heldRuns.entries()) {
        if (bufferedMessageIds.has(run.userMessageId)) {
          runs.push(run);
          continue;
        }
        if (run.queueHeld === true && retryableRuns.length === 0) continue;
        events.push({
          id: yield* allocateEventId(),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            ...run,
            status: "queued",
            queueHeld: true,
            ...(retryableRuns.length === 0 ? {} : { queuePosition: index + 1 }),
          },
        });
      }
      const unsentResumeRunIds = runs.flatMap((run) =>
        run.startedAt === null && run.usageLimitContinuationOfRunId !== undefined ? [run.id] : [],
      );
      const limitRecovery = projection.thread.limitRecovery;
      // The unsent resume spent the worker's request id, so a fresh one lets it send again. An
      // untagged resume from an older server stays cancelled: its copy couldn't be hidden.
      if (limitRecovery?.autoResume === true && unsentResumeRunIds.length > 0) {
        events.push({
          id: yield* allocateEventId(),
          type: "thread.metadata-updated",
          threadId: projection.thread.id,
          occurredAt: now,
          payload: {
            ...projection.thread,
            limitRecovery: { ...limitRecovery, requestId: commandId },
            updatedAt: now,
          },
        });
      }
      // The worker sends the auto-resume again, so the unsent copy leaves the transcript the way
      // cancelled queued input does.
      const unsentResumePrompts =
        unsentResumeRunIds.length === 0
          ? []
          : (yield* projections
              .getThreadRecords(projection.thread.id, ["turnItems"], {
                turnItemTypes: ["user_message"],
                turnItemRunIds: unsentResumeRunIds,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderRuntimeRecoveryError({
                      operation: "read-projections",
                      threadId: projection.thread.id,
                      cause,
                    }),
                ),
              )).turnItems;
      const unsentResumePromptIds = new Set(unsentResumePrompts.map((item) => item.id));
      for (const item of unsentResumePrompts) {
        if (item.type !== "user_message") continue;
        const active =
          item.status === "pending" || item.status === "running" || item.status === "waiting";
        events.push({
          id: yield* allocateEventId(),
          type: "turn-item.updated",
          threadId: projection.thread.id,
          ...(item.runId === null ? {} : { runId: item.runId }),
          occurredAt: now,
          payload: {
            ...item,
            ...(active ? { status: "cancelled", completedAt: now } : {}),
            inputIntent: "queued_turn",
            updatedAt: now,
          },
        });
      }
      for (const question of questions) {
        events.push({
          id: yield* allocateEventId(),
          type: "runtime-request.updated",
          threadId: projection.thread.id,
          nodeId: question.nodeId,
          occurredAt: now,
          payload: { ...question, responseCapability: { type: "message" } },
        });
      }
      for (const request of requests) {
        events.push({
          id: yield* allocateEventId(),
          type: "runtime-request.updated",
          threadId: projection.thread.id,
          nodeId: request.nodeId,
          occurredAt: now,
          payload: {
            ...request,
            status: trigger === "startup" ? "expired" : "cancelled",
            responseCapability: {
              type: "not_resumable",
              reason: `The server ${trigger === "startup" ? "restarted" : "shut down"} before this runtime request was resolved.`,
            },
            resolvedAt: now,
          },
        });
      }
      const cutRunIds = new Set(runs.map((run) => run.id));
      const readRecoveryError = (cause: unknown) =>
        new ProviderRuntimeRecoveryError({
          operation: "read-projections",
          threadId: projection.thread.id,
          cause,
        });
      const reconcileRecoveryError = (cause: unknown) =>
        new ProviderRuntimeRecoveryError({
          operation: "reconcile",
          threadId: projection.thread.id,
          cause,
        });
      const interruptCache = new Map<RunId, boolean>();
      const runHasInterruptRequest = (runId: RunId) => {
        const cached = interruptCache.get(runId);
        if (cached !== undefined) return Effect.succeed(cached);
        return projections.hasRunInterruptRequest(projection.thread.id, runId).pipe(
          Effect.mapError(readRecoveryError),
          Effect.tap((requested) => Effect.sync(() => interruptCache.set(runId, requested))),
        );
      };
      const threadOpen =
        projection.thread.archivedAt === null && projection.thread.deletedAt === null;
      const pendingNotificationItems = threadOpen
        ? projection.turnItems.filter(
            (item) =>
              item.runId !== null &&
              cutRunIds.has(item.runId) &&
              item.type === "notification" &&
              item.status === "pending",
          )
        : [];
      const reopenedNotificationItemIds = new Set<string>();
      const reopenByParentRunId = new Map<
        RunId,
        { readonly parentRun: OrchestrationV2Run; readonly taskIds: Set<NodeId> }
      >();
      if (pendingNotificationItems.length > 0) {
        const hostRunIds = Array.from(
          new Set(
            pendingNotificationItems.flatMap((item) => (item.runId === null ? [] : [item.runId])),
          ),
        );
        const { messages: hostMessages } = yield* projections
          .getThreadRecords(projection.thread.id, ["messages"], {
            messageRunIds: hostRunIds,
            messageRoles: ["user"],
          })
          .pipe(Effect.mapError(readRecoveryError));
        const pendingByItemId = new Map(pendingNotificationItems.map((item) => [item.id, item]));
        const parentRunsById = new Map<RunId, OrchestrationV2Run>(
          projection.runs.map((run) => [run.id, run]),
        );
        for (const message of hostMessages) {
          const ownership = message.delegatedCompletion;
          if (ownership === undefined || message.runId === null) continue;
          const itemId = ids.derive.userTurnItem({ messageId: message.id });
          const item = pendingByItemId.get(itemId);
          if (item === undefined) continue;
          if (yield* runHasInterruptRequest(message.runId)) continue;
          let parentRun = parentRunsById.get(ownership.parentRunId);
          if (parentRun === undefined) {
            const loaded = yield* projections
              .getThreadRecords(projection.thread.id, ["runs"], {
                runIds: [ownership.parentRunId],
              })
              .pipe(Effect.mapError(readRecoveryError));
            parentRun = loaded.runs.find((candidate) => candidate.id === ownership.parentRunId);
            if (parentRun !== undefined) parentRunsById.set(parentRun.id, parentRun);
          }
          const cohort = parentRun?.delegatedCompletion;
          if (
            parentRun === undefined ||
            cohort === undefined ||
            cohort.disposition !== "open" ||
            cohort.delivery?.messageId === message.id
          ) {
            continue;
          }
          reopenedNotificationItemIds.add(item.id);
          const entry = reopenByParentRunId.get(parentRun.id) ?? {
            parentRun,
            taskIds: new Set<NodeId>(),
          };
          for (const taskId of ownership.taskIds) entry.taskIds.add(taskId);
          reopenByParentRunId.set(parentRun.id, entry);
        }
      }
      const cutRunEventIndexById = new Map<RunId, number>();
      for (const run of runs) {
        cutRunEventIndexById.set(run.id, events.length);
        events.push({
          id: yield* allocateEventId(),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, status: "cancelled", queuePosition: null, completedAt: now },
        });
        for (const attempt of projection.attempts.filter(
          (candidate) =>
            candidate.runId === run.id &&
            (candidate.status === "pending" || candidate.status === "running"),
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "run-attempt.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: attempt.rootNodeId,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...attempt, status: "cancelled", completedAt: now },
          });
        }
        for (const node of projection.nodes.filter(
          (candidate) =>
            candidate.runId === run.id &&
            !messageRequestNodeIds.has(candidate.id) &&
            !delegatedTaskNodeIds.has(candidate.id) &&
            (candidate.status === "pending" ||
              candidate.status === "running" ||
              candidate.status === "waiting"),
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "node.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: node.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...node, status: "cancelled", completedAt: now },
          });
        }
        for (const providerTurn of projection.providerTurns.filter(
          (candidate) =>
            candidate.runAttemptId !== null &&
            projection.attempts.some(
              (attempt) => attempt.id === candidate.runAttemptId && attempt.runId === run.id,
            ) &&
            (candidate.status === "pending" || candidate.status === "running"),
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "provider-turn.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: providerTurn.nodeId,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...providerTurn, status: "cancelled", completedAt: now },
          });
        }
        for (const message of projection.messages.filter(
          (candidate) => candidate.runId === run.id && candidate.streaming,
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "message.updated",
            threadId: projection.thread.id,
            runId: run.id,
            ...(message.nodeId === null ? {} : { nodeId: message.nodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...message, streaming: false, updatedAt: now },
          });
        }
        for (const item of projection.turnItems.filter(
          (candidate) =>
            candidate.runId === run.id &&
            !unsentResumePromptIds.has(candidate.id) &&
            (candidate.nodeId === null || !messageRequestNodeIds.has(candidate.nodeId)) &&
            !isAppOwnedDelegationItem(candidate) &&
            // A link card waits on the user, not the run, and answers by message.
            candidate.type !== "link_request" &&
            // So does a feedback card, answered from what it recorded.
            candidate.type !== "feedback_request" &&
            candidate.type !== "handoff_request" &&
            // The orchestrator queues a steer the provider never reported reading.
            !isUnreadSteer(candidate) &&
            (candidate.status === "pending" ||
              candidate.status === "running" ||
              candidate.status === "waiting"),
        )) {
          // Cut native subagents do not resume; record them for the continuation to restart.
          if (run.status === "waiting") recordCancelledBackgroundItem(item);
          else if (item.type === "subagent" && item.origin === "provider_native")
            recordCancelledBackgroundItem(item);
          events.push({
            id: yield* allocateEventId(),
            type: "turn-item.updated",
            threadId: projection.thread.id,
            runId: run.id,
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: reopenedNotificationItemIds.has(item.id)
              ? { ...item, status: "interrupted", completedAt: now, updatedAt: now }
              : cancelledItem(item, now),
          });
        }
        // Queued runs and unsent resumes leave no visible turn behind, so there is nothing to explain.
        if (run.status === "queued" || unsentResumeRunIds.includes(run.id)) continue;
        events.push({
          id: yield* allocateEventId(),
          type: "turn-item.updated",
          threadId: projection.thread.id,
          runId: run.id,
          ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            id: ids.derive.runSignalTurnItem({ runId: run.id, signal: "server-recovery" }),
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: run.rootNodeId,
            providerThreadId: run.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            // EventSink allocates the real position, after the run's existing items.
            ordinal: 0,
            status: "completed",
            title: trigger === "startup" ? "Server restarted" : "Server shut down",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "system_notice",
            message: detail,
          },
        });
      }
      // Blocking waits die with their turn; let child results wake the parent continuation as async tasks.
      const settledOnlyToDeliverByParentRunId = new Map<
        RunId,
        { readonly parentRun: OrchestrationV2Run; readonly tasks: Array<OrchestrationV2Subagent> }
      >();
      const cutRunsById = new Map(runs.map((run) => [run.id, run]));
      for (const task of projection.subagents ?? []) {
        if (
          task.origin !== "app_owned" ||
          task.runId === null ||
          !cutRunIds.has(task.runId) ||
          task.completionWake !== "settled_only" ||
          task.cancelledRunId !== undefined ||
          task.completionDelivery?.state === "acknowledged" ||
          task.completionDelivery?.state === "delivered" ||
          task.completionDelivery?.state === "disposed"
        ) {
          continue;
        }
        const ownerRun = cutRunsById.get(task.runId);
        if (
          ownerRun === undefined ||
          ownerRun.delegatedCompletion?.disposition === "stopped" ||
          ownerRun.delegatedCompletion?.disposition === "disposed"
        ) {
          continue;
        }
        if (isOrchestrationV2WorkActive(task.status)) {
          events.push({
            id: yield* allocateEventId(),
            type: "subagent.updated",
            threadId: projection.thread.id,
            runId: task.runId,
            nodeId: task.id,
            driver: task.driver,
            providerInstanceId: task.providerInstanceId,
            occurredAt: now,
            payload: { ...task, completionWake: "always", updatedAt: now },
          });
          continue;
        }
        if (
          !threadOpen ||
          !["completed", "failed", "interrupted", "cancelled"].includes(task.status) ||
          (yield* runHasInterruptRequest(task.runId))
        ) {
          continue;
        }
        const entry = settledOnlyToDeliverByParentRunId.get(task.runId) ?? {
          parentRun: ownerRun,
          tasks: [],
        };
        entry.tasks.push({ ...task, completionWake: "always" });
        settledOnlyToDeliverByParentRunId.set(task.runId, entry);
      }
      const deliveryParentRunIds = Array.from(
        new Set([...reopenByParentRunId.keys(), ...settledOnlyToDeliverByParentRunId.keys()]),
      );
      if (deliveryParentRunIds.length > 0) {
        let nextMessageOrdinal: number | undefined;
        for (const parentRunId of deliveryParentRunIds) {
          const reopenEntry = reopenByParentRunId.get(parentRunId);
          const settledOnlyEntry = settledOnlyToDeliverByParentRunId.get(parentRunId);
          const tasksById = new Map<NodeId, OrchestrationV2Subagent>();
          if (reopenEntry !== undefined) {
            const { subagents } = yield* projections
              .getThreadRecords(projection.thread.id, ["subagents"], {
                subagentRunIds: [parentRunId],
              })
              .pipe(Effect.mapError(readRecoveryError));
            for (const task of subagents) {
              if (
                task.origin === "app_owned" &&
                task.runId === parentRunId &&
                reopenEntry.taskIds.has(task.id) &&
                task.completionDelivery?.state === "delivered"
              ) {
                tasksById.set(task.id, task);
              }
            }
          }
          if (settledOnlyEntry !== undefined) {
            for (const task of settledOnlyEntry.tasks) {
              tasksById.set(task.id, task);
            }
          }
          const tasksToDeliver = Array.from(tasksById.values());
          if (tasksToDeliver.length === 0) continue;
          const cutEventIndex = cutRunEventIndexById.get(parentRunId);
          const cutEvent = cutEventIndex === undefined ? undefined : events[cutEventIndex];
          const parentRun =
            cutEvent?.type === "run.updated"
              ? cutEvent.payload
              : (reopenEntry?.parentRun ?? settledOnlyEntry?.parentRun);
          if (
            parentRun === undefined ||
            parentRun.delegatedCompletion?.disposition === "stopped" ||
            parentRun.delegatedCompletion?.disposition === "disposed"
          ) {
            continue;
          }
          const cohort = parentRun.delegatedCompletion;
          if (cohort?.delivery != null) {
            for (const task of tasksToDeliver) {
              events.push({
                id: yield* allocateEventId(),
                type: "subagent.updated",
                threadId: projection.thread.id,
                ...(task.runId === null ? {} : { runId: task.runId }),
                nodeId: task.id,
                driver: task.driver,
                providerInstanceId: task.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...task,
                  completionDelivery: { state: "pending", observedByRunId: null },
                  updatedAt: now,
                },
              });
            }
            continue;
          }
          nextMessageOrdinal ??=
            (yield* projections
              .getMessageCount(projection.thread.id)
              .pipe(Effect.mapError(readRecoveryError))) + 1;
          const messageId = yield* ids.allocate
            .message({
              threadId: projection.thread.id,
              ordinal: nextMessageOrdinal,
            })
            .pipe(Effect.mapError(reconcileRecoveryError));
          nextMessageOrdinal += 1;
          const generation = cohort?.nextGeneration ?? 1;
          const nextCohort = {
            ...cohort,
            disposition: "open" as const,
            nextGeneration: generation + 1,
            delivery: {
              generation,
              messageId,
              taskIds: tasksToDeliver.map((task) => task.id),
            },
          };
          for (const task of tasksToDeliver) {
            events.push({
              id: yield* allocateEventId(),
              type: "subagent.updated",
              threadId: projection.thread.id,
              ...(task.runId === null ? {} : { runId: task.runId }),
              nodeId: task.id,
              driver: task.driver,
              providerInstanceId: task.providerInstanceId,
              occurredAt: now,
              payload: {
                ...task,
                completionDelivery: { state: "claimed", observedByRunId: null },
                updatedAt: now,
              },
            });
          }
          if (cutEventIndex !== undefined && cutEvent?.type === "run.updated") {
            events[cutEventIndex] = {
              ...cutEvent,
              payload: { ...cutEvent.payload, delegatedCompletion: nextCohort },
            };
          } else {
            events.push({
              id: yield* allocateEventId(),
              type: "run.updated",
              threadId: projection.thread.id,
              runId: parentRun.id,
              ...(parentRun.rootNodeId === null ? {} : { nodeId: parentRun.rootNodeId }),
              providerInstanceId: parentRun.providerInstanceId,
              occurredAt: now,
              payload: { ...parentRun, delegatedCompletion: nextCohort },
            });
          }
        }
      }
      const recoveredNonterminalRunIds = new Set(runs.map((run) => run.id));
      // Past this point nothing belongs to a run this pass cut: the rest ends leftover state.
      const cutRunEventCount = events.length;
      const cancelledStaleNodeIds = new Set<string>();
      for (const item of projection.turnItems ?? []) {
        if (item.runId !== null && recoveredNonterminalRunIds.has(item.runId)) {
          continue;
        }
        if (!isBackgroundCapableTurnItemType(item.type)) {
          continue;
        }
        if (!isNonterminalTurnItemStatus(item.status) || isAppOwnedDelegationItem(item)) {
          continue;
        }
        const providerInstanceId = resolveStaleBackgroundItemProviderInstanceId(item, projection);
        recordCancelledBackgroundItem(item);
        events.push({
          id: yield* allocateEventId(),
          type: "turn-item.updated",
          threadId: projection.thread.id,
          ...(item.runId === null ? {} : { runId: item.runId }),
          ...(item.nodeId === null || item.nodeId === undefined ? {} : { nodeId: item.nodeId }),
          providerInstanceId,
          occurredAt: now,
          payload: cancelledItem(item, now),
        });
        if (item.nodeId !== null && item.nodeId !== undefined) {
          const staleItemNode = projection.nodes.find(
            (candidate) =>
              candidate.id === item.nodeId && isNonterminalTurnItemStatus(candidate.status),
          );
          if (staleItemNode !== undefined && !cancelledStaleNodeIds.has(staleItemNode.id)) {
            cancelledStaleNodeIds.add(staleItemNode.id);
            events.push({
              id: yield* allocateEventId(),
              type: "node.updated",
              threadId: projection.thread.id,
              ...(item.runId === null ? {} : { runId: item.runId }),
              nodeId: staleItemNode.id,
              providerInstanceId,
              occurredAt: now,
              payload: { ...staleItemNode, status: "cancelled", completedAt: now },
            });
          }
        }
      }
      // No provider process survives the server; open native subagents can never report completion.
      for (const subagent of projection.subagents ?? []) {
        events.push(
          ...(yield* endOrphanedNativeSubagent({
            projection,
            subagentId: subagent.id,
            status: "cancelled",
            now,
            emitted: events,
            allocateEventId,
          })),
        );
      }
      // Native subagent threads have no runs to settle their runless root turns.
      events.push(
        ...(yield* endRunlessRootTurns({
          threadId: projection.thread.id,
          providerInstanceId: projection.thread.providerInstanceId,
          projection,
          status: "cancelled",
          now,
          emitted: events,
          allocateEventId,
        })),
      );
      for (const providerThread of projection.providerThreads ?? []) {
        const needsIdle = providerThread.status === "active";
        const needsRosterClear = providerThreadHasPendingBackgroundTasks(providerThread);
        if (!needsIdle && !needsRosterClear) {
          continue;
        }
        if (providerThread.ownerNodeId === null) {
          for (const task of providerThread.pendingBackgroundTasks ?? []) {
            // A subagent already recorded covers the shells it started.
            if (
              cancelledBackgroundNativeIds.has(task.taskId) ||
              (task.parentTaskId !== undefined &&
                cancelledBackgroundNativeIds.has(task.parentTaskId))
            )
              continue;
            cancelledBackgroundNativeIds.add(task.taskId);
            recordCancelledBackgroundWork(providerThread.id, cancelledRosterTaskWork(task));
          }
        }
        events.push({
          id: yield* allocateEventId(),
          type: "provider-thread.updated",
          threadId: projection.thread.id,
          driver: providerThread.driver,
          providerInstanceId: providerThread.providerInstanceId,
          occurredAt: now,
          payload: {
            ...providerThread,
            status: needsIdle ? "idle" : providerThread.status,
            pendingBackgroundTasks: [],
            updatedAt: now,
          },
        });
      }
      for (const session of projection.providerSessions.filter(
        (candidate) =>
          (candidate.status !== "stopped" && candidate.status !== "error") ||
          (candidate.status === "error" && (candidate.extensionStatuses?.length ?? 0) > 0),
      )) {
        events.push({
          id: yield* allocateEventId(),
          type: "provider-session.updated",
          threadId: projection.thread.id,
          driver: session.driver,
          providerInstanceId: session.providerInstanceId,
          occurredAt: now,
          payload: {
            ...session,
            status: session.status === "error" ? "error" : "stopped",
            ...(session.extensionStatuses === undefined ? {} : { extensionStatuses: [] }),
            updatedAt: now,
            lastError: session.status === "error" ? session.lastError : null,
          },
        });
      }
      for (const [providerThreadId, work] of cancelledBackgroundWork) {
        const noteRun = latestStartedRun(projection.runs, providerThreadId);
        if (noteRun === undefined) continue;
        // Use a separate event; stale run snapshots can overwrite intervening lifecycle changes.
        events.push({
          id: yield* allocateEventId(),
          type: "run.background-work-cancelled",
          threadId: projection.thread.id,
          runId: noteRun.id,
          providerInstanceId: noteRun.providerInstanceId,
          occurredAt: now,
          payload: {
            runId: noteRun.id,
            restartCancelledBackgroundWork: mergeRestartCancelledBackgroundWork(
              noteRun.restartCancelledBackgroundWork ?? [],
              work,
            ),
          },
        });
      }
      const continuationRun =
        continueAfterRestart && trigger === "startup"
          ? restartContinuationRun(
              { ...projection, providerSessions: sessionsLiveAtStart(projection, stoppedThisPass) },
              now,
            )
          : undefined;
      let processLossCount = 1;
      // Normal upgrades must not exhaust an unfinished turn's crash allowance.
      if (
        continuationRun?.restartContinuationOfRunId !== undefined &&
        continuationRun.status !== "completed" &&
        continuationRun.status !== "waiting"
      ) {
        const previous = yield* outbox
          .get(`effect:restart-continuation:${continuationRun.restartContinuationOfRunId}`)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeRecoveryError({
                  operation: "reconcile",
                  threadId: projection.thread.id,
                  cause,
                }),
            ),
          );
        if (Option.isSome(previous) && previous.value.request.type === "provider-runtime.continue")
          processLossCount += previous.value.request.processLossCount ?? 0;
      }
      const effects: Array<EffectOutbox.PendingOrchestrationEffectV2> = continuationRun
        ? [
            {
              id: `effect:restart-continuation:${continuationRun.id}`,
              commandId,
              threadId: projection.thread.id,
              request: {
                type: "provider-runtime.continue",
                sourceRunId: continuationRun.id,
                processLossCount,
              },
            },
          ]
        : [];
      const stoppedSessions = projection.providerSessions.filter(
        (candidate) => candidate.status !== "stopped" && candidate.status !== "error",
      ).length;
      let retiredEffects: number;
      let cancelledEffectIds: ReadonlyArray<string> = [];
      if (events.length === 0) {
        const retiredEffectIds = yield* outbox
          .cancelUnsettled({
            threadId: projection.thread.id,
            effectTypes: EffectOutbox.PROCESS_BOUND_EFFECT_TYPES,
            reason: detail,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeRecoveryError({
                  operation: "reconcile",
                  threadId: projection.thread.id,
                  cause: { detail, cause },
                }),
            ),
          );
        cancelledEffectIds = retiredEffectIds;
        retiredEffects = retiredEffectIds.length;
      } else {
        const result = yield* eventSink
          .commitCommand({
            commandId,
            threadId: projection.thread.id,
            commandType: "provider-runtime.reconcile",
            acceptedAt: now,
            events: events.map((event, index) =>
              index < cutRunEventCount ? event : { ...event, cleanup: true as const },
            ),
            effects,
            cancelUnsettledEffects: {
              effectTypes: EffectOutbox.PROCESS_BOUND_EFFECT_TYPES,
              reason: detail,
            },
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeRecoveryError({
                  operation: "reconcile",
                  threadId: projection.thread.id,
                  cause,
                }),
            ),
          );
        retiredEffects = result.cancelledEffectCount;
      }
      return {
        terminalizedRuns: runs.length,
        stoppedSessions,
        closedRequests: requests.length,
        retiredEffects,
        cancelledEffectIds,
        resends,
      };
    },
  );

  const reconcile = Effect.fn("ProviderRuntimeRecoveryService.reconcile")(function* (
    trigger: "startup" | "shutdown",
  ) {
    if (trigger === "startup" && Option.isSome(launches)) {
      // Check the current allowance before resending a parked child on this instance.
      const now = yield* DateTime.now;
      const limited = yield* projections
        .getLimitRecoveryCandidates({
          now,
          autoResume: false,
          snooze: false,
          activeLimitsOnly: true,
        })
        .pipe(
          Effect.mapError(
            (cause) => new ProviderRuntimeRecoveryError({ operation: "read-projections", cause }),
          ),
        );
      for (const thread of limited) {
        yield* launches.value.observe(thread.providerInstanceId, {
          resetAt: thread.usageLimitResetAt ?? null,
          model: thread.latestRunModel,
          updatedAt: thread.latestRunCompletedAt ?? thread.updatedAt,
        });
      }
    }
    const continueAfterRestart = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    const threadIds = yield* projections
      .getRecoveryThreadIds("runtime")
      .pipe(
        Effect.mapError(
          (cause) => new ProviderRuntimeRecoveryError({ operation: "read-projections", cause }),
        ),
      );
    let terminalizedRuns = 0;
    let stoppedSessions = 0;
    let closedRequests = 0;
    let retiredEffects = 0;
    const resends: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
    const stoppedThisPass = new Map<string, RecoverySession>();
    const grouped = trigger === "shutdown" && threadIds.length > 1;
    const groupSize = grouped ? 32 : 1;
    for (let offset = 0; offset < threadIds.length; offset += groupSize) {
      const cancelledEffectIds: string[] = [];
      // Read and decide on the writer so shared sessions see earlier updates in this group.
      const reconcileGroup = Effect.gen(function* () {
        for (const threadId of threadIds.slice(offset, offset + groupSize)) {
          const projection = yield* projections.getRuntimeRecoveryProjection(threadId).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeRecoveryError({
                  operation: "read-projections",
                  threadId,
                  cause,
                }),
            ),
          );
          const enabled =
            continueAfterRestart !== null &&
            resolveProjectSettings(continueAfterRestart, projection.thread.projectId).settings
              .continueThreadsAfterServerUpdate;
          const result = yield* reconcileProjection(projection, trigger, enabled, stoppedThisPass);
          for (const session of projection.providerSessions) {
            if (session.status !== "stopped" && session.status !== "error") {
              stoppedThisPass.set(session.id, session);
            }
          }
          cancelledEffectIds.push(...result.cancelledEffectIds);
          resends.push(...result.resends);
          terminalizedRuns += result.terminalizedRuns;
          stoppedSessions += result.stoppedSessions;
          closedRequests += result.closedRequests;
          retiredEffects += result.retiredEffects;
        }
      });
      yield* (grouped ? eventSink.withProviderBatch(reconcileGroup) : reconcileGroup).pipe(
        Effect.mapError((cause) =>
          isProviderRuntimeRecoveryError(cause)
            ? cause
            : new ProviderRuntimeRecoveryError({ operation: "reconcile", cause }),
        ),
      );
      // Eventless outbox cancellations also wait for the group's durable commit.
      if (cancelledEffectIds.length > 0) yield* outbox.signalCancellations(cancelledEffectIds);
    }
    const outboxReconciliation = yield* outbox.reconcileAfterProcessLoss.pipe(
      Effect.mapError(
        (cause) => new ProviderRuntimeRecoveryError({ operation: "drain-outbox", cause }),
      ),
    );
    // The drain cancels every unsettled provider start, including resends prepared at shutdown.
    if (resends.length > 0) {
      yield* eventSink
        .writeWithEffects({ events: [], effects: resends })
        .pipe(
          Effect.mapError(
            (cause) => new ProviderRuntimeRecoveryError({ operation: "reconcile", cause }),
          ),
        );
    }
    return {
      terminalizedRuns,
      stoppedSessions,
      closedRequests,
      retiredEffects: retiredEffects + outboxReconciliation.cancelled,
      requeuedEffects: outboxReconciliation.requeued,
    } satisfies ProviderRuntimeReconciliationSummary;
  });

  const prepareForShutdown = Effect.gen(function* () {
    const enabled = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!enabled) return;
    const enabledProjects = Object.entries(enabled.projectSettingsOverrides)
      .filter(([, overrides]) => overrides.continueThreadsAfterServerUpdate === true)
      .map(([id]) => id);
    if (!enabled.continueThreadsAfterServerUpdate && enabledProjects.length === 0) return;
    const disabledProjects = Object.entries(enabled.projectSettingsOverrides)
      .filter(([, overrides]) => overrides.continueThreadsAfterServerUpdate === false)
      .map(([id]) => id);
    const threadIds = yield* projections.getRecoveryThreadIds(
      "restart-continuations",
      enabled.continueThreadsAfterServerUpdate
        ? { exclude: disabledProjects }
        : { include: enabledProjects },
    );
    yield* Effect.forEach(
      threadIds,
      (threadId) =>
        Effect.gen(function* () {
          const projection = yield* projections.getRuntimeRecoveryProjection(threadId);
          if (
            !resolveProjectSettings(enabled, projection.thread.projectId).settings
              .continueThreadsAfterServerUpdate
          )
            return;
          const run = restartContinuationRun(
            yield* rewindUnacceptedRuns(projection),
            yield* DateTime.now,
          );
          if (!run) return;
          const commandId = CommandId.make(`command:restart-prepare:${run.id}`);
          yield* eventSink.writeWithEffects({
            commandId,
            events: [],
            effects: [
              {
                id: `effect:restart-continuation:${run.id}`,
                commandId,
                threadId,
                request: {
                  type: "provider-runtime.continue",
                  sourceRunId: run.id,
                  processLossCount: 0,
                },
              },
            ],
          });
        }).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("Failed to prepare a restart continuation", { threadId, cause }),
          ),
        ),
      // Leave room in the four-reader pool for other shutdown reads.
      { concurrency: 2, discard: true },
    );
  }).pipe(
    Effect.withSpan("ProviderRuntimeRecoveryService.prepareForShutdown"),
    Effect.mapError((cause) => new ProviderRuntimeRecoveryError({ operation: "reconcile", cause })),
  );

  const recover = Effect.gen(function* () {
    return (yield* reconcile("startup")) satisfies ProviderRuntimeRecoverySummary;
  });

  return ProviderRuntimeRecoveryService.of({ reconcile, prepareForShutdown, recover });
});

export const layer = Layer.effect(ProviderRuntimeRecoveryService, make);
