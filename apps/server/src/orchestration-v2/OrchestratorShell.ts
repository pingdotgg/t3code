import { isOrchestrationV2WorkActive } from "@t3tools/contracts/orchestrationV2Domain";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as OrchestratorQueries from "./OrchestratorQueries.ts";

import * as EffectOutbox from "./EffectOutbox.ts";
import { EventSinkV2 } from "./EventSink.ts";
import { OrchestratorProjectionError } from "./Orchestrator.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";

import * as Context from "effect/Context";
import * as LazyResource from "../LazyResource.ts";
import * as Orchestrator from "./Orchestrator.ts";
export class ReactionReplayStart extends Context.Reference<number | undefined>(
  "t3/orchestration-v2/ReactionReplayStart",
  { defaultValue: () => undefined },
) {}

export const layer = LazyResource.layer(
  Orchestrator.OrchestratorV2,
  Effect.gen(function* () {
    const projectionStore = yield* ProjectionStoreV2;
    const eventSink = yield* EventSinkV2;
    const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
    const afterSequence = yield* eventSink.latestSequence().pipe(Effect.orDie);
    const { get } = yield* LazyResource.makeLayer(
      Orchestrator.OrchestratorV2,
      Effect.map(
        Effect.promise(() => import("./runtimeExecutionLayer.ts")),
        (live) =>
          live.layerOrchestratorProvided.pipe(
            Layer.provide(Layer.succeed(ReactionReplayStart, afterSequence)),
          ),
      ),
    );
    // The processor replays from this cursor, including events committed while it initializes.
    yield* eventSink.stream({ afterSequence }).pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "run.updated" ||
          event.type === "provider-thread.updated" ||
          (event.type === "provider-turn.updated" && event.payload.status === "running") ||
          (event.type === "subagent.updated" && !isOrchestrationV2WorkActive(event.payload.status)),
      ),
      Stream.mapEffect(() => get.pipe(Effect.exit)),
      Stream.filter(Exit.isSuccess),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    const shellProjectionError = (cause: unknown) =>
      new OrchestratorProjectionError({ threadId: ThreadId.make("thread:shell"), cause });
    const queries = yield* OrchestratorQueries.make;
    return Orchestrator.OrchestratorV2.of({
      resumeQueuedRuns: Effect.gen(function* () {
        const candidates = yield* projectionStore
          .getRecoveryThreadIds("queued-runs")
          .pipe(Effect.mapError(shellProjectionError));
        return candidates.length === 0
          ? 0
          : yield* Effect.flatMap(get, (service) => service.resumeQueuedRuns);
      }),
      recoverDelegatedTasks: Effect.gen(function* () {
        for (const kind of [
          "subagent-results",
          "delegated-completions",
          "unread-steers",
        ] as const) {
          const candidates = yield* projectionStore.getRecoveryThreadIds(kind).pipe(Effect.option);
          if (Option.isNone(candidates) || candidates.value.length > 0) {
            yield* Effect.flatMap(get, (service) => service.recoverDelegatedTasks);
            return;
          }
        }
      }),
      awaitRestartContinuation: Effect.fn("OrchestratorV2.awaitRestartContinuation")((run) =>
        effectOutbox.awaitSettled(`effect:restart-continuation:${run.id}`).pipe(Effect.ignore),
      ),
      recoverDelegatedTask: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.recoverDelegatedTask(...args));
      }),
      cancelDelegatedTask: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.cancelDelegatedTask(...args));
      }),
      delegatedTaskResultPending: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.delegatedTaskResultPending(...args));
      }),
      restartContinuationPending: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.restartContinuationPending(...args));
      }),
      autoArmLimitRecovery: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.autoArmLimitRecovery(...args));
      }),
      interruptRunFollowingRestart: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) =>
          service.interruptRunFollowingRestart(...args),
        );
      }),
      getWorkspaceMoveBlocker: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.getWorkspaceMoveBlocker(...args));
      }),
      hasUnsettledCheckpointCapture: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) =>
          service.hasUnsettledCheckpointCapture(...args),
        );
      }),
      findAppOwnedTaskThreadId: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.findAppOwnedTaskThreadId(...args));
      }),
      awaitActiveSteerDelivery: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.awaitActiveSteerDelivery(...args));
      }),
      dispatch: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.dispatch(...args));
      }),
      ...queries,
    });
  }),
);
