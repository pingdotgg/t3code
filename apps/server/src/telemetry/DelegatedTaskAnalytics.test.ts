import { NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import { layer } from "./DelegatedTaskAnalytics.ts";

const consentAt = (tier: AnalyticsService.TelemetryConsent["tier"]) => ({
  tier,
  revoked: { all: 0, full: 0 },
});

/** Starts the reporter on a stubbed event stream. A task's number is its duration in seconds. */
const start = Effect.gen(function* () {
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const attempts = yield* Queue.unbounded<{
    readonly task: unknown;
    readonly tier: string | undefined;
    readonly queued: boolean;
  }>();
  const consentReads = yield* Queue.unbounded<void>();
  const state = {
    consent: consentAt("minimal"),
    /** How many of the next records are refused. */
    refuse: 0,
    lookups: 0,
    duringLookup: Effect.void as Effect.Effect<void>,
  };
  yield* Layer.build(
    layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(AnalyticsService.AnalyticsService, {
            ...makeTestAnalytics((_event, properties, consent) =>
              Effect.suspend(() => {
                const queued = state.refuse === 0;
                if (!queued) state.refuse -= 1;
                return Queue.offer(attempts, {
                  task: properties?.durationSeconds,
                  tier: consent?.tier,
                  queued,
                }).pipe(Effect.as(queued));
              }),
            ),
            consent: Effect.suspend(() =>
              Queue.offer(consentReads, undefined).pipe(Effect.as(state.consent)),
            ),
          }),
          Layer.succeed(Orchestrator.OrchestratorV2, {
            streamReactorEvents: () => Stream.fromQueue(events),
            getThreadShell: () =>
              Effect.suspend(() => {
                state.lookups += 1;
                return state.duringLookup.pipe(Effect.as(null));
              }),
          } as Partial<
            Orchestrator.OrchestratorV2["Service"]
          > as Orchestrator.OrchestratorV2["Service"]),
          ProviderRegistry.layerEmpty,
        ),
      ),
    ),
  );
  const emit = (task: number, status: OrchestrationV2Subagent["status"] = "completed") =>
    Queue.offer(events, {
      type: "subagent.updated",
      payload: {
        id: NodeId.make(`task-${task}`),
        threadId: ThreadId.make("parent"),
        origin: "app_owned",
        providerInstanceId: ProviderInstanceId.make("codex"),
        model: null,
        status,
        startedAt: DateTime.makeUnsafe(0),
        completedAt: DateTime.makeUnsafe(task * 1_000),
      },
    } as OrchestrationV2DomainEvent);
  return { state, emit, attempts, consentReads };
});

// regression: #71441
it.effect("a refused report is sent on the task's next final update, and only once", () =>
  Effect.gen(function* () {
    const { state, emit, attempts } = yield* start;
    state.refuse = 1;
    for (const task of [1, 1, 1, 2]) yield* emit(task);
    assert.deepEqual(yield* Queue.takeN(attempts, 3), [
      { task: 1, tier: "minimal", queued: false },
      { task: 1, tier: "minimal", queued: true },
      { task: 2, tier: "minimal", queued: true },
    ]);
    assert.equal(state.lookups, 2);
  }),
);

it.effect("a finish is reported under the consent it was seen with, never a later one", () =>
  Effect.gen(function* () {
    const { state, emit, attempts, consentReads } = yield* start;
    state.consent = consentAt("off");
    yield* emit(1);
    yield* Queue.take(consentReads);
    // Telemetry is raised while the next task's parent is still being read.
    const reading = yield* Deferred.make<void>();
    const raised = yield* Deferred.make<void>();
    state.consent = consentAt("minimal");
    state.duringLookup = Deferred.succeed(reading, undefined).pipe(
      Effect.andThen(Deferred.await(raised)),
    );
    state.refuse = 1;
    yield* emit(2);
    yield* Deferred.await(reading);
    state.consent = consentAt("full");
    yield* Deferred.succeed(raised, undefined);
    for (const task of [1, 2]) yield* emit(task);
    assert.deepEqual(yield* Queue.takeN(attempts, 2), [
      { task: 2, tier: "minimal", queued: false },
      { task: 2, tier: "minimal", queued: true },
    ]);
    // The task that finished while telemetry was off never reached the parent lookup.
    assert.equal(state.lookups, 1);
  }),
);

it.effect(
  "after 2,048 newer tasks, a forgotten task's repeat is skipped and a recovered task's finish is not",
  () =>
    Effect.gen(function* () {
      const { emit, attempts } = yield* start;
      for (let task = 1; task <= 2_049; task += 1) yield* emit(task);
      // Task 1 is forgotten, so its acknowledgement is an unknown task that completed no later.
      yield* emit(1);
      // A clock that went back: only having seen the task unfinished shows this is its finish.
      yield* emit(0, "running");
      yield* emit(0);
      // Recovered after a restart: its first update here is its finish, later than any forgotten.
      yield* emit(3_001);
      const reported = (yield* Queue.takeN(attempts, 2_051)).map((attempt) => attempt.task);
      assert.deepEqual(reported.slice(-3), [2_049, 0, 3_001]);
    }),
);
