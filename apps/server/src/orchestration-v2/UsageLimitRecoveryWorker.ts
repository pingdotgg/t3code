import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2LimitRecoveryUpdate,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeAccountRouting } from "./accountRouting.ts";
import { accountSwitchContinuation } from "./accountSwitchContinuation.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

/**
 * The continuation that moves a limited run to whichever account routing picks, right after the
 * sweep armed its recovery with `arm`. It carries the thread's own selection, so
 * `ThreadManagementService.dispatch` routes it like any follow-up.
 */
function limitSwitchCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  arm: {
    readonly commandId: CommandId;
    readonly limitRecovery: OrchestrationV2LimitRecoveryUpdate;
  },
  prompt: string,
): OrchestrationV2Command {
  const { runId, resetAt } = arm.limitRecovery;
  return {
    ...continuation(
      thread.id,
      runId,
      `limit-switch:${thread.id}:${runId}:${Date.parse(resetAt)}`,
      arm.commandId,
      accountSwitchContinuation(prompt),
    ),
    modelSelection: thread.modelSelection,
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
  const routeAccount = yield* makeAccountRouting;
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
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
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          const moves =
            command.limitRecovery.autoResume === true &&
            (yield* routeAccount({
              projectId: thread.projectId,
              selection: thread.modelSelection,
              current: thread.modelSelection.instanceId,
            }).pipe(Effect.orElseSucceed(() => thread.modelSelection))).instanceId !==
              thread.modelSelection.instanceId;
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
