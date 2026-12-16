import type { WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { EnvironmentId, GuestShareId, ThreadId, WS_METHODS } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { LinkedThreadsApi, layer as linkedThreadsLayer } from "./LinkedThreadsApi.ts";
import { OnboardingApi, layer as onboardingLayer } from "./OnboardingApi.ts";
import * as EnvironmentsFixtures from "./Environments.test-fixtures.ts";
import * as ServerConfigFixtures from "./ServerConfig.test-fixtures.ts";
import * as SettingsCoreFixtures from "./SettingsCoreApi.test-fixtures.ts";
import * as T3Rpc from "./T3Rpc.ts";
import * as T3RpcFixtures from "./T3Rpc.test-fixtures.ts";

const rpcWith = (overrides: Partial<T3Rpc.T3Rpc["Service"]>) =>
  Layer.effect(
    T3Rpc.T3Rpc,
    Effect.map(T3Rpc.T3Rpc, (rpc) => ({ ...rpc, ...overrides })),
  ).pipe(Layer.provide(T3RpcFixtures.layerUnavailable));

it.effect(
  "a linked thread asks its environment for compact items, deduped bodies and text deltas",
  () =>
    Effect.gen(function* () {
      const inputs: Array<unknown> = [];
      const client = {
        [WS_METHODS.peerLinksSubscribeThread]: (input: unknown) => {
          inputs.push(input);
          return Stream.empty;
        },
      } as unknown as WsRpcProtocolClient;
      const api = yield* LinkedThreadsApi.pipe(
        Effect.provide(
          linkedThreadsLayer.pipe(Layer.provide(rpcWith({ follow: (run) => run(client) }))),
        ),
      );
      yield* Stream.runDrain(
        api
          .follow({
            linkedEnvironmentId: EnvironmentId.make("linked"),
            threadId: ThreadId.make("thread-1"),
            previous: null,
          })
          .pipe(Stream.take(1)),
      );
      assert.deepStrictEqual(inputs, [
        {
          environmentId: "linked",
          threadId: "thread-1",
          // A first read retains no snapshot, so the environment sends one.
          ifSnapshotMatches: null,
          acceptCompactTurnItems: true,
          acceptDedupedBodies: true,
          acceptTextDeltas: true,
          acceptCompactItemBodies: true,
        },
      ]);
    }),
);

it.effect("the guest page reads compact ids, turn items and deduped bodies", () =>
  Effect.gen(function* () {
    const urls: Array<string> = [];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        urls.push(request.url);
        return HttpClientResponse.fromWeb(
          request,
          new Response(request.url.includes("/stream") ? "" : "{}", { status: 200 }),
        );
      }),
    ).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl("https://environment.test")));
    const api = yield* OnboardingApi.pipe(
      Effect.provide(
        onboardingLayer.pipe(
          Layer.provide(rpcWith({ http })),
          Layer.provide(SettingsCoreFixtures.layerMemory),
          Layer.provide(ServerConfigFixtures.layerMemory),
          Layer.provide(EnvironmentsFixtures.makeMemory([])),
          Layer.provide(Layer.mock(EnvironmentShells.EnvironmentShells, {})),
        ),
      ),
    );
    const shareId = GuestShareId.make("share");
    yield* api.guestHistory({ shareId, cursor: "c" }).pipe(Effect.ignore);
    const reading = yield* Effect.forkChild(Stream.runDrain(api.guestStream(shareId)));
    yield* TestClock.adjust("1 second");
    yield* Fiber.interrupt(reading);
    const stream = urls.find((url) => url.includes("/stream"));
    const history = urls.find((url) => url.includes("cursor=c"));
    assert.include(stream, "compactTurnItems=1&dedupeBodies=1&compactIds=1");
    assert.include(history, "compactIds=1");
  }),
);
