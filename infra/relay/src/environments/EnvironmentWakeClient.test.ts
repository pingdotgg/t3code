import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import { SandboxEnsureRpcError } from "@t3tools/contracts/sandbox";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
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

const rpcDown = () =>
  Effect.fail(
    new RpcClientError.RpcClientError({
      reason: new RpcClientError.RpcClientDefect({
        message: "service binding unavailable",
        cause: new Error("service binding unavailable"),
      }),
    }),
  );

const stalled: EnvironmentWakeClient.EnvironmentWakeRpcInvoker = {
  retainIdleTunnel: () => Effect.never,
  ensureSandbox: () => Effect.never,
  restartSandbox: () => Effect.never,
  deleteSandbox: () => Effect.never,
  keepSandboxAwake: () => Effect.never,
};

describe("EnvironmentWakeClient.layerRpc", () => {
  it.effect("asks the worker about sandbox environments only, and maps ensure errors", () => {
    const retentionAsked: Array<string> = [];
    const keptAwake: Array<string> = [];
    const rpcClient: EnvironmentWakeClient.EnvironmentWakeRpcInvoker = {
      retainIdleTunnel: (target) => {
        retentionAsked.push(target.environmentId);
        return target.userId === "user-rpc-down" ? rpcDown() : Effect.succeed(true);
      },
      ensureSandbox: (request) =>
        request.userId === "user-create-fails"
          ? Effect.fail(
              new SandboxEnsureRpcError({
                environmentId: "env-1",
                reason: "ensure_failed",
                detail: "quota",
              }),
            )
          : request.userId === "user-binding-rejects"
            ? Effect.die(new Error("service binding fetch rejected"))
            : Effect.succeed({ status: "ready", environmentId: EnvironmentId.make("env-1") }),
      restartSandbox: () => Effect.void,
      deleteSandbox: () => Effect.void,
      keepSandboxAwake: (request) => {
        keptAwake.push(request.userId);
        return request.userId === "user-rpc-down" ? rpcDown() : Effect.void;
      },
    };

    return Effect.gen(function* () {
      const wakeClient = yield* EnvironmentWakeClient.EnvironmentWakeClient;
      const sandbox = sandboxEnvironmentIdForUser("user-1");
      expect(yield* wakeClient.retainIdleTunnel({ userId: "user-1", environmentId: sandbox })).toBe(
        true,
      );
      expect(
        yield* wakeClient.retainIdleTunnel({ userId: "user-1", environmentId: "env-laptop" }),
      ).toBe(false);
      expect(
        yield* wakeClient.retainIdleTunnel({
          userId: "user-rpc-down",
          environmentId: sandboxEnvironmentIdForUser("user-rpc-down"),
        }),
      ).toBe(true);
      expect(retentionAsked).toEqual([sandbox, sandboxEnvironmentIdForUser("user-rpc-down")]);

      yield* wakeClient.keepSandboxAwake({ userId: "user-1", environmentId: sandbox });
      yield* wakeClient.keepSandboxAwake({ userId: "user-1", environmentId: "env-laptop" });
      // A keep-awake the worker misses is not the caller's failure.
      yield* wakeClient.keepSandboxAwake({
        userId: "user-rpc-down",
        environmentId: sandboxEnvironmentIdForUser("user-rpc-down"),
      });
      expect(keptAwake).toEqual(["user-1", "user-rpc-down"]);

      const sandboxes = yield* EnvironmentWakeClient.SandboxEnsureClient;
      expect(yield* sandboxes.ensureSandbox({ userId: "user-1", linked: true })).toEqual({
        status: "ready",
        environmentId: "env-1",
      });
      for (const [userId, reason] of [
        ["user-create-fails", "ensure_failed"],
        ["user-binding-rejects", "rpc_failed"],
      ] as const) {
        const failed = yield* Effect.result(
          sandboxes.ensureSandbox({ userId, linked: false, linkGrant: "grant-1" }),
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
          linkGrant: "grant-1",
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
          sandboxes.ensureSandbox({ userId: "user-1", linked: false, linkGrant: "grant-1" }),
        ),
      );
      yield* TestClock.adjust("60 seconds");
      const result = yield* Fiber.join(ensure);
      expect(Result.isFailure(result) && result.failure.reason).toBe("timed_out");
    }).pipe(Effect.provide(EnvironmentWakeClient.layerRpc(stalled))),
  );

  it.effect("retains the tunnel when the retention lookup stalls", () =>
    Effect.gen(function* () {
      const wakeClient = yield* EnvironmentWakeClient.EnvironmentWakeClient;
      const retained = yield* Effect.forkChild(
        wakeClient.retainIdleTunnel({
          userId: "user-1",
          environmentId: sandboxEnvironmentIdForUser("user-1"),
        }),
      );
      yield* TestClock.adjust("2 seconds");
      expect(yield* Fiber.join(retained)).toBe(true);
    }).pipe(Effect.provide(EnvironmentWakeClient.layerRpc(stalled))),
  );
});
