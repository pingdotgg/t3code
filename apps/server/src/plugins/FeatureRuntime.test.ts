import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  PLUGIN_OPERATION_MAX_BYTES,
  ProjectId,
  EventId,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
  type PluginOperationInput,
} from "@t3tools/contracts";
import { defineFeatureOperation, type FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import {
  FEATURE_PLUGIN_API_VERSION,
  type FeaturePluginRelease,
} from "@t3tools/plugin-api/feature-release";
import {
  FeatureInvocation,
  implementFeatureOperation,
  type FeatureOperationHandler,
} from "@t3tools/plugin-api/feature-server";
import {
  FeatureState,
  type FeatureStateDeclaration,
  type FeatureStateImplementation,
} from "@t3tools/plugin-api/feature-state";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as RpcTest from "effect/rpc/RpcTest";
import * as TestClock from "effect/testing/TestClock";
import effectPackageJson from "effect/package.json" with { type: "json" };

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import migrateFeatureState from "../persistence/FederationMigrations/134_FeaturePluginState.ts";
import * as FeatureStateStore from "./FeatureStateStore.ts";
import {
  FEATURE_PLUGIN_STARTUP_TIMEOUT_MS,
  FeatureRuntime,
  layerFromSelection,
  type FeatureRemoteLoader,
} from "./FeatureRuntime.ts";

const environmentId = EnvironmentId.make("environment:features");
const projectId = ProjectId.make("project:features");
const otherProjectId = ProjectId.make("project:other");
const threadId = ThreadId.make("thread:features");
const now = DateTime.makeUnsafe("2026-11-01T00:00:00.000Z");
const principal = { sessionId: "session:reader", scopes: [AuthOrchestrationReadScope] };

const definition = defineFeatureOperation({
  localId: "read-context",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({ echo: Schema.String }),
  output: Schema.Struct({
    title: Schema.String,
    project: Schema.String,
    echo: Schema.String,
    sessionId: Schema.String,
  }),
  error: Schema.Struct({ code: Schema.Literal("not-ready") }),
});
const readContext = implementFeatureOperation(definition, (input) =>
  Effect.gen(function* () {
    const invocation = yield* FeatureInvocation;
    const context = yield* invocation.readThreadContext;
    return {
      title: context.threadTitle,
      project: context.projectTitle,
      echo: input.echo,
      sessionId: invocation.principal.sessionId,
    };
  }),
);

const release: FeaturePluginRelease = {
  format: 1,
  pluginId: "example/context",
  releaseId: "context-v1",
  hostApiVersion: FEATURE_PLUGIN_API_VERSION,
  effectVersion: effectPackageJson.version,
  reactVersion: "19.2.4",
  operations: [{ localId: definition.localId, version: "1", scope: "thread", access: "read" }],
  contributions: [{ localId: "context", kind: "toolbar", order: 10 }],
  artifacts: {
    node: {
      entry: "https://plugins.example.test/context/v1/node/mf-manifest.json",
      expose: "./feature",
    },
    web: { entry: "/federation/context/v1/web/mf-manifest.json", expose: "./feature" },
  },
};

const layerRecords = (missingProject: boolean, deletedThread: boolean) =>
  Layer.merge(ProjectStore.layer, ProjectionStore.layer).pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.tap((context) =>
      Effect.gen(function* () {
        const projects = Context.get(context, ProjectStore.ProjectStoreV2);
        const threads = Context.get(context, ProjectionStore.ProjectionStoreV2);
        const at = DateTime.formatIso(now);
        for (const id of missingProject ? [otherProjectId] : [projectId, otherProjectId]) {
          yield* projects.apply({
            aggregateKind: "project",
            aggregateId: id,
            occurredAt: at,
            sequence: id === projectId ? 1 : 2,
            eventId: EventId.make(`event:${id}`),
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            payload: {
              projectId: id,
              title: "Canonical project",
              workspaceRoot: `/workspace/${id}`,
              defaultModelSelection: null,
              scripts: [],
              createdAt: at,
              updatedAt: at,
            },
          });
        }
        const thread = makeThread(threadId, now, { projectId, title: "Canonical thread" });
        yield* threads.apply(threadCreatedEvent("event:thread:created", thread));
        if (deletedThread) {
          yield* threads.apply({
            id: EventId.make("event:thread:deleted"),
            type: "thread.deleted",
            threadId,
            occurredAt: now,
            payload: { ...thread, deletedAt: now },
          });
        }
      }),
    ),
  );

const stateStorageLayer = () =>
  FeatureStateStore.layer.pipe(
    Layer.provideMerge(
      Layer.effectDiscard(migrateFeatureState).pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  );

function fixture(
  options: {
    readonly activate?: Effect.Effect<
      ReadonlyArray<FeatureOperationHandler>,
      never,
      Scope.Scope | FeatureState
    >;
    readonly stateStore?: FeatureStateStore.FeatureStateStore["Service"];
    readonly selected?: unknown;
    readonly load?: FeatureRemoteLoader;
    readonly deletedThread?: boolean;
    readonly missingProject?: boolean;
    readonly providerPlugins?: ReadonlyArray<FeaturePluginIdentity>;
  } = {},
) {
  const module = {
    featurePlugin: {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "node",
      activate: options.activate ?? Effect.succeed([readContext]),
    },
  };
  return layerFromSelection(
    options.selected ?? { format: 1, plugins: [{ enabled: true, release }] },
    options.load ?? (() => Promise.resolve(module)),
    options.providerPlugins,
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        options.stateStore === undefined
          ? stateStorageLayer()
          : Layer.succeed(FeatureStateStore.FeatureStateStore, options.stateStore),
        SecureRandom.layerWebCrypto,
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
        layerRecords(options.missingProject ?? false, options.deletedThread ?? false),
      ),
    ),
  );
}

const build = (layer: ReturnType<typeof fixture>) =>
  Layer.build(layer).pipe(Effect.map((context) => Context.get(context, FeatureRuntime)));

function request(
  runtime: FeatureRuntime["Service"],
  patch: Partial<PluginOperationInput> = {},
): PluginOperationInput {
  const pluginId = patch.pluginId ?? release.pluginId;
  return {
    pluginId,
    releaseId: release.releaseId,
    generation:
      runtime.catalog.find((plugin) => plugin.pluginId === pluginId)?.generation ?? "unavailable",
    operationId: definition.localId,
    operationVersion: definition.version,
    requestId: "request:context",
    scope: { environmentId, projectId, threadId },
    input: { echo: "hello" },
    ...patch,
  };
}

describe("feature activation and operations", () => {
  it.effect.each([
    ["none", 1],
    ["migration", 1],
    ["activation", 1],
    ["activation", 2],
  ] as const)(
    "admits state before activation and retains committed data (failure: %s, reader floor: %s)",
    ([failure, minimumReaderVersion]) =>
      Effect.gen(function* () {
        const stateStore = yield* FeatureStateStore.FeatureStateStore;
        const migration = {
          id: "initial",
          checksum: "a".repeat(64),
          fromVersion: 0,
          toVersion: 1,
        };
        const previousState: FeatureStateDeclaration = {
          scope: "environment",
          namespace: "example.stateful-context",
          schemaVersion: 1,
          minimumReaderVersion: 1,
          migrations: [migration],
        };
        const previousRelease: FeaturePluginRelease = {
          ...release,
          format: 2,
          pluginId: "example/stateful",
          releaseId: "stateful-v1",
          state: previousState,
        };
        const previousImplementation: FeatureStateImplementation = {
          declaration: previousState,
          schema: Schema.Struct({ preference: Schema.String }),
          migrations: [{ ...migration, migrate: () => Effect.succeed({ preference: "retained" }) }],
        };
        yield* stateStore.prepare(previousRelease, previousImplementation);
        const upgrade = {
          id: "upgrade",
          checksum: "b".repeat(64),
          fromVersion: 1,
          toVersion: 2,
        };
        const state: FeatureStateDeclaration = {
          ...previousState,
          schemaVersion: 2,
          minimumReaderVersion,
          migrations: [migration, upgrade],
        };
        const statefulRelease: FeaturePluginRelease = {
          ...previousRelease,
          releaseId: "stateful-v2",
          state,
        };
        const upgradedValue = { preference: "retained", future: "Written by version two" };
        const activationSnapshots: unknown[] = [];
        const implementation: FeatureStateImplementation = {
          declaration: state,
          schema: Schema.Struct({ preference: Schema.String, future: Schema.String }),
          migrations: [
            ...previousImplementation.migrations,
            {
              ...upgrade,
              migrate: () =>
                Effect.succeed(failure === "migration" ? { unexpected: "invalid" } : upgradedValue),
            },
          ],
        };
        const runtime = yield* build(
          fixture({
            stateStore,
            selected: {
              format: 1,
              plugins: [
                { enabled: true, release: statefulRelease },
                { enabled: true, release },
              ],
            },
            load: (selected) =>
              Promise.resolve({
                featurePlugin: {
                  pluginId: selected.pluginId,
                  releaseId: selected.releaseId,
                  hostApiVersion: selected.hostApiVersion,
                  target: "node",
                  ...(selected.pluginId === statefulRelease.pluginId
                    ? {
                        state: implementation,
                        activate: Effect.gen(function* () {
                          const admitted = yield* FeatureState;
                          activationSnapshots.push(admitted.snapshot);
                          if (failure === "activation") {
                            return yield* Effect.fail({
                              _tag: "FixtureActivationFailure" as const,
                            });
                          }
                          return [readContext];
                        }),
                      }
                    : { activate: Effect.succeed([readContext]) }),
                },
              }),
          }),
        );
        expect(activationSnapshots).toEqual(
          failure === "migration"
            ? []
            : [
                expect.objectContaining({
                  pluginId: "example/stateful",
                  namespace: "example.stateful-context",
                  schemaVersion: 2,
                  value: { preference: "retained", future: "Written by version two" },
                }),
              ],
        );
        expect(
          runtime.catalog.find((entry) => entry.pluginId === statefulRelease.pluginId),
        ).toMatchObject({
          available: failure === "none",
        });
        const persisted = yield* stateStore.inspect(state.namespace);
        expect(persisted).toMatchObject(
          failure === "migration"
            ? { schemaVersion: 1, value: { preference: "retained" } }
            : { schemaVersion: 2, minimumReaderVersion, value: upgradedValue },
        );
        expect((yield* runtime.invoke(request(runtime), principal)).value).toMatchObject({
          title: "Canonical thread",
        });
        if (failure === "activation") {
          const previousSnapshots: unknown[] = [];
          let loaded = false;
          const previousRuntime = yield* build(
            fixture({
              stateStore,
              selected: { format: 1, plugins: [{ enabled: true, release: previousRelease }] },
              load: () => {
                loaded = true;
                return Promise.resolve({
                  featurePlugin: {
                    pluginId: previousRelease.pluginId,
                    releaseId: previousRelease.releaseId,
                    hostApiVersion: previousRelease.hostApiVersion,
                    target: "node",
                    state: previousImplementation,
                    activate: Effect.gen(function* () {
                      const admitted = yield* FeatureState;
                      previousSnapshots.push(admitted.snapshot);
                      return [readContext];
                    }),
                  },
                });
              },
            }),
          );
          expect(loaded).toBe(minimumReaderVersion === 1);
          expect(previousRuntime.catalog).toMatchObject([
            { pluginId: previousRelease.pluginId, available: minimumReaderVersion === 1 },
          ]);
          expect(previousSnapshots).toEqual(minimumReaderVersion === 1 ? [persisted] : []);
          expect(yield* stateStore.inspect(state.namespace)).toEqual(persisted);
        }
      }).pipe(Effect.scoped, Effect.provide(stateStorageLayer())),
  );

  it.effect("retains stored preferences when a feature is disabled, absent or cannot load", () =>
    Effect.gen(function* () {
      const stateStore = yield* FeatureStateStore.FeatureStateStore;
      const migration = {
        id: "initial",
        checksum: "a".repeat(64),
        fromVersion: 0,
        toVersion: 1,
      };
      const state: FeatureStateDeclaration = {
        scope: "environment",
        namespace: "example.retained-context",
        schemaVersion: 1,
        minimumReaderVersion: 1,
        migrations: [migration],
      };
      const selected: FeaturePluginRelease = { ...release, format: 2, state };
      yield* stateStore.prepare(selected, {
        declaration: state,
        schema: Schema.Struct({ preference: Schema.String }),
        migrations: [
          {
            ...migration,
            migrate: () =>
              Effect.succeed({ preference: "saved", future: { keys: ["preserved", 2] } }),
          },
        ],
      });
      for (const phase of ["disabled", "absent", "missing"] as const) {
        let loads = 0;
        const runtime = yield* build(
          fixture({
            stateStore,
            selected: {
              format: 1,
              plugins:
                phase === "absent" ? [] : [{ enabled: phase !== "disabled", release: selected }],
            },
            load: () => {
              loads++;
              return Promise.reject(new Error("Artifact no longer exists"));
            },
          }),
        );
        expect(loads).toBe(phase === "missing" ? 1 : 0);
        expect(runtime.catalog).toEqual(
          phase === "absent"
            ? []
            : [expect.objectContaining({ pluginId: "example/context", available: false })],
        );
        expect((yield* stateStore.inspect(state.namespace))?.value).toEqual({
          preference: "saved",
          future: { keys: ["preserved", 2] },
        });
      }
    }).pipe(Effect.scoped, Effect.provide(stateStorageLayer())),
  );

  it.effect("pins an admitted release and derives the actor and thread context on the host", () =>
    Effect.gen(function* () {
      const runtime = yield* build(fixture());
      expect(runtime.catalog).toMatchObject([
        { available: true, releaseId: release.releaseId, operations: release.operations },
      ]);
      const result = yield* runtime.invoke(
        request(runtime, { input: { echo: "hello", sessionId: "forged", projectTitle: "forged" } }),
        principal,
      );
      expect(result).toEqual({
        requestId: "request:context",
        value: {
          title: "Canonical thread",
          project: "Canonical project",
          echo: "hello",
          sessionId: principal.sessionId,
        },
      });
      const other = yield* runtime.invoke(request(runtime), {
        ...principal,
        sessionId: "session:another-reader",
      });
      expect(other.value).toMatchObject({ sessionId: "session:another-reader" });
      for (const patch of [
        { releaseId: "context-v2" },
        { generation: "obsolete" },
        { operationVersion: "2" },
        { operationId: "undeclared" },
      ]) {
        expect(
          yield* runtime.invoke(request(runtime, patch), principal).pipe(Effect.flip),
        ).toMatchObject({ code: "incompatible" });
      }
      expect(
        yield* runtime
          .invoke(request(runtime, { pluginId: "example/missing" }), principal)
          .pipe(Effect.flip),
      ).toMatchObject({ code: "unavailable" });
      expect(
        yield* runtime.invoke(request(runtime), { ...principal, scopes: [] }).pipe(Effect.flip),
      ).toMatchObject({ code: "forbidden" });
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    "environment",
    "project",
    "thread",
    "missing-project",
    "deleted-thread",
  ] as const)("rejects the %s scope before entering a plugin handler", (kind) =>
    Effect.gen(function* () {
      let calls = 0;
      const runtime = yield* build(
        fixture({
          activate: Effect.succeed([
            {
              ...readContext,
              handle: () =>
                Effect.sync(() => {
                  calls++;
                  return "unexpected invocation";
                }),
            },
          ]),
          ...(kind === "missing-project" ? { missingProject: true } : {}),
          deletedThread: kind === "deleted-thread",
        }),
      );
      const scope = {
        environmentId:
          kind === "environment" ? EnvironmentId.make("environment:other") : environmentId,
        projectId: kind === "project" ? otherProjectId : projectId,
        threadId: kind === "thread" ? ThreadId.make("thread:missing") : threadId,
      };
      expect(
        yield* runtime.invoke(request(runtime, { scope }), principal).pipe(Effect.flip),
      ).toMatchObject({ code: "invalid-scope" });
      expect(calls).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["success", "error"] as const)("rejects stale checkout %s after a move", (kind) =>
    Effect.gen(function* () {
      const seen: unknown[] = [];
      const moved = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      const handler = implementFeatureOperation(
        defineFeatureOperation({ ...definition, requiresCheckout: true }),
        (input) =>
          Effect.gen(function* () {
            const invocation = yield* FeatureInvocation;
            seen.push(invocation.checkout);
            if (input.echo === "pending") {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(moved);
              if (kind === "error") return yield* Effect.fail({ code: "not-ready" as const });
            }
            return { title: "result", echo: input.echo, sessionId: "", project: "" };
          }),
      );
      const context = yield* Layer.build(fixture({ activate: Effect.succeed([handler]) }));
      const runtime = Context.get(context, FeatureRuntime);
      const threads = Context.get(context, ProjectionStore.ProjectionStoreV2);
      const reader = { ...principal, scopes: [...principal.scopes, AuthFilesystemReadScope] };
      for (const scopes of [principal.scopes, [AuthFilesystemReadScope]]) {
        expect(
          yield* runtime.invoke(request(runtime), { ...principal, scopes }).pipe(Effect.flip),
        ).toMatchObject({ code: "forbidden" });
      }
      expect(seen).toEqual([]);
      const pending = yield* Effect.forkChild(
        runtime.invoke(request(runtime, { input: { echo: "pending" } }), reader),
      );
      yield* Deferred.await(started);
      const thread = yield* threads.getThread(threadId);
      const worktreePath = "/worktrees/linked";
      yield* threads.apply({
        id: EventId.make("event:thread:moved"),
        type: "thread.metadata-updated",
        threadId,
        occurredAt: now,
        payload: { ...thread, worktreePath },
      });
      yield* Deferred.succeed(moved, undefined);
      expect(yield* Fiber.join(pending).pipe(Effect.flip)).toMatchObject({ code: "invalid-scope" });
      yield* runtime.invoke(
        request(runtime, {
          input: { echo: "hello", workspaceRoot: "/forged", worktreePath: "/forged" },
        }),
        reader,
      );
      yield* threads.apply({
        id: EventId.make("event:thread:archived"),
        type: "thread.archived",
        threadId,
        occurredAt: now,
        payload: { ...thread, worktreePath, archivedAt: now },
      });
      expect(yield* runtime.invoke(request(runtime), reader).pipe(Effect.flip)).toMatchObject({
        code: "invalid-scope",
      });
      expect(seen).toEqual([
        { workspaceRoot: `/workspace/${projectId}`, worktreePath: null },
        { workspaceRoot: `/workspace/${projectId}`, worktreePath },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("validates inputs before invocation and encodes only declared outputs and errors", () =>
    Effect.gen(function* () {
      let calls = 0;
      const runtime = yield* build(
        fixture({
          activate: Effect.succeed([
            {
              ...readContext,
              handle: () =>
                Effect.sync(() => {
                  calls++;
                  return "unexpected invocation";
                }),
            },
          ]),
        }),
      );
      for (const input of [{ echo: 42 }, { echo: "x".repeat(PLUGIN_OPERATION_MAX_BYTES) }]) {
        expect(
          yield* runtime.invoke(request(runtime, { input }), principal).pipe(Effect.flip),
        ).toMatchObject({ code: "invalid-input" });
      }
      for (const deadlineMs of [0, -1, 30_001, Number.POSITIVE_INFINITY]) {
        expect(
          yield* runtime.invoke(request(runtime, { deadlineMs }), principal).pipe(Effect.flip),
        ).toMatchObject({ code: "invalid-input" });
      }
      expect(calls).toBe(0);
      const typedError = yield* build(
        fixture({
          activate: Effect.succeed([
            {
              ...readContext,
              handle: () => Effect.fail({ code: "not-ready", privateDetail: "secret" }),
            },
          ]),
        }),
      );
      const error = yield* typedError.invoke(request(typedError), principal).pipe(Effect.flip);
      expect(error).toMatchObject({ code: "plugin-error", pluginError: { code: "not-ready" } });
      expect(error.pluginError).not.toHaveProperty("privateDetail");
    }).pipe(Effect.scoped),
  );

  it.effect("runs input and output codec transformations at the invocation boundary", () =>
    Effect.gen(function* () {
      const transformed = defineFeatureOperation({
        ...definition,
        input: Schema.Struct({ count: Schema.NumberFromString }),
        output: Schema.Struct({ count: Schema.NumberFromString }),
      });
      const handler = implementFeatureOperation(transformed, ({ count }) =>
        Effect.succeed({ count: count + 1 }),
      );
      const runtime = yield* build(fixture({ activate: Effect.succeed([handler]) }));
      expect(yield* runtime.invoke(request(runtime, { input: { count: "2" } }), principal)).toEqual(
        { requestId: "request:context", value: { count: "3" } },
      );
    }).pipe(Effect.scoped),
  );

  it.effect.each(["output", "exception", "error"] as const)("sanitizes an unexpected %s", (kind) =>
    Effect.gen(function* () {
      const handler: FeatureOperationHandler = {
        ...readContext,
        handle: () =>
          kind === "exception"
            ? Effect.die(new Error("credential=private"))
            : kind === "error"
              ? Effect.fail({ privateDetail: "credential=private" })
              : Effect.succeed({ privateDetail: "credential=private" }),
      };
      const runtime = yield* build(fixture({ activate: Effect.succeed([handler]) }));
      const error = yield* runtime.invoke(request(runtime), principal).pipe(Effect.flip);
      expect(error).toMatchObject({ code: "internal", retryable: false });
      expect(error).not.toHaveProperty("cause");
      expect(error).not.toHaveProperty("pluginError");
    }).pipe(Effect.scoped),
  );

  it.effect("closes partial activations and publishes no partial operation catalog", () =>
    Effect.gen(function* () {
      let finalized = 0;
      const host = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
      const runtime = yield* build(
        fixture({
          activate: Effect.addFinalizer(() =>
            Effect.sync(() => {
              finalized++;
            }),
          ).pipe(Effect.as([])),
        }),
      ).pipe(Scope.provide(host));
      expect(runtime.catalog).toMatchObject([{ available: false }]);
      expect(runtime.catalog[0]?.generation).toBeUndefined();
      expect(finalized).toBe(1);
      expect(yield* runtime.invoke(request(runtime), principal).pipe(Effect.flip)).toMatchObject({
        code: "unavailable",
      });
      yield* Scope.close(host, Exit.void);
      expect(finalized).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("rejects duplicate ownership before any artifact is loaded", () =>
    Effect.gen(function* () {
      let loads = 0;
      const result = yield* build(
        fixture({
          selected: {
            format: 1,
            plugins: [
              { enabled: true, release },
              { enabled: true, release },
            ],
          },
          load: () => {
            loads++;
            return Promise.resolve({});
          },
        }),
      ).pipe(Effect.flip);
      expect(result._tag).toBe("FeaturePluginSelectionError");
      expect(loads).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps another selected feature callable after activation and cleanup both fail", () =>
    Effect.gen(function* () {
      const failedRelease = { ...release, pluginId: "example/failed" };
      const cleanups: string[] = [];
      const host = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
      const runtime = yield* build(
        fixture({
          selected: {
            format: 1,
            plugins: [
              { enabled: true, release: failedRelease },
              { enabled: true, release },
            ],
          },
          load: (selected) =>
            Promise.resolve({
              featurePlugin: {
                pluginId: selected.pluginId,
                releaseId: selected.releaseId,
                hostApiVersion: selected.hostApiVersion,
                target: "node",
                activate:
                  selected.pluginId === failedRelease.pluginId
                    ? Effect.addFinalizer(() =>
                        Effect.sync(() => {
                          cleanups.push("failed");
                        }).pipe(Effect.andThen(Effect.die(new Error("Failed candidate cleanup")))),
                      ).pipe(Effect.andThen(Effect.die(new Error("Failed candidate activation"))))
                    : Effect.addFinalizer(() =>
                        Effect.sync(() => {
                          cleanups.push("healthy");
                        }),
                      ).pipe(Effect.as([readContext])),
              },
            }),
        }),
      ).pipe(Scope.provide(host));
      expect(runtime.catalog.map(({ pluginId, available }) => ({ pluginId, available }))).toEqual([
        { pluginId: failedRelease.pluginId, available: false },
        { pluginId: release.pluginId, available: true },
      ]);
      expect(cleanups).toEqual(["failed"]);
      expect((yield* runtime.invoke(request(runtime), principal)).value).toMatchObject({
        title: "Canonical thread",
      });
      expect(
        yield* runtime
          .invoke(request(runtime, { pluginId: failedRelease.pluginId }), principal)
          .pipe(Effect.flip),
      ).toMatchObject({ code: "unavailable" });
      yield* Scope.close(host, Exit.void);
      expect(cleanups).toEqual(["failed", "healthy"]);
    }).pipe(Effect.scoped),
  );

  it.effect("closes admission and runs every remaining finalizer when plugin cleanup fails", () =>
    Effect.gen(function* () {
      const failingRelease = { ...release, pluginId: "example/cleanup-failure" };
      const cleanups: string[] = [];
      const admission: string[] = [];
      let runtime: FeatureRuntime["Service"] | undefined;
      const host = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
      runtime = yield* build(
        fixture({
          selected: {
            format: 1,
            plugins: [
              { enabled: true, release },
              { enabled: true, release: failingRelease },
            ],
          },
          load: (selected) =>
            Promise.resolve({
              featurePlugin: {
                pluginId: selected.pluginId,
                releaseId: selected.releaseId,
                hostApiVersion: selected.hostApiVersion,
                target: "node",
                activate:
                  selected.pluginId === failingRelease.pluginId
                    ? Effect.gen(function* () {
                        yield* Effect.addFinalizer(() =>
                          Effect.sync(() => {
                            cleanups.push("remaining");
                          }),
                        );
                        yield* Effect.addFinalizer(() =>
                          Effect.gen(function* () {
                            if (runtime === undefined)
                              return yield* Effect.die(new Error("Runtime was never published"));
                            const state = yield* runtime.invoke(request(runtime), principal).pipe(
                              Effect.match({
                                onFailure: (error) => error.code,
                                onSuccess: () => "open",
                              }),
                            );
                            admission.push(state);
                            cleanups.push("failing");
                            return yield* Effect.die(new Error("Plugin cleanup failed"));
                          }),
                        );
                        return [readContext];
                      })
                    : Effect.addFinalizer(() =>
                        Effect.sync(() => {
                          cleanups.push("healthy");
                        }),
                      ).pipe(Effect.as([readContext])),
              },
            }),
        }),
      ).pipe(Scope.provide(host));
      for (const pluginId of [release.pluginId, failingRelease.pluginId]) {
        expect(
          (yield* runtime.invoke(request(runtime, { pluginId }), principal)).value,
        ).toMatchObject({ title: "Canonical thread" });
      }
      yield* Scope.close(host, Exit.void).pipe(Effect.exit);
      expect(admission).toEqual(["unavailable"]);
      expect([...cleanups].sort()).toEqual(["failing", "healthy", "remaining"]);
      for (const plugin of runtime.catalog) {
        expect(
          yield* runtime
            .invoke(request(runtime, { pluginId: plugin.pluginId }), principal)
            .pipe(Effect.flip),
        ).toMatchObject({ code: "unavailable" });
      }
      yield* Scope.close(host, Exit.void).pipe(Effect.exit);
      expect(cleanups).toHaveLength(3);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["releaseId", "hostApiVersion"] as const)(
    "rejects a provider/feature %s mismatch before loading the feature",
    (field) =>
      Effect.gen(function* () {
        let loads = 0;
        const runtime = yield* build(
          fixture({
            providerPlugins: [{ ...release, [field]: "different" }],
            load: () => {
              loads++;
              return Promise.resolve({});
            },
          }),
        );
        expect(runtime.catalog[0]?.available).toBe(false);
        expect(loads).toBe(0);
        expect(yield* runtime.invoke(request(runtime), principal).pipe(Effect.flip)).toMatchObject({
          code: "unavailable",
        });
      }).pipe(Effect.scoped),
  );

  it.effect("admits a feature whose identity and release match its provider contribution", () =>
    Effect.gen(function* () {
      const runtime = yield* build(fixture({ providerPlugins: [release] }));
      const result = yield* runtime.invoke(request(runtime), principal);
      expect(result.value).toMatchObject({
        title: "Canonical thread",
        project: "Canonical project",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("times out activation, finalizes its resources, and never advertises it", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      let finalized = 0;
      const activation = Effect.addFinalizer(() =>
        Effect.sync(() => {
          finalized++;
        }),
      ).pipe(Effect.andThen(Deferred.succeed(started, undefined)), Effect.andThen(Effect.never));
      const fiber = yield* Effect.forkChild(build(fixture({ activate: activation })));
      yield* Deferred.await(started);
      yield* TestClock.adjust(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
      const runtime = yield* Fiber.join(fiber);
      expect(finalized).toBe(1);
      expect(runtime.catalog[0]?.available).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("does not activate after the host closes during a state migration", () =>
    Effect.gen(function* () {
      const stateStore = yield* FeatureStateStore.FeatureStateStore;
      const entered = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const host = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
      const migration = {
        id: "initial",
        checksum: "a".repeat(64),
        fromVersion: 0,
        toVersion: 1,
      };
      const state: FeatureStateDeclaration = {
        scope: "environment",
        namespace: "example.pending-context",
        schemaVersion: 1,
        minimumReaderVersion: 1,
        migrations: [migration],
      };
      const selected: FeaturePluginRelease = { ...release, format: 2, state };
      let activated = 0;
      const fiber = yield* Effect.forkChild(
        build(
          fixture({
            stateStore,
            selected: { format: 1, plugins: [{ enabled: true, release: selected }] },
            load: () =>
              Promise.resolve({
                featurePlugin: {
                  pluginId: selected.pluginId,
                  releaseId: selected.releaseId,
                  hostApiVersion: selected.hostApiVersion,
                  target: "node",
                  state: {
                    declaration: state,
                    schema: Schema.Struct({ preference: Schema.String }),
                    migrations: [
                      {
                        ...migration,
                        migrate: () =>
                          Deferred.succeed(entered, undefined).pipe(
                            Effect.andThen(Deferred.await(resume)),
                            Effect.as({ preference: "saved before activation" }),
                          ),
                      },
                    ],
                  } satisfies FeatureStateImplementation,
                  activate: Effect.sync(() => {
                    activated++;
                    return [readContext];
                  }),
                },
              }),
          }),
        ).pipe(Scope.provide(host)),
      );
      yield* Deferred.await(entered);
      yield* Scope.close(host, Exit.void);
      yield* Deferred.succeed(resume, undefined);
      const runtime = yield* Fiber.join(fiber);
      expect((yield* stateStore.inspect(state.namespace))?.value).toEqual({
        preference: "saved before activation",
      });
      expect(activated).toBe(0);
      expect(runtime.catalog[0]?.available).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(stateStorageLayer())),
  );

  it.effect("bounds cleanup after a failed activation and still admits the next plugin", () =>
    Effect.gen(function* () {
      const hangingRelease = { ...release, pluginId: "example/hanging-cleanup" };
      const cleanupStarted = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(
        build(
          fixture({
            selected: {
              format: 1,
              plugins: [
                { enabled: true, release: hangingRelease },
                { enabled: true, release },
              ],
            },
            load: (selected) =>
              Promise.resolve({
                featurePlugin: {
                  pluginId: selected.pluginId,
                  releaseId: selected.releaseId,
                  hostApiVersion: selected.hostApiVersion,
                  target: "node",
                  activate:
                    selected.pluginId === hangingRelease.pluginId
                      ? Effect.addFinalizer(() =>
                          Deferred.succeed(cleanupStarted, undefined).pipe(
                            Effect.andThen(Effect.never),
                          ),
                        ).pipe(Effect.andThen(Effect.die(new Error("Activation failed"))))
                      : Effect.succeed([readContext]),
                },
              }),
          }),
        ),
      );
      yield* Deferred.await(cleanupStarted);
      yield* TestClock.adjust(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
      const runtime = yield* Fiber.join(fiber);
      expect(runtime.catalog.map(({ pluginId, available }) => ({ pluginId, available }))).toEqual([
        { pluginId: hangingRelease.pluginId, available: false },
        { pluginId: release.pluginId, available: true },
      ]);
      expect((yield* runtime.invoke(request(runtime), principal)).value).toMatchObject({
        title: "Canonical thread",
      });
    }).pipe(Effect.scoped),
  );

  it.effect.each(["deadline", "host-close"] as const)(
    "a load that resolves after %s cannot activate or publish",
    (kind) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const pending = Promise.withResolvers<unknown>();
        const host = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
        let activated = 0;
        const fiber = yield* Effect.forkChild(
          build(
            fixture({
              load: () => {
                Deferred.doneUnsafe(started, Effect.void);
                return pending.promise;
              },
            }),
          ).pipe(Scope.provide(host)),
        );
        yield* Deferred.await(started);
        if (kind === "deadline") {
          yield* TestClock.adjust(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
          yield* Fiber.join(fiber);
        } else {
          yield* Scope.close(host, Exit.void);
        }
        pending.resolve({
          featurePlugin: {
            pluginId: release.pluginId,
            releaseId: release.releaseId,
            hostApiVersion: release.hostApiVersion,
            target: "node",
            activate: Effect.sync(() => {
              activated++;
              return [readContext];
            }),
          },
        });
        yield* Effect.promise(() => pending.promise);
        const runtime = yield* Fiber.join(fiber);
        expect(activated).toBe(0);
        expect(runtime.catalog[0]?.available).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["deadline", "host-close", "rpc-cancel"] as const)(
    "finalizes admitted work on %s",
    (kind) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const stopped = yield* Deferred.make<void>();
        let finalized = 0;
        const host = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
        const handler: FeatureOperationHandler = {
          ...readContext,
          handle: () =>
            Effect.addFinalizer(() =>
              Effect.sync(() => {
                finalized++;
              }).pipe(Effect.andThen(Deferred.succeed(stopped, undefined))),
            ).pipe(
              Effect.andThen(Deferred.succeed(started, undefined)),
              Effect.andThen(Effect.never),
            ),
        };
        const runtime = yield* build(fixture({ activate: Effect.succeed([handler]) })).pipe(
          Scope.provide(host),
        );
        const input = request(runtime, { deadlineMs: 50 });
        const group = WsRpcGroup.omit(
          ...[...WsRpcGroup.requests.keys()].filter(
            (
              tag,
            ): tag is Exclude<
              keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
              typeof WS_METHODS.pluginsInvoke
            > => tag !== WS_METHODS.pluginsInvoke,
          ),
        );
        const client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(
              group.toLayer({
                [WS_METHODS.pluginsInvoke]: (input) => runtime.invoke(input, principal),
              }),
              RpcAuthorization.layer(principal.scopes),
            ),
          ),
        );
        const fiber = yield* Effect.forkChild(client[WS_METHODS.pluginsInvoke](input));
        yield* Deferred.await(started);
        if (kind === "deadline") {
          yield* TestClock.adjust(50);
          expect(yield* Fiber.join(fiber).pipe(Effect.flip)).toMatchObject({
            code: "deadline",
            retryable: true,
          });
        } else if (kind === "host-close") {
          yield* Scope.close(host, Exit.void);
          yield* Fiber.interrupt(fiber);
          expect(yield* runtime.invoke(input, principal).pipe(Effect.flip)).toMatchObject({
            code: "unavailable",
          });
        } else {
          yield* Fiber.interrupt(fiber);
        }
        yield* Deferred.await(stopped);
        expect(finalized).toBe(1);
      }).pipe(Effect.scoped),
  );
});
