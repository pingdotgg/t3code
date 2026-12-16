import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2LimitRecoveryUpdate,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeAccountRouting } from "./accountRouting.ts";
import {
  accountSwitchContinuation,
  CROSS_PROVIDER_FALLBACK_MIN_WAIT_MS,
} from "./accountSwitchContinuation.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

/**
 * The continuation that moves a limited run to the selection routing picked, under the recovery
 * request `arm` names. `ThreadManagementService.dispatch` routes it again like any follow-up.
 * A sweep that moves an already armed run names that request in the id, so a move the
 * orchestrator turned away is retried only under the next request.
 */
function limitSwitchCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  arm: {
    readonly commandId: CommandId;
    readonly limitRecovery: OrchestrationV2LimitRecoveryUpdate;
    readonly rearmed?: boolean;
  },
  prompt: string,
  routed: ModelSelection,
  modelChanged: boolean,
): OrchestrationV2Command {
  const { runId, resetAt } = arm.limitRecovery;
  const id = `limit-switch:${thread.id}:${runId}:${Date.parse(resetAt)}`;
  return {
    ...continuation(
      thread.id,
      runId,
      arm.rearmed === true ? `${id}:${arm.commandId}` : id,
      arm.commandId,
      accountSwitchContinuation(prompt, { modelChanged }),
    ),
    modelSelection: routed,
  };
}

const continuation = (
  threadId: ThreadId,
  runId: RunId,
  id: string,
  requestId: CommandId | undefined,
  text: string,
) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(id),
    messageId: MessageId.make(id),
    threadId,
    usageLimitContinuationOfRunId: runId,
    ...(requestId === undefined ? {} : { usageLimitRecoveryRequestId: requestId }),
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  }) satisfies OrchestrationV2Command;

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

export const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const routeAccount = yield* makeAccountRouting;
  const modelChangedFor = Effect.fnUntraced(function* (
    current: ModelSelection,
    routed: ModelSelection,
  ) {
    if (routed.model !== current.model) return true;
    if (routed.instanceId === current.instanceId || Option.isNone(registry)) return false;
    const providers = yield* registry.value.getProviders.pipe(Effect.orElseSucceed(() => []));
    const currentDriver = providers.find(
      (entry) => entry.instanceId === current.instanceId,
    )?.driver;
    const routedDriver = providers.find((entry) => entry.instanceId === routed.instanceId)?.driver;
    return (
      currentDriver !== undefined && routedDriver !== undefined && currentDriver !== routedDriver
    );
  });
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  // A limit that resets soon is waited out; a long one may move the chat to a fallback model.
  const routeRecovery = (
    thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
    resetMs: number,
    nowMs: number,
  ) =>
    routeAccount({
      projectId: thread.projectId,
      selection: thread.modelSelection,
      current: thread.modelSelection.instanceId,
      allowConfiguredFallbacks:
        thread.modelFallbackDisabled !== true &&
        resetMs - nowMs > CROSS_PROVIDER_FALLBACK_MIN_WAIT_MS,
    }).pipe(Effect.orElseSucceed(() => thread.modelSelection));
  /**
   * Moves a run whose recovery is already armed and waiting for its reset once routing finds room
   * elsewhere, such as after fallback models are configured or another account refills. A snooze
   * the recovery set is lifted first; a snooze the user set holds the chat.
   */
  const moveArmedRun = Effect.fn("UsageLimitRecoveryWorker.moveArmedRun")(function* (
    thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
    nowMs: number,
    prompt: string,
  ) {
    const recovery = thread.limitRecovery;
    if (
      recovery?.autoResume !== true ||
      recovery.runId !== thread.latestRunId ||
      recovery.resetAt !== thread.usageLimitResetAt ||
      thread.pendingRuntimeRequest !== null
    )
      return false;
    const resetMs = Date.parse(recovery.resetAt);
    const snoozedUntilMs =
      thread.snoozedUntil == null ? null : DateTime.toEpochMillis(thread.snoozedUntil);
    const snoozed = snoozedUntilMs !== null && snoozedUntilMs > nowMs;
    const ownsSnooze = snoozed && recovery.snooze === true && snoozedUntilMs === resetMs;
    if (!(resetMs > nowMs) || (snoozed && !ownsSnooze)) return false;
    const routed = yield* routeRecovery(thread, resetMs, nowMs);
    if (modelSelectionsEqual(routed, thread.modelSelection)) return false;
    let requestId = recovery.requestId;
    if (ownsSnooze) {
      requestId = CommandId.make(`limit-wake:${thread.id}:${recovery.runId}:${resetMs}`);
      if (!(yield* threads.hasReceipt(requestId)))
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: requestId,
          threadId: thread.id,
          limitRecovery: {
            runId: recovery.runId,
            resetAt: recovery.resetAt,
            autoResume: true,
            snooze: false,
          },
        });
    }
    if (requestId === undefined) return false;
    const command = limitSwitchCommand(
      thread,
      { commandId: requestId, limitRecovery: recovery, rearmed: true },
      prompt,
      routed,
      yield* modelChangedFor(thread.modelSelection, routed),
    );
    if (yield* threads.hasReceipt(command.commandId)) return false;
    yield* threads.dispatch(command);
    return true;
  });
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
      includePendingResumes: true,
    });
    let acted = false;
    for (const thread of candidates) {
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
        preferences.continuationPrompt,
      );
      if (command === null) {
        const moved = yield* moveArmedRun(thread, nowMs, preferences.continuationPrompt).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.limit-recovery.move-failed", {
              threadId: thread.id,
              cause,
            }).pipe(Effect.as(true)),
          ),
        );
        if (moved) acted = true;
        continue;
      }
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          const routed =
            command.limitRecovery.autoResume === true
              ? yield* routeRecovery(thread, Date.parse(command.limitRecovery.resetAt), nowMs)
              : thread.modelSelection;
          const moves = !modelSelectionsEqual(routed, thread.modelSelection);
          // Arming first marks the run handled, so a sweep after a crash never moves it twice.
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            // A snooze until the spent account resets would hold the moved chat back too.
            limitRecovery: moves
              ? { ...command.limitRecovery, snooze: false }
              : command.limitRecovery,
          });
          if (moves)
            yield* threads.dispatch(
              limitSwitchCommand(
                thread,
                { commandId: command.commandId, limitRecovery: command.limitRecovery },
                preferences.continuationPrompt,
                routed,
                yield* modelChangedFor(thread.modelSelection, routed),
              ),
            );
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, wakeAt ?? Infinity, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
