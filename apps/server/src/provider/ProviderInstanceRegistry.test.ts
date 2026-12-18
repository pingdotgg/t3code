import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  type ClaudeSettings,
  type CodexSettings,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  type ResolvedProviderInstanceEnvironment,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  SecretProviderId,
  SettingsSecretValue,
  type SecretReference,
} from "@t3tools/contracts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeDriver, type ClaudeDriverEnv } from "./Drivers/ClaudeDriver.ts";
import { CodexDriver, type CodexDriverEnv } from "./Drivers/CodexDriver.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ResetCreditCoordinator from "./resetCreditCoordinator.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { makeProviderInstanceRegistry } from "./ProviderInstanceRegistry.ts";
import { ProviderDriverError } from "./Errors.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderOrchestrationAdapterInfrastructure from "./ProviderOrchestrationAdapterInfrastructure.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProviderHostLive from "./ProviderHostLive.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import type { AnyProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";

const layerTestHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
  ),
);

// The mock CLIs from makeTildeProviderFixtures are scripts Windows cannot execute.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const TEST_EPOCH = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");

const layerBackgroundPolicyAlwaysRun = Layer.succeed(
  BackgroundPolicy.BackgroundPolicy,
  BackgroundPolicy.BackgroundPolicy.of({
    reportClientActivity: () => Effect.void,
    removeRpcClient: () => Effect.void,
    snapshot: Effect.succeed({
      hostPower: {
        source: "unknown",
        idle: "unknown",
        idleSeconds: null,
        locked: "unknown",
        suspended: false,
        onBattery: "unknown",
        lowPowerMode: "unknown",
        thermalState: "unknown",
        stale: true,
        updatedAt: TEST_EPOCH,
      },
      leases: [],
      activeForegroundLeaseCount: 0,
      activeScopeKeys: [],
      shouldRunOpportunisticWork: true,
      updatedAt: TEST_EPOCH,
    }),
    shouldRunScopeWork: () => Effect.succeed(true),
    shouldRunOpportunisticWork: Effect.succeed(true),
    shouldRunHostWork: Effect.succeed(true),
  }),
);

const makeCodexConfig = (overrides: Partial<CodexSettings>): CodexSettings => ({
  enabled: false,
  binaryPath: "codex",
  homePath: "",
  shadowHomePath: "",
  launchArgs: "",
  customModels: [],
  ...overrides,
});

const makeClaudeConfig = (overrides: Partial<ClaudeSettings>): ClaudeSettings => ({
  customModelsOnly: false,
  enabled: false,
  binaryPath: "claude",
  homePath: "",
  customModels: [],
  launchArgs: "",
  autoCompactWindow: "",
  idleCompaction: "default",
  ...overrides,
});

const makeTildeProviderFixtures = Effect.fn(
  "ProviderInstanceRegistry.test.makeTildeProviderFixtures",
)(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homePath = yield* HostProcess.HomeDirectory;
  const fixtureDir = yield* fileSystem.makeTempDirectoryScoped({
    directory: homePath,
    prefix: ".t3-provider-path-test-",
  });
  yield* fileSystem.writeFileString(
    path.join(fixtureDir, "package.json"),
    JSON.stringify({ type: "commonjs" }),
  );
  const codexPath = path.join(fixtureDir, "codex");
  const claudePath = path.join(fixtureDir, "claude.mjs");
  const claudeHomePath = path.join(fixtureDir, "claude-home");
  const codexScriptPath = path.join(fixtureDir, "codex-script.json");
  const codexFixtureDir = path.join(import.meta.dirname, "testFixtures");

  yield* fileSystem.copyFile(path.join(codexFixtureDir, "codexCollabMockPeer.sh"), codexPath);
  yield* fileSystem.copyFile(
    path.join(codexFixtureDir, "codexCollabMockPeer.mjs"),
    path.join(fixtureDir, "codexCollabMockPeer.mjs"),
  );
  yield* fileSystem.copyFile(
    path.join(codexFixtureDir, "codexMultiAgentWire.json"),
    path.join(fixtureDir, "codexMultiAgentWire.json"),
  );
  yield* fileSystem.writeFileString(
    codexScriptPath,
    JSON.stringify({ rootThreadId: "probe-thread", notifications: [] }),
  );
  yield* fileSystem.chmod(codexPath, 0o755);

  yield* fileSystem.copyFile(
    yield* path.fromFileUrl(
      new URL("./testing/ProviderInstanceRegistryLive.fixture.mjs", import.meta.url),
    ),
    claudePath,
  );
  yield* fileSystem.chmod(claudePath, 0o755);
  yield* fileSystem.makeDirectory(claudeHomePath);

  const asTildePath = (filePath: string) => `~/${path.relative(homePath, filePath)}`;
  return {
    codexBinaryPath: asTildePath(codexPath),
    claudeBinaryPath: asTildePath(claudePath),
    claudeHomePath,
    codexScriptPath,
  };
});

describe("ProviderInstanceRegistry — multi-instance codex slice", () => {
  const layerBaseInfra = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    layerTestHttpClient,
    ModelManifest.layerTest,
    ServerSettings.layerTest({ enableProviderUpdateChecks: false }),
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("00000000-0000-4000-8000-000000000001")),
    }),
    layerBackgroundPolicyAlwaysRun,
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
    ProviderLatestVersions.layer,
    McpProviderSessions.layer,
    ProviderInstallationGate.layer,
    ResetCreditCoordinator.layerTest,
    Layer.succeed(
      CodexManagedTokenBroker.CodexManagedTokenBroker,
      CodexManagedTokenBroker.CodexManagedTokenBroker.of({
        endpoint: Effect.succeed("unused-private-pipe"),
        awaitIdle: Effect.void,
      }),
    ),
  );
  const layerBaseDeps = Layer.mergeAll(
    ServerSecretStore.layer,
    SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) }),
    CodexInstallation.CodexInstallation.layer.pipe(
      Layer.provide(Layer.succeed(HostProcess.Environment, {})),
    ),
  ).pipe(
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), {
        prefix: "provider-instance-registry-test",
      }),
    ),
    Layer.provideMerge(layerBaseInfra),
  );
  const layerBase = ProviderHostLive.layer.pipe(Layer.provideMerge(layerBaseDeps));
  const layerTest = ProviderOrchestrationAdapterInfrastructure.layer.pipe(
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provideMerge(PortScanner.layerTest),
    Layer.provideMerge(layerBase),
  );

  it.effect.each(["replacement", "removal", "creation failure"] as const)(
    "detaches retired provider scopes after repeated %s",
    (scenario) =>
      Effect.gen(function* () {
        const parent = yield* Scope.make();
        const fileSystem = yield* FileSystem.FileSystem;
        const homePath = yield* fileSystem.makeTempDirectoryScoped();
        let creates = 0;
        let closes = 0;
        const driver: typeof CodexDriver = {
          ...CodexDriver,
          create: Effect.fn("ProviderInstanceRegistry.test.create")(function* (
            input: Parameters<typeof CodexDriver.create>[0],
          ) {
            creates++;
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                closes++;
              }),
            );
            if (input.config.binaryPath === "creation-failure") {
              return yield* new ProviderDriverError({
                driver: CodexDriver.driverKind,
                instanceId: input.instanceId,
                detail: "fixture creation failed",
              });
            }
            return yield* CodexDriver.create(input);
          }),
        };
        const siblingId = ProviderInstanceId.make("sibling");
        const retiredId = ProviderInstanceId.make("retired");
        const entry = {
          driver: CodexDriver.driverKind,
          enabled: false,
          config: makeCodexConfig({ homePath }),
        };
        yield* Effect.gen(function* () {
          const { registry, mutator } = yield* makeProviderInstanceRegistry({
            drivers: [driver],
            configMap: { [siblingId]: entry },
          });
          const sibling = yield* registry.getInstance(siblingId);
          const finalizerCount = () => {
            const state = parent.state;
            return state._tag === "Open" ? (state.finalizers?.size ?? 1) : 0;
          };
          const baseline = finalizerCount();
          for (let index = 0; index < 20; index++) {
            yield* mutator.reconcile({
              [siblingId]: entry,
              [retiredId]: {
                ...entry,
                config: makeCodexConfig({
                  homePath,
                  binaryPath: scenario === "creation failure" ? "creation-failure" : "unused-codex",
                  customModels: [`revision-${index}`],
                }),
              },
            });
            if (scenario === "removal") yield* mutator.reconcile({ [siblingId]: entry });
          }
          yield* mutator.reconcile({ [siblingId]: entry });
          expect(yield* registry.getInstance(siblingId)).toBe(sibling);
          expect(closes).toBe(creates - 1);
          expect(parent.state._tag).toBe("Open");
          expect(finalizerCount()).toBe(baseline);
        }).pipe(
          Effect.provideService(Scope.Scope, parent),
          Effect.ensuring(Scope.close(parent, Exit.void)),
        );
        expect(closes).toBe(creates);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps the live instance when only displayName changes", () =>
    Effect.gen(function* () {
      let closed = 0;
      const driver: typeof CodexDriver = {
        ...CodexDriver,
        create: (input) =>
          Effect.gen(function* () {
            const instance = yield* CodexDriver.create(input);
            yield* Effect.addFinalizer(() => Effect.sync(() => closed++));
            return instance;
          }),
      };
      const instanceId = ProviderInstanceId.make("account-a");
      const entry = {
        driver: CodexDriver.driverKind,
        enabled: false,
        displayName: "Account A",
        config: makeCodexConfig({}),
      };
      const { registry, mutator } = yield* makeProviderInstanceRegistry({
        drivers: [driver],
        configMap: { [instanceId]: entry },
      });
      const instance = yield* registry.getInstance(instanceId);
      const changes = yield* registry.subscribeChanges;
      yield* mutator.reconcile({ [instanceId]: { ...entry, displayName: "Renamed" } });
      expect(closed).toBe(0);
      expect(yield* registry.getInstance(instanceId)).toBe(instance);
      yield* PubSub.take(changes);
      expect(yield* instance!.snapshot.getSnapshot).toMatchObject({ displayName: "Renamed" });
    }).pipe(Effect.provide(layerTest)),
  );

  const drainCases = ["last session", "removal", "failed swap", "access change", "rotated secret"];
  it.effect.each(drainCases)("drains old catalogs on %s", (reason) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("account-a");
      let failCreate = false;
      const driver: typeof CodexDriver = {
        ...CodexDriver,
        create: (input) => {
          if (failCreate) {
            return Effect.fail(
              new ProviderDriverError({
                driver: CodexDriver.driverKind,
                instanceId,
                detail: "failed swap",
              }),
            );
          }
          return CodexDriver.create(input).pipe(
            Effect.map((instance) => ({
              ...instance,
              orchestrationAdapter: {
                ...instance.orchestrationAdapter,
                openSession: () => Effect.never,
              },
            })),
          );
        },
      };
      const rotate = reason === "rotated secret";
      const secret = { provider: SecretProviderId.make("personal"), reference: "key" };
      const entry = {
        driver: driver.driverKind,
        enabled: rotate,
        ...(rotate && { environment: [{ name: "KEY", value: secret, sensitive: true }] }),
        ...(reason !== "last session" && { config: { customModels: ["old"] } }),
      };
      const { registry, mutator } = yield* makeProviderInstanceRegistry({
        drivers: [driver],
        configMap: {},
      }).pipe(
        Effect.provideService(SecretResolver.SecretResolver, {
          label: (provider) => Effect.succeed(provider),
          read: () => Effect.succeed([rotate && failCreate ? "new-key" : "old-key"]),
          invalidate: () => Effect.void,
        }),
      );
      yield* mutator.reconcile({ [instanceId]: entry });
      const first = (yield* registry.getInstance(instanceId))!.orchestrationAdapter;
      const supersededSeen = yield* first.superseded!.pipe(
        Effect.andThen(
          Effect.all({
            current: registry.getInstance(instanceId),
            isSuperseded: first.isSuperseded!,
            isRetired: first.isRetired!,
          }),
        ),
        Effect.forkChild({ startImmediately: true }),
      );
      const ended = yield* first.retired!.pipe(
        Effect.andThen(
          Effect.all({
            current: registry.getInstance(instanceId),
            isRetired: first.isRetired!,
          }),
        ),
        Effect.forkChild({ startImmediately: true }),
      );
      const open = (id: string) =>
        first
          .openSession({
            threadId: ThreadId.make(id),
            providerSessionId: ProviderSessionId.make(id),
            modelSelection: { instanceId, model: "old" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
          })
          .pipe(Effect.scoped);
      const a = yield* open("a").pipe(Effect.forkChild({ startImmediately: true }));
      const b = yield* open("b").pipe(Effect.forkChild({ startImmediately: true }));
      const next = { ...entry, config: { customModels: ["new"] } };
      if (reason === "failed swap" || rotate) {
        failCreate = true;
        yield* mutator.reconcile({ [instanceId]: next });
        expect(yield* registry.getInstance(instanceId)).toBeUndefined();
        if (rotate) {
          const retiredState = yield* Fiber.join(ended);
          expect(retiredState.current).toBeUndefined();
          expect(retiredState.isRetired).toBe(true);
          expect(yield* first.isSuperseded!).toBe(false);
          expect(supersededSeen.pollUnsafe()).toBeUndefined();
          return;
        }
        failCreate = false;
      }
      yield* mutator.reconcile({ [instanceId]: next });
      expect((yield* registry.getInstance(instanceId))!.orchestrationAdapter).not.toBe(first);
      const supersededState = yield* Fiber.join(supersededSeen);
      expect(supersededState.current?.orchestrationAdapter).not.toBe(first);
      expect(supersededState.isSuperseded).toBe(true);
      expect(supersededState.isRetired).toBe(false);
      yield* Fiber.interrupt(a);
      expect(ended.pollUnsafe()).toBeUndefined();
      expect(yield* Effect.flip(open("stale"))).toMatchObject({
        _tag: "ProviderAdapterOpenSessionError",
        providerSessionId: "stale",
      });
      if (reason === "removal") yield* mutator.reconcile({});
      else if (reason === "access change") {
        yield* mutator.reconcile({ [instanceId]: { ...next, usageAccess: "allowed" } });
      } else yield* Fiber.interrupt(b);
      const retiredState = yield* Fiber.join(ended);
      if (reason === "removal") expect(retiredState.current).toBeUndefined();
      else expect(retiredState.current?.orchestrationAdapter).not.toBe(first);
      expect(retiredState.isRetired).toBe(true);
    }).pipe(Effect.provide(layerTest)),
  );
  it.effect("retires the adapter only when a runtime setting changes", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("account-a");
      const entry = {
        driver: CodexDriver.driverKind,
        enabled: false,
        displayName: "Account A",
        config: makeCodexConfig({}),
      };
      const { registry, mutator } = yield* makeProviderInstanceRegistry({
        drivers: [CodexDriver],
        configMap: { [instanceId]: entry },
      });
      const retired = (yield* registry.getInstance(instanceId))!.orchestrationAdapter.retired!;
      const retiredFiber = yield* retired.pipe(Effect.forkChild({ startImmediately: true }));

      yield* mutator.reconcile({ [instanceId]: { ...entry, displayName: "Renamed" } });
      expect(retiredFiber.pollUnsafe()).toBeUndefined();

      yield* mutator.reconcile({
        [instanceId]: { ...entry, config: makeCodexConfig({ customModels: ["next"] }) },
      });
      yield* Fiber.join(retiredFiber);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "closes remaining draining scopes and publishes changes when one retired finalizer defects",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("codex-draining-defect");
        let createdCount = 0;
        let secondClosed = false;
        const driver: AnyProviderDriver<CodexDriverEnv> = {
          ...CodexDriver,
          create: (input) =>
            Effect.gen(function* () {
              const index = ++createdCount;
              if (index === 1) {
                yield* Effect.addFinalizer(() => Effect.die("finalizer boom"));
              } else if (index === 2) {
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    secondClosed = true;
                  }),
                );
              }
              const instance = yield* CodexDriver.create(input);
              return {
                ...instance,
                orchestrationAdapter: {
                  ...instance.orchestrationAdapter,
                  openSession: () => Effect.never,
                },
              };
            }),
        };
        const base = {
          driver: driver.driverKind,
          enabled: false,
          config: makeCodexConfig({ customModels: ["v1"] }),
        };
        const { registry, mutator } = yield* makeProviderInstanceRegistry({
          drivers: [driver],
          configMap: { [instanceId]: base },
        });
        const openSessionOn = (
          adapter: NonNullable<Awaited<ProviderInstance["orchestrationAdapter"]>>,
          id: string,
        ) =>
          adapter
            .openSession({
              threadId: ThreadId.make(id),
              providerSessionId: ProviderSessionId.make(id),
              modelSelection: { instanceId, model: "v1" },
              runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
            })
            .pipe(Effect.scoped, Effect.forkChild({ startImmediately: true }));

        const first = (yield* registry.getInstance(instanceId))!.orchestrationAdapter;
        const holdFirst = yield* openSessionOn(first, "s1");
        yield* mutator.reconcile({
          [instanceId]: { ...base, config: makeCodexConfig({ customModels: ["v2"] }) },
        });
        const second = (yield* registry.getInstance(instanceId))!.orchestrationAdapter;
        const holdSecond = yield* openSessionOn(second, "s2");
        yield* mutator.reconcile({
          [instanceId]: { ...base, config: makeCodexConfig({ customModels: ["v3"] }) },
        });

        const changes = yield* registry.subscribeChanges;
        const retiredSecond = yield* second.retired!.pipe(
          Effect.andThen(
            Effect.all({
              current: registry.getInstance(instanceId),
              firstRetired: first.isRetired!,
              secondRetired: second.isRetired!,
            }),
          ),
          Effect.forkChild({ startImmediately: true }),
        );
        // Non-catalog change retires both draining scopes (v1 defects, v2 must still close) and publishes changes.
        yield* mutator.reconcile({});
        expect(yield* first.isRetired!).toBe(true);
        expect(yield* second.isRetired!).toBe(true);
        expect(secondClosed).toBe(true);
        const stateAtRetire = yield* Fiber.join(retiredSecond);
        expect(stateAtRetire.current).toBeUndefined();
        expect(stateAtRetire.firstRetired).toBe(true);
        expect(stateAtRetire.secondRetired).toBe(true);
        expect(yield* registry.getInstance(instanceId)).toBeUndefined();
        yield* PubSub.take(changes);
        yield* Fiber.interrupt(holdFirst);
        yield* Fiber.interrupt(holdSecond);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "commits unavailable snapshots and publishes changes when reconcile is interrupted during scope close",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("codex-interrupt-close");
        const closeStarted = yield* Deferred.make<void>();
        const releaseClose = yield* Deferred.make<void>();
        let failCreate = false;
        const driver: AnyProviderDriver<CodexDriverEnv> = {
          ...CodexDriver,
          create: (input) =>
            failCreate
              ? Effect.fail(
                  new ProviderDriverError({
                    driver: CodexDriver.driverKind,
                    instanceId,
                    detail: "replacement failed",
                  }),
                )
              : Effect.gen(function* () {
                  yield* Effect.addFinalizer(() =>
                    Deferred.succeed(closeStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseClose)),
                    ),
                  );
                  return yield* CodexDriver.create(input);
                }),
        };
        const base = {
          driver: driver.driverKind,
          enabled: false,
          config: makeCodexConfig({ customModels: ["v1"] }),
        };
        const { registry, mutator } = yield* makeProviderInstanceRegistry({
          drivers: [driver],
          configMap: { [instanceId]: base },
        });
        const changes = yield* registry.subscribeChanges;
        failCreate = true;
        const reconcileFiber = yield* mutator
          .reconcile({
            [instanceId]: { ...base, config: makeCodexConfig({ customModels: ["v2"] }) },
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(closeStarted);
        // Unavailable snapshots are already committed while scope finalizers are still closing.
        expect(yield* registry.getInstance(instanceId)).toBeUndefined();
        expect((yield* registry.listUnavailable).map((item) => item.instanceId)).toEqual([
          instanceId,
        ]);
        const interruptFiber = yield* Fiber.interrupt(reconcileFiber).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(releaseClose, undefined);
        yield* Fiber.join(interruptFiber);
        yield* PubSub.take(changes);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["reconcile-retires-draining", "natural-drain-before-reconcile"] as const)(
    "waits for draining async driver finalizers before reconcile finishes (%s)",
    (mode) =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make(`codex-async-close-${mode}`);
        const v1CloseStarted = yield* Deferred.make<void>();
        const releaseV1Close = yield* Deferred.make<void>();
        const v2CloseStarted = yield* Deferred.make<void>();
        const releaseV2Close = yield* Deferred.make<void>();
        let createdCount = 0;
        let v1Finalized = false;
        const driver: AnyProviderDriver<CodexDriverEnv> = {
          ...CodexDriver,
          create: (input) =>
            Effect.gen(function* () {
              const index = ++createdCount;
              if (index === 1) {
                yield* Effect.addFinalizer(() =>
                  Deferred.succeed(v1CloseStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseV1Close)),
                    Effect.andThen(
                      Effect.sync(() => {
                        v1Finalized = true;
                      }),
                    ),
                  ),
                );
              } else if (index === 2 && mode === "reconcile-retires-draining") {
                yield* Effect.addFinalizer(() =>
                  Deferred.succeed(v2CloseStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseV2Close)),
                  ),
                );
              }
              const instance = yield* CodexDriver.create(input);
              return {
                ...instance,
                orchestrationAdapter: {
                  ...instance.orchestrationAdapter,
                  openSession: () => Effect.never,
                },
              };
            }),
        };
        const base = {
          driver: driver.driverKind,
          enabled: false,
          config: makeCodexConfig({ customModels: ["v1"] }),
        };
        const { registry, mutator } = yield* makeProviderInstanceRegistry({
          drivers: [driver],
          configMap: { [instanceId]: base },
        });
        const first = (yield* registry.getInstance(instanceId))!.orchestrationAdapter;
        const sessionReleased = yield* Deferred.make<void>();
        const holdFirst = yield* first
          .openSession({
            threadId: ThreadId.make("t1"),
            providerSessionId: ProviderSessionId.make("s1"),
            modelSelection: { instanceId, model: "v1" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
          })
          .pipe(
            Effect.scoped,
            Effect.ensuring(Deferred.succeed(sessionReleased, undefined)),
            Effect.forkChild({ startImmediately: true }),
          );

        yield* mutator.reconcile({
          [instanceId]: { ...base, config: makeCodexConfig({ customModels: ["v2"] }) },
        });

        if (mode === "reconcile-retires-draining") {
          // Simulate ProviderSessionManager.releaseWhenRetired closing S1 as soon as retired fires.
          yield* first.retired!.pipe(
            Effect.andThen(Fiber.interrupt(holdFirst)),
            Effect.forkChild({ startImmediately: true }),
          );
          const reconcileFiber = yield* mutator
            .reconcile({})
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(v2CloseStarted);
          yield* Deferred.await(sessionReleased);
          // S1's lease finalizer must not have stolen v1's Scope.close while v2 was closing.
          expect(yield* Deferred.isDone(v1CloseStarted)).toBe(false);
          yield* Deferred.succeed(releaseV2Close, undefined);
          yield* Deferred.await(v1CloseStarted);
          yield* Effect.yieldNow;
          expect(reconcileFiber.pollUnsafe()).toBeUndefined();
          expect(v1Finalized).toBe(false);
          yield* Deferred.succeed(releaseV1Close, undefined);
          yield* Fiber.join(reconcileFiber);
          expect(v1Finalized).toBe(true);
        } else {
          // Natural drain starts closing v1's async finalizer just before reconcile arrives.
          const drainInterrupt = yield* Fiber.interrupt(holdFirst).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Deferred.await(v1CloseStarted);
          const reconcileFiber = yield* mutator
            .reconcile({})
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Effect.yieldNow;
          expect(reconcileFiber.pollUnsafe()).toBeUndefined();
          expect(v1Finalized).toBe(false);
          yield* Deferred.succeed(releaseV1Close, undefined);
          yield* Fiber.join(reconcileFiber);
          yield* Fiber.join(drainInterrupt);
          expect(v1Finalized).toBe(true);
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["parent-waits-for-drain", "reconcile-waits-for-parent"] as const)(
    "coordinates parentScope teardown with single-flight child close (%s)",
    (mode) =>
      Effect.gen(function* () {
        const parent = yield* Scope.make();
        const instanceId = ProviderInstanceId.make(`codex-parent-close-${mode}`);
        const v1CloseStarted = yield* Deferred.make<void>();
        const releaseV1Close = yield* Deferred.make<void>();
        let createdCount = 0;
        let v1Finalized = false;
        const driver: AnyProviderDriver<CodexDriverEnv> = {
          ...CodexDriver,
          create: (input) =>
            Effect.gen(function* () {
              const index = ++createdCount;
              if (index === 1) {
                yield* Effect.addFinalizer(() =>
                  Deferred.succeed(v1CloseStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseV1Close)),
                    Effect.andThen(
                      Effect.sync(() => {
                        v1Finalized = true;
                      }),
                    ),
                  ),
                );
              }
              const instance = yield* CodexDriver.create(input);
              return {
                ...instance,
                orchestrationAdapter: {
                  ...instance.orchestrationAdapter,
                  openSession: () => Effect.never,
                },
              };
            }),
        };
        const base = {
          driver: driver.driverKind,
          enabled: false,
          config: makeCodexConfig({ customModels: ["v1"] }),
        };
        const { registry, mutator } = yield* makeProviderInstanceRegistry({
          drivers: [driver],
          configMap: { [instanceId]: base },
        }).pipe(Effect.provideService(Scope.Scope, parent));

        const first = (yield* registry.getInstance(instanceId))!.orchestrationAdapter;
        const holdFirst = yield* first
          .openSession({
            threadId: ThreadId.make("t1"),
            providerSessionId: ProviderSessionId.make("s1"),
            modelSelection: { instanceId, model: "v1" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
          })
          .pipe(Effect.scoped, Effect.forkChild({ startImmediately: true }));

        if (mode === "parent-waits-for-drain") {
          yield* mutator.reconcile({
            [instanceId]: { ...base, config: makeCodexConfig({ customModels: ["v2"] }) },
          });
          const drainInterrupt = yield* Fiber.interrupt(holdFirst).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Deferred.await(v1CloseStarted);
          const parentCloseFiber = yield* Scope.close(parent, Exit.void).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Effect.yieldNow;
          expect(parentCloseFiber.pollUnsafe()).toBeUndefined();
          expect(v1Finalized).toBe(false);
          yield* Deferred.succeed(releaseV1Close, undefined);
          yield* Fiber.join(parentCloseFiber);
          yield* Fiber.join(drainInterrupt);
          expect(v1Finalized).toBe(true);
        } else {
          const parentCloseFiber = yield* Scope.close(parent, Exit.void).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Deferred.await(v1CloseStarted);
          const reconcileFiber = yield* mutator
            .reconcile({
              [instanceId]: { ...base, config: makeCodexConfig({ customModels: ["v2"] }) },
            })
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Effect.yieldNow;
          expect(reconcileFiber.pollUnsafe()).toBeUndefined();
          expect(v1Finalized).toBe(false);
          expect(yield* first.isRetired!).toBe(true);
          expect(yield* first.isSuperseded!).toBe(false);
          yield* Deferred.succeed(releaseV1Close, undefined);
          yield* Fiber.join(parentCloseFiber);
          yield* Fiber.join(reconcileFiber);
          expect(v1Finalized).toBe(true);
          expect(yield* registry.getInstance(instanceId)).toBeUndefined();
          yield* Fiber.interrupt(holdFirst);
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("lists a blocked driver's instances as unavailable without running them", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex");
      const reason = "Example Corp's policy does not allow the Codex provider.";
      const { registry } = yield* makeProviderInstanceRegistry({
        drivers: [CodexDriver],
        configMap: { [instanceId]: { driver: ProviderDriverKind.make("codex") } },
        blockedReason: (driver) => (driver === "codex" ? reason : undefined),
      });

      expect(yield* registry.getInstance(instanceId)).toBeUndefined();
      const [unavailable] = yield* registry.listUnavailable;
      expect(unavailable?.instanceId).toBe(instanceId);
      expect(unavailable?.availability).toBe("unavailable");
      expect(unavailable?.unavailableReason).toBe(reason);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("runs Codex and Claude readiness probes from configured tilde paths", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();

      const codexId = ProviderInstanceId.make("codex_tilde");
      const claudeId = ProviderInstanceId.make("claude_tilde");
      const configMap: ProviderInstanceConfigMap = {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          environment: [
            {
              name: "T3_CODEX_COLLAB_SCRIPT",
              value: fixtures.codexScriptPath,
              sensitive: false,
            },
          ],
          config: makeCodexConfig({ enabled: true, binaryPath: fixtures.codexBinaryPath }),
        },
        [claudeId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          config: makeClaudeConfig({
            enabled: true,
            binaryPath: fixtures.claudeBinaryPath,
            homePath: fixtures.claudeHomePath,
          }),
        },
      };

      const { registry } = yield* makeProviderInstanceRegistry<CodexDriverEnv | ClaudeDriverEnv>({
        drivers: [CodexDriver, ClaudeDriver],
        configMap,
      });
      const codex = yield* registry.getInstance(codexId);
      const claude = yield* registry.getInstance(claudeId);
      expect(codex).toBeDefined();
      expect(claude).toBeDefined();

      const [codexSnapshot, claudeSnapshot] = yield* Effect.all(
        [codex!.snapshot.refresh, claude!.snapshot.refresh],
        { concurrency: "unbounded" },
      );
      expect(codexSnapshot).toMatchObject({ status: "ready", installed: true, version: "0.0.0" });
      expect(claudeSnapshot).toMatchObject({
        status: "ready",
        installed: true,
        version: "2.1.219",
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.live.each(["anthropic", "openai"] as const)(
    "keeps the real %s BYOK gateway origin in Claude authentication metadata",
    (protocol) =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fixtures = yield* makeTildeProviderFixtures();
        const instanceId = ProviderInstanceId.make(`claude_gateway_${protocol}`);
        const { registry, mutator } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
          drivers: [ClaudeDriver],
          configMap: {
            [instanceId]: {
              driver: ClaudeDriver.driverKind,
              enabled: true,
              environment: [
                {
                  name: "ANTHROPIC_BASE_URL",
                  value: "https://gateway.example/prefix/v1",
                  sensitive: false,
                },
                { name: "ANTHROPIC_AUTH_TOKEN", value: "fake-gateway-token", sensitive: true },
                { name: "T3_CLAUDE_API_FORMAT", value: protocol, sensitive: false },
              ],
              config: makeClaudeConfig({
                enabled: true,
                binaryPath: fixtures.claudeBinaryPath,
                homePath: fixtures.claudeHomePath,
                customModelsOnly: true,
                customModels: ["custom-model"],
              }),
            },
          },
        });
        const instance = yield* registry.getInstance(instanceId);
        expect(instance).toBeDefined();
        expect(instance!.auth).toBeUndefined();
        const snapshot = yield* instance!.snapshot.refresh;
        expect(snapshot.setup).toEqual({ canAuthenticate: false, canInstall: false });
        expect(snapshot.auth).toMatchObject({
          type: "customEndpoint",
          endpoint: "https://gateway.example",
        });
        expect(JSON.stringify(snapshot.auth)).not.toContain("fake-gateway-token");
        const native = yield* instance!.resolveNativeCli!;
        expect(native.command).toBe(
          fixtures.claudeBinaryPath.replace(/^~/, yield* HostProcess.HomeDirectory),
        );
        expect(native.environment.CLAUDE_CONFIG_DIR).toBe(
          fixtures.claudeHomePath.replace(/^~/, yield* HostProcess.HomeDirectory),
        );
        expect(native.environment.ANTHROPIC_AUTH_TOKEN).toBeDefined();
        expect(native.args.join(" ")).not.toContain("fake-gateway-token");
        if (protocol === "openai") {
          yield* mutator.reconcile({});
          const response = yield* HttpClient.get(
            `${native.environment.ANTHROPIC_BASE_URL}/terminal-lease-check`,
          ).pipe(Effect.provide(FetchHttpClient.layer));
          expect(response.status).toBe(401);
          yield* response.text;
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.live("runs Claude instance probes in the server state dir, not the server cwd", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const claudeId = ProviderInstanceId.make("claude_state_dir");
      const { registry } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
        drivers: [ClaudeDriver],
        configMap: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            // Packaged desktop starts in $HOME, where some claude wrappers refuse to run.
            environment: [{ name: "T3_CLAUDE_REQUIRED_CWD", value: stateDir, sensitive: false }],
            config: makeClaudeConfig({
              enabled: true,
              binaryPath: fixtures.claudeBinaryPath,
              homePath: fixtures.claudeHomePath,
            }),
          },
        },
      });
      const claude = yield* registry.getInstance(claudeId);

      expect(yield* claude!.snapshot.refresh).toMatchObject({
        status: "ready",
        version: "2.1.219",
        auth: { status: "authenticated" },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("applies the lowest maxEffortLevel across Claude's settings sources", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();
      const claudeId = ProviderInstanceId.make("claude_source_effort_cap");
      const { registry } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
        drivers: [ClaudeDriver],
        configMap: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            environment: [
              {
                name: "T3_CLAUDE_SETTINGS_SOURCES",
                // The merged `effective` settings read as exempting Opus 5; the flag tier's
                // top-level cap still applies to it.
                value: JSON.stringify([
                  {
                    source: "userSettings",
                    settings: { modelSettings: { "claude-opus-5": { maxEffortLevel: "max" } } },
                  },
                  { source: "flagSettings", settings: { maxEffortLevel: "high" } },
                ]),
                sensitive: false,
              },
            ],
            config: makeClaudeConfig({
              enabled: true,
              binaryPath: fixtures.claudeBinaryPath,
              homePath: fixtures.claudeHomePath,
            }),
          },
        },
      });
      const claude = yield* registry.getInstance(claudeId);

      const snapshot = yield* claude!.snapshot.refresh;
      const maxLabel = snapshot.models
        .find((model) => model.slug === "claude-opus-5")
        ?.capabilities?.optionDescriptors?.flatMap((descriptor) =>
          descriptor.id === "effort" && descriptor.type === "select"
            ? descriptor.options.filter((option) => option.id === "max")
            : [],
        )[0]?.label;
      expect(maxLabel).toBe("Max (capped to High)");
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("keeps usage and uncapped efforts when the CLI rejects get_settings", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();
      const claudeId = ProviderInstanceId.make("claude_settings_unsupported");
      const { registry } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
        drivers: [ClaudeDriver],
        configMap: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            environment: [{ name: "T3_CLAUDE_SETTINGS_UNSUPPORTED", value: "1", sensitive: false }],
            config: makeClaudeConfig({
              enabled: true,
              binaryPath: fixtures.claudeBinaryPath,
              homePath: fixtures.claudeHomePath,
            }),
          },
        },
      });
      const claude = yield* registry.getInstance(claudeId);

      const snapshot = yield* claude!.snapshot.refresh;
      const effortLabels = snapshot.models.flatMap((model) =>
        (model.capabilities?.optionDescriptors ?? []).flatMap((descriptor) =>
          descriptor.id === "effort" && descriptor.type === "select"
            ? descriptor.options.map((option) => option.label)
            : [],
        ),
      );
      expect(effortLabels).toContain("Max");
      expect(effortLabels.some((label) => label.includes("capped"))).toBe(false);
      expect(snapshot.auth).toMatchObject({ status: "authenticated", email: "test@example.com" });
      expect(snapshot.usageLimits?.windows[0]?.usedPercent).toBe(100);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("scopes Claude's one-probe fallback to the logged-in organization", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const accountConfigPath = path.join(fixtures.claudeHomePath, ".claude.json");
      const probeStatePath = path.join(fixtures.claudeHomePath, "probe-state.json");
      const probeLogPath = path.join(fixtures.claudeHomePath, "probes.log");
      const fakeClaudePath = path.join(fixtures.claudeHomePath, "claude-probe-recovery.mjs");
      yield* fs.writeFileString(
        accountConfigPath,
        JSON.stringify({ oauthAccount: { organizationUuid: "org-a" } }),
      );
      yield* fs.writeFileString(
        fakeClaudePath,
        [
          "#!/usr/bin/env node",
          'import * as fs from "node:fs";',
          'import * as readline from "node:readline";',
          'if (process.argv.includes("--version")) { process.stdout.write("claude 2.1.219\\n"); process.exit(0); }',
          `const statePath = ${JSON.stringify(probeStatePath)};`,
          `const logPath = ${JSON.stringify(probeLogPath)};`,
          "const lines = readline.createInterface({ input: process.stdin });",
          'lines.on("line", (line) => {',
          "  const message = JSON.parse(line);",
          '  if (message.type !== "control_request") return;',
          "  const subtype = message.request?.subtype;",
          '  if (subtype === "initialize") {',
          '    fs.appendFileSync(logPath, "probe\\n");',
          '    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));',
          "    if (state.fail) {",
          '      process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "error", request_id: message.request_id, error: "initialization failed" } }) + "\\n");',
          "      return;",
          "    }",
          '    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { commands: [{ name: state.command, description: "", argumentHint: "" }], agents: [], models: [], output_style: "default", available_output_styles: ["default"], account: { email: state.email, subscriptionType: "pro", tokenSource: "oauth" } } } }) + "\\n");',
          "    return;",
          "  }",
          '  if (subtype === "get_usage") {',
          '    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { session: {}, subscription_type: "pro", rate_limits_available: true, rate_limits: { five_hour: { utilization: 12, resets_at: "2026-07-18T14:39:00Z" } } } } }) + "\\n");',
          "    return;",
          "  }",
          '  if (subtype === "get_settings") {',
          '    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { effective: {}, sources: [] } } }) + "\\n");',
          "    return;",
          "  }",
          "});",
          "const keepAlive = setInterval(() => {}, 1_000);",
          'lines.on("close", () => { clearInterval(keepAlive); process.exit(0); });',
        ].join("\n"),
      );
      yield* fs.chmod(fakeClaudePath, 0o755);
      const setProbeState = (state: {
        readonly fail: boolean;
        readonly command: string;
        readonly email: string;
      }) => fs.writeFileString(probeStatePath, JSON.stringify(state));
      const readProbeCount = fs.readFileString(probeLogPath).pipe(
        Effect.map((content) => content.trim().split("\n").filter(Boolean).length),
        Effect.orElseSucceed(() => 0),
      );
      yield* setProbeState({
        fail: false,
        command: "last-good",
        email: "account-a@example.com",
      });
      const claudeId = ProviderInstanceId.make("claude_probe_recovery");

      const { registry } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
        drivers: [ClaudeDriver],
        configMap: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            usageAccess: "allowed",
            config: makeClaudeConfig({
              enabled: true,
              binaryPath: fakeClaudePath,
              homePath: fixtures.claudeHomePath,
            }),
          },
        },
      });
      const claude = yield* registry.getInstance(claudeId);
      expect(claude).toBeDefined();

      const first = yield* claude!.snapshot.refresh;
      expect(first).toMatchObject({
        status: "ready",
        auth: { status: "authenticated", email: "account-a@example.com", workspaceId: "org-a" },
        slashCommands: expect.arrayContaining([expect.objectContaining({ name: "last-good" })]),
      });
      expect(first.usageLimits?.unavailable).toBeUndefined();
      expect(yield* readProbeCount).toBe(1);

      yield* TestClock.adjust("1 second");
      yield* fs.writeFileString(
        accountConfigPath,
        JSON.stringify({ oauthAccount: { organizationUuid: "org-b" } }),
      );
      yield* claude!.invalidateCaches ?? Effect.void;
      yield* setProbeState({
        fail: true,
        command: "recovered",
        email: "account-b@example.com",
      });
      const accountChangedFailure = yield* claude!.snapshot.refresh;

      expect(accountChangedFailure).toMatchObject({
        status: "warning",
        auth: { status: "unknown" },
        message: "Claude Agent CLI failed while checking account status.",
      });
      expect(accountChangedFailure.checkedAt).not.toBe(first.checkedAt);
      expect(accountChangedFailure.usageLimits).toBeUndefined();
      expect(accountChangedFailure.slashCommands).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "last-good" })]),
      );
      const failedProbeCount = yield* readProbeCount;
      expect(failedProbeCount).toBeGreaterThan(1);

      yield* setProbeState({
        fail: false,
        command: "recovered",
        email: "account-b@example.com",
      });
      const recovered = yield* claude!.snapshot.refresh;
      expect(recovered).toMatchObject({
        status: "ready",
        auth: { status: "authenticated", email: "account-b@example.com", workspaceId: "org-b" },
        slashCommands: expect.arrayContaining([expect.objectContaining({ name: "recovered" })]),
      });
      expect(recovered.usageLimits?.unavailable).toBeUndefined();
      const recoveredProbeCount = yield* readProbeCount;
      expect(recoveredProbeCount).toBeGreaterThan(failedProbeCount);

      yield* TestClock.adjust("1 second");
      yield* claude!.invalidateCaches ?? Effect.void;
      yield* setProbeState({
        fail: true,
        command: "recovered",
        email: "account-b@example.com",
      });
      const sameAccountFailure = yield* claude!.snapshot.refresh;
      expect(sameAccountFailure).toMatchObject({
        status: "ready",
        auth: { status: "authenticated", email: "account-b@example.com", workspaceId: "org-b" },
        slashCommands: expect.arrayContaining([expect.objectContaining({ name: "recovered" })]),
      });
      expect(sameAccountFailure.usageLimits?.checkedAt).toBe(recovered.usageLimits?.checkedAt);
      expect(sameAccountFailure.usageLimits?.windows).toEqual(recovered.usageLimits?.windows);
      const sameAccountFailureProbeCount = yield* readProbeCount;
      expect(sameAccountFailureProbeCount).toBeGreaterThan(recoveredProbeCount);

      const repeatedFailure = yield* claude!.snapshot.refresh;
      expect(repeatedFailure).toMatchObject({
        status: "warning",
        auth: { status: "unknown" },
        message: "Claude Agent CLI failed while checking account status.",
      });
      expect(repeatedFailure.slashCommands).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "recovered" })]),
      );
      expect(yield* readProbeCount).toBeGreaterThan(sameAccountFailureProbeCount);
    }).pipe(Effect.provide(layerTest)),
  );

  const makeClaudeResetRegistry = (usageAccess: "allowed" | undefined) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixtures = yield* makeTildeProviderFixtures();
      const marker = path.join(fixtures.claudeHomePath, "redeemed");
      let usageReads = 0;
      yield* fs.writeFileString(
        path.join(fixtures.claudeHomePath, ".credentials.json"),
        '{"claudeAiOauth":{"accessToken":"fake-token"}}',
      );
      yield* fs.writeFileString(
        path.join(fixtures.claudeHomePath, ".claude.json"),
        '{"oauthAccount":{"organizationUuid":"fake-org"}}',
      );
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.url.endsWith("/api/oauth/usage")) {
            usageReads += 1;
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                cedar_ember: {
                  eligible: true,
                  next_grant_id: "grant_a",
                  grants: [{ id: "grant_a", resets_left: 1, usable_now: true }],
                },
              }),
            );
          }
          if (request.url.endsWith("/reset_rate_limits")) {
            yield* fs.writeFileString(marker, "redeemed").pipe(Effect.orDie);
            return HttpClientResponse.fromWeb(request, Response.json({ result: "reset" }));
          }
          return HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }));
        }),
      );
      const instanceId = ProviderInstanceId.make("claude_reset");
      const entry: ProviderInstanceConfig = {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        ...(usageAccess === undefined ? {} : { usageAccess }),
        environment: [{ name: "T3_CLAUDE_RESET_MARKER", value: marker, sensitive: false }],
        config: makeClaudeConfig({
          enabled: true,
          binaryPath: fixtures.claudeBinaryPath,
          homePath: fixtures.claudeHomePath,
        }),
      };
      const { registry, mutator } = yield* makeProviderInstanceRegistry({
        drivers: [ClaudeDriver],
        configMap: { [instanceId]: entry },
      }).pipe(Effect.provideService(HttpClient.HttpClient, client));
      return { registry, mutator, instanceId, entry, usageReads: () => usageReads };
    });

  it.live.skipIf(windowsHost)(
    "reads Claude's sign-in for its organization and reset credits only once usage access is allowed",
    () =>
      Effect.gen(function* () {
        const { registry, mutator, instanceId, entry, usageReads } =
          yield* makeClaudeResetRegistry(undefined);
        const instance = yield* registry.getInstance(instanceId);
        const before = yield* instance!.snapshot.refresh;
        expect(before.usageLimits?.windows[0]?.usedPercent).toBe(100);
        expect(before.usageLimits?.resetCredits).toBeUndefined();
        expect(before.auth.workspaceId).toBeUndefined();
        expect(usageReads()).toBe(0);

        // The limits-only refresh waits for usage access too.
        yield* instance!.snapshot.refreshUsage!();
        const limitsOnly = yield* instance!.snapshot.getSnapshot;
        expect(limitsOnly.usageLimits?.resetCredits).toBeUndefined();
        expect(limitsOnly.auth.workspaceId).toBeUndefined();
        expect(usageReads()).toBe(0);

        yield* mutator.reconcile({ [instanceId]: { ...entry, usageAccess: "allowed" } });
        // Granting access keeps the running instance, so its sessions survive.
        expect(yield* registry.getInstance(instanceId)).toBe(instance);
        const after = yield* instance!.snapshot.refresh;
        expect(after.usageLimits?.resetCredits?.nextCreditId).toBe("grant_a");
        expect(after.auth.workspaceId).toBe("fake-org");
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  it.live.skipIf(windowsHost)("refreshes Claude usage after redeeming a reset", () =>
    Effect.gen(function* () {
      const { registry, instanceId } = yield* makeClaudeResetRegistry("allowed");
      const instance = yield* registry.getInstance(instanceId);
      expect(instance).toBeDefined();
      const before = yield* instance!.snapshot.refresh;
      expect(before.usageLimits?.windows[0]?.usedPercent).toBe(100);
      expect(before.usageLimits?.resetCredits?.nextCreditId).toBe("grant_a");
      const outcome = yield* instance!.consumeResetCredit!(undefined).pipe(Effect.result);
      const after = yield* instance!.snapshot.getSnapshot;
      expect(outcome).toMatchObject({ _tag: "Success", success: "reset" });
      expect(after.usageLimits?.windows[0]?.usedPercent).toBe(0);
    }).pipe(
      // macOS logins live in the Keychain, where resets are never read.
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(layerTest),
    ),
  );

  const makeClaudeCacheFixture = Effect.fnUntraced(function* (
    state: "signed-out" | "usage-failed",
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixtures = yield* makeTildeProviderFixtures();
    const recovered = path.join(fixtures.claudeHomePath, "recovered");
    const instanceId = ProviderInstanceId.make("claude_cache");
    const { registry } = yield* makeProviderInstanceRegistry({
      drivers: [ClaudeDriver],
      configMap: {
        [instanceId]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          environment: [
            {
              name:
                state === "signed-out" ? "T3_CLAUDE_LOGIN_MARKER" : "T3_CLAUDE_USAGE_FAILS_UNTIL",
              value: recovered,
              sensitive: false,
            },
          ],
          config: makeClaudeConfig({
            enabled: true,
            binaryPath: fixtures.claudeBinaryPath,
            homePath: fixtures.claudeHomePath,
          }),
        },
      },
    });
    const instance = yield* registry.getInstance(instanceId);
    expect(instance).toBeDefined();
    return {
      refresh: instance!.snapshot.refresh,
      recover: fs.writeFileString(recovered, ""),
    };
  });

  for (const state of ["signed-out", "usage-failed"] as const) {
    it.effect.skipIf(windowsHost)(
      state === "signed-out"
        ? "shows Claude usage on the first refresh after signing back in"
        : "retries Claude usage on the first refresh after a failed usage read",
      () =>
        Effect.gen(function* () {
          const fixture = yield* makeClaudeCacheFixture(state);
          const before = yield* fixture.refresh;
          if (state === "signed-out") {
            expect(before.auth.status).toBe("unauthenticated");
            expect(before.usageLimits).toBeUndefined();
          } else {
            expect(before.auth.status).toBe("authenticated");
            expect(before.usageLimits?.unavailable?.reason).toBe("probeFailed");
          }

          yield* fixture.recover;
          const after = yield* fixture.refresh;
          expect(after.auth.status).toBe("authenticated");
          expect(after.usageLimits?.unavailable).toBeUndefined();
          expect(after.usageLimits?.windows.map((window) => window.id)).toEqual(["five_hour"]);
        }).pipe(Effect.provide(layerTest)),
    );
  }

  it.effect(
    "shadows instances whose driver is not registered in this build without failing boot",
    () =>
      Effect.gen(function* () {
        const codexId = ProviderInstanceId.make("codex_main");
        const ghostId = ProviderInstanceId.make("ghost_main");

        const configMap: ProviderInstanceConfigMap = {
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
            config: makeCodexConfig({}),
          },
          [ghostId]: {
            driver: ProviderDriverKind.make("ghostDriver"),
            displayName: "A fork-only driver we don't ship",
            enabled: false,
            config: { arbitrary: "payload", preserved: true },
          },
        };

        const { registry } = yield* makeProviderInstanceRegistry<CodexDriverEnv>({
          drivers: [CodexDriver],
          configMap,
        });

        const instances = yield* registry.listInstances;
        expect(instances).toHaveLength(1);
        expect(instances[0]!.instanceId).toBe(codexId);

        const unavailable = yield* registry.listUnavailable;
        expect(unavailable).toHaveLength(1);
        const ghost = unavailable[0]!;
        expect(ghost.instanceId).toBe(ghostId);
        expect(ghost.driver).toBe("ghostDriver");
        expect(ghost.availability).toBe("unavailable");
        expect(ghost.unavailableReason).toMatch(/ghostDriver/);
      }).pipe(Effect.provide(layerTest)),
  );
});

describe("ProviderInstanceRegistry secret environment", () => {
  const driverKind = ProviderDriverKind.make("fake");
  const instanceId = ProviderInstanceId.make("fake_main");
  const secret: SecretReference = {
    provider: SecretProviderId.make("personal"),
    reference: "op://Private/OpenAI/credential",
  };

  function setup(
    initial: Record<string, string>,
    configSchema: AnyProviderDriver["configSchema"] = Schema.Unknown,
    config: unknown = {},
  ) {
    const vault = new Map(Object.entries(initial));
    const reads: Array<ReadonlyArray<string>> = [];
    const invalidated: Array<ReadonlyArray<string>> = [];
    const created: Array<ResolvedProviderInstanceEnvironment> = [];
    const configs: Array<unknown> = [];
    const driver: AnyProviderDriver = {
      driverKind,
      metadata: { displayName: "Fake" },
      configSchema,
      defaultConfig: () => ({}),
      create: (input) =>
        Effect.sync(() => {
          created.push(input.environment);
          configs.push(input.config);
          return { instanceId: input.instanceId, enabled: input.enabled } as ProviderInstance;
        }),
    };
    const gate = Deferred.makeUnsafe<void>();
    const resolver = Layer.succeed(SecretResolver.SecretResolver, {
      label: (provider) => Effect.succeed(provider),
      read: (references) =>
        Deferred.await(gate).pipe(
          Effect.andThen(
            Effect.sync(() => {
              reads.push(references.map((reference) => reference.reference));
              return references.map((reference) => vault.get(reference.reference));
            }),
          ),
        ),
      invalidate: (references = []) =>
        Effect.sync(() => {
          invalidated.push(references.map((reference) => reference.reference));
        }),
    });
    const configMap: ProviderInstanceConfigMap = {
      [instanceId]: {
        driver: driverKind,
        config,
        environment: [
          { name: "OPENAI_API_KEY", value: secret, sensitive: true },
          { name: "BASE_URL", value: "https://example.test", sensitive: false },
        ],
      },
    };
    const makeGated = makeProviderInstanceRegistry({ drivers: [driver], configMap }).pipe(
      Effect.provide(resolver),
    );
    // Secrets are read after startup, so wait for the change that applies them.
    const make = Effect.gen(function* () {
      const built = yield* makeGated;
      const changes = yield* built.registry.subscribeChanges;
      yield* Deferred.succeed(gate, undefined);
      yield* PubSub.take(changes);
      return built;
    });
    return { vault, reads, invalidated, created, configs, configMap, make, makeGated, gate };
  }

  it.effect("starts an instance with the secret its environment points at", () => {
    const fixture = setup({ [secret.reference]: "sk-live" });
    return Effect.gen(function* () {
      const { registry } = yield* fixture.make;

      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(fixture.created).toEqual([
        [
          { name: "OPENAI_API_KEY", value: "sk-live", sensitive: true },
          { name: "BASE_URL", value: "https://example.test", sensitive: false },
        ],
      ]);
    });
  });

  // An empty secret must not let a driver fall back to a credential the server inherited.
  it.effect.each([
    ["missing", {}],
    ["empty", { [secret.reference]: " " }],
  ] as const)("marks an instance unavailable when its secret is %s", ([, initial]) => {
    const fixture = setup(initial);
    return Effect.gen(function* () {
      const { registry, mutator } = yield* fixture.make;
      const readsAtStartup = fixture.reads.length;

      expect(yield* registry.getInstance(instanceId)).toBeUndefined();
      expect(fixture.created).toEqual([]);
      const [unavailable] = yield* registry.listUnavailable;
      expect(unavailable?.instanceId).toBe(instanceId);
      expect(unavailable?.unavailableReason).toContain("OPENAI_API_KEY");

      // A settings save that leaves it alone does not read the vault again.
      yield* mutator.reconcile({ ...fixture.configMap });
      expect(fixture.reads).toHaveLength(readsAtStartup);
      expect(yield* registry.listUnavailable).toHaveLength(1);
    });
  });

  it.effect("re-reads secrets on reload and rebuilds only when they changed", () => {
    const fixture = setup({});
    return Effect.gen(function* () {
      const { registry, mutator } = yield* fixture.make;

      fixture.vault.set(secret.reference, "sk-live");
      yield* mutator.reloadSecrets();
      expect(fixture.invalidated).toEqual([[secret.reference]]);
      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(yield* registry.listUnavailable).toEqual([]);

      yield* mutator.reloadSecrets(instanceId);
      expect(fixture.created).toHaveLength(1);

      fixture.vault.set(secret.reference, "sk-rotated");
      yield* mutator.reloadSecrets(instanceId);
      expect(fixture.created.map((environment) => environment[0]?.value)).toEqual([
        "sk-live",
        "sk-rotated",
      ]);
    });
  });

  it.effect("reads a config field typed SettingsSecretValue and rebuilds when it rotates", () => {
    const apiKey: SecretReference = { ...secret, reference: "op://Private/Gateway/key" };
    const fixture = setup(
      { [secret.reference]: "sk-live", [apiKey.reference]: "gw-live" },
      Schema.Struct({ apiKey: SettingsSecretValue, model: Schema.String }),
      { apiKey, model: "m" },
    );
    return Effect.gen(function* () {
      const { mutator } = yield* fixture.make;
      expect(fixture.reads.at(-1)).toEqual([secret.reference, apiKey.reference]);

      fixture.vault.set(apiKey.reference, "gw-rotated");
      yield* mutator.reloadSecrets();
      expect(fixture.configs).toEqual([
        { apiKey: "gw-live", model: "m" },
        { apiKey: "gw-rotated", model: "m" },
      ]);
    });
  });

  it.effect("keeps a working instance live when a reload cannot read its secret", () => {
    const fixture = setup({ [secret.reference]: "sk-live" });
    return Effect.gen(function* () {
      const { registry, mutator } = yield* fixture.make;

      fixture.vault.delete(secret.reference);
      yield* mutator.reloadSecrets();

      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(yield* registry.listUnavailable).toEqual([]);
      expect(fixture.created).toHaveLength(1);
    });
  });

  it.effect("starts without waiting for secrets to be read", () => {
    const fixture = setup({ [secret.reference]: "sk-live" });
    return Effect.gen(function* () {
      const { registry } = yield* fixture.makeGated;
      const changes = yield* registry.subscribeChanges;

      expect(yield* registry.getInstance(instanceId)).toBeUndefined();
      const [pending] = yield* registry.listUnavailable;
      expect(pending?.unavailableReason).toBe("Reading secrets…");

      yield* Deferred.succeed(fixture.gate, undefined);
      yield* PubSub.take(changes);
      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(yield* registry.listUnavailable).toEqual([]);
    });
  });
});
