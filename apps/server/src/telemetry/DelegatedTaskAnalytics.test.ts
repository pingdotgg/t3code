import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import * as DelegatedTaskAnalytics from "./DelegatedTaskAnalytics.ts";

// Task i runs for i seconds, so each recorded durationSeconds names its task.
const finished = (i: number) =>
  ({
    type: "subagent.updated",
    payload: {
      id: `task-${i}`,
      threadId: ThreadId.make("parent"),
      origin: "app_owned",
      status: "completed",
      providerInstanceId: ProviderInstanceId.make("codex"),
      model: null,
      startedAt: DateTime.makeUnsafe(0),
      completedAt: DateTime.makeUnsafe(i * 1000),
    },
  }) as never;

const layerWith = (
  events: Queue.Dequeue<never>,
  analytics: AnalyticsService.AnalyticsService["Service"],
) =>
  DelegatedTaskAnalytics.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Orchestrator.OrchestratorV2, {
          streamReactorEvents: () => Stream.fromQueue(events),
          getThreadShell: () => Effect.succeed(null),
        } as unknown as Orchestrator.OrchestratorV2["Service"]),
        ProviderRegistry.layerEmpty,
        Layer.succeed(AnalyticsService.AnalyticsService, analytics),
      ),
    ),
  );

it.effect("remembers only recent finished tasks", () =>
  Effect.gen(function* () {
    const newest = 5_000;
    const last = newest + 1;
    const recorded: Array<unknown> = [];
    const lastRecorded = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<never>();

    yield* Layer.build(
      layerWith(
        events,
        makeTestAnalytics((_event, properties) =>
          Effect.gen(function* () {
            recorded.push(properties?.durationSeconds);
            if (properties?.durationSeconds === last) {
              yield* Deferred.succeed(lastRecorded, undefined);
            }
            return true;
          }),
        ),
      ),
    );

    const tasks = Array.from({ length: newest + 1 }, (_, i) => i);
    yield* Queue.offerAll(events, tasks.map(finished));
    yield* Queue.offerAll(events, [finished(newest), finished(0), finished(last)]);
    yield* Deferred.await(lastRecorded);

    expect(recorded.slice(0, tasks.length)).toEqual(tasks);
    // The newest task stays deduped. Recording task 0 again shows its id was let go.
    expect(recorded.slice(tasks.length)).toEqual([0, last]);
  }),
);

it.effect("retries a refused task unless it finished while telemetry was off", () =>
  Effect.gen(function* () {
    const attempts = yield* Queue.unbounded<unknown>();
    const events = yield* Queue.unbounded<never>();
    let tier: "off" | "minimal" = "minimal";
    let accepts = false;

    yield* Layer.build(
      layerWith(events, {
        ...makeTestAnalytics((_event, properties) =>
          Queue.offer(attempts, properties?.durationSeconds).pipe(
            Effect.map(() => accepts && tier !== "off"),
          ),
        ),
        status: Effect.sync(() => ({ effectiveTier: tier, configuredTier: tier })),
      }),
    );
    const attemptsFor = Effect.fnUntraced(function* (ids: ReadonlyArray<number>, count: number) {
      yield* Queue.offerAll(events, ids.map(finished));
      return yield* Queue.takeN(attempts, count);
    });

    // Refused while on: the next update tries again.
    expect(yield* attemptsFor([1, 1], 2)).toEqual([1, 1]);
    accepts = true;
    expect(yield* attemptsFor([1, 1, 2], 2)).toEqual([1, 2]);

    yield* TestClock.adjust("10 seconds");
    tier = "off";
    // Task 11 is later than the clock, so its second attempt shows the first was handled.
    expect(yield* attemptsFor([9, 11, 11], 3)).toEqual([9, 11, 11]);
    tier = "minimal";
    expect(yield* attemptsFor([9, 12], 1)).toEqual([12]);
  }),
);
