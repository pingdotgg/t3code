import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ProviderInstallState,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ClaudeInstallation from "./ClaudeInstallation.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as FxInstallation from "./FxInstallation.ts";
import * as HarnessAutoUpdater from "./HarnessAutoUpdater.ts";
import type { ManagedHarnessInstaller } from "./ManagedHarnessInstaller.ts";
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
    /** Optional override for the configured driver's vendor state. */
    vendorState?: Partial<ProviderInstallState>;
    /** Optional sequence of vendor states for the configured driver's changes stream. */
    vendorStates?: ReadonlyArray<ProviderInstallState>;
    /** Optional managed ClaudeInstallation service override. */
    claude?: {
      readonly state?: Partial<ProviderInstallState>;
      readonly changes?: ReadonlyArray<ProviderInstallState>;
    };
  } = {},
) {
  const calls: string[] = [];
  const vendorStarts: VendorCliInstallation.VendorCliInstallInput[] = [];
  const observed = yield* Deferred.make<void>();
  const vendorObserved = yield* Deferred.make<void>();
  let protectedPaths: ReadonlyArray<string> = [];
  const configured = input.instance ?? instance();
  const all = [configured, ...(input.others ?? [])];
  const refreshedInstances: ProviderInstanceId[] = [];
  const baseDependencies = Layer.mergeAll(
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
          ...(vendorDriver === configured.driverKind ? input.vendorState : undefined),
        }),
      changes: (vendorDriver) =>
        input.vendorStates !== undefined && vendorDriver === configured.driverKind
          ? Stream.fromIterable(input.vendorStates).pipe(
              Stream.ensuring(Deferred.succeed(vendorObserved, undefined)),
            )
          : Stream.succeed({ ...state, driver: ProviderDriverKind.make(vendorDriver) }),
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
  const claudeDriver = ProviderDriverKind.make("claudeAgent");
  const claudeBaseState: ProviderInstallState = {
    ...state,
    driver: claudeDriver,
    ...input.claude?.state,
  };
  const layer =
    input.claude !== undefined
      ? ProviderInstallation.layer.pipe(
          Layer.provide(
            Layer.merge(
              baseDependencies,
              Layer.mock(ClaudeInstallation.ClaudeInstallation)({
                driver: claudeDriver,
                managedDirectory: "/unused-managed-claude",
                defaultBinaryName: "claude",
                state: Effect.succeed(claudeBaseState),
                changes: Stream.fromIterable(input.claude.changes ?? [claudeBaseState]),
                checkForUpdate: () => Effect.void,
                start: () =>
                  Effect.sync(() => {
                    calls.push("claude-start");
                    return claudeBaseState;
                  }),
                cancel: () =>
                  Effect.sync(() => {
                    calls.push("claude-cancel");
                    return claudeBaseState;
                  }),
                remove: () =>
                  Effect.sync(() => {
                    calls.push("claude-remove");
                  }),
                refreshLocal: () =>
                  Effect.sync(() => {
                    calls.push("claude-refresh-local");
                  }),
              }),
            ),
          ),
        )
      : ProviderInstallation.layer.pipe(Layer.provide(baseDependencies));
  const context = yield* Layer.build(layer);
  const router = yield* Effect.service(ProviderInstallation.ProviderInstallation).pipe(
    Effect.provide(context),
  );
  return {
    router,
    calls,
    vendorStarts,
    observed,
    vendorObserved,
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

  it.effect("preserves runtime update metadata when a vendor install finishes locally", () =>
    Effect.gen(function* () {
      const claudeDriver = ProviderDriverKind.make("claudeAgent");
      const id = ProviderInstanceId.make("claudeAgent");
      const harness = yield* makeHarness({
        instance: instance(claudeDriver, id),
        vendorState: {
          operationId: "vendor-1",
          phase: "succeeded",
          source: "local",
          installedVersion: "2.0.0",
          version: "2.0.0",
        },
        claude: {
          state: {
            latestVersion: "2.1.0",
            availableVersions: ["2.1.0", "2.0.0"],
          },
        },
      });
      const next = yield* harness.router.checkForUpdates({ instanceId: id });
      assert.strictEqual(next.phase, "succeeded");
      assert.strictEqual(next.source, "local");
      assert.strictEqual(next.installedVersion, "2.0.0");
      assert.strictEqual(next.latestVersion, "2.1.0");
      assert.deepEqual(next.availableVersions, ["2.1.0", "2.0.0"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("returns managed runtime state when a vendor fallback install succeeds", () =>
    Effect.gen(function* () {
      const claudeDriver = ProviderDriverKind.make("claudeAgent");
      const id = ProviderInstanceId.make("claudeAgent");
      const harness = yield* makeHarness({
        instance: instance(claudeDriver, id),
        vendorState: {
          operationId: "vendor-1",
          phase: "succeeded",
          source: "managed",
          installedVersion: "2.1.0",
          version: "2.1.0",
          canRemove: true,
        },
        claude: {
          state: {
            operationId: "managed-1",
            phase: "succeeded",
            source: "managed",
            installedVersion: "2.1.0",
            version: "2.2.0",
            latestVersion: "2.2.0",
            availableVersions: ["2.2.0", "2.1.0"],
            canRemove: true,
          },
        },
      });
      const next = yield* harness.router.checkForUpdates({ instanceId: id });
      assert.strictEqual(next.operationId, "managed-1");
      assert.strictEqual(next.source, "managed");
      assert.strictEqual(next.latestVersion, "2.2.0");
      assert.deepEqual(next.availableVersions, ["2.2.0", "2.1.0"]);
      assert.strictEqual(next.updateAvailable, true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { source: "local", expected: ["claude-refresh-local", "refresh"] },
    { source: "managed", expected: ["refresh"] },
  ] as const)(
    "handles Claude local PATH re-probe after a $source vendor install succeeds",
    ({ source, expected }) =>
      Effect.gen(function* () {
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const id = ProviderInstanceId.make("claudeAgent");
        const harness = yield* makeHarness({
          instance: instance(claudeDriver, id),
          vendorStates: [
            {
              ...state,
              driver: claudeDriver,
              operationId: `vendor-${source}`,
              phase: "succeeded",
              source,
              installedVersion: "2.1.0",
              canRemove: source === "managed",
            },
          ],
          claude: {},
        });
        yield* Deferred.await(harness.vendorObserved);
        assert.deepEqual(harness.calls, Array.from(expected));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "refuses a pinned Claude install while a vendor install is active without mutating owner",
    () =>
      Effect.gen(function* () {
        const claudeDriver = ProviderDriverKind.make("claudeAgent");
        const id = ProviderInstanceId.make("claudeAgent");
        const harness = yield* makeHarness({
          instance: instance(claudeDriver, id),
          vendorState: {
            operationId: "vendor-active",
            phase: "downloading",
          },
          settings: {
            managedHarnessVersions: { [claudeDriver]: "2.1.0" },
          },
          claude: {
            state: {
              phase: "idle",
              installedVersion: null,
            },
          },
        });
        const pinnedError = yield* Effect.flip(harness.router.start({ instanceId: id }));
        assert.include(pinnedError.detail, "already in progress");
        const explicitError = yield* Effect.flip(
          harness.router.start({ instanceId: id, version: "2.1.0" }),
        );
        assert.include(explicitError.detail, "already in progress");
        assert.deepEqual(harness.calls, []);
        const current = yield* harness.router.checkForUpdates({ instanceId: id });
        assert.strictEqual(current.operationId, "vendor-active");
        assert.strictEqual(current.phase, "downloading");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

function makeProcessHandle(output: { readonly stdout?: string; readonly code: number }) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_010),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(output.code)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(output.code) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: output.stdout ? Stream.succeed(new TextEncoder().encode(output.stdout)) : Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

const awaitTerminalInstallState = (changes: Stream.Stream<ProviderInstallState>) =>
  changes.pipe(
    Stream.filter(
      (current) =>
        current.phase === "succeeded" ||
        current.phase === "failed" ||
        current.phase === "cancelled",
    ),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

describe("FxInstallation", () => {
  it.effect("fails closed when tar archive listing exceeds the output cap", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const digest = yield* Digest.Digest;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fx-install-truncated-" });
      const archiveBody = "fx-archive-payload";
      const sha256 = Hex.encode(
        yield* digest
          .digest(Digest.sha256, new TextEncoder().encode(archiveBody))
          .pipe(Effect.orDie),
      );
      let extracted = false;
      const oversizedListing = `${"a".repeat(1024 * 1024 + 64)}\n`;
      const spawner = ChildProcessSpawner.make((command) => {
        const args = ChildProcess.isStandardCommand(command) ? command.args : [];
        if (args.includes("-xzf")) {
          extracted = true;
          return Effect.succeed(makeProcessHandle({ code: 0 }));
        }
        if (args.includes("-tzf")) {
          return Effect.succeed(makeProcessHandle({ stdout: oversizedListing, code: 0 }));
        }
        return Effect.succeed(makeProcessHandle({ code: 1 }));
      });
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          if (request.url === "https://releases.fx.sh/v0.0.14/checksums.txt") {
            return HttpClientResponse.fromWeb(
              request,
              new Response(`${sha256}  fx-darwin-arm64.tar.gz\n`, { status: 200 }),
            );
          }
          if (request.url === "https://releases.fx.sh/v0.0.14/fx-darwin-arm64.tar.gz") {
            return HttpClientResponse.fromWeb(request, new Response(archiveBody, { status: 200 }));
          }
          return HttpClientResponse.fromWeb(request, new Response("not found", { status: 404 }));
        }),
      );
      const context = yield* Layer.build(
        FxInstallation.FxInstallation.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerConfig.layerTest(process.cwd(), baseDir),
              Layer.succeed(HttpClient.HttpClient, http),
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Layer.succeed(HostProcess.Platform, "darwin"),
              Layer.succeed(HostProcess.Architecture, "arm64"),
              Layer.succeed(HostProcess.Environment, { PATH: "" }),
            ),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      );
      const fx = yield* Effect.service(FxInstallation.FxInstallation).pipe(Effect.provide(context));
      yield* fx.start({ version: "0.0.14" });
      const terminal = yield* awaitTerminalInstallState(fx.changes);
      assert.strictEqual(terminal.phase, "failed");
      assert.include(terminal.message ?? "", "exceeded the maximum allowed size");
      assert.isFalse(extracted);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("preserves an existing release directory when checksum fetch fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fx-install-preserve-" });
      const existingDir = path.join(baseDir, "tools", "fx", "0.0.14");
      const existingBinary = path.join(existingDir, "fx");
      yield* fs.makeDirectory(existingDir, { recursive: true });
      yield* fs.writeFileString(existingBinary, "existing-binary");
      const http = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response("error", { status: 500 }))),
      );
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(makeProcessHandle({ code: 1 })),
      );
      const context = yield* Layer.build(
        FxInstallation.FxInstallation.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerConfig.layerTest(process.cwd(), baseDir),
              Layer.succeed(HttpClient.HttpClient, http),
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Layer.succeed(HostProcess.Platform, "darwin"),
              Layer.succeed(HostProcess.Architecture, "arm64"),
              Layer.succeed(HostProcess.Environment, { PATH: "" }),
            ),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      );
      const fx = yield* Effect.service(FxInstallation.FxInstallation).pipe(Effect.provide(context));
      yield* fx.start({ version: "0.0.14" });
      const terminal = yield* awaitTerminalInstallState(fx.changes);
      assert.strictEqual(terminal.phase, "failed");
      assert.isTrue(yield* fs.exists(existingBinary));
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("ClaudeInstallation", () => {
  it.effect("preserves an existing release directory when manifest fetch fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-install-preserve-" });
      const existingDir = path.join(baseDir, "tools", "claude", "2.1.0");
      const existingBinary = path.join(existingDir, "claude");
      yield* fs.makeDirectory(existingDir, { recursive: true });
      yield* fs.writeFileString(existingBinary, "existing-binary");
      const http = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response("error", { status: 500 }))),
      );
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(makeProcessHandle({ code: 1 })),
      );
      const context = yield* Layer.build(
        ClaudeInstallation.ClaudeInstallation.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerConfig.layerTest(process.cwd(), baseDir),
              Layer.succeed(HttpClient.HttpClient, http),
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Layer.succeed(HostProcess.Platform, "darwin"),
              Layer.succeed(HostProcess.Architecture, "arm64"),
              Layer.succeed(HostProcess.Environment, { PATH: "" }),
              Layer.succeed(HostProcess.HomeDirectory, baseDir),
            ),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      );
      const claude = yield* Effect.service(ClaudeInstallation.ClaudeInstallation).pipe(
        Effect.provide(context),
      );
      yield* claude.start({ version: "2.1.0" });
      const terminal = yield* awaitTerminalInstallState(claude.changes);
      assert.strictEqual(terminal.phase, "failed");
      assert.isTrue(yield* fs.exists(existingBinary));
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("HarnessAutoUpdater", () => {
  it.effect("fails closed when runtime projection reads fail", () =>
    Effect.gen(function* () {
      const claudeDriver = ProviderDriverKind.make("claudeAgent");
      const claudeId = ProviderInstanceId.make("claudeAgent");
      let starts = 0;
      const claudeState: ProviderInstallState = {
        ...state,
        driver: claudeDriver,
        source: "managed",
        installedVersion: "2.0.0",
        latestVersion: "2.1.0",
      };
      const installer: ManagedHarnessInstaller = {
        driver: claudeDriver,
        managedDirectory: "/unused-managed-claude",
        state: Effect.succeed(claudeState),
        changes: Stream.succeed(claudeState),
        checkForUpdate: () => Effect.void,
        start: () =>
          Effect.sync(() => {
            starts++;
            return claudeState;
          }),
        cancel: () => Effect.succeed(claudeState),
        remove: () => Effect.void,
      };
      const context = yield* Layer.build(
        HarnessAutoUpdater.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ServerSettings.layerTest({
                enableProviderUpdateChecks: true,
                autoUpdateManagedHarnesses: true,
              }),
              Layer.mock(ProviderInstallation.ProviderInstallation)({
                listInstallers: Effect.succeed([installer]),
              }),
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                listInstances: Effect.succeed([
                  Object.assign(instance(claudeDriver, claudeId), { enabled: true }),
                ]),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getRecoveryThreadIds: () =>
                  Effect.fail(
                    new ProjectionStore.ProjectionStoreReadError({
                      threadId: ThreadId.make("thread-1"),
                    }),
                  ),
              }),
            ),
          ),
        ),
      );
      const updater = yield* Effect.service(HarnessAutoUpdater.HarnessAutoUpdater).pipe(
        Effect.provide(context),
      );
      yield* updater.runOnce;
      assert.strictEqual(starts, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("re-reads settings before starting an update after checkForUpdate", () =>
    Effect.gen(function* () {
      const claudeDriver = ProviderDriverKind.make("claudeAgent");
      const claudeId = ProviderInstanceId.make("claudeAgent");
      const startedVersions: Array<string | undefined> = [];
      const claudeState: ProviderInstallState = {
        ...state,
        driver: claudeDriver,
        source: "managed",
        installedVersion: "2.0.0",
        latestVersion: "2.2.0",
      };
      const settingsLayer = ServerSettings.layerTest({
        enableProviderUpdateChecks: true,
        autoUpdateManagedHarnesses: true,
      });
      const settingsContext = yield* Layer.build(settingsLayer);
      const settingsService = yield* Effect.service(ServerSettings.ServerSettingsService).pipe(
        Effect.provide(settingsContext),
      );
      const installer: ManagedHarnessInstaller = {
        driver: claudeDriver,
        managedDirectory: "/unused-managed-claude",
        state: Effect.succeed(claudeState),
        changes: Stream.succeed(claudeState),
        checkForUpdate: () =>
          settingsService
            .updateSettings({ autoUpdateManagedHarnesses: false })
            .pipe(Effect.asVoid, Effect.orDie),
        start: (options) =>
          Effect.sync(() => {
            startedVersions.push(options?.version);
            return claudeState;
          }),
        cancel: () => Effect.succeed(claudeState),
        remove: () => Effect.void,
      };
      const context = yield* Layer.build(
        HarnessAutoUpdater.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ServerSettings.ServerSettingsService, settingsService),
              Layer.mock(ProviderInstallation.ProviderInstallation)({
                listInstallers: Effect.succeed([installer]),
              }),
              Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
                listInstances: Effect.succeed([
                  Object.assign(instance(claudeDriver, claudeId), { enabled: true }),
                ]),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getRecoveryThreadIds: () => Effect.succeed([]),
              }),
            ),
          ),
        ),
      );
      const updater = yield* Effect.service(HarnessAutoUpdater.HarnessAutoUpdater).pipe(
        Effect.provide(context),
      );
      yield* updater.runOnce;
      assert.deepEqual(startedVersions, []);
    }).pipe(Effect.scoped),
  );
});
