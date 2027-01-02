import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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

it.effect("remembers only recent finished tasks", () =>
  Effect.gen(function* () {
    const newest = 5_000;
    const last = newest + 1;
    const recorded: Array<unknown> = [];
    const lastRecorded = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<never>();

    yield* Layer.build(
      DelegatedTaskAnalytics.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(Orchestrator.OrchestratorV2, {
              streamReactorEvents: () => Stream.fromQueue(events),
              getThreadShell: () => Effect.succeed(null),
            } as unknown as Orchestrator.OrchestratorV2["Service"]),
            ProviderRegistry.layerEmpty,
            Layer.succeed(
              AnalyticsService.AnalyticsService,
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
          ),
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
