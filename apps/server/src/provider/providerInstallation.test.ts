import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstallState,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as OpenCodeInstallation from "./OpenCodeInstallation.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderInstallation from "./providerInstallation.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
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
    /** Active managed OpenCode binary path, if installed. */
    openCodeManagedBinary?: string | null;
    /** Generation of local OpenCode found for a probed binary. */
    openCodeLocalGeneration?:
      | OpenCodeInstallation.OpenCodeLocalGeneration
      | ((
          env: NodeJS.ProcessEnv,
          binaryPath?: string,
        ) => OpenCodeInstallation.OpenCodeLocalGeneration);
  } = {},
) {
  const calls: string[] = [];
  const vendorStarts: VendorCliInstallation.VendorCliInstallInput[] = [];
  const observed = yield* Deferred.make<void>();
  let protectedPaths: ReadonlyArray<string> = [];
  const configured = input.instance ?? instance();
  const all = [configured, ...(input.others ?? [])];
  const refreshedInstances: ProviderInstanceId[] = [];
  const dependencies = Layer.mergeAll(
    ServerSettings.layerTest(input.settings),
    Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
      getInstance: (id) => Effect.succeed(all.find((entry) => entry.instanceId === id)),
      listInstances: Effect.succeed(all),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      refreshInstance: (id) =>
        Effect.sync(() => {
          calls.push("refresh");
          refreshedInstances.push(id);
          return [];
        }),
    }),
    Layer.mock(VendorCliInstallation.VendorCliInstallation)({
      start: (input) =>
        Effect.sync(() => {
          calls.push(`vendor-start:${input.driver}`);
          vendorStarts.push(input);
          return { ...state, driver: ProviderDriverKind.make(input.driver) };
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
    Layer.mock(CodexInstallation.CodexInstallation)({
      managedDirectory: "/unused-managed-codex",
      start: Effect.sync(() => {
        calls.push("codex-start");
        return { ...state, driver: ProviderDriverKind.make("codex") };
      }),
      cancel: () =>
        Effect.sync(() => {
          calls.push("codex-cancel");
          return { ...state, driver: ProviderDriverKind.make("codex") };
        }),
      state: Effect.succeed({ ...state, driver: ProviderDriverKind.make("codex") }),
      changes: Stream.succeed({ ...state, driver: ProviderDriverKind.make("codex") }),
      checkForUpdate: Effect.void,
      remove: (paths) =>
        Effect.sync(() => {
          protectedPaths = paths ?? [];
          calls.push("codex-remove");
        }),
    }),
    Layer.mock(OpenCodeInstallation.OpenCodeInstallation)({
      managedDirectory: "/unused-managed-opencode",
      canInstall: true,
      resolveBinaryPath: Effect.succeed(input.openCodeManagedBinary ?? null),
      acquireLease: () => Effect.succeed(true),
      probeLocalGeneration: (env, binaryPath) =>
        Effect.succeed(
          typeof input.openCodeLocalGeneration === "function"
            ? input.openCodeLocalGeneration(env, binaryPath)
            : (input.openCodeLocalGeneration ?? "absent"),
        ),
      start: Effect.sync(() => {
        calls.push("opencode-start");
        return { ...state, driver: ProviderDriverKind.make("opencode") };
      }),
      startWithGuard: (beforeAdmit) =>
        beforeAdmit(Boolean(input.openCodeManagedBinary)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              calls.push("opencode-start");
              return { ...state, driver: ProviderDriverKind.make("opencode") };
            }),
          ),
        ),
      cancel: () =>
        Effect.sync(() => {
          calls.push("opencode-cancel");
          return { ...state, driver: ProviderDriverKind.make("opencode") };
        }),
      state: Effect.succeed({ ...state, driver: ProviderDriverKind.make("opencode") }),
      changes: Stream.succeed({ ...state, driver: ProviderDriverKind.make("opencode") }),
      checkForUpdate: Effect.void,
      remove: (paths) =>
        Effect.sync(() => {
          protectedPaths = paths ?? [];
          calls.push("opencode-remove");
        }),
    }),
    Layer.mock(AntigravityInstallation.AntigravityInstallation)({
      managedDirectory: "/unused-managed-runtime",
      supported: true,
      latestVersion: Effect.succeed(null),
      latestVersionChanges: Stream.succeed(null),
      checkForUpdate: Effect.void,
      fetchChannelVersion: Effect.succeed(null),
      invalidateUpdateCheck: Effect.void,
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
    }),
  );
  const context = yield* Layer.build(ProviderInstallation.layer.pipe(Layer.provide(dependencies)));
  const router = yield* Effect.service(ProviderInstallation.ProviderInstallation).pipe(
    Effect.provide(context),
  );
  return {
    router,
    calls,
    vendorStarts,
    observed,
    refreshedInstances,
    protectedPaths: () => protectedPaths,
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
    { kind: "codex", config: {}, expected: "vendor-start:codex" },
    { kind: "codex", config: { setupMode: "existing" }, expected: "vendor-start:codex" },
    { kind: "codex", config: { setupMode: "managed" }, expected: "codex-start" },
    { kind: "antigravity", config: {}, expected: "vendor-start:antigravity" },
    // Settings' Update and Reinstall keep maintaining a managed runtime that is already there.
    { kind: "antigravity", config: {}, managedRuntime: true, expected: "start" },
    // A runtime the running vendor install's fallback just made does not take the request over.
    {
      kind: "antigravity",
      config: {},
      managedRuntime: true,
      vendorPhase: "downloading",
      expected: "vendor-start:antigravity",
    },
    // Settings' Install managed runtime next to a compatible `agy` on PATH, which the script would keep.
    { kind: "antigravity", config: {}, agyOnPath: true, expected: "start" },
  ] as const)(
    "installs $kind with $config through $expected",
    ({ kind, config, managedRuntime, agyOnPath, vendorPhase, expected }) =>
      Effect.gen(function* () {
        const id = ProviderInstanceId.make(kind);
        const harness = yield* makeHarness({
          managedRuntime: managedRuntime === true,
          agyOnPath: agyOnPath === true,
          vendorPhase,
          instance: instance(ProviderDriverKind.make(kind), id),
          settings: {
            providerInstances: { [id]: { driver: ProviderDriverKind.make(kind), config } },
          },
        });
        yield* harness.router.start({ instanceId: id });
        assert.deepEqual(harness.calls, [expected]);
        // Only Antigravity has a fallback, and it is the managed runtime.
        assert.strictEqual(
          harness.vendorStarts[0]?.fallback !== undefined,
          expected === "vendor-start:antigravity",
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { operationId: "vendor-1", expected: "vendor-cancel:antigravity" },
    { operationId: "install-1", expected: "cancel" },
  ])("cancels Antigravity operation $operationId through $expected", ({ operationId, expected }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ vendorOperations: ["vendor-1"] });
      yield* harness.router.cancel({ instanceId, operationId });
      assert.deepEqual(harness.calls, [expected]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { kind: "claudeAgent", binaryPath: "/opt/claude/bin/claude" },
    { kind: "codex", binaryPath: "~/bin/codex" },
  ])("refuses to install $kind over a custom executable", ({ kind, binaryPath }) =>
    Effect.gen(function* () {
      const id = ProviderInstanceId.make(kind);
      const harness = yield* makeHarness({
        instance: instance(ProviderDriverKind.make(kind), id),
        settings: {
          providerInstances: {
            [id]: { driver: ProviderDriverKind.make(kind), config: { binaryPath } },
          },
        },
      });
      const error = yield* Effect.flip(harness.router.start({ instanceId: id }));
      assert.include(error.detail, "custom executable");
      assert.deepEqual(harness.calls, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses managed OpenCode 2 install over OpenCode 1 on PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dataHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-data-" });
      const id = ProviderInstanceId.make("opencode");
      const harness = yield* makeHarness({
        openCodeLocalGeneration: "v1",
        instance: instance(ProviderDriverKind.make("opencode"), id),
        settings: {
          providerInstances: {
            [id]: {
              driver: ProviderDriverKind.make("opencode"),
              config: {},
              environment: [{ name: "XDG_DATA_HOME", value: dataHome, sensitive: false }],
            },
          },
        },
      });
      const error = yield* Effect.flip(harness.router.start({ instanceId: id }));
      assert.include(error.detail, "OpenCode 1");
      assert.deepEqual(harness.calls, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses managed OpenCode 2 install when local OpenCode probe is unknown", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dataHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-data-" });
      const id = ProviderInstanceId.make("opencode");
      const harness = yield* makeHarness({
        openCodeLocalGeneration: "unknown",
        instance: instance(ProviderDriverKind.make("opencode"), id),
        settings: {
          providerInstances: {
            [id]: {
              driver: ProviderDriverKind.make("opencode"),
              config: {},
              environment: [{ name: "XDG_DATA_HOME", value: dataHome, sensitive: false }],
            },
          },
        },
      });
      const error = yield* Effect.flip(harness.router.start({ instanceId: id }));
      assert.include(error.detail, "version could not be determined");
      assert.deepEqual(harness.calls, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "refuses managed OpenCode 2 install when an enabled custom-binary peer shares its database on OpenCode 1",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const sharedDataHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-shared-" });
        const id = ProviderInstanceId.make("opencode");
        const peerId = ProviderInstanceId.make("opencode-custom");
        const harness = yield* makeHarness({
          openCodeLocalGeneration: (_env, binaryPath) =>
            binaryPath === "/opt/opencode-v1/bin/opencode" ? "v1" : "absent",
          instance: instance(ProviderDriverKind.make("opencode"), id),
          others: [
            Object.assign(instance(ProviderDriverKind.make("opencode"), peerId), { enabled: true }),
          ],
          settings: {
            providerInstances: {
              [id]: {
                driver: ProviderDriverKind.make("opencode"),
                config: {},
                environment: [{ name: "XDG_DATA_HOME", value: sharedDataHome, sensitive: false }],
              },
              [peerId]: {
                driver: ProviderDriverKind.make("opencode"),
                config: { binaryPath: "/opt/opencode-v1/bin/opencode" },
                environment: [{ name: "XDG_DATA_HOME", value: sharedDataHome, sensitive: false }],
              },
            },
          },
        });
        const error = yield* Effect.flip(harness.router.start({ instanceId: id }));
        assert.include(error.detail, "OpenCode 1");
        assert.deepEqual(harness.calls, []);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "allows managed OpenCode 2 install when an enabled custom-binary peer on OpenCode 1 uses its own database",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const targetDataHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-target-" });
        const peerDataHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-peer-" });
        const id = ProviderInstanceId.make("opencode");
        const peerId = ProviderInstanceId.make("opencode-custom");
        const harness = yield* makeHarness({
          openCodeLocalGeneration: (_env, binaryPath) =>
            binaryPath === "/opt/opencode-v1/bin/opencode" ? "v1" : "absent",
          instance: instance(ProviderDriverKind.make("opencode"), id),
          others: [
            Object.assign(instance(ProviderDriverKind.make("opencode"), peerId), { enabled: true }),
          ],
          settings: {
            providerInstances: {
              [id]: {
                driver: ProviderDriverKind.make("opencode"),
                config: {},
                environment: [{ name: "XDG_DATA_HOME", value: targetDataHome, sensitive: false }],
              },
              [peerId]: {
                driver: ProviderDriverKind.make("opencode"),
                config: { binaryPath: "/opt/opencode-v1/bin/opencode" },
                environment: [{ name: "XDG_DATA_HOME", value: peerDataHome, sensitive: false }],
              },
            },
          },
        });
        yield* harness.router.start({ instanceId: id });
        assert.deepEqual(harness.calls, ["opencode-start"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses managed OpenCode 2 install when target database cannot be inspected", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dataHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-unknown-db-" });
      const dbDir = path.join(dataHome, "opencode");
      yield* fs.makeDirectory(dbDir, { recursive: true });
      yield* fs.writeFileString(path.join(dbDir, "opencode.db"), "not a sqlite database");
      const id = ProviderInstanceId.make("opencode");
      const harness = yield* makeHarness({
        openCodeLocalGeneration: "absent",
        instance: instance(ProviderDriverKind.make("opencode"), id),
        settings: {
          providerInstances: {
            [id]: {
              driver: ProviderDriverKind.make("opencode"),
              config: {},
              environment: [{ name: "XDG_DATA_HOME", value: dataHome, sensitive: false }],
            },
          },
        },
      });
      const error = yield* Effect.flip(harness.router.start({ instanceId: id }));
      assert.include(error.detail, "could not be inspected");
      assert.include(error.detail, "Close any running OpenCode processes");
      assert.deepEqual(harness.calls, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "refuses managed OpenCode 2 install when an enabled default-binary peer database cannot be inspected",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const targetDataHome = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-opencode-target-db-",
        });
        const peerDataHome = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-opencode-peer-unknown-db-",
        });
        const peerDbDir = path.join(peerDataHome, "opencode");
        yield* fs.makeDirectory(peerDbDir, { recursive: true });
        yield* fs.writeFileString(path.join(peerDbDir, "opencode.db"), "not a sqlite database");
        const id = ProviderInstanceId.make("opencode");
        const peerId = ProviderInstanceId.make("opencode-peer");
        const harness = yield* makeHarness({
          openCodeLocalGeneration: "absent",
          instance: instance(ProviderDriverKind.make("opencode"), id),
          others: [
            Object.assign(instance(ProviderDriverKind.make("opencode"), peerId), { enabled: true }),
          ],
          settings: {
            providerInstances: {
              [id]: {
                driver: ProviderDriverKind.make("opencode"),
                config: {},
                environment: [{ name: "XDG_DATA_HOME", value: targetDataHome, sensitive: false }],
              },
              [peerId]: {
                driver: ProviderDriverKind.make("opencode"),
                config: {},
                environment: [{ name: "XDG_DATA_HOME", value: peerDataHome, sensitive: false }],
              },
            },
          },
        });
        const error = yield* Effect.flip(harness.router.start({ instanceId: id }));
        assert.include(error.detail, "could not be inspected");
        assert.deepEqual(harness.calls, []);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "allows managed OpenCode 2 install when an enabled custom-binary peer with its own database cannot be inspected",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const targetDataHome = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-opencode-target-db-",
        });
        const peerDataHome = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-opencode-custom-unknown-db-",
        });
        const peerDbDir = path.join(peerDataHome, "opencode");
        yield* fs.makeDirectory(peerDbDir, { recursive: true });
        yield* fs.writeFileString(path.join(peerDbDir, "opencode.db"), "not a sqlite database");
        const id = ProviderInstanceId.make("opencode");
        const peerId = ProviderInstanceId.make("opencode-custom");
        const harness = yield* makeHarness({
          openCodeLocalGeneration: "absent",
          instance: instance(ProviderDriverKind.make("opencode"), id),
          others: [
            Object.assign(instance(ProviderDriverKind.make("opencode"), peerId), { enabled: true }),
          ],
          settings: {
            providerInstances: {
              [id]: {
                driver: ProviderDriverKind.make("opencode"),
                config: {},
                environment: [{ name: "XDG_DATA_HOME", value: targetDataHome, sensitive: false }],
              },
              [peerId]: {
                driver: ProviderDriverKind.make("opencode"),
                config: { binaryPath: "/opt/opencode-custom/bin/opencode" },
                environment: [{ name: "XDG_DATA_HOME", value: peerDataHome, sensitive: false }],
              },
            },
          },
        });
        yield* harness.router.start({ instanceId: id });
        assert.deepEqual(harness.calls, ["opencode-start"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { label: "fresh install", openCodeManagedBinary: null, openCodeLocalGeneration: "absent" },
    { label: "existing local v2", openCodeManagedBinary: null, openCodeLocalGeneration: "v2" },
    {
      label: "existing managed v2",
      openCodeManagedBinary: "/managed/2.4.5/bin/opencode",
      openCodeLocalGeneration: "v1",
    },
  ] as const)(
    "allows managed OpenCode install for $label",
    ({ openCodeManagedBinary, openCodeLocalGeneration }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dataHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-data-" });
        const id = ProviderInstanceId.make("opencode");
        const harness = yield* makeHarness({
          openCodeManagedBinary,
          openCodeLocalGeneration,
          instance: instance(ProviderDriverKind.make("opencode"), id),
          settings: {
            providerInstances: {
              [id]: {
                driver: ProviderDriverKind.make("opencode"),
                config: {},
                environment: [{ name: "XDG_DATA_HOME", value: dataHome, sensitive: false }],
              },
            },
          },
        });
        yield* harness.router.start({ instanceId: id });
        assert.deepEqual(harness.calls, ["opencode-start"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
