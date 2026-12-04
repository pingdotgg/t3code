import type * as DaytonaV2 from "@alchemy.run/daytona-v2";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import type * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import * as SandboxProvider from "../SandboxProvider.ts";
import * as DaytonaV2SandboxPool from "./DaytonaV2SandboxPool.ts";
import * as DaytonaV2SandboxProvider from "./DaytonaV2SandboxProvider.ts";

const ENV_ID = EnvironmentId.make("env-daytona-1");
const REF = {
  providerKind: "daytona_v2" as const,
  providerInstanceId: "plana-prod-acme",
  externalId: "daytona-sbx-42",
};

const FAKE_RUNTIME_CONTEXT = {} as Alchemy.BaseRuntimeContext;

function makeSandboxHandle(
  sandboxId: string,
  overrides: {
    readonly regionId?: string;
    readonly getSandbox?: (input?: {
      readonly wait?: string;
      readonly timeout_ms?: number;
    }) => Effect.Effect<{
      readonly id: string;
      readonly status: string;
      readonly region_id?: string;
      readonly updated_at?: string;
    }>;
    readonly resumeSandbox?: () => Effect.Effect<{ readonly id: string; readonly status: string }>;
    readonly startSandbox?: () => Effect.Effect<{ readonly id: string; readonly status: string }>;
    readonly pauseSandbox?: () => Effect.Effect<{ readonly id: string; readonly status: string }>;
  } = {},
): DaytonaV2.ScopedDaytonaV2Sandbox {
  return {
    sandboxId,
    name: sandboxId,
    regionId: overrides.regionId ?? "us-east-ash-1",
    toolboxProxyUrl: undefined,
    getSandbox:
      overrides.getSandbox ?? (() => Effect.succeed({ id: sandboxId, status: "running" })),
    resumeSandbox:
      overrides.resumeSandbox ?? (() => Effect.succeed({ id: sandboxId, status: "running" })),
    startSandbox:
      overrides.startSandbox ?? (() => Effect.succeed({ id: sandboxId, status: "running" })),
    pauseSandbox:
      overrides.pauseSandbox ?? (() => Effect.succeed({ id: sandboxId, status: "pausing" })),
  } as unknown as DaytonaV2.ScopedDaytonaV2Sandbox;
}

function makeFakeCreateSandboxClient(overrides: {
  readonly create?: (
    input?: DaytonaV2.CreateSandboxInput,
  ) => Effect.Effect<DaytonaV2.ScopedDaytonaV2Sandbox>;
  readonly get?: (sandboxId: string) => Effect.Effect<DaytonaV2.ScopedDaytonaV2Sandbox | undefined>;
  readonly delete?: (sandboxId: string) => Effect.Effect<void, unknown>;
}): DaytonaV2.CreateSandboxClient {
  return {
    create: overrides.create ?? (() => Effect.die("unused create")),
    createMacos: () => Effect.die("unused createMacos"),
    createFromSnapshot: () => Effect.die("unused createFromSnapshot"),
    get: overrides.get ?? (() => Effect.die("unused get")),
    list: () => Effect.die("unused list"),
    search: () => Effect.die("unused search"),
    waitMany: () => Effect.die("unused waitMany"),
    connectEvents: () => Effect.die("unused connectEvents"),
    delete: overrides.delete ?? (() => Effect.die("unused delete")),
  } as unknown as DaytonaV2.CreateSandboxClient;
}

function layerProviderTest(
  client: DaytonaV2.CreateSandboxClient,
  configOverrides: Partial<DaytonaV2SandboxProvider.DaytonaV2ProviderOptions> = {},
) {
  return DaytonaV2SandboxProvider.layer.pipe(
    Layer.provide(DaytonaV2SandboxPool.layerCreateSandbox(client, FAKE_RUNTIME_CONTEXT)),
    Layer.provide(DaytonaV2SandboxProvider.layerConfig(configOverrides)),
  );
}

describe("DaytonaV2SandboxProvider", () => {
  it.effect(
    "creates private, persistent, pause-on-idle sandboxes via DaytonaV2.CreateSandboxClient",
    () => {
      const received: Array<DaytonaV2.CreateSandboxInput | undefined> = [];
      const client = makeFakeCreateSandboxClient({
        create: (input) =>
          Effect.sync(() => {
            received.push(input);
            return makeSandboxHandle("daytona-sbx-new", {
              regionId: input?.region_id ?? "us-east-ash-1",
            });
          }),
      });

      return Effect.gen(function* () {
        const provider = yield* SandboxProvider.SandboxProvider;
        const result = yield* provider.create({
          environmentId: ENV_ID,
          providerKind: "daytona_v2",
          providerInstanceId: "plana-prod-acme",
          labels: { org: "acme" },
        });

        expect(received).toHaveLength(1);
        expect(received[0]).toMatchObject({
          name: "env-daytona-1",
          region_id: "us-east-ash-1",
          ports: [],
          persistent: true,
          lifecycle_policy: {
            idle_expiry_seconds: DaytonaV2SandboxProvider.DAYTONA_V2_DEFAULT_IDLE_TIMEOUT_SECONDS,
            on_idle_timeout: "pause",
            on_timeout: "pause",
            timeout_seconds:
              DaytonaV2SandboxProvider.DAYTONA_V2_DEFAULT_MAX_SESSION_TIMEOUT_SECONDS,
            wake_on_request: false,
          },
          labels: {
            org: "acme",
            "t3.environment_id": "env-daytona-1",
          },
        });
        expect(result).toMatchObject({
          environmentId: ENV_ID,
          ref: {
            providerKind: "daytona_v2",
            providerInstanceId: "plana-prod-acme",
            externalId: "daytona-sbx-new",
          },
          state: "running",
          capabilities: DaytonaV2SandboxProvider.DAYTONA_V2_CAPABILITIES,
          region: "us-east-ash-1",
        });
      }).pipe(Effect.provide(layerProviderTest(client)));
    },
  );

  it.effect("returns already_running on wake without issuing resume or start", () => {
    let resumeCalls = 0;
    let startCalls = 0;
    const handle = makeSandboxHandle(REF.externalId, {
      getSandbox: () => Effect.succeed({ id: REF.externalId, status: "running" }),
      resumeSandbox: () =>
        Effect.sync(() => {
          resumeCalls += 1;
          return { id: REF.externalId, status: "running" };
        }),
      startSandbox: () =>
        Effect.sync(() => {
          startCalls += 1;
          return { id: REF.externalId, status: "running" };
        }),
    });
    const client = makeFakeCreateSandboxClient({
      get: () => Effect.succeed(handle),
    });

    return Effect.gen(function* () {
      const provider = yield* SandboxProvider.SandboxProvider;
      const result = yield* provider.wake({ environmentId: ENV_ID, ref: REF });
      expect(result).toMatchObject({
        environmentId: ENV_ID,
        ref: REF,
        state: "running",
        outcome: "already_running",
      });
      expect(resumeCalls).toBe(0);
      expect(startCalls).toBe(0);
    }).pipe(Effect.provide(layerProviderTest(client)));
  });

  it.effect("resumes a paused sandbox and waits until running", () => {
    const statuses: Array<DaytonaV2SandboxProvider.DaytonaV2SandboxStatus> = [
      "paused",
      "booting",
      "running",
    ];
    let getCalls = 0;
    let resumeCalls = 0;
    const seenWaitOptions: Array<
      { readonly wait?: string; readonly timeout_ms?: number } | undefined
    > = [];
    const handle = makeSandboxHandle(REF.externalId, {
      getSandbox: (options) =>
        Effect.sync(() => {
          seenWaitOptions.push(options);
          const status = statuses[Math.min(getCalls, statuses.length - 1)]!;
          getCalls += 1;
          return { id: REF.externalId, status };
        }),
      resumeSandbox: () =>
        Effect.sync(() => {
          resumeCalls += 1;
          return { id: REF.externalId, status: "booting" };
        }),
    });
    const client = makeFakeCreateSandboxClient({
      get: () => Effect.succeed(handle),
    });

    return Effect.gen(function* () {
      const provider = yield* SandboxProvider.SandboxProvider;
      const fiber = yield* Effect.forkChild(provider.wake({ environmentId: ENV_ID, ref: REF }));
      yield* TestClock.adjust("200 millis");
      const result = yield* Fiber.join(fiber);

      expect(resumeCalls).toBe(1);
      expect(getCalls).toBe(3);
      expect(seenWaitOptions[0]).toBeUndefined();
      expect(seenWaitOptions[1]).toEqual({ wait: "running", timeout_ms: 30_000 });
      expect(result).toMatchObject({
        environmentId: ENV_ID,
        ref: REF,
        state: "running",
        outcome: "woken",
      });
    }).pipe(Effect.provide(layerProviderTest(client, { wakePollIntervalMs: 200 })));
  });

  it.effect("starts a stopped sandbox and waits for pausing sandboxes before resuming", () => {
    let startCalls = 0;
    const stoppedClient = makeFakeCreateSandboxClient({
      get: () =>
        Effect.succeed(
          makeSandboxHandle(REF.externalId, {
            getSandbox: () => Effect.succeed({ id: REF.externalId, status: "stopped" }),
            startSandbox: () =>
              Effect.sync(() => {
                startCalls += 1;
                return { id: REF.externalId, status: "running" };
              }),
          }),
        ),
    });

    const pausingStatuses: Array<DaytonaV2SandboxProvider.DaytonaV2SandboxStatus> = [
      "pausing",
      "paused",
    ];
    let pausingGetCalls = 0;
    let pausingResumeCalls = 0;
    const pausingClient = makeFakeCreateSandboxClient({
      get: () =>
        Effect.succeed(
          makeSandboxHandle(REF.externalId, {
            getSandbox: () =>
              Effect.sync(() => {
                const status =
                  pausingStatuses[Math.min(pausingGetCalls, pausingStatuses.length - 1)]!;
                pausingGetCalls += 1;
                return { id: REF.externalId, status };
              }),
            resumeSandbox: () =>
              Effect.sync(() => {
                pausingResumeCalls += 1;
                return { id: REF.externalId, status: "running" };
              }),
          }),
        ),
    });

    return Effect.gen(function* () {
      const started = yield* Effect.gen(function* () {
        const provider = yield* SandboxProvider.SandboxProvider;
        return yield* provider.wake({ environmentId: ENV_ID, ref: REF });
      }).pipe(Effect.provide(layerProviderTest(stoppedClient)));
      expect(startCalls).toBe(1);
      expect(started.outcome).toBe("woken");

      const resumedFiber = yield* Effect.forkChild(
        Effect.gen(function* () {
          const provider = yield* SandboxProvider.SandboxProvider;
          return yield* provider.wake({ environmentId: ENV_ID, ref: REF });
        }).pipe(Effect.provide(layerProviderTest(pausingClient, { wakePollIntervalMs: 200 }))),
      );
      yield* TestClock.adjust("200 millis");
      const resumed = yield* Fiber.join(resumedFiber);
      expect(pausingResumeCalls).toBe(1);
      expect(resumed.outcome).toBe("woken");
    });
  });

  it.effect("fails wake with timeout when the read before the resume stalls", () => {
    const client = makeFakeCreateSandboxClient({ get: () => Effect.never });

    return Effect.gen(function* () {
      const provider = yield* SandboxProvider.SandboxProvider;
      const fiber = yield* Effect.forkChild(
        Effect.result(provider.wake({ environmentId: ENV_ID, ref: REF, timeoutMs: 500 })),
      );
      yield* TestClock.adjust("500 millis");
      const result = yield* Fiber.join(fiber);

      expect(Result.isFailure(result) && result.failure).toMatchObject({ reason: "timeout" });
    }).pipe(Effect.provide(layerProviderTest(client)));
  });

  it.effect("fails wake with timeout when sandbox never reaches running", () => {
    const client = makeFakeCreateSandboxClient({
      get: () =>
        Effect.succeed(
          makeSandboxHandle(REF.externalId, {
            getSandbox: () => Effect.succeed({ id: REF.externalId, status: "paused" }),
            resumeSandbox: () => Effect.succeed({ id: REF.externalId, status: "booting" }),
          }),
        ),
    });

    return Effect.gen(function* () {
      const provider = yield* SandboxProvider.SandboxProvider;
      const fiber = yield* Effect.forkChild(
        Effect.result(provider.wake({ environmentId: ENV_ID, ref: REF, timeoutMs: 500 })),
      );
      yield* TestClock.adjust("200 millis");
      yield* TestClock.adjust("200 millis");
      yield* TestClock.adjust("200 millis");
      const result = yield* Fiber.join(fiber);

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(SandboxProvider.isSandboxWakeError(result.failure)).toBe(true);
        expect(result.failure).toMatchObject({ reason: "timeout" });
      }
    }).pipe(Effect.provide(layerProviderTest(client, { wakePollIntervalMs: 200 })));
  });

  it.effect(
    "fails wake with invalid_state for failed sandboxes and SandboxNotFoundError when missing",
    () => {
      const failedClient = makeFakeCreateSandboxClient({
        get: () =>
          Effect.succeed(
            makeSandboxHandle(REF.externalId, {
              getSandbox: () => Effect.succeed({ id: REF.externalId, status: "failed" }),
            }),
          ),
      });
      const missingClient = makeFakeCreateSandboxClient({
        get: () => Effect.undefined,
      });

      return Effect.gen(function* () {
        const invalidState = yield* Effect.gen(function* () {
          const provider = yield* SandboxProvider.SandboxProvider;
          return yield* Effect.result(provider.wake({ environmentId: ENV_ID, ref: REF }));
        }).pipe(Effect.provide(layerProviderTest(failedClient)));

        expect(Result.isFailure(invalidState)).toBe(true);
        if (Result.isFailure(invalidState)) {
          expect(SandboxProvider.isSandboxWakeError(invalidState.failure)).toBe(true);
          expect(invalidState.failure).toMatchObject({ reason: "invalid_state" });
        }

        const missing = yield* Effect.gen(function* () {
          const provider = yield* SandboxProvider.SandboxProvider;
          return yield* Effect.result(provider.wake({ environmentId: ENV_ID, ref: REF }));
        }).pipe(Effect.provide(layerProviderTest(missingClient)));

        expect(Result.isFailure(missing)).toBe(true);
        if (Result.isFailure(missing)) {
          expect(SandboxProvider.isSandboxNotFoundError(missing.failure)).toBe(true);
        }
      });
    },
  );

  it.effect("supports pause, status, and destroy and maps missing / failure errors cleanly", () => {
    let destroyedId: string | undefined;
    const client = makeFakeCreateSandboxClient({
      get: (sandboxId) =>
        sandboxId === "missing"
          ? Effect.undefined
          : Effect.succeed(
              makeSandboxHandle(sandboxId, {
                pauseSandbox: () => Effect.succeed({ id: sandboxId, status: "pausing" }),
                getSandbox: () =>
                  Effect.succeed({
                    id: sandboxId,
                    status: "paused",
                    region_id: "us-east-ash-1",
                    updated_at: "2026-12-03T12:11:00.000Z",
                  }),
              }),
            ),
      delete: (sandboxId) =>
        sandboxId === "boom"
          ? Effect.fail({ status: 500, message: "upstream error" })
          : Effect.sync(() => {
              destroyedId = sandboxId;
            }),
    });

    return Effect.gen(function* () {
      const provider = yield* SandboxProvider.SandboxProvider;
      const paused = yield* provider.pause({ environmentId: ENV_ID, ref: REF });
      expect(paused).toMatchObject({ state: "paused" });

      const status = yield* provider.status({ environmentId: ENV_ID, ref: REF });
      expect(status).toMatchObject({ state: "paused", region: "us-east-ash-1" });

      const missingStatus = yield* Effect.result(
        provider.status({ environmentId: ENV_ID, ref: { ...REF, externalId: "missing" } }),
      );
      expect(Result.isFailure(missingStatus)).toBe(true);
      if (Result.isFailure(missingStatus)) {
        expect(SandboxProvider.isSandboxNotFoundError(missingStatus.failure)).toBe(true);
      }

      const destroyed = yield* provider.destroy({ environmentId: ENV_ID, ref: REF });
      expect(destroyed.destroyed).toBe(true);
      expect(destroyedId).toBe(REF.externalId);

      const failedDestroy = yield* Effect.result(
        provider.destroy({ environmentId: ENV_ID, ref: { ...REF, externalId: "boom" } }),
      );
      expect(Result.isFailure(failedDestroy)).toBe(true);
      if (Result.isFailure(failedDestroy)) {
        expect(SandboxProvider.isSandboxProvisionError(failedDestroy.failure)).toBe(true);
        expect(failedDestroy.failure).toMatchObject({
          operation: "destroy",
          reason: "provider_failure",
        });
      }
    }).pipe(Effect.provide(layerProviderTest(client)));
  });
});
