import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as ServerSettingsValue,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  type ProviderInstallState,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as ClaudeInstallation from "./ClaudeInstallation.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as ModelManifest from "./ModelManifest.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderInstallation from "./providerInstallation.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as ProviderRegistryMock from "./testUtils/providerRegistryMock.ts";
import * as VendorCliInstallation from "./VendorCliInstallation.ts";

const instanceId = ProviderInstanceId.make("antigravity");
const driver = ProviderDriverKind.make("antigravity");
const state: ProviderInstallState = {
  driver,
  operationId: null,
  phase: "idle",
  downloadedBytes: 0,
  totalBytes: null,
  version: null,
  installedVersion: null,
  canRemove: false,
  message: null,
};

function instance(kind = driver, id = instanceId): ProviderInstance {
  return {
    instanceId: id,
    driverKind: kind,
    enabled: false,
    displayName: undefined,
    continuationIdentity: { driverKind: kind, continuationKey: instanceId },
    get orchestrationAdapter(): never {
      throw new Error("Installation must not start a provider session.");
    },
    get snapshot(): never {
      throw new Error("Installation routing must not probe the provider.");
    },
    get textGeneration(): never {
      throw new Error("Installation must not generate text.");
    },
  };
}

const makeHarness = Effect.fn("providerInstallation.test.makeHarness")(function* (
  input: {
    instance?: ProviderInstance;
    others?: ReadonlyArray<ProviderInstance>;
    settings?: Parameters<typeof ServerSettings.layerTest>[0];
    secretValue?: string | undefined;
    settingsRef?: SubscriptionRef.SubscriptionRef<ServerSettingsValue>;
    snapshotSettings?: ServerSettingsValue;
    rebuilding?: boolean;
    missingLocalRuntime?: boolean;
    policy?: Parameters<typeof ServerSettings.layerTest>[1];
    /** The states an install passes through, whoever started it. */
    installStates?: ReadonlyArray<ProviderInstallState>;
    /** A managed Antigravity runtime is on disk. */
    managedRuntime?: boolean;
    /** A compatible `agy` resolves on PATH. */
    agyOnPath?: boolean;
    /** Operation ids the vendor service owns. */
    vendorOperations?: ReadonlyArray<string>;
    /** The vendor service's current phase. */
    vendorPhase?: ProviderInstallState["phase"] | undefined;
  } = {},
) {
  const calls: string[] = [];
  const refreshedInstances: ProviderInstanceId[] = [];
  const vendorStarts: VendorCliInstallation.VendorCliInstallInput[] = [];
  const observed = yield* Deferred.make<void>();
  let protectedPaths: ReadonlyArray<string> = [];
  let installationEnvironment: NodeJS.ProcessEnv | undefined;
  const configured = input.instance ?? instance();
  const all = [configured, ...(input.others ?? [])];
  const baseSettings = ServerSettings.layerTest(input.settings, input.policy);
  const layerSettings = Layer.effect(
    ServerSettings.ServerSettingsService,
    Effect.map(ServerSettings.ServerSettingsService, (base) =>
      ServerSettings.ServerSettingsService.of({
        ...base,
        ...(input.settingsRef === undefined
          ? {
              streamChanges: Stream.empty,
              subscribeChanges: Effect.succeed(Stream.empty),
            }
          : {
              getSettings: SubscriptionRef.get(input.settingsRef),
              subscribeChanges: Effect.succeed(SubscriptionRef.changes(input.settingsRef)),
              withSettingsSnapshot: (use) =>
                SubscriptionRef.get(input.settingsRef!).pipe(
                  Effect.flatMap((current) => use(input.snapshotSettings ?? current)),
                ),
            }),
      }),
    ),
  ).pipe(Layer.provide(baseSettings));
  const installationInfra = Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-install-route-test-" }),
    ModelManifest.layerTest,
    Layer.succeed(HostProcess.Environment, {}),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Installation routing tests must not make HTTP requests.")),
    ),
    NodeCrypto.layer,
  );
  const dependencies = Layer.mergeAll(
    layerSettings,
    Layer.succeed(
      SecretResolver.SecretResolver,
      SecretResolver.SecretResolver.of({
        read: (references) => Effect.succeed(references.map(() => input.secretValue)),
        invalidate: () => Effect.void,
        label: (provider) => Effect.succeed(provider),
      }),
    ),
    Layer.succeed(
      ClaudeInstallation.ClaudeInstallation,
      ClaudeInstallation.ClaudeInstallation.of({
        start: (env) =>
          Effect.sync(() => {
            installationEnvironment = env;
            calls.push("claude-start");
            return { ...state, driver: ProviderDriverKind.make("claudeAgent") };
          }),
        cancel: () => Effect.succeed(state),
        remove: () => Effect.void,
        state: Effect.succeed(state),
        changes: Stream.succeed(state),
      }),
    ),
    Layer.succeed(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        getInstance: (id) =>
          Effect.succeed(
            input.rebuilding ? undefined : all.find((entry) => entry.instanceId === id),
          ),
        listInstances: Effect.succeed(all),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
      }),
    ),
    Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.gen(function* () {
        const registry = yield* ProviderRegistry.ProviderRegistry;
        return ProviderRegistry.ProviderRegistry.of({
          ...registry,
          refreshInstance: (id) =>
            Effect.sync(() => {
              calls.push("refresh");
              refreshedInstances.push(id);
              return [];
            }),
        });
      }),
    ).pipe(Layer.provide(ProviderRegistryMock.layer())),
    Layer.succeed(
      VendorCliInstallation.VendorCliInstallation,
      VendorCliInstallation.VendorCliInstallation.of({
        start: (installInput) =>
          Effect.sync(() => {
            installationEnvironment = installInput.env;
            calls.push(`vendor-start:${installInput.driver}`);
            vendorStarts.push(installInput);
            return { ...state, driver: ProviderDriverKind.make(installInput.driver) };
          }),
        cancel: (vendorDriver, operationId) =>
          input.vendorOperations?.includes(operationId)
            ? Effect.sync(() => {
                calls.push(`vendor-cancel:${vendorDriver}`);
                return { ...state, driver: ProviderDriverKind.make(vendorDriver) };
              })
            : Effect.fail(
                new VendorCliInstallation.VendorCliInstallationError({
                  driver: vendorDriver,
                  operation: "cancel",
                  detail: "This installation is no longer current.",
                }),
              ),
        state: (vendorDriver) =>
          Effect.succeed({
            ...state,
            driver: ProviderDriverKind.make(vendorDriver),
            phase: input.vendorPhase ?? "idle",
          }),
        changes: (vendorDriver) =>
          Stream.succeed({ ...state, driver: ProviderDriverKind.make(vendorDriver) }),
      }),
    ),
    Layer.effect(
      CodexInstallation.CodexInstallation,
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const base = yield* CodexInstallation.makeCodexInstallation({ baseDir: config.baseDir });
        return CodexInstallation.CodexInstallation.of({
          ...base,
          managedDirectory: "/unused-managed-codex",
          resolve: (source, binaryPath, environment) =>
            source === "managed" || input.missingLocalRuntime
              ? Effect.fail(
                  new CodexInstallation.CodexInstallationError({
                    operation: "resolve",
                    detail: source === "managed" ? "No managed runtime" : "Local runtime not found",
                  }),
                )
              : Effect.succeed({
                  source: "local" as const,
                  version: "0.169.0",
                  executablePath:
                    binaryPath === "instance-codex"
                      ? `${environment?.PATH}/instance-codex`
                      : (binaryPath ?? "/custom/codex"),
                  managedVersionDirectory: null,
                }),
          compatibility: () => Effect.undefined,
          startManaged: Effect.sync(() => {
            calls.push("codex-start");
            return { ...state, driver: ProviderDriverKind.make("codex") };
          }),
          start: Effect.sync(() => {
            calls.push("codex-start");
            return { ...state, driver: ProviderDriverKind.make("codex") };
          }),
          cancel: () =>
            Effect.sync(() => {
              calls.push("codex-cancel");
              return { ...state, driver: ProviderDriverKind.make("codex") };
            }),
          state: Effect.succeed({
            ...state,
            driver: ProviderDriverKind.make("codex"),
            source: "managed",
            phase: "downloading",
            operationId: "managed-install",
            downloadedBytes: 16,
            totalBytes: 32,
          }),
          changes: Stream.succeed({
            ...state,
            driver: ProviderDriverKind.make("codex"),
            source: "local",
            installedVersion: "0.169.0",
            executablePath: "/path/codex",
          }),
          checkForUpdate: Effect.void,
          remove: (paths) =>
            Effect.sync(() => {
              protectedPaths = paths ?? [];
              calls.push("codex-remove");
            }),
        });
      }),
    ).pipe(Layer.provide(installationInfra)),
    Layer.effect(
      AntigravityInstallation.AntigravityInstallation,
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const base = yield* AntigravityInstallation.makeAntigravityInstallation({
          baseDir: config.baseDir,
          updateChecksEnabled: Effect.succeed(false),
        });
        return AntigravityInstallation.AntigravityInstallation.of({
          ...base,
          supported: true,
          start: Effect.sync(() => {
            calls.push("start");
            return { ...state, operationId: "install-1", phase: "downloading" as const };
          }),
          cancel: () =>
            Effect.sync(() => {
              calls.push("cancel");
              return state;
            }),
          state: Effect.succeed({ ...state, canRemove: input.managedRuntime ?? false }),
          resolveCompatiblePath: () =>
            Effect.succeed(
              input.agyOnPath
                ? {
                    executablePath: "/usr/local/bin/agy",
                    source: "path" as const,
                    version: "1.0.0",
                    managedVersionDirectory: null,
                  }
                : null,
            ),
          // Ends after its last state is handled, so `observed` marks the end of the service's watch.
          changes: Stream.fromIterable(input.installStates ?? [state]).pipe(
            Stream.ensuring(Deferred.succeed(observed, undefined)),
          ),
          remove: (paths) =>
            Effect.sync(() => {
              protectedPaths = paths ?? [];
              calls.push("remove");
            }),
        });
      }),
    ).pipe(Layer.provide(installationInfra)),
  );
  const context = yield* Layer.build(ProviderInstallation.layer.pipe(Layer.provide(dependencies)));
  const router = yield* Effect.service(ProviderInstallation.ProviderInstallation).pipe(
    Effect.provide(context),
  );
  return {
    router,
    calls,
    refreshedInstances,
    vendorStarts,
    observed,
    protectedPaths: () => protectedPaths,
    installationEnvironment: () => installationEnvironment,
  };
});

const installed = (operationId: string, phase: ProviderInstallState["phase"]) => ({
  ...state,
  operationId,
  phase,
  installedVersion: phase === "succeeded" ? "1.5.8" : null,
});

describe("provider installation routing", () => {
  it.effect.each([
    { phase: "succeeded", checkFails: false, expectedChecks: 1 },
    { phase: "succeeded", checkFails: true, expectedChecks: 1 },
    { phase: "cancelled", checkFails: false, expectedChecks: 0 },
  ] as const)(
    "checks account access once after an installation is $phase, checkFails=$checkFails",
    ({ phase, checkFails, expectedChecks }) =>
      Effect.gen(function* () {
        let checks = 0;
        // No client starts this install: the provider update flow runs the installer itself.
        const harness = yield* makeHarness({
          installStates: [
            installed("install-1", "downloading"),
            installed("install-1", phase),
            { ...installed("install-1", phase), version: "1.5.8" },
          ],
          instance: Object.assign(instance(), {
            enabled: true,
            refreshModels: () =>
              Effect.sync(() => {
                checks++;
              }).pipe(
                Effect.andThen(
                  checkFails
                    ? Effect.fail(
                        new ProviderDriverError({
                          driver,
                          instanceId,
                          detail: "Sign in required.",
                        }),
                      )
                    : Effect.void,
                ),
              ),
          }),
        });
        yield* Deferred.await(harness.observed);
        assert.strictEqual(checks, expectedChecks);
        assert.deepEqual(harness.calls, expectedChecks > 0 ? ["refresh"] : []);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("protects another instance's binary found through its own PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-provider-install-route-" });
      const binary = platform === "win32" ? "agy-test.exe" : "agy-test";
      const executable = path.join(directory, binary);
      yield* fs.writeFileString(executable, "test");
      yield* fs.chmod(executable, 0o755);
      const other = ProviderInstanceId.make("antigravity-work");
      const harness = yield* makeHarness({
        settings: {
          providerInstances: {
            [other]: {
              driver,
              config: { binaryPath: binary },
              environment: [{ name: "PATH", value: directory, sensitive: false }],
            },
          },
        },
      });
      yield* harness.router.remove({ instanceId });
      assert.include(harness.protectedPaths(), executable);
      assert.deepEqual(harness.calls, ["remove", "refresh"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { kind: "claudeAgent", config: {}, expected: "vendor-start:claudeAgent" },
    { kind: "claudeAgent", config: { binaryPath: "claude" }, expected: "vendor-start:claudeAgent" },
    { kind: "codex", config: { connectionMode: "chatgpt" }, expected: "codex-start" },
    { kind: "antigravity", config: {}, expected: "start" },
    { kind: "antigravity", config: {}, managedRuntime: true, expected: "start" },
  ] as const)(
    "installs $kind with $config through $expected",
    ({ kind, config, managedRuntime, expected }) =>
      Effect.gen(function* () {
        const id = ProviderInstanceId.make(kind);
        const harness = yield* makeHarness({
          managedRuntime: managedRuntime === true,
          instance: instance(ProviderDriverKind.make(kind), id),
          settings: {
            providerInstances: { [id]: { driver: ProviderDriverKind.make(kind), config } },
          },
        });
        yield* harness.router.start({ instanceId: id });
        assert.deepEqual(harness.calls, [expected]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { operationId: "vendor-1", expected: "cancel" },
    { operationId: "install-1", expected: "cancel" },
  ])("cancels Antigravity operation $operationId through $expected", ({ operationId, expected }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ vendorOperations: ["vendor-1"] });
      yield* harness.router.cancel({ instanceId, operationId });
      assert.deepEqual(harness.calls, [expected]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.effect.each([
    { setupMode: "managed", secretValue: "resolved-npm-token" },
    { setupMode: "managed", secretValue: undefined },
    { setupMode: "managed", secretValue: "" },
    { setupMode: "existing", secretValue: "resolved-npm-token" },
  ] as const)(
    "routes Claude installation in $setupMode mode with secret $secretValue",
    ({ setupMode, secretValue }) =>
      Effect.gen(function* () {
        const id = ProviderInstanceId.make("claude");
        const kind = ProviderDriverKind.make("claudeAgent");
        const harness = yield* makeHarness({
          instance: instance(kind, id),
          secretValue,
          settings: {
            providerInstances: {
              [id]: {
                driver: kind,
                config: { setupMode },
                environment: [
                  {
                    name: "NPM_TOKEN",
                    value: { provider: SecretProviderId.make("vault"), reference: "npm-token" },
                    sensitive: true,
                  },
                  {
                    name: "NPM_CONFIG_REGISTRY",
                    value: "https://registry.example.test",
                    sensitive: false,
                  },
                ],
              },
            },
          },
        });
        if (setupMode === "managed" && !secretValue) {
          const error = yield* harness.router.start({ instanceId: id }).pipe(Effect.flip);
          assert.include(error.detail, "NPM_TOKEN");
          assert.deepEqual(harness.calls, []);
          return;
        }
        assert.strictEqual((yield* harness.router.start({ instanceId: id })).driver, kind);
        // A managed setup downloads through T3; any other setup runs Claude's own installer.
        assert.deepEqual(harness.calls, [
          setupMode === "managed" ? "claude-start" : "vendor-start:claudeAgent",
        ]);
        assert.strictEqual(harness.installationEnvironment()?.NPM_TOKEN, secretValue);
        assert.strictEqual(
          harness.installationEnvironment()?.NPM_CONFIG_REGISTRY,
          "https://registry.example.test",
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.effect.each([
    { phase: "succeeded", enabled: true, checkFails: false, expectedChecks: 1 },
    { phase: "succeeded", enabled: true, checkFails: true, expectedChecks: 1 },
    { phase: "cancelled", enabled: true, checkFails: false, expectedChecks: 0 },
  ] as const)(
    "checks account access once after an installation is $phase, enabled=$enabled, checkFails=$checkFails",
    ({ phase, enabled, checkFails, expectedChecks }) =>
      Effect.gen(function* () {
        let checks = 0;
        // No client starts this install: the provider update flow runs the installer itself.
        const harness = yield* makeHarness({
          installStates: [
            installed("install-1", "downloading"),
            installed("install-1", phase),
            { ...installed("install-1", phase), version: "1.5.8" },
          ],
          instance: Object.assign(instance(), {
            enabled,
            refreshModels: () =>
              Effect.sync(() => {
                checks++;
              }).pipe(
                Effect.andThen(
                  checkFails
                    ? Effect.fail(
                        new ProviderDriverError({
                          driver,
                          instanceId,
                          detail: "Sign in required.",
                        }),
                      )
                    : Effect.void,
                ),
              ),
          }),
        });
        yield* Deferred.await(harness.observed);
        assert.strictEqual(checks, expectedChecks);
        assert.deepEqual(harness.calls, expectedChecks > 0 ? ["refresh"] : []);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { source: "local", rebuilding: false },
    { source: "managed", rebuilding: false },
    { source: "local", rebuilding: true },
    { source: "managed", rebuilding: true },
    { source: "local", rebuilding: true, missingLocalRuntime: true },
  ] as const)(
    "projects the selected $source runtime for ChatGPT sign-in while rebuilding=$rebuilding",
    (testCase) =>
      Effect.gen(function* () {
        const { source, rebuilding } = testCase;
        const missingLocalRuntime = "missingLocalRuntime" in testCase;
        const kind = ProviderDriverKind.make("codex");
        const id = ProviderInstanceId.make("codex");
        const harness = yield* makeHarness({
          instance: instance(kind, id),
          rebuilding,
          missingLocalRuntime,
          settings: {
            providerInstances: {
              [id]: {
                driver: kind,
                config: {
                  connectionMode: "chatgpt",
                  runtimeSource: source,
                  binaryPath: "/custom/codex",
                  setupMode: "managed",
                },
              },
            },
          },
        });
        const observed = Array.from(
          yield* Stream.runCollect(harness.router.subscribe({ instanceId: id })),
        )[0];
        assert.equal(
          observed?.installedVersion,
          source === "local" && !missingLocalRuntime ? "0.169.0" : null,
        );
        assert.equal(
          observed?.executablePath,
          source === "local" && !missingLocalRuntime ? "/custom/codex" : null,
        );
        if (source === "local") {
          assert.include(observed, {
            source: "local",
            phase: "idle",
            operationId: null,
            downloadedBytes: 0,
            totalBytes: null,
            message: missingLocalRuntime ? "Local runtime not found" : null,
          });
          const start = yield* harness.router.start({ instanceId: id }).pipe(Effect.result);
          assert.equal(start._tag, "Failure");
        }
        assert.deepEqual(harness.calls, []);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "updates one installation subscription when the runtime source and local path change",
    () =>
      Effect.gen(function* () {
        const kind = ProviderDriverKind.make("codex");
        const id = ProviderInstanceId.make("codex");
        const current = (
          source: "local" | "managed",
          binaryPath: string,
          searchPath = "/first",
        ): ServerSettingsValue => ({
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [id]: {
              driver: kind,
              environment: [{ name: "PATH", value: searchPath, sensitive: false }],
              config: {
                connectionMode: "chatgpt",
                runtimeSource: source,
                setupMode: "managed",
                binaryPath,
              },
            },
          },
        });
        const settingsRef = yield* SubscriptionRef.make(current("local", "instance-codex"));
        const first = yield* Deferred.make<void>();
        const second = yield* Deferred.make<void>();
        const changedPath = yield* Deferred.make<void>();
        const harness = yield* makeHarness({ instance: instance(kind, id), settingsRef });
        const observed = yield* harness.router.subscribe({ instanceId: id }).pipe(
          Stream.tap((value) =>
            value.executablePath === "/first/instance-codex"
              ? Deferred.succeed(first, undefined)
              : value.executablePath === "/other/instance-codex"
                ? Deferred.succeed(changedPath, undefined)
                : Deferred.succeed(second, undefined),
          ),
          Stream.take(4),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(first);
        yield* SubscriptionRef.set(settingsRef, current("local", "instance-codex", "/other"));
        yield* Deferred.await(changedPath);
        yield* SubscriptionRef.set(settingsRef, current("managed", "/first/codex"));
        yield* Deferred.await(second);
        yield* SubscriptionRef.set(settingsRef, current("local", "/second/codex"));
        assert.deepEqual(
          Array.from(yield* Fiber.join(observed)).map((value) => value.executablePath),
          ["/first/instance-codex", "/other/instance-codex", null, "/second/codex"],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects installation operations for a policy-disabled configured driver", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        rebuilding: true,
        policy: {
          organization: "Example",
          lockedSettings: [],
          limits: { providers: { allowedDrivers: [ProviderDriverKind.make("codex")] } },
        },
      });
      const requests = [
        harness.router.start({ instanceId }).pipe(Effect.asVoid),
        harness.router.remove({ instanceId }).pipe(Effect.asVoid),
        harness.router.cancel({ instanceId, operationId: "test-operation" }).pipe(Effect.asVoid),
        Stream.runCollect(harness.router.subscribe({ instanceId })).pipe(Effect.asVoid),
      ];
      for (const request of requests) {
        const error = yield* request.pipe(Effect.flip);
        assert.include(error.detail, "Example");
      }
      assert.deepEqual(harness.calls, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("checks every enabled instance on the managed runtime after each install", () =>
    Effect.gen(function* () {
      const checked: string[] = [];
      const managed = (id: string, enabled: boolean) =>
        Object.assign(instance(driver, ProviderInstanceId.make(id)), {
          enabled,
          refreshModels: () =>
            Effect.sync(() => {
              checked.push(id);
            }),
        });
      const work = managed("antigravity_work", true);
      const personal = managed("antigravity_personal", true);
      const harness = yield* makeHarness({
        installStates: [installed("install-1", "succeeded"), installed("install-2", "succeeded")],
        // The disabled default instance is listed first, as server.getConfig lists it.
        instance: managed("antigravity", false),
        others: [managed("antigravity_custom", true), work, personal],
        settings: {
          providerInstances: {
            [work.instanceId]: { driver, config: {} },
            [personal.instanceId]: { driver, config: {} },
            [ProviderInstanceId.make("antigravity_custom")]: {
              driver,
              config: { binaryPath: "/external/agy" },
            },
          },
        },
      });
      yield* Deferred.await(harness.observed);
      const eachInstall = [work.instanceId, personal.instanceId];
      assert.deepEqual(checked, [...eachInstall, ...eachInstall]);
      assert.deepEqual(harness.refreshedInstances, [...eachInstall, ...eachInstall]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.effect("keeps external installs manual without hiding shared install status", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        settings: {
          providerInstances: {
            [ProviderInstanceId.make("antigravity")]: {
              driver: ProviderDriverKind.make("antigravity"),
              config: { binaryPath: "/external/agy" },
            },
          },
        },
      });
      const start = yield* Effect.flip(harness.router.start({ instanceId }));
      const remove = yield* Effect.flip(harness.router.remove({ instanceId }));
      assert.include(start.detail, "custom executable");
      assert.include(remove.detail, "custom executable");
      const observed = yield* Stream.runCollect(harness.router.subscribe({ instanceId }));
      assert.deepEqual(Array.from(observed), [state]);
      assert.deepEqual(harness.calls, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["literal", "secret", "snapshot", "commandPath"] as const)(
    "protects another instance's binary found through its own PATH (%s)",
    (source) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        const directory = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-provider-install-route-",
        });
        const binary = platform === "win32" ? "agy-test.exe" : "agy-test";
        const executable = path.join(directory, binary);
        yield* fs.writeFileString(executable, "test");
        yield* fs.chmod(executable, 0o755);
        const other = ProviderInstanceId.make("antigravity-work");
        const configured: ServerSettingsValue = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [other]: {
              driver: source === "commandPath" ? ProviderDriverKind.make("acpRegistry") : driver,
              config: source === "commandPath" ? { commandPath: binary } : { binaryPath: binary },
              environment: [
                {
                  name: "PATH",
                  value:
                    source === "secret"
                      ? { provider: SecretProviderId.make("vault"), reference: "provider-path" }
                      : directory,
                  sensitive: source === "secret",
                },
              ],
            },
          },
        };
        const harness = yield* makeHarness(
          source === "snapshot"
            ? {
                settingsRef: yield* SubscriptionRef.make(DEFAULT_SERVER_SETTINGS),
                snapshotSettings: configured,
              }
            : { settings: configured },
        );
        if (source === "secret") {
          const failure = yield* Effect.flip(harness.router.remove({ instanceId }));
          assert.include(failure.detail, "PATH");
          assert.deepEqual(harness.calls, []);
          return;
        }
        yield* harness.router.remove({ instanceId });
        assert.include(harness.protectedPaths(), executable);
        assert.deepEqual(harness.calls, ["remove", "refresh"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
