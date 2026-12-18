import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  PluginOperationError,
  WS_METHODS,
  type PluginOperationInput,
  type PluginOperationResult,
  type ServerConfig,
  type ServerFeaturePlugin,
} from "@t3tools/contracts";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { RpcPermissionGuard } from "./client.ts";
import type { WsRpcProtocolClient } from "./protocol.ts";
import type { RpcSession } from "./session.ts";
import { invokeFeatureOperation, resolveFeatureOperation } from "./featureOperations.ts";

const identity = { pluginId: "test/context", releaseId: "v1", hostApiVersion: "1" };
const scope = { environmentId: "environment-a", projectId: "project-a", threadId: "thread-a" };
const operation = defineFeatureOperation({
  localId: "context",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({ limit: Schema.NumberFromString.check(Schema.isFinite()) }),
  output: Schema.Struct({ total: Schema.NumberFromString.check(Schema.isFinite()) }),
  error: Schema.Struct({ reason: Schema.Literal("missing-context") }),
});
const plugin: ServerFeaturePlugin = {
  ...identity,
  available: true,
  generation: "generation-a",
  operations: [{ localId: "context", version: "1", scope: "thread", access: "read" }],
};
const config: ServerConfig = {
  environment: {
    environmentId: EnvironmentId.make(scope.environmentId),
    label: "Environment A",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.0.0-test",
    capabilities: { repositoryIdentity: true, connectionProbe: true },
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie", "bearer-access-token"],
    sessionCookieName: "t3_session",
  },
  cwd: "/workspace",
  keybindingsConfigPath: "/workspace/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
    otlpLogsEnabled: false,
  },
  settings: DEFAULT_SERVER_SETTINGS,
  featurePlugins: [plugin],
};
const options = { scope, requestId: "request-a" };

function session(
  handler: (
    input: PluginOperationInput,
  ) => Effect.Effect<PluginOperationResult, PluginOperationError>,
  initialConfig: Effect.Effect<ServerConfig> = Effect.succeed(config),
): RpcSession {
  return {
    client: { [WS_METHODS.pluginsInvoke]: handler } as unknown as WsRpcProtocolClient,
    initialConfig,
    subscribeServerConfig: () =>
      Stream.fromEffect(initialConfig).pipe(
        Stream.map((config) => ({ version: 1 as const, type: "snapshot" as const, config })),
      ),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

const makeHarness = Effect.fn("FeatureOperationsTest.makeHarness")(function* (initial: RpcSession) {
  const activeSession = yield* SubscriptionRef.make(Option.some(initial));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new PrimaryConnectionTarget({
      environmentId: config.environment.environmentId,
      label: "A",
      httpBaseUrl: "https://a.example.test",
      wsBaseUrl: "wss://a.example.test",
    }),
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: activeSession,
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
    setDiscoveredRoutes: () => Effect.void,
  });
  return { activeSession, supervisor };
});

const withReadAccess =
  (supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"]) =>
  <A, E>(effect: Effect.Effect<A, E, EnvironmentSupervisor.EnvironmentSupervisor>) =>
    effect.pipe(
      Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
    );

describe("feature operation client", () => {
  it.effect("checks the destination permission and live catalog before dispatch", () =>
    Effect.gen(function* () {
      let calls = 0;
      const current = session((request) => {
        calls++;
        return Effect.succeed({ requestId: request.requestId, value: { total: "7" } });
      });
      const { supervisor } = yield* makeHarness(current);
      const invoke = invokeFeatureOperation(identity, operation, { limit: 3 }, options);
      expect(
        yield* invoke.pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        ),
      ).toMatchObject({ ok: false, code: "forbidden" });
      const revoked = {
        ...current,
        subscribeServerConfig: () =>
          Stream.make({
            version: 1 as const,
            type: "snapshot" as const,
            config: { ...config, featurePlugins: [] },
          }),
      };
      const next = yield* makeHarness(revoked);
      expect(yield* invoke.pipe(withReadAccess(next.supervisor))).toMatchObject({
        ok: false,
        code: "unavailable",
      });
      expect(calls).toBe(0);
    }),
  );

  it.effect("uses the selected session generation and runtime codecs in both directions", () =>
    Effect.gen(function* () {
      const requests: PluginOperationInput[] = [];
      const current = session((request) => {
        requests.push(request);
        return Effect.succeed({ requestId: request.requestId, value: { total: "7" } });
      });
      const { supervisor } = yield* makeHarness(current);
      const result = yield* invokeFeatureOperation(
        identity,
        operation,
        { limit: 3 },
        { ...options, expectedSession: current },
      ).pipe(withReadAccess(supervisor));
      expect(result).toEqual({ ok: true, value: { total: 7 } });
      expect(requests).toEqual([
        {
          pluginId: "test/context",
          releaseId: "v1",
          generation: "generation-a",
          operationId: "context",
          operationVersion: "1",
          requestId: "request-a",
          scope,
          input: { limit: "3" },
          deadlineMs: 10_000,
        },
      ]);
    }),
  );

  it.each([
    ["missing", [], "unavailable"],
    ["disabled", [{ ...plugin, available: false }], "unavailable"],
    ["generation missing", [{ ...plugin, generation: undefined }], "unavailable"],
    ["release differs", [{ ...plugin, releaseId: "v2" }], "incompatible"],
    ["API differs", [{ ...plugin, hostApiVersion: "2" }], "incompatible"],
    ["duplicate owners", [plugin, plugin], "incompatible"],
    ["operation absent", [{ ...plugin, operations: [] }], "incompatible"],
    [
      "operation version differs",
      [{ ...plugin, operations: [{ ...plugin.operations[0]!, version: "2" }] }],
      "incompatible",
    ],
    [
      "operation duplicated",
      [{ ...plugin, operations: [...plugin.operations, ...plugin.operations] }],
      "incompatible",
    ],
  ] as const)("fails closed when the catalog is %s", (_label, plugins, code) => {
    const advertised = {
      ...config,
      featurePlugins: plugins as ReadonlyArray<ServerFeaturePlugin>,
    };
    expect(resolveFeatureOperation(advertised, identity, operation, scope)).toEqual({
      available: false,
      code,
    });
  });

  it("advertises the matching release only in the requested environment", () => {
    expect(resolveFeatureOperation(config, identity, operation, scope)).toEqual({
      available: true,
      generation: "generation-a",
    });
    expect(
      resolveFeatureOperation(config, identity, operation, {
        ...scope,
        environmentId: "environment-b",
      }),
    ).toEqual({ available: false, code: "invalid-scope" });
  });

  it.effect(
    "rejects invalid scope, stale sessions, generations, inputs and deadlines before transport",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        const current = session((request) => {
          calls++;
          return Effect.succeed({ requestId: request.requestId, value: { total: "7" } });
        });
        const { supervisor } = yield* makeHarness(current);
        for (const [extra, input, code] of [
          [{ scope: { ...scope, environmentId: "environment-b" } }, { limit: 3 }, "invalid-scope"],
          [{ scope: { ...scope, projectId: "" } }, { limit: 3 }, "invalid-scope"],
          [{ expectedSession: session(() => Effect.never) }, { limit: 3 }, "unavailable"],
          [{ expectedGeneration: "old-generation" }, { limit: 3 }, "incompatible"],
          [{}, { limit: "not-a-number" } as unknown as { limit: number }, "invalid-input"],
          [{ deadlineMs: 30_001 }, { limit: 3 }, "invalid-input"],
        ] as const) {
          expect(
            yield* invokeFeatureOperation(identity, operation, input, {
              ...options,
              ...extra,
            }).pipe(withReadAccess(supervisor)),
          ).toMatchObject({ ok: false, code });
        }
        expect(calls).toBe(0);
      }),
  );

  it.effect("keeps payload budgets, request correlation and declared errors at the boundary", () =>
    Effect.gen(function* () {
      const responses = [
        Effect.succeed({ requestId: "request-a", value: { total: "invalid" } }),
        Effect.succeed({ requestId: "another-request", value: { total: "7" } }),
        Effect.succeed({ requestId: "request-a", value: { total: "0".repeat(65_537) + "7" } }),
        Effect.fail(
          new PluginOperationError({
            requestId: "request-a",
            code: "plugin-error",
            retryable: false,
            pluginError: { reason: "missing-context" },
          }),
        ),
        Effect.fail(
          new PluginOperationError({
            requestId: "request-a",
            code: "plugin-error",
            retryable: false,
            pluginError: { reason: "secret-raw-exception" },
          }),
        ),
        Effect.die(new Error("secret-raw-exception")),
      ];
      const { supervisor } = yield* makeHarness(session(() => responses.shift()!));
      const results = [];
      for (let index = 0; index < 6; index++) {
        results.push(
          yield* invokeFeatureOperation(identity, operation, { limit: 3 }, options).pipe(
            withReadAccess(supervisor),
          ),
        );
      }
      expect(results).toEqual([
        { ok: false, code: "internal", retryable: false },
        { ok: false, code: "internal", retryable: false },
        { ok: false, code: "internal", retryable: false },
        {
          ok: false,
          code: "plugin-error",
          retryable: false,
          pluginError: { reason: "missing-context" },
        },
        { ok: false, code: "internal", retryable: false },
        { ok: false, code: "internal", retryable: false },
      ]);
    }),
  );

  it.effect("discards successes and typed errors after a same-session release change", () =>
    Effect.gen(function* () {
      for (const success of [true, false]) {
        let advertised = config;
        const current = session(
          (request) => {
            advertised = { ...config, featurePlugins: [{ ...plugin, generation: "replacement" }] };
            return success
              ? Effect.succeed({ requestId: request.requestId, value: { total: "7" } })
              : Effect.fail(
                  new PluginOperationError({
                    requestId: request.requestId,
                    code: "plugin-error",
                    retryable: false,
                    pluginError: { reason: "missing-context" },
                  }),
                );
          },
          Effect.sync(() => advertised),
        );
        const { supervisor } = yield* makeHarness(current);
        const result = yield* invokeFeatureOperation(
          identity,
          operation,
          { limit: 3 },
          options,
        ).pipe(withReadAccess(supervisor));
        expect(result).toEqual({ ok: false, code: "incompatible", retryable: false });
      }
    }),
  );

  it.effect("cancels a replaced session while waiting for its initial capability snapshot", () =>
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      let requests = 0;
      const first = session(
        () => {
          requests++;
          return Effect.never;
        },
        Deferred.succeed(reading, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Deferred.succeed(released, undefined)),
        ),
      );
      const replacement = session(() => {
        requests++;
        return Effect.never;
      });
      const { activeSession, supervisor } = yield* makeHarness(first);
      const fiber = yield* invokeFeatureOperation(identity, operation, { limit: 3 }, options).pipe(
        withReadAccess(supervisor),
        Effect.forkChild,
      );
      yield* Deferred.await(reading);
      yield* SubscriptionRef.set(activeSession, Option.some(replacement));
      expect(yield* Fiber.join(fiber)).toEqual({ ok: false, code: "unavailable", retryable: true });
      yield* Deferred.await(released);
      expect(requests).toBe(0);
    }),
  );

  it.effect(
    "interrupts in-flight work on disconnect, replacement, deadline and caller cancellation without replay",
    () =>
      Effect.gen(function* () {
        for (const reason of ["disconnect", "replacement", "deadline", "cancel"] as const) {
          const disconnected = yield* Deferred.make<never, ConnectionTransientError>();
          const started = yield* Deferred.make<void>();
          const released = yield* Deferred.make<void>();
          let replacementCalls = 0;
          const current = session(() =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(Deferred.succeed(released, undefined)),
            ),
          );
          const { activeSession, supervisor } = yield* makeHarness({
            ...current,
            closed: Deferred.await(disconnected),
          });
          const fiber = yield* invokeFeatureOperation(
            identity,
            operation,
            { limit: 3 },
            { ...options, deadlineMs: 100 },
          ).pipe(withReadAccess(supervisor), Effect.forkChild);
          yield* Deferred.await(started);
          if (reason === "disconnect") {
            yield* Deferred.fail(
              disconnected,
              new ConnectionTransientError({ reason: "transport", detail: "Connection lost" }),
            );
          } else if (reason === "replacement") {
            yield* SubscriptionRef.set(
              activeSession,
              Option.some(
                session(() => {
                  replacementCalls++;
                  return Effect.never;
                }),
              ),
            );
          }
          if (reason === "replacement" || reason === "disconnect") {
            yield* TestClock.adjust(100);
            expect(yield* Fiber.join(fiber)).toEqual({
              ok: false,
              code: "unavailable",
              retryable: true,
            });
          } else if (reason === "deadline") {
            yield* TestClock.adjust(100);
            expect(yield* Fiber.join(fiber)).toEqual({
              ok: false,
              code: "deadline",
              retryable: true,
            });
          } else {
            yield* Fiber.interrupt(fiber);
          }
          yield* Deferred.await(released);
          expect(replacementCalls).toBe(0);
        }
      }),
  );
});
