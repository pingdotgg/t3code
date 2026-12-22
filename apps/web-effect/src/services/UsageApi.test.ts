import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { UsageSummary, UsageSummaryInput, WS_METHODS } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as EnvironmentsFixtures from "./Environments.test-fixtures.ts";
import * as ServerConfigFixtures from "./ServerConfig.test-fixtures.ts";
import { serverConfig } from "../../testkit/fixtures/ServerConfig.ts";
import * as T3Rpc from "./T3Rpc.ts";
import * as T3RpcFixtures from "./T3Rpc.test-fixtures.ts";
import * as UsageApi from "./UsageApi.ts";

const usageWith = (client: WsRpcProtocolClient) =>
  UsageApi.make().pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.effect(
          T3Rpc.T3Rpc,
          Effect.map(T3Rpc.T3Rpc, (rpc) => ({ ...rpc, client: Effect.succeed(client) })),
        ).pipe(Layer.provide(T3RpcFixtures.layerUnavailable)),
        EnvironmentsFixtures.makeMemory([]),
        ServerConfigFixtures.makeMemory(serverConfig()),
      ),
    ),
  );

const window = Schema.decodeSync(UsageSummaryInput)({
  sinceDay: "2026-11-20",
  untilDay: "2026-11-26",
  timeZone: "UTC",
});

const emptySummary = Schema.decodeSync(UsageSummary)({
  contractVersion: 6,
  readAt: "2026-11-26T12:00:00.000Z",
  timeZone: "UTC",
  sinceDay: "2026-11-20",
  untilDay: "2026-11-26",
  buckets: [],
  sources: [],
  pricing: { status: "fresh", source: "memory", fetchedAt: null, knownModels: 0 },
  scanDurationMs: 1,
});

it.effect("automatic usage reads reuse a recent scan and stay kept for two minutes", () =>
  Effect.gen(function* () {
    const reads: Array<UsageSummaryInput> = [];
    const client = {
      [WS_METHODS.serverGetUsageSummary]: (input: UsageSummaryInput) =>
        Effect.sync(() => {
          reads.push(input);
          return emptySummary;
        }),
      [WS_METHODS.serverRefreshUsageRates]: () => Effect.void,
    } as unknown as WsRpcProtocolClient;
    const usage = yield* usageWith(client);

    yield* Stream.runDrain(usage.summary(window, true));
    assert.strictEqual(reads.at(-1)?.maxStaleMs, undefined);

    yield* TestClock.adjust("3 minutes");
    yield* Stream.runDrain(usage.summary(window, false));
    assert.strictEqual(reads.at(-1)?.maxStaleMs, 60_000);
    const count = reads.length;

    yield* TestClock.adjust("90 seconds");
    yield* Stream.runDrain(usage.summary(window, false));
    assert.strictEqual(reads.length, count);
  }),
);

it.effect("an automatic limits refresh waits 5 minutes after the last; Refresh doesn't", () =>
  Effect.gen(function* () {
    let refreshes = 0;
    const client = {
      [WS_METHODS.serverRefreshProviders]: () => Effect.sync(() => void (refreshes += 1)),
    } as unknown as WsRpcProtocolClient;
    const usage = yield* usageWith(client);
    const open = Stream.runHead(usage.limitSource(true));
    yield* open;
    yield* open;
    assert.strictEqual(refreshes, 1);
    yield* usage.allowLimitsRefresh;
    yield* open;
    assert.strictEqual(refreshes, 2);
    yield* TestClock.adjust("5 minutes");
    yield* open;
    assert.strictEqual(refreshes, 3);
  }),
);

it.effect("Refresh asks providers to read fresh, after an automatic refresh in flight", () =>
  Effect.gen(function* () {
    const reads: Array<boolean | undefined> = [];
    const gate = yield* Deferred.make<void>();
    const client = {
      [WS_METHODS.serverRefreshProviders]: (input: { readonly fresh?: boolean }) =>
        Effect.andThen(
          Effect.sync(() => reads.push(input.fresh)),
          reads.length === 0 ? Deferred.await(gate) : Effect.void,
        ),
    } as unknown as WsRpcProtocolClient;
    const usage = yield* usageWith(client);
    const open = Stream.runHead(usage.limitSource(true));

    const automatic = yield* Effect.forkChild(open);
    yield* Effect.yieldNow;
    yield* usage.allowLimitsRefresh;
    const manual = yield* Effect.forkChild(open);
    yield* Effect.yieldNow;
    assert.deepStrictEqual(reads, [false]);

    yield* Deferred.succeed(gate, undefined);
    yield* Fiber.join(automatic);
    yield* Fiber.join(manual);
    assert.deepStrictEqual(reads, [false, true]);
  }),
);
