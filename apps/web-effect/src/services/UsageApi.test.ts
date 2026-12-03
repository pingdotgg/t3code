import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { WS_METHODS } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as EnvironmentsFixtures from "./Environments.test-fixtures.ts";
import * as ServerConfigFixtures from "./ServerConfig.test-fixtures.ts";
import * as T3Rpc from "./T3Rpc.ts";
import * as T3RpcFixtures from "./T3Rpc.test-fixtures.ts";
import * as UsageApi from "./UsageApi.ts";

it.effect("an automatic limits refresh waits 5 minutes after the last; Refresh doesn't", () =>
  Effect.gen(function* () {
    let refreshes = 0;
    const client = {
      [WS_METHODS.serverRefreshProviders]: () => Effect.sync(() => void (refreshes += 1)),
    } as unknown as WsRpcProtocolClient;
    const usage = yield* UsageApi.make().pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.effect(
            T3Rpc.T3Rpc,
            Effect.map(T3Rpc.T3Rpc, (rpc) => ({ ...rpc, client: Effect.succeed(client) })),
          ).pipe(Layer.provide(T3RpcFixtures.layerUnavailable)),
          EnvironmentsFixtures.makeMemory([]),
          ServerConfigFixtures.makeMemory(ServerConfigFixtures.serverConfig()),
        ),
      ),
    );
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
