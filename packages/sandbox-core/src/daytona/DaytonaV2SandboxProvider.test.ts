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
    }>;
    readonly resumeSandbox?: () => Effect.Effect<{ readonly id: string; readonly status: string }>;
    readonly startSandbox?: () => Effect.Effect<{ readonly id: string; readonly status: string }>;
    readonly restartSandbox?: () => Effect.Effect<{ readonly id: string; readonly status: string }>;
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
    restartSandbox:
      overrides.restartSandbox ?? (() => Effect.succeed({ id: sandboxId, status: "running" })),
  } as unknown as DaytonaV2.ScopedDaytonaV2Sandbox;
}

function makeFakeCreateSandboxClient(overrides: {
  readonly create?: (
    input?: DaytonaV2.CreateSandboxInput,
  ) => Effect.Effect<DaytonaV2.ScopedDaytonaV2Sandbox>;
  readonly get?: (sandboxId: string) => Effect.Effect<DaytonaV2.ScopedDaytonaV2Sandbox | undefined>;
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
    delete: () => Effect.die("unused delete"),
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

  it.effect("resumes a paused sandbox and waits on Daytona until it runs", () => {
    const statuses = ["paused", "booting", "running"];
    let resumeCalls = 0;
    const reads: Array<{ readonly wait?: string; readonly timeout_ms?: number } | undefined> = [];
    const handle = makeSandboxHandle(REF.externalId, {
      getSandbox: (options) =>
        Effect.sync(() => {
          reads.push(options);
          return { id: REF.externalId, status: statuses[Math.min(reads.length - 1, 2)]! };
        }),
      resumeSandbox: () =>
        Effect.sync(() => {
          resumeCalls += 1;
          return { id: REF.externalId, status: "paused" };
        }),
    });
    const client = makeFakeCreateSandboxClient({ get: () => Effect.succeed(handle) });

    return Effect.gen(function* () {
      const provider = yield* SandboxProvider.SandboxProvider;
      const result = yield* provider.wake({ environmentId: ENV_ID, ref: REF });

      expect(resumeCalls).toBe(1);
      expect(reads).toEqual([
        undefined,
        { wait: "running", timeout_ms: 30_000 },
        { wait: "running", timeout_ms: 30_000 },
      ]);
      expect(result).toMatchObject({ state: "running", outcome: "woken" });
    }).pipe(Effect.provide(layerProviderTest(client)));
  });

  it.effect("starts a stopped sandbox, and resumes a pausing one once it settles", () => {
    const wakeThrough = (statuses: ReadonlyArray<string>) => {
      let reads = 0;
      const calls = { resume: 0, start: 0 };
      const handle = makeSandboxHandle(REF.externalId, {
        getSandbox: () =>
          Effect.sync(() => ({
            id: REF.externalId,
            status: statuses[Math.min(reads++, statuses.length - 1)]!,
          })),
        resumeSandbox: () =>
          Effect.sync(() => {
            calls.resume += 1;
            return { id: REF.externalId, status: "paused" };
          }),
        startSandbox: () =>
          Effect.sync(() => {
            calls.start += 1;
            return { id: REF.externalId, status: "stopped" };
          }),
      });
      const client = makeFakeCreateSandboxClient({ get: () => Effect.succeed(handle) });
      return Effect.gen(function* () {
        const provider = yield* SandboxProvider.SandboxProvider;
        const result = yield* provider.wake({ environmentId: ENV_ID, ref: REF });
        return { outcome: result.outcome, ...calls };
      }).pipe(Effect.provide(layerProviderTest(client)));
    };

    return Effect.gen(function* () {
      expect(yield* wakeThrough(["stopped", "booting", "running"])).toEqual({
        outcome: "woken",
        resume: 0,
        start: 1,
      });
      expect(yield* wakeThrough(["pausing", "paused", "running"])).toEqual({
        outcome: "woken",
        resume: 1,
        start: 0,
      });
      expect(yield* wakeThrough(["stopping", "stopped", "running"])).toEqual({
        outcome: "woken",
        resume: 0,
        start: 1,
      });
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

  it.effect("fails wake with timeout when Daytona's wait outlasts the deadline", () => {
    const client = makeFakeCreateSandboxClient({
      get: () =>
        Effect.succeed(
          makeSandboxHandle(REF.externalId, {
            getSandbox: (options) =>
              options === undefined
                ? Effect.succeed({ id: REF.externalId, status: "paused" })
                : Effect.never,
            resumeSandbox: () => Effect.succeed({ id: REF.externalId, status: "paused" }),
          }),
        ),
    });

    return Effect.gen(function* () {
      const provider = yield* SandboxProvider.SandboxProvider;
      const fiber = yield* Effect.forkChild(
        Effect.result(provider.wake({ environmentId: ENV_ID, ref: REF, timeoutMs: 500 })),
      );
      yield* TestClock.adjust("500 millis");
      const result = yield* Fiber.join(fiber);

      expect(Result.isFailure(result) && result.failure).toMatchObject({
        _tag: "SandboxWakeError",
        reason: "timeout",
      });
    }).pipe(Effect.provide(layerProviderTest(client)));
  });

  it.effect("restarts a running sandbox once and waits until it runs again", () => {
    let restartCalls = 0;
    const statuses = ["booting", "running"];
    let reads = 0;
    const handle = makeSandboxHandle(REF.externalId, {
      getSandbox: () =>
        Effect.sync(() => ({
          id: REF.externalId,
          status: statuses[Math.min(reads++, statuses.length - 1)]!,
        })),
      restartSandbox: () =>
        Effect.sync(() => {
          restartCalls += 1;
          return { id: REF.externalId, status: "stopping" };
        }),
    });
    const client = makeFakeCreateSandboxClient({ get: () => Effect.succeed(handle) });

    return Effect.gen(function* () {
      const provider = yield* SandboxProvider.SandboxProvider;
      yield* provider.restart({ environmentId: ENV_ID, ref: REF });
      expect(restartCalls).toBe(1);
      expect(reads).toBe(2);
    }).pipe(Effect.provide(layerProviderTest(client)));
  });

  it.effect(
    "fails wake with invalid_state for failed or stuck sandboxes and SandboxNotFoundError when missing",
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
      let resumeCalls = 0;
      const stuckClient = makeFakeCreateSandboxClient({
        get: () =>
          Effect.succeed(
            makeSandboxHandle(REF.externalId, {
              getSandbox: () => Effect.succeed({ id: REF.externalId, status: "paused" }),
              resumeSandbox: () =>
                Effect.sync(() => {
                  resumeCalls += 1;
                  return { id: REF.externalId, status: "paused" };
                }),
            }),
          ),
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

        const stuck = yield* Effect.gen(function* () {
          const provider = yield* SandboxProvider.SandboxProvider;
          return yield* Effect.result(provider.wake({ environmentId: ENV_ID, ref: REF }));
        }).pipe(Effect.provide(layerProviderTest(stuckClient)));
        expect(Result.isFailure(stuck) && stuck.failure).toMatchObject({ reason: "invalid_state" });
        expect(resumeCalls).toBe(1);
      });
    },
  );
});
