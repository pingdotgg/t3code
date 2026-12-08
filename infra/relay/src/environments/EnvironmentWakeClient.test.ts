import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import { EnvironmentWakeRpcError, SandboxEnsureRpcError } from "@t3tools/contracts/sandbox";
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
  it.effect("forwards outcomes, maps wake errors, skips an unreachable worker", () => {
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
        if (target.environmentId === "env-binding-rejects") {
          return Effect.die(new Error("service binding fetch rejected"));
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
      ensureSandbox: (request) =>
        request.userId === "user-create-fails"
          ? Effect.fail(
              new SandboxEnsureRpcError({
                environmentId: "env-1",
                reason: "create_failed",
                detail: "quota",
              }),
            )
          : request.userId === "user-binding-rejects"
            ? Effect.die(new Error("service binding fetch rejected"))
            : Effect.succeed({ status: "ready", environmentId: EnvironmentId.make("env-1") }),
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

      expect(yield* wakeClient.wake({ userId: "user-1", environmentId: "env-rpc-down" })).toEqual({
        outcome: "noop",
      });
      expect(
        yield* wakeClient.wake({ userId: "user-1", environmentId: "env-binding-rejects" }),
      ).toEqual({ outcome: "noop" });

      expect(
        yield* wakeClient.retainIdleTunnel({ userId: "user-1", environmentId: "env-sandbox" }),
      ).toBe(true);
      expect(
        yield* wakeClient.retainIdleTunnel({ userId: "user-1", environmentId: "env-laptop" }),
      ).toBe(false);
      expect(
        yield* wakeClient.retainIdleTunnel({ userId: "user-1", environmentId: "env-rpc-down" }),
      ).toBe(true);

      const sandboxes = yield* EnvironmentWakeClient.SandboxEnsureClient;
      expect(yield* sandboxes.ensureSandbox({ userId: "user-1", linked: true })).toEqual({
        status: "ready",
        environmentId: "env-1",
      });
      for (const [userId, reason] of [
        ["user-create-fails", "create_failed"],
        ["user-binding-rejects", "rpc_failed"],
      ] as const) {
        const failed = yield* Effect.result(
          sandboxes.ensureSandbox({ userId, linked: false, email: "owner@example.com" }),
        );
        expect(Result.isFailure(failed) && failed.failure.reason).toBe(reason);
      }
    }).pipe(Effect.provide(EnvironmentWakeClient.layerRpc(rpcClient)));
  });

  it.effect("answers unavailable on a relay without a wake worker", () =>
    Effect.gen(function* () {
      const sandboxes = yield* EnvironmentWakeClient.SandboxEnsureClient;
      expect(
        yield* sandboxes.ensureSandbox({
          userId: "user-1",
          linked: false,
          email: "owner@example.com",
        }),
      ).toEqual({
        status: "unavailable",
      });
    }).pipe(Effect.provide(EnvironmentWakeClient.layerNoop)),
  );

  it.effect("fails an ensure that outlasts its deadline", () =>
    Effect.gen(function* () {
      const sandboxes = yield* EnvironmentWakeClient.SandboxEnsureClient;
      const ensure = yield* Effect.forkChild(
        Effect.result(
          sandboxes.ensureSandbox({ userId: "user-1", linked: false, email: "owner@example.com" }),
        ),
      );
      yield* TestClock.adjust("60 seconds");
      const result = yield* Fiber.join(ensure);
      expect(Result.isFailure(result) && result.failure.reason).toBe("timed_out");
    }).pipe(
      Effect.provide(
        EnvironmentWakeClient.layerRpc({
          wake: () => Effect.never,
          retainIdleTunnel: () => Effect.never,
          ensureSandbox: () => Effect.never,
        }),
      ),
    ),
  );

  it.effect("connects without a wake when the wake RPC stalls", () =>
    Effect.gen(function* () {
      const wakeClient = yield* EnvironmentWakeClient.EnvironmentWakeClient;
      const wake = yield* Effect.forkChild(
        wakeClient.wake({ userId: "user-1", environmentId: "env-stalled" }),
      );
      yield* TestClock.adjust("14 seconds");
      expect(yield* Fiber.join(wake)).toEqual({ outcome: "noop" });
    }).pipe(
      Effect.provide(
        EnvironmentWakeClient.layerRpc({
          wake: () => Effect.never,
          retainIdleTunnel: () => Effect.never,
          ensureSandbox: () => Effect.never,
        }),
      ),
    ),
  );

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
          ensureSandbox: () => Effect.never,
        }),
      ),
    ),
  );
});
