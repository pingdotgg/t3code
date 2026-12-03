import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import type { SandboxCapabilities } from "@t3tools/contracts/sandbox";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import * as SandboxProvider from "./SandboxProvider.ts";

const ENV_ID = EnvironmentId.make("env-sandbox-1");
const REF = {
  providerKind: "daytona_v2" as const,
  providerInstanceId: "org-acme-project",
  externalId: "sbx-1",
};

function makeFakeAdapter(overrides?: {
  readonly capabilities?: SandboxCapabilities;
  readonly onPause?: () => void;
}): SandboxProvider.SandboxProviderAdapter {
  const capabilities: SandboxCapabilities = overrides?.capabilities ?? {
    supportsPause: true,
    supportsResume: true,
    supportsPersistentStorage: true,
    supportsPrivateNetworking: true,
  };
  return {
    providerKind: "daytona_v2",
    capabilities,
    create: (request) =>
      Effect.succeed({
        environmentId: request.environmentId,
        ref: {
          providerKind: "daytona_v2",
          providerInstanceId: request.providerInstanceId,
          externalId: "sbx-created",
        },
        state: "running",
        capabilities,
        createdAt: "2026-12-03T12:00:00.000Z",
      }),
    wake: (request) =>
      Effect.succeed({
        environmentId: request.environmentId,
        ref: request.ref,
        state: "running",
        outcome: "woken",
        wokeAt: "2026-12-03T12:01:00.000Z",
      }),
    pause: (request) =>
      Effect.sync(() => {
        overrides?.onPause?.();
        return {
          environmentId: request.environmentId,
          ref: request.ref,
          state: "paused",
          pausedAt: "2026-12-03T12:02:00.000Z",
        };
      }),
    status: (request) =>
      Effect.succeed({
        environmentId: request.environmentId,
        ref: request.ref,
        state: "running",
        capabilities,
        updatedAt: "2026-12-03T12:03:00.000Z",
      }),
    destroy: (request) =>
      Effect.succeed({
        environmentId: request.environmentId,
        ref: request.ref,
        destroyed: true,
      }),
  };
}

describe("SandboxProvider dispatcher", () => {
  it.effect("routes lifecycle operations and declared capabilities to the matching adapter", () =>
    Effect.gen(function* () {
      const provider = yield* SandboxProvider.SandboxProvider;
      expect(provider.capabilities("daytona_v2")).toEqual({
        supportsPause: true,
        supportsResume: true,
        supportsPersistentStorage: true,
        supportsPrivateNetworking: true,
      });

      const created = yield* provider.create({
        environmentId: ENV_ID,
        providerKind: "daytona_v2",
        providerInstanceId: "org-acme-project",
      });
      expect(created.ref.externalId).toBe("sbx-created");

      const woken = yield* provider.wake({ environmentId: ENV_ID, ref: REF });
      expect(woken.outcome).toBe("woken");

      const paused = yield* provider.pause({ environmentId: ENV_ID, ref: REF });
      expect(paused.state).toBe("paused");

      const status = yield* provider.status({ environmentId: ENV_ID, ref: REF });
      expect(status.state).toBe("running");

      const destroyed = yield* provider.destroy({ environmentId: ENV_ID, ref: REF });
      expect(destroyed.destroyed).toBe(true);
    }).pipe(Effect.provide(SandboxProvider.layerDispatcher([makeFakeAdapter()]))),
  );

  it.effect("returns unsupported capabilities and typed errors when no adapter is registered", () =>
    Effect.gen(function* () {
      const provider = yield* SandboxProvider.SandboxProvider;
      expect(provider.capabilities("daytona_v2")).toEqual(
        SandboxProvider.UNSUPPORTED_SANDBOX_CAPABILITIES,
      );

      const createResult = yield* Effect.result(
        provider.create({
          environmentId: ENV_ID,
          providerKind: "daytona_v2",
          providerInstanceId: "org-acme-project",
        }),
      );
      expect(Result.isFailure(createResult)).toBe(true);
      if (Result.isFailure(createResult)) {
        expect(SandboxProvider.isSandboxProvisionError(createResult.failure)).toBe(true);
        expect(createResult.failure).toMatchObject({ operation: "create", reason: "unsupported" });
      }

      const wakeResult = yield* Effect.result(provider.wake({ environmentId: ENV_ID, ref: REF }));
      expect(Result.isFailure(wakeResult)).toBe(true);
      if (Result.isFailure(wakeResult)) {
        expect(SandboxProvider.isSandboxWakeError(wakeResult.failure)).toBe(true);
        expect(wakeResult.failure).toMatchObject({ reason: "unsupported" });
      }
    }).pipe(Effect.provide(SandboxProvider.layerDispatcher([]))),
  );

  it.effect("enforces declared supportsPause capability before calling adapter.pause", () => {
    let pauseCalled = false;
    const adapter = makeFakeAdapter({
      capabilities: {
        supportsPause: false,
        supportsResume: false,
        supportsPersistentStorage: true,
        supportsPrivateNetworking: true,
      },
      onPause: () => {
        pauseCalled = true;
      },
    });

    return Effect.gen(function* () {
      const provider = yield* SandboxProvider.SandboxProvider;
      const result = yield* Effect.result(provider.pause({ environmentId: ENV_ID, ref: REF }));

      expect(pauseCalled).toBe(false);
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(SandboxProvider.isSandboxProvisionError(result.failure)).toBe(true);
        expect(result.failure).toMatchObject({ operation: "pause", reason: "unsupported" });
      }
    }).pipe(Effect.provide(SandboxProvider.layerDispatcherEffect([Effect.succeed(adapter)])));
  });
});
