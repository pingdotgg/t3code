import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import { SandboxEnsureRpcError } from "@t3tools/contracts/sandbox";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentLinks from "./EnvironmentLinks.ts";
import * as RelayPolicyProxy from "./RelayPolicyProxy.ts";
import * as RelaySandboxes from "./RelaySandboxes.ts";

// Compile-time check: a `SandboxRpcClient` fits `layerRpc`.
const _assertRpcClientCompatible = (client: RelaySandboxes.SandboxRpcClient) =>
  RelaySandboxes.layerRpc(client);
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

const stalled: RelaySandboxes.SandboxRpcClient = {
  ensureSandbox: () => Effect.never,
  restartSandbox: () => Effect.never,
  deleteSandbox: () => Effect.never,
  keepSandboxAwake: () => Effect.never,
};

describe("RelaySandboxes.layerRpc", () => {
  it.effect("asks the worker about sandbox environments only, and maps ensure errors", () => {
    const keptAwake: Array<string> = [];
    const rpcClient: RelaySandboxes.SandboxRpcClient = {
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
      const sandboxes = yield* RelaySandboxes.SandboxClient;
      const sandbox = sandboxEnvironmentIdForUser("user-1");

      yield* sandboxes.keepSandboxAwake({ userId: "user-1", environmentId: sandbox });
      yield* sandboxes.keepSandboxAwake({
        userId: "user-1",
        environmentId: EnvironmentId.make("env-laptop"),
      });
      // A keep-awake the worker misses is not the caller's failure.
      yield* sandboxes.keepSandboxAwake({
        userId: "user-rpc-down",
        environmentId: sandboxEnvironmentIdForUser("user-rpc-down"),
      });
      expect(keptAwake).toEqual(["user-1", "user-rpc-down"]);

      expect(yield* sandboxes.ensureSandbox({ userId: "user-1", linked: true })).toEqual({
        status: "ready",
        environmentId: "env-1",
      });
      for (const [userId, reason] of [
        ["user-create-fails", "ensure_failed"],
        ["user-binding-rejects", "rpc_failed"],
      ] as const) {
        const failed = yield* Effect.result(
          sandboxes.ensureSandbox({
            userId,
            orgId: "org_acme",
            linked: false,
            linkGrant: "grant-1",
          }),
        );
        expect(Result.isFailure(failed) && failed.failure.reason).toBe(reason);
      }
    }).pipe(Effect.provide(RelaySandboxes.layerRpc(rpcClient)));
  });

  it.effect("fails an ensure that outlasts its deadline", () =>
    Effect.gen(function* () {
      const sandboxes = yield* RelaySandboxes.SandboxClient;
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
    }).pipe(Effect.provide(RelaySandboxes.layerRpc(stalled))),
  );

  it.effect("finishes best-effort keep-awake before the HTTP deadline when the worker stalls", () =>
    Effect.gen(function* () {
      const client = yield* RelaySandboxes.SandboxClient;
      const kept = yield* Effect.forkChild(
        client.keepSandboxAwake({
          userId: "user-1",
          environmentId: sandboxEnvironmentIdForUser("user-1"),
        }),
      );
      yield* TestClock.adjust("6 seconds");
      expect(kept.pollUnsafe()?._tag).toBe("Success");
      expect(yield* Fiber.join(kept)).toBeUndefined();
    }).pipe(Effect.provide(RelaySandboxes.layerRpc(stalled))),
  );
});

describe("RelaySandboxes.getHostPolicy", () => {
  it.effect(
    "matches only the sandbox owner and passes selectedOrgId without single-owner fallback",
    () => {
      const seenPolicyCalls: Array<{
        readonly userId: string;
        readonly selectedOrgId?: string | null | undefined;
        readonly ifNoneMatch?: string | undefined;
      }> = [];
      const sandboxUser = "user-sandbox";
      const sandboxEnvId = sandboxEnvironmentIdForUser(sandboxUser);
      const laptopEnvId = EnvironmentId.make("env-laptop");

      const runWithOwners = (
        environmentId: EnvironmentId,
        owners: ReadonlyArray<{
          readonly userId: string;
          readonly environmentId: EnvironmentId;
          readonly selectedOrgId?: string | null;
        }>,
      ) =>
        RelaySandboxes.getHostPolicy({
          environmentId,
          environmentPublicKey: "env-pk",
          ifNoneMatch: '"etag-1"',
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(EnvironmentLinks.EnvironmentLinks, {
                findActiveManagedForEnvironment: () =>
                  Effect.succeed(
                    owners.map((owner) => ({
                      userId: owner.userId,
                      environmentId: owner.environmentId,
                      label: "Env",
                      endpoint: {
                        httpBaseUrl: "https://env.example.test/",
                        wsBaseUrl: "wss://env.example.test/ws",
                        providerKind: "cloudflare_tunnel" as const,
                      },
                      environmentPublicKey: "env-pk",
                      selectedOrgId: owner.selectedOrgId ?? null,
                      linkedAt: "2026-01-01T00:00:00.000Z",
                      holdWebhooksWhileOffline: false,
                    })),
                  ),
              }),
              Layer.succeed(RelayPolicyProxy.RelayPolicyProxy, {
                getForUser: (input) =>
                  Effect.sync(() => {
                    seenPolicyCalls.push(input);
                    return {
                      _tag: "Loaded" as const,
                      status: 200,
                      body: '{"schemaVersion":1,"organization":"org_beta"}',
                      etag: '"etag-2"',
                    };
                  }),
              }),
            ),
          ),
        );

      return Effect.gen(function* () {
        // Non-sandbox environment (even with 1 owner) returns NotFound — no fallback.
        expect(
          yield* runWithOwners(laptopEnvId, [
            { userId: sandboxUser, environmentId: laptopEnvId, selectedOrgId: "org_beta" },
          ]),
        ).toEqual({ _tag: "NotFound" });
        expect(seenPolicyCalls).toEqual([]);

        // Sandbox environment matches owner and passes selectedOrgId.
        expect(
          yield* runWithOwners(sandboxEnvId, [
            { userId: "other-user", environmentId: sandboxEnvId, selectedOrgId: "org_other" },
            { userId: sandboxUser, environmentId: sandboxEnvId, selectedOrgId: "org_beta" },
          ]),
        ).toEqual({
          _tag: "Loaded",
          status: 200,
          body: '{"schemaVersion":1,"organization":"org_beta"}',
          etag: '"etag-2"',
        });
        expect(seenPolicyCalls).toEqual([
          { userId: sandboxUser, selectedOrgId: "org_beta", ifNoneMatch: '"etag-1"' },
        ]);
      });
    },
  );
});

describe("RelaySandboxes.keepAwake", () => {
  it.effect("forwards keep-awake only for matching sandbox owners", () => {
    const kept: Array<string> = [];
    const sandboxEnvId = sandboxEnvironmentIdForUser("user-sandbox");
    return RelaySandboxes.keepAwake({
      environmentId: sandboxEnvId,
      environmentPublicKey: "env-pk",
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {
            findActiveManagedForEnvironment: () =>
              Effect.succeed([
                {
                  userId: "other-user",
                  environmentId: sandboxEnvId,
                  label: "Other",
                  endpoint: {
                    httpBaseUrl: "https://env.example.test/",
                    wsBaseUrl: "wss://env.example.test/ws",
                    providerKind: "cloudflare_tunnel" as const,
                  },
                  environmentPublicKey: "env-pk",
                  linkedAt: "2026-01-01T00:00:00.000Z",
                  holdWebhooksWhileOffline: false,
                },
                {
                  userId: "user-sandbox",
                  environmentId: sandboxEnvId,
                  label: "Sandbox",
                  endpoint: {
                    httpBaseUrl: "https://env.example.test/",
                    wsBaseUrl: "wss://env.example.test/ws",
                    providerKind: "cloudflare_tunnel" as const,
                  },
                  environmentPublicKey: "env-pk",
                  linkedAt: "2026-01-01T00:00:00.000Z",
                  holdWebhooksWhileOffline: false,
                },
              ]),
          }),
          Layer.mock(RelaySandboxes.SandboxClient, {
            available: true,
            keepSandboxAwake: (target) =>
              Effect.sync(() => {
                kept.push(target.userId);
              }),
          }),
        ),
      ),
      Effect.tap(() => Effect.sync(() => expect(kept).toEqual(["user-sandbox"]))),
    );
  });
});
