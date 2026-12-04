import type * as DaytonaV2 from "@alchemy.run/daytona-v2";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentWakeRpcError,
  EnvironmentWakeRpcs,
  type SandboxProviderRef,
} from "@t3tools/contracts/sandbox";
import type * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Schema from "effect/Schema";

import * as DaytonaV2SandboxPool from "../daytona/DaytonaV2SandboxPool.ts";
import * as DaytonaV2SandboxProvider from "../daytona/DaytonaV2SandboxProvider.ts";
import * as SandboxWakeWorker from "./SandboxWakeWorker.ts";

const SANDBOX_REF: SandboxProviderRef = {
  providerKind: "daytona_v2",
  providerInstanceId: "plana-prod-acme",
  externalId: "daytona-sbx-99",
};

const FAKE_RUNTIME_CONTEXT = {} as Alchemy.BaseRuntimeContext;
const isEnvironmentWakeRpcError = Schema.is(EnvironmentWakeRpcError);

const layerStaticSandboxRegistry = (entries: Readonly<Record<string, SandboxProviderRef>>) =>
  Layer.succeed(
    SandboxWakeWorker.EnvironmentSandboxRegistry,
    SandboxWakeWorker.EnvironmentSandboxRegistry.of({
      findByEnvironment: (target) =>
        target.environmentId === "env-lookup-fails"
          ? Effect.fail(
              new SandboxWakeWorker.EnvironmentSandboxRegistryError({
                environmentId: target.environmentId,
                cause: "daytona unavailable",
              }),
            )
          : Effect.succeed(
              Object.hasOwn(entries, target.environmentId)
                ? Option.some(entries[target.environmentId]!)
                : Option.none(),
            ),
    }),
  );

describe("SandboxWakeWorker", () => {
  it.effect(
    "round-trips EnvironmentWakeRpcs over RpcServer <-> RpcClient using DaytonaV2SandboxProvider",
    () => {
      let resumed = false;
      const fakeCreateSandboxClient = {
        get: (sandboxId: string) => {
          if (sandboxId === "missing-sbx") {
            return Effect.undefined;
          }
          return Effect.succeed({
            sandboxId,
            getSandbox: () =>
              Effect.succeed({
                id: sandboxId,
                status: resumed ? "running" : "paused",
              }),
            resumeSandbox: () =>
              Effect.sync(() => {
                resumed = true;
                return { id: sandboxId, status: "running" };
              }),
          });
        },
      } as unknown as DaytonaV2.CreateSandboxClient;

      const serverLayer = SandboxWakeWorker.layerEnvironmentWakeRpcHandlers.pipe(
        Layer.provide(
          layerStaticSandboxRegistry({
            "env-sandbox": SANDBOX_REF,
            "env-missing": { ...SANDBOX_REF, externalId: "missing-sbx" },
          }),
        ),
        Layer.provide(
          DaytonaV2SandboxProvider.layer.pipe(
            Layer.provide(
              DaytonaV2SandboxPool.layerCreateSandbox(
                fakeCreateSandboxClient,
                FAKE_RUNTIME_CONTEXT,
              ),
            ),
            Layer.provide(DaytonaV2SandboxProvider.layerDefaultConfig),
          ),
        ),
      );

      return Effect.gen(function* () {
        const httpHandler = yield* SandboxWakeWorker.makeSandboxWakeHttpEffect.pipe(
          Effect.provide(serverLayer),
        );

        const inMemoryHttpClient = HttpClient.make((request) =>
          Effect.gen(function* () {
            const body =
              request.body._tag === "Uint8Array" ? new Uint8Array(request.body.body) : undefined;
            const webRequest = new Request(request.url, {
              method: request.method,
              headers: request.headers,
              ...(body === undefined ? {} : { body }),
            });
            const serverResponse = yield* httpHandler.pipe(
              Effect.provideService(
                HttpServerRequest.HttpServerRequest,
                HttpServerRequest.fromWeb(webRequest),
              ),
              Effect.scoped,
            );
            return HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(serverResponse));
          }),
        );

        const clientProtocol = RpcClient.layerProtocolHttp({
          url: "https://sandbox-wake.internal/rpc",
        }).pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, inMemoryHttpClient)),
          // Same serialization as `Cloudflare.RpcWorker.bind`, the relay's real client.
          Layer.provide(RpcSerialization.layerNdjson),
        );

        const client = yield* RpcClient.make(EnvironmentWakeRpcs).pipe(
          Effect.provide(clientProtocol),
        );

        expect(yield* client.wake({ userId: "user-1", environmentId: "env-laptop" })).toEqual({
          outcome: "noop",
        });
        expect(
          yield* client.retainIdleTunnel({ userId: "user-1", environmentId: "env-laptop" }),
        ).toBe(false);

        expect(yield* client.wake({ userId: "user-1", environmentId: "env-lookup-fails" })).toEqual(
          { outcome: "noop" },
        );

        expect(
          yield* client.retainIdleTunnel({ userId: "user-1", environmentId: "env-sandbox" }),
        ).toBe(true);
        expect(yield* client.wake({ userId: "user-1", environmentId: "env-sandbox" })).toEqual({
          outcome: "woken",
        });
        expect(yield* client.wake({ userId: "user-1", environmentId: "env-sandbox" })).toEqual({
          outcome: "already_running",
        });

        const missingResult = yield* Effect.result(
          client.wake({ userId: "user-1", environmentId: "env-missing" }),
        );
        expect(Result.isFailure(missingResult)).toBe(true);
        if (Result.isFailure(missingResult)) {
          expect(isEnvironmentWakeRpcError(missingResult.failure)).toBe(true);
          expect(missingResult.failure).toMatchObject({
            environmentId: "env-missing",
            reason: "wake_failed",
          });
        }
      }).pipe(Effect.scoped);
    },
  );
});
