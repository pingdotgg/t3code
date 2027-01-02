import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerTelemetryStatus } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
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
  onLookup: () => void = () => {},
) =>
  DelegatedTaskAnalytics.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Orchestrator.OrchestratorV2, {
          streamReactorEvents: () => Stream.fromQueue(events),
          getThreadShell: () =>
            Effect.sync(() => {
              onLookup();
              return null;
            }),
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

it.effect("retries a refused task, but sends none that finished before a tier raise", () =>
  Effect.gen(function* () {
    const attempts = yield* Queue.unbounded<unknown>();
    const events = yield* Queue.unbounded<never>();
    const status = yield* SubscriptionRef.make<ServerTelemetryStatus>({
      effectiveTier: "off",
      configuredTier: "off",
    });
    let accepts = false;
    let lookups = 0;

    yield* Layer.build(
      layerWith(
        events,
        {
          ...makeTestAnalytics((_event, properties) =>
            Queue.offer(attempts, properties?.durationSeconds).pipe(Effect.map(() => accepts)),
          ),
          status: SubscriptionRef.get(status),
          statusChanges: SubscriptionRef.changes(status),
        },
        () => {
          lookups += 1;
        },
      ),
    );
    const send = Effect.fnUntraced(function* (ids: ReadonlyArray<number>, attempted: number) {
      yield* Queue.offerAll(events, ids.map(finished));
      return yield* Queue.takeN(attempts, attempted);
    });
    const setTier = Effect.fnUntraced(function* (tier: "minimal" | "full") {
      yield* TestClock.adjust("50 seconds");
      yield* SubscriptionRef.set(status, { effectiveTier: tier, configuredTier: tier });
      // Lets the change be handled before the next task.
      yield* TestClock.adjust("1 second");
    });

    // A refused event is tried again without a second lookup.
    expect(yield* send([1, 1], 2)).toEqual([1, 1]);
    expect(lookups).toBe(1);

    yield* setTier("minimal");
    accepts = true;
    // Task 1 finished while off. Task 60 is counted once.
    expect(yield* send([1, 60, 60, 61], 2)).toEqual([60, 61]);

    accepts = false;
    expect(yield* send([62], 1)).toEqual([62]);
    yield* setTier("full");
    accepts = true;
    // Task 62 was refused at Minimal, and 63 is first seen after the raise.
    expect(yield* send([62, 63, 200], 1)).toEqual([200]);
  }),
);
