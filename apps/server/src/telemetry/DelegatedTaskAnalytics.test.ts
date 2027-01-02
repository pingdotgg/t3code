import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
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
    const env: NodeJS.ProcessEnv = { T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1" };
    const attempts = yield* Queue.unbounded<readonly [task: unknown, queued: boolean]>();
    const events = yield* Queue.unbounded<never>();
    let refuseNext = false;
    let lookups = 0;

    const analytics = yield* Layer.build(
      AnalyticsService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-telemetry-" }),
            Layer.succeed(HostProcess.Environment, env),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.succeed(
                  HttpClientResponse.fromWeb(request, new Response(null, { status: 204 })),
                ),
              ),
            ),
            ManagedPolicy.layerTest(),
            ServerSettings.layerTest({ telemetryTier: "minimal" }),
          ),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ).pipe(Effect.map(Context.get(AnalyticsService.AnalyticsService)));
    yield* Layer.build(
      layerWith(
        events,
        {
          ...analytics,
          record: (event, properties, occurredAt) =>
            Effect.suspend(() => {
              if (!refuseNext) return analytics.record(event, properties, occurredAt);
              refuseNext = false;
              return Effect.succeed(false);
            }).pipe(
              Effect.tap((queued) => Queue.offer(attempts, [properties?.durationSeconds, queued])),
            ),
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

    yield* TestClock.adjust("5 seconds");
    expect(yield* send([1], 1)).toEqual([[1, false]]);
    // The desktop shell answers. Nothing reads the status until the retry itself does.
    delete env.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING;
    expect(yield* send([1], 1)).toEqual([[1, false]]);
    expect(lookups).toBe(1);

    // Refused once at the same tier: sent on the next update, then counted.
    refuseNext = true;
    expect(yield* send([6, 6, 6, 7], 3)).toEqual([
      [6, false],
      [6, true],
      [7, true],
    ]);
    expect(lookups).toBe(3);

    yield* TestClock.adjust("5 seconds");
    yield* analytics.setTier({ tier: "full", raise: true });
    // Task 8 finished at Minimal and is not remembered, like one whose id was let go.
    expect(yield* send([8, 11], 2)).toEqual([
      [8, false],
      [11, true],
    ]);
  }),
);
