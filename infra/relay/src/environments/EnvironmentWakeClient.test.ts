import { describe, expect, it } from "@effect/vitest";
import { EnvironmentWakeRpcError } from "@t3tools/contracts/sandbox";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentWakeClient from "./EnvironmentWakeClient.ts";

// Compile-time check: the exact RpcClient returned by `Cloudflare.RpcWorker.bind(...)` fits `layerRpc`.
const _assertRpcClientCompatible = (client: EnvironmentWakeClient.EnvironmentWakeRpcClient) =>
  EnvironmentWakeClient.layerRpc(client);
void _assertRpcClientCompatible;

describe("EnvironmentWakeClient.layerRpc", () => {
  it.effect("forwards wake outcomes and maps RPC errors to EnvironmentWakeError", () => {
    const rpcClient: EnvironmentWakeClient.EnvironmentWakeRpcInvoker = {
      wake: (target) => {
        if (target.environmentId === "env-timeout") {
          return Effect.fail(
            new EnvironmentWakeRpcError({
              environmentId: target.environmentId,
              reason: "wake_timed_out",
              detail: "timed out",
            }),
          );
        }
        if (target.environmentId === "env-rpc-down") {
          return Effect.fail(
            new RpcClientError.RpcClientError({
              reason: new RpcClientError.RpcClientDefect({
                message: "service binding unavailable",
                cause: new Error("service binding unavailable"),
              }),
            }),
          );
        }
        return Effect.succeed({ outcome: "woken" });
      },
      retainIdleTunnel: (target) =>
        target.environmentId === "env-rpc-down"
          ? Effect.fail(
              new RpcClientError.RpcClientError({
                reason: new RpcClientError.RpcClientDefect({
                  message: "service binding unavailable",
                  cause: new Error("service binding unavailable"),
                }),
              }),
            )
          : Effect.succeed(target.environmentId === "env-sandbox"),
    };

    return Effect.gen(function* () {
      const wakeClient = yield* EnvironmentWakeClient.EnvironmentWakeClient;

      expect(yield* wakeClient.wake({ userId: "user-1", environmentId: "env-sandbox" })).toEqual({
        outcome: "woken",
      });

      const timedOut = yield* Effect.result(
        wakeClient.wake({ userId: "user-1", environmentId: "env-timeout" }),
      );
      expect(Result.isFailure(timedOut)).toBe(true);
      if (Result.isFailure(timedOut)) {
        expect(timedOut.failure).toMatchObject({
          environmentId: "env-timeout",
          reason: "wake_timed_out",
        });
      }

      const rpcDown = yield* Effect.result(
        wakeClient.wake({ userId: "user-1", environmentId: "env-rpc-down" }),
      );
      expect(Result.isFailure(rpcDown)).toBe(true);
      if (Result.isFailure(rpcDown)) {
        expect(rpcDown.failure).toMatchObject({
          environmentId: "env-rpc-down",
          reason: "wake_failed",
        });
      }

      expect(
        yield* wakeClient.retainIdleTunnel({ userId: "user-1", environmentId: "env-sandbox" }),
      ).toBe(true);
      expect(
        yield* wakeClient.retainIdleTunnel({ userId: "user-1", environmentId: "env-laptop" }),
      ).toBe(false);
      expect(
        yield* wakeClient.retainIdleTunnel({ userId: "user-1", environmentId: "env-rpc-down" }),
      ).toBe(true);
    }).pipe(Effect.provide(EnvironmentWakeClient.layerRpc(rpcClient)));
  });

  it.effect("retains the tunnel when the retention lookup stalls", () =>
    Effect.gen(function* () {
      const wakeClient = yield* EnvironmentWakeClient.EnvironmentWakeClient;
      const retained = yield* Effect.forkChild(
        wakeClient.retainIdleTunnel({ userId: "user-1", environmentId: "env-stalled" }),
      );
      yield* TestClock.adjust("2 seconds");
      expect(yield* Fiber.join(retained)).toBe(true);
    }).pipe(
      Effect.provide(
        EnvironmentWakeClient.layerRpc({
          wake: () => Effect.never,
          retainIdleTunnel: () => Effect.never,
        }),
      ),
    ),
  );
});
