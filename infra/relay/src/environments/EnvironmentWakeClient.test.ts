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

// Compile-time check: an `EnvironmentWakeRpcs` RpcClient fits `layerRpc`.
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

const stalled: EnvironmentWakeClient.EnvironmentWakeRpcClient = {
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
    const rpcClient: EnvironmentWakeClient.EnvironmentWakeRpcClient = {
      retainIdleTunnel: (target) => {
        retentionAsked.push(target.environmentId);
        if (target.userId === "user-binding-rejects") {
          return Effect.die(new Error("service binding fetch rejected"));
        }
        return target.userId === "user-rpc-down" ? rpcDown() : Effect.succeed(true);
      },
      ensureSandbox: (request) =>
        request.userId === "user-create-fails"
          ? Effect.fail(
              new SandboxEnsureRpcError({
                environmentId: "env-1",
                reason: "ensure_failed",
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
        yield* wakeClient.retainIdleTunnel({
          userId: "user-1",
          environmentId: EnvironmentId.make("env-laptop"),
        }),
      ).toBe(false);
      expect(
        yield* wakeClient.retainIdleTunnel({
          userId: "user-rpc-down",
          environmentId: sandboxEnvironmentIdForUser("user-rpc-down"),
        }),
      ).toBe(true);
      expect(
        yield* wakeClient.retainIdleTunnel({
          userId: "user-binding-rejects",
          environmentId: sandboxEnvironmentIdForUser("user-binding-rejects"),
        }),
      ).toBe(true);
      expect(retentionAsked).toEqual([
        sandbox,
        sandboxEnvironmentIdForUser("user-rpc-down"),
        sandboxEnvironmentIdForUser("user-binding-rejects"),
      ]);

      yield* wakeClient.keepSandboxAwake({ userId: "user-1", environmentId: sandbox });
      yield* wakeClient.keepSandboxAwake({
        userId: "user-1",
        environmentId: EnvironmentId.make("env-laptop"),
      });
      // A keep-awake the worker misses is not the caller's failure.
      yield* wakeClient.keepSandboxAwake({
        userId: "user-rpc-down",
        environmentId: sandboxEnvironmentIdForUser("user-rpc-down"),
      });
      expect(keptAwake).toEqual(["user-1", "user-rpc-down"]);

      expect(yield* wakeClient.ensureSandbox({ userId: "user-1", linked: true })).toEqual({
        status: "ready",
        environmentId: "env-1",
      });
      for (const [userId, reason] of [
        ["user-create-fails", "ensure_failed"],
        ["user-binding-rejects", "rpc_failed"],
      ] as const) {
        const failed = yield* Effect.result(
          wakeClient.ensureSandbox({
            userId,
            orgId: "org_acme",
            linked: false,
            linkGrant: "grant-1",
          }),
        );
        expect(Result.isFailure(failed) && failed.failure.reason).toBe(reason);
      }
    }).pipe(Effect.provide(EnvironmentWakeClient.layerRpc(rpcClient)));
  });

  it.effect("fails an ensure that outlasts its deadline", () =>
    Effect.gen(function* () {
      const sandboxes = yield* EnvironmentWakeClient.EnvironmentWakeClient;
      const ensure = yield* Effect.forkChild(
        Effect.result(
          sandboxes.ensureSandbox({
            userId: "user-1",
            orgId: "org_acme",
            linked: false,
            linkGrant: "grant-1",
          }),
        ),
      );
      yield* TestClock.adjust("60 seconds");
      const result = yield* Fiber.join(ensure);
      expect(Result.isFailure(result) && result.failure.reason).toBe("timed_out");
    }).pipe(Effect.provide(EnvironmentWakeClient.layerRpc(stalled))),
  );

  it.effect("finishes best-effort keep-awake before the HTTP deadline when the worker stalls", () =>
    Effect.gen(function* () {
      const client = yield* EnvironmentWakeClient.EnvironmentWakeClient;
      const kept = yield* Effect.forkChild(
        client.keepSandboxAwake({
          userId: "user-1",
          environmentId: sandboxEnvironmentIdForUser("user-1"),
        }),
      );
      yield* TestClock.adjust("6 seconds");
      expect(kept.pollUnsafe()?._tag).toBe("Success");
      expect(yield* Fiber.join(kept)).toBeUndefined();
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
