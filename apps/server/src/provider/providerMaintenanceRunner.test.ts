import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { describe, it, assert } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUpdateState,
} from "@t3tools/contracts";
import { ServerProviderUpdateError } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Settings from "../serverSettings.ts";
import * as ProviderAutoUpdate from "./ProviderAutoUpdate.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as ModelManifest from "./ModelManifest.ts";
import { machineHasWork, workLease } from "./providerMaintenanceCommandCoordinator.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  createProviderVersionAdvisory,
  enrichProviderSnapshotWithVersionAdvisory,
  makeManualOnlyProviderMaintenanceCapabilities,
  makeProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
const isServerProviderUpdateError = Schema.is(ServerProviderUpdateError);
class ManagedInstallError extends Schema.TaggedError<ManagedInstallError>()("ManagedInstallError", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

const CODEX_DRIVER = ProviderDriverKind.make("codex");
const NATIVE_CLI_DRIVER = ProviderDriverKind.make("nativeCli");
const OPENCODE_DRIVER = ProviderDriverKind.make("opencode");
const CODEX_INSTANCE_ID = ProviderInstanceId.make("codex");
const NATIVE_CLI_INSTANCE_ID = ProviderInstanceId.make("nativeCli");
const OPENCODE_INSTANCE_ID = ProviderInstanceId.make("opencode");
const encoder = new TextEncoder();

// Pin Linux so raw command/args assertions bypass Windows shim resolution.
const layerNonWindowsPlatform = Layer.succeed(HostProcess.Platform, "linux");

function lifecycleFor(provider: ProviderDriverKind): ProviderMaintenanceCapabilities {
  if (provider === NATIVE_CLI_DRIVER) {
    return makeProviderMaintenanceCapabilities({
      provider,
      packageName: null,
      updateExecutable: "native-agent",
      updateArgs: ["update"],
      updateLockKey: "native-agent",
    });
  }
  return makeProviderMaintenanceCapabilities({
    provider,
    packageName: provider === OPENCODE_DRIVER ? "opencode-ai" : "@openai/codex",
    updateExecutable: "npm",
    updateArgs:
      provider === OPENCODE_DRIVER
        ? ["install", "-g", "opencode-ai@latest"]
        : ["install", "-g", "@openai/codex@latest"],
    updateLockKey: "npm-global",
  });
}

const baseProvider: ServerProvider = {
  instanceId: CODEX_INSTANCE_ID,
  driver: CODEX_DRIVER,
  enabled: true,
  installed: true,
  version: "0.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

const baseNativeCliProvider: ServerProvider = {
  ...baseProvider,
  instanceId: NATIVE_CLI_INSTANCE_ID,
  driver: NATIVE_CLI_DRIVER,
};

const baseOpenCodeProvider: ServerProvider = {
  ...baseProvider,
  instanceId: OPENCODE_INSTANCE_ID,
  driver: OPENCODE_DRIVER,
};

const layerLatestVersionHttpClient = (version: string) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ version }, { headers: { "content-type": "application/json" } }),
        ),
      ),
    ),
  );

function mockHandle(result: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
}) {
  const exitCode =
    result.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(result.code ?? 0));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(result.stdout ?? "")),
    stderr: Stream.make(encoder.encode(result.stderr ?? "")),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function layerMockSpawner(
  handler: (
    command: string,
    args: ReadonlyArray<string>,
    options: { readonly env?: NodeJS.ProcessEnv | undefined },
  ) => {
    readonly stdout?: string;
    readonly stderr?: string;
    readonly code?: number;
    readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
  },
) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const childProcess = command as unknown as {
        readonly command: string;
        readonly args: ReadonlyArray<string>;
        readonly options: { readonly env?: NodeJS.ProcessEnv | undefined };
      };
      return Effect.succeed(
        mockHandle(handler(childProcess.command, childProcess.args, childProcess.options)),
      );
    }),
  );
}

function makeRegistry(
  initialProviders: ServerProvider | ReadonlyArray<ServerProvider> = baseProvider,
  options?: {
    readonly installedVersionAfterUpdate?: string;
  },
) {
  return Effect.gen(function* () {
    const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>(
      Array.isArray(initialProviders) ? initialProviders : [initialProviders],
    );
    const updateStatesRef = yield* Ref.make<ReadonlyArray<ServerProviderUpdateState>>([]);

    const setProviderMaintenanceActionState = Effect.fn(
      "providerMaintenanceRunner.test.setProviderMaintenanceActionState",
    )(function* (input: {
      readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
      readonly action: "update";
      readonly state: ServerProviderUpdateState | null;
    }) {
      const targetIds = new Set(input.instanceIds);
      const updateState = input.state;
      if (updateState) {
        yield* Ref.update(updateStatesRef, (states) => [...states, updateState]);
      }
      return yield* Ref.updateAndGet(providersRef, (providers) =>
        providers.map((candidate) => {
          if (!targetIds.has(candidate.instanceId)) {
            return candidate;
          }
          if (!updateState) {
            const { updateState: _updateState, ...providerWithoutUpdateState } = candidate;
            return providerWithoutUpdateState;
          }
          return {
            ...candidate,
            updateState,
          };
        }),
      );
    });

    const registry: ProviderRegistry.ProviderRegistry["Service"] = {
      getProviders: Ref.get(providersRef),
      refresh: () => Ref.get(providersRef),
      refreshInstance: () => Ref.get(providersRef),
      reloadSecretsAndRefresh: () => Ref.get(providersRef),
      rebuildMissingAndRefresh: Ref.get(providersRef),
      applySecretAndRefresh: () => Ref.get(providersRef),
      prepareUpdate: () => Effect.void,
      refreshAfterUpdate: () => {
        const version = options?.installedVersionAfterUpdate;
        if (version === undefined) {
          return Ref.get(providersRef);
        }
        return Ref.updateAndGet(providersRef, (providers) =>
          providers.map((provider) => ({
            ...provider,
            version,
          })),
        );
      },
      refreshWorkspaceSnapshot: () => Ref.get(providersRef),
      preloadAdapter: () => Effect.void,
      runtimeModeLimits: () => Effect.succeed([]),
      invalidateModelCaches: () => Effect.void,
      refreshModelCatalog: Effect.void,
      refreshUsageLimits: () => Effect.void,
      getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
        Effect.succeed(lifecycleFor(provider)),
      setProviderMaintenanceActionState,
      streamChanges: Stream.empty,
    };

    return {
      registry,
      providersRef,
      updateStatesRef,
    };
  });
}

const makeTestRunner = (
  registry: ProviderRegistry.ProviderRegistry["Service"],
  manifest: ModelManifest.ModelManifestData | (() => ModelManifest.ModelManifestData) = {
    version: 1,
    currentModels: {},
    compatibility: [CODEX_DRIVER, OPENCODE_DRIVER].map((driver) => ({
      driver,
      t3CodeRange: ">=0.0.42",
      ranges: [],
    })),
  },
  latestVersions: Layer.Layer<ProviderLatestVersions.ProviderLatestVersions> = ProviderLatestVersions.layer,
) => {
  const readManifest = Effect.sync(() => (typeof manifest === "function" ? manifest() : manifest));
  return Layer.build(
    ProviderMaintenanceRunner.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ProviderRegistry.ProviderRegistry, registry),
          Layer.succeed(ModelManifest.ModelManifest, {
            current: readManifest,
            refresh: readManifest,
            forceRefresh: readManifest,
            refreshOnDemand: readManifest,
            refreshInBackground: Effect.void,
          }),
          latestVersions,
          NodeFileSystem.layer,
          // Layers memoize by reference, so a test that provides the gate shares it.
          ProviderInstallationGate.layer,
        ),
      ),
    ),
  ).pipe(Effect.map(Context.get(ProviderMaintenanceRunner.ProviderMaintenanceRunner)));
};

// Effect's spawner extends the real process.env, so a case sets it and returns what was there.
function replaceServerEnv(values: Record<string, string | undefined>) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return previous;
}

describe("providerMaintenanceRunner", () => {
  it.effect("runs the allowlisted provider update command and records success", () => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    return Effect.gen(function* () {
      const { registry, updateStatesRef } = yield* makeRegistry(baseNativeCliProvider);
      const updater = yield* makeTestRunner(registry);

      const result = yield* updater.updateProvider(NATIVE_CLI_DRIVER);
      assert.deepStrictEqual(calls, [
        {
          command: "native-agent",
          args: ["update"],
        },
      ]);
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      assert.deepStrictEqual(
        (yield* Ref.get(updateStatesRef)).map((state) => [state.status, state.message]),
        [
          ["queued", "Waiting for another provider update to finish."],
          ["running", "Checking for the latest version"],
          ["running", "Preparing update"],
          ["running", "Running native-agent update"],
          ["running", "Verifying the installed version"],
          ["succeeded", "Provider updated."],
        ],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner((command, args) => {
            calls.push({ command, args });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect("auto-updates a day-old release when idle and retries a failure once", () => {
    const installed: string[] = [];
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const settings = yield* Settings.ServerSettingsService;
      const versionAdvisory = createProviderVersionAdvisory({
        driver: NATIVE_CLI_DRIVER,
        currentVersion: baseNativeCliProvider.version,
        latestVersion: "1.0.0",
        maintenanceCapabilities: lifecycleFor(NATIVE_CLI_DRIVER),
      });
      const candidate = { ...baseNativeCliProvider, versionAdvisory };
      const { registry, providersRef } = yield* makeRegistry([
        candidate,
        { ...candidate, instanceId: ProviderInstanceId.make("native_work") },
        { ...baseProvider, versionAdvisory: { ...versionAdvisory, canUpdate: false } },
        { ...baseOpenCodeProvider, enabled: false, versionAdvisory },
        {
          ...baseProvider,
          instanceId: ProviderInstanceId.make("broken"),
          versionAdvisory,
          compatibilityAdvisory: {
            status: "supported",
            latestVersionStatus: "broken",
            message: null,
            recommendedVersion: "1.0.0",
            recommendedRange: null,
          },
        },
      ]);
      const runner = yield* makeTestRunner(registry);
      const otherServerBusy = yield* Ref.make(false);
      // Counts eligibility reads, so work can start at an exact point inside a sweep.
      const eligibilityReads = yield* Ref.make(0);
      const busyFromRead = yield* Ref.make(Number.POSITIVE_INFINITY);
      const machineBusy = Effect.all([
        Ref.get(otherServerBusy),
        Ref.getAndUpdate(eligibilityReads, (reads) => reads + 1),
        Ref.get(busyFromRead),
      ]).pipe(Effect.map(([busy, read, busyFrom]) => busy || read >= busyFrom));
      const sweep = ProviderAutoUpdate.sweep(machineBusy, new Map()).pipe(
        Effect.provideService(ProviderRegistry.ProviderRegistry, registry),
        Effect.provideService(ProviderMaintenanceRunner.ProviderMaintenanceRunner, runner),
      );
      yield* sweep;
      yield* settings.updateSettings({ autoUpdateProviders: true });
      // Seeing the release starts its one-day wait.
      yield* sweep;
      yield* TestClock.adjust("1 day");
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run-1', 'thread-1', 1, 'codex', 'waiting', '2026-12-01', '{}')`;
      yield* sweep;
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed'`;
      yield* settings.updateSettings({ enableProviderUpdateChecks: false });
      yield* sweep;
      yield* settings.updateSettings({ enableProviderUpdateChecks: true });
      yield* Ref.set(otherServerBusy, true);
      yield* sweep;
      assert.deepStrictEqual(installed, []);

      yield* Ref.set(otherServerBusy, false);
      yield* sweep;
      yield* sweep;
      assert.deepStrictEqual(installed, ["native-agent"]);
      assert.strictEqual((yield* registry.getProviders)[1]?.updateState?.status, "failed");

      yield* TestClock.adjust("1 day");
      // Work starts elsewhere once the retry has taken its lock, after this server's work drains
      // (the fourth read): the retry is not spent.
      yield* Ref.set(eligibilityReads, 0);
      yield* Ref.set(busyFromRead, 3);
      yield* sweep;
      assert.deepStrictEqual(installed, ["native-agent"]);
      assert.strictEqual((yield* registry.getProviders)[0]?.updateState?.status, "failed");
      yield* Ref.set(busyFromRead, Number.POSITIVE_INFINITY);
      yield* sweep;
      assert.deepStrictEqual(installed, ["native-agent", "native-agent"]);
      yield* TestClock.adjust("1 day");
      yield* sweep;
      assert.deepStrictEqual(installed, ["native-agent", "native-agent"]);

      // A newer release waits its own day, and the older release's failure is not its retry.
      const advise = (latestVersion: string) =>
        Ref.update(providersRef, (providers) =>
          providers.map((provider) =>
            provider.driver === NATIVE_CLI_DRIVER
              ? {
                  ...provider,
                  versionAdvisory: createProviderVersionAdvisory({
                    driver: NATIVE_CLI_DRIVER,
                    currentVersion: provider.version,
                    latestVersion,
                    maintenanceCapabilities: lifecycleFor(NATIVE_CLI_DRIVER),
                  }),
                }
              : provider,
          ),
        );
      yield* advise("1.1.0");
      yield* sweep;
      yield* TestClock.adjust("1 day");
      yield* sweep;
      assert.strictEqual(installed.length, 3);
      yield* TestClock.adjust("1 day");
      yield* sweep;
      assert.strictEqual(installed.length, 4);
      // The older release coming back as the latest starts its day again.
      yield* advise("1.0.0");
      yield* TestClock.adjust("1 day");
      yield* sweep;
      assert.strictEqual(installed.length, 4);

      const target = { provider: NATIVE_CLI_DRIVER, instanceId: candidate.instanceId };
      // The installer's version reaches `canStart`, which can refuse a newer release.
      const offered: Array<string | null> = [];
      yield* runner.updateProvider({
        provider: baseProvider.driver,
        instanceId: baseProvider.instanceId,
        canStart: (version) => Effect.sync(() => offered.push(version)).pipe(Effect.as(false)),
      });
      assert.deepStrictEqual(offered, ["1.0.0"]);
      // Eligibility lost while this server's work drains still drops the install.
      const answers = [true, false];
      yield* runner.updateProvider({
        provider: baseProvider.driver,
        instanceId: baseProvider.instanceId,
        canStart: () => Effect.sync(() => answers.shift() ?? false),
      });
      assert.deepStrictEqual(answers, []);
      yield* runner.updateProvider({ ...target, canStart: () => Effect.succeed(false) });
      assert.strictEqual(installed.length, 4);
      assert.strictEqual((yield* registry.getProviders)[0]?.updateState?.status, "failed");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          Settings.ServerSettingsService.layerTest(),
          ProviderInstallationGate.layer,
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner((command) => {
            installed.push(command);
            return { exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)) };
          }),
        ),
      ),
    );
  });

  it.effect("a work lease shows as machine work until it is released", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-work-lease-" });
      assert.isFalse(yield* machineHasWork(directory));
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* workLease(directory);
          assert.isTrue(yield* machineHasWork(directory));
        }),
      );
      assert.isFalse(yield* machineHasWork(directory));
      assert.isFalse(yield* machineHasWork(`${directory}/missing`));
      yield* fileSystem.writeFileString(`${directory}/file`, "");
      assert.isTrue(yield* machineHasWork(`${directory}/file`));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("runs the update command without the server's AppImage runtime", () =>
    Effect.gen(function* () {
      const appDir = "/tmp/.mount_T3-CodXXXX";
      const runtime = {
        APPIMAGE: "/home/ada/T3-Code.AppImage",
        APPDIR: appDir,
        ARGV0: "/home/ada/T3-Code.AppImage",
        OWD: "/home/ada",
        LD_LIBRARY_PATH: `${appDir}/usr/lib`,
      };
      const keys = Object.keys(runtime);
      yield* Effect.acquireRelease(
        Effect.sync(() => replaceServerEnv(runtime)),
        (previous) => Effect.sync(() => replaceServerEnv(previous)),
      );
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const seenPath = path.join(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-update-env-" }),
        "seen",
      );
      const nodeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      // The real spawner builds the child's environment; only the executable is swapped for one that reports it.
      const reportingSpawner = ChildProcessSpawner.make((command) =>
        nodeSpawner.spawn(
          ChildProcess.make(
            process.execPath,
            [
              "-e",
              `require("node:fs").appendFileSync(process.argv[1], JSON.stringify(${JSON.stringify(keys)}.filter((key) => key in process.env)) + "\\n")`,
              seenPath,
            ],
            command._tag === "StandardCommand" ? command.options : {},
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const { registry } = yield* makeRegistry(baseNativeCliProvider);
        const updater = yield* makeTestRunner(registry);
        yield* updater.updateProvider(NATIVE_CLI_DRIVER);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient("1.0.0"),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, reportingSpawner),
          ),
        ),
      );

      const seen = (yield* fileSystem.readFileString(seenPath)).trim().split("\n");
      assert.deepStrictEqual(seen, ["[]"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("allows Homebrew to fail a stalled download and retries after releasing its lock", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { registry } = yield* makeRegistry(baseProvider);
      const maintenance = makeProviderMaintenanceCapabilities({
        provider: CODEX_DRIVER,
        packageName: null,
        updateExecutable: "brew",
        updateArgs: ["upgrade", "--cask", "codex"],
        updateLockKey: "homebrew",
      });
      let curlConfigPath: string | undefined;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          assert(command._tag === "StandardCommand");
          const configPath = command.options.env?.HOMEBREW_CURLRC;
          assert(typeof configPath === "string");
          curlConfigPath = configPath;
          const config = yield* fileSystem.readFileString(curlConfigPath).pipe(Effect.orDie);
          assert.include(config, "speed-limit = 1");
          assert.include(config, "speed-time = 120");
          return mockHandle({ code: 1, stderr: "curl: (28) Operation too slow" });
        }),
      );
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(maintenance),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      for (let attempt = 0; attempt < 2; attempt++) {
        const result = yield* updater.updateProvider(CODEX_DRIVER);
        assert.equal(result.providers[0]?.updateState?.status, "failed");
        assert.include(result.providers[0]?.updateState?.output ?? "", "Operation too slow");
        assert(curlConfigPath);
        assert.isFalse(yield* fileSystem.exists(curlConfigPath));
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeFileSystem.layer,
          layerLatestVersionHttpClient("1.0.0"),
          Layer.succeed(HostProcess.Environment, {}),
          layerNonWindowsPlatform,
        ),
      ),
    ),
  );

  it.effect.each([
    { name: "succeeds", failure: undefined, status: "succeeded", message: "Provider updated." },
    { name: "fails", failure: "Download failed.", status: "failed", message: "Download failed." },
  ] as const)("runs a managed runtime update without a command: $name", (testCase) => {
    const spawned: Array<string> = [];
    let managedRuns = 0;
    return Effect.gen(function* () {
      const { registry, updateStatesRef } = yield* makeRegistry(
        { ...baseProvider, version: "1.0.0" },
        { installedVersionAfterUpdate: "1.1.0" },
      );
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
          Effect.succeed({
            ...makeManualOnlyProviderMaintenanceCapabilities({ provider, packageName: null }),
            latestVersion: "1.1.0",
            managedUpdate: {
              lockKey: "codex-managed",
              run: (onProgress) =>
                onProgress("Downloading the runtime.").pipe(
                  Effect.andThen(() => {
                    managedRuns += 1;
                    return testCase.failure === undefined
                      ? Effect.void
                      : Effect.fail(new ManagedInstallError({ detail: testCase.failure }));
                  }),
                ),
            },
          }),
      });
      // Open sessions keep the runtime they started on, so a managed update must not wait for them.
      const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
      yield* gate.execute(CODEX_INSTANCE_ID, Effect.never).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      const result = yield* updater.updateProvider(CODEX_DRIVER);
      assert.strictEqual(managedRuns, 1);
      assert.deepStrictEqual(spawned, []);
      assert.strictEqual(result.providers[0]?.updateState?.status, testCase.status);
      assert.strictEqual(result.providers[0]?.updateState?.message, testCase.message);
      assert.include(
        (yield* Ref.get(updateStatesRef)).map((state) => state.message),
        "Downloading the runtime.",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ProviderInstallationGate.layer,
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("9.9.9"),
          layerMockSpawner((command) => {
            spawned.push(command);
            return {};
          }),
        ),
      ),
    );
  });

  it.effect.each([
    { name: "current", probe: {}, skip: true },
    { name: "failed", probe: { status: "error" }, skip: false },
    { name: "behind", probe: { version: "2.1.309" }, skip: false },
  ] as const)("only skips a successful fresh current probe: $name", ({ probe, skip }) => {
    const calls: Array<{ command: string; args: ReadonlyArray<string> }> = [];
    const refreshedInstanceIds: Array<ProviderInstanceId> = [];
    return Effect.gen(function* () {
      const { registry, updateStatesRef, providersRef } = yield* makeRegistry({
        ...baseProvider,
        version: "2.1.309",
        versionAdvisory: {
          status: "behind_latest",
          currentVersion: "2.1.309",
          latestVersion: "2.1.310",
          updateCommand: "claude update",
          canUpdate: true,
          checkedAt: "2026-04-10T00:00:00.000Z",
          message: "Update available.",
        },
      });
      const updater = yield* makeTestRunner({
        ...registry,
        refreshInstance: (instanceId) => {
          refreshedInstanceIds.push(instanceId);
          return Ref.updateAndGet(providersRef, (providers) =>
            providers.map((provider) =>
              provider.instanceId === instanceId
                ? {
                    ...provider,
                    version: "2.1.310",
                    ...probe,
                    checkedAt: "2026-04-10T00:00:01.000Z",
                  }
                : provider,
            ),
          );
        },
        getProviderMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider: CODEX_DRIVER,
              packageName: "@anthropic-ai/claude-code",
              updateExecutable: "claude",
              updateArgs: ["update"],
              updateLockKey: "claudeAgent-native",
            }),
          ),
      });

      const result = yield* updater.updateProvider(CODEX_DRIVER);
      assert.deepStrictEqual(refreshedInstanceIds, [CODEX_INSTANCE_ID]);
      assert.deepStrictEqual(calls, skip ? [] : [{ command: "claude", args: ["update"] }]);
      if (!skip) return;
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
      assert.strictEqual(result.providers[0]?.updateState?.message, "Already up to date.");
      assert.deepStrictEqual(
        (yield* Ref.get(updateStatesRef)).map((state) => [state.status, state.message]),
        [
          ["queued", "Waiting for another provider update to finish."],
          ["running", "Checking for the latest version"],
          ["succeeded", "Already up to date."],
        ],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("2.1.310"),
          layerMockSpawner((command, args) => {
            calls.push({ command, args });
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  });

  it.effect.each([
    {
      name: "last error line",
      stdout: "checking install\n",
      stderr: "Error: Could not detect the Codex installation method.\n\n",
      code: 1,
      message:
        "Update command exited with code 1: Error: Could not detect the Codex installation method.",
      output: "checking install",
    },
    {
      name: "npm system error over its trailing hints",
      stdout: "",
      stderr: [
        "npm error code EACCES",
        "npm error Error: EACCES: permission denied, rename '/usr/lib/node_modules/@openai/codex'",
        "npm error If you believe this might be a permissions issue, please double-check the permissions.",
        "npm error A complete log of this run can be found in: /tmp/npm-debug-0.log",
      ].join("\n"),
      code: 243,
      message:
        "Update command exited with code 243: npm error Error: EACCES: permission denied, rename '/usr/lib/node_modules/@openai/codex'",
      output: "npm error code EACCES",
    },
    {
      name: "npm network error over its proxy hint",
      stdout: "",
      stderr: [
        "npm error code ECONNREFUSED",
        "npm error syscall connect",
        "npm error errno ECONNREFUSED",
        "npm error FetchError: request to http://127.0.0.1:9/@openai%2fcodex failed, reason: connect ECONNREFUSED 127.0.0.1:9",
        "npm error     at ClientRequest.<anonymous> (/usr/lib/node_modules/npm/node_modules/minipass-fetch/lib/index.js:130:14)",
        "npm error",
        "npm error If you are behind a proxy, please make sure that the 'proxy' config is set properly.  See: 'npm help config'",
        "npm error A complete log of this run can be found in: /tmp/npm-debug-0.log",
      ].join("\n"),
      code: 1,
      message:
        "Update command exited with code 1: npm error FetchError: request to http://127.0.0.1:9/@openai%2fcodex failed, reason: connect ECONNREFUSED 127.0.0.1:9",
      output: "npm error code ECONNREFUSED",
    },
    {
      name: "npm registry error over its trailing hints",
      stdout: "",
      stderr: [
        "npm error code E404",
        "npm error 404 Not Found - GET https://npm.jsr.io/@openai%2fcodex",
        "npm error 404",
        "npm error 404  The requested resource '@openai/codex@latest' could not be found or you do not have permission to access it.",
        "npm error 404",
        "npm error 404 Note that you can also install from a",
        "npm error 404 tarball, folder, http url, or git url.",
        "npm error A complete log of this run can be found in: /tmp/npm-debug-0.log",
      ].join("\n"),
      code: 1,
      message:
        "Update command exited with code 1: npm error 404 Not Found - GET https://npm.jsr.io/@openai%2fcodex",
      output: "npm error code E404",
    },
  ] as const)(
    "records command failure output in provider update state: $name",
    ({ stdout, stderr, code, message, output }) =>
      Effect.gen(function* () {
        const { registry } = yield* makeRegistry();
        const updater = yield* makeTestRunner(registry);

        const result = yield* updater.updateProvider(CODEX_DRIVER);
        const updateState = result.providers[0]?.updateState;

        assert.strictEqual(updateState?.status, "failed");
        assert.strictEqual(updateState?.message, message);
        assert.include(updateState?.output ?? "", output);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient("1.0.0"),
            layerMockSpawner(() => ({ stdout, stderr, code })),
          ),
        ),
      ),
  );

  it.effect(
    "marks successful commands as unchanged when the refreshed provider is still outdated",
    () =>
      Effect.gen(function* () {
        const { registry } = yield* makeRegistry({
          ...baseProvider,
          installed: true,
          version: "0.1.0",
        });
        const updater = yield* makeTestRunner(registry);

        const result = yield* updater.updateProvider(CODEX_DRIVER);

        assert.strictEqual(result.providers[0]?.updateState?.status, "unchanged");
        assert.include(result.providers[0]?.updateState?.message ?? "", "still detects");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerNonWindowsPlatform,
            layerLatestVersionHttpClient("9.9.9"),
            layerMockSpawner(() => ({ stdout: "updated" })),
          ),
        ),
      ),
  );

  // A native updater such as `claude update` downloads a ~300 MB binary and
  // prints nothing while it does. Killed mid-download, it leaves a truncated
  // binary behind that later updates mistake for an install.
  it.effect.each([
    { runFor: "2 hours", status: "succeeded", message: "Provider updated." },
  ] as const)("lets a slow installer run for $runFor", ({ runFor, status, message }) => {
    const started = Deferred.makeUnsafe<void>();
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(baseNativeCliProvider);
      const updater = yield* makeTestRunner(registry);

      const update = yield* updater.updateProvider(NATIVE_CLI_DRIVER).pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      yield* TestClock.adjust(runFor);
      const result = yield* Fiber.join(update);

      assert.strictEqual(result.providers[0]?.updateState?.status, status);
      assert.strictEqual(result.providers[0]?.updateState?.message, message);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner(() => ({
            exitCode: Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.sleep(runFor)),
              Effect.as(ChildProcessSpawner.ExitCode(0)),
            ),
          })),
        ),
      ),
    );
  });

  it.effect("prevents concurrent updates for the same provider", () => {
    const startedLatch: { resolve: () => void } = { resolve: () => {} };
    const releaseLatch: { resolve: () => void } = { resolve: () => {} };
    const started = new Promise<void>((resolve) => {
      startedLatch.resolve = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseLatch.resolve = resolve;
    });
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      const updater = yield* makeTestRunner(registry);

      const first = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
      yield* Effect.promise(() => started);

      const second = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.exit);
      assert.strictEqual(Exit.isFailure(second), true);
      if (Exit.isFailure(second)) {
        const error = Cause.squash(second.cause);
        assert.strictEqual(isServerProviderUpdateError(error), true);
        if (isServerProviderUpdateError(error)) {
          assert.include(error.reason, "already running");
        }
      }

      releaseLatch.resolve();
      yield* Fiber.join(first);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner(() => {
            startedLatch.resolve();
            return {
              stdout: "updated",
              exitCode: Effect.promise(() => release).pipe(
                Effect.as(ChildProcessSpawner.ExitCode(0)),
              ),
            };
          }),
        ),
      ),
    );
  });

  it.effect("holds every instance that shares the updated installation", () => {
    const CODEX_WORK_INSTANCE_ID = ProviderInstanceId.make("codex_work");
    const localAccount = ProviderInstanceId.make("codex_local_account");
    const updateStarted = Deferred.makeUnsafe<void>();
    const log: Array<string> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(
        [
          baseProvider,
          { ...baseProvider, instanceId: CODEX_WORK_INSTANCE_ID },
          { ...baseProvider, instanceId: localAccount },
          baseOpenCodeProvider,
        ],
        { installedVersionAfterUpdate: "1.0.0" },
      );
      // OpenCode installs into the same npm prefix, so it shares the lock key but not the package.
      const updater = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: (instanceId, provider) =>
          Effect.succeed({
            ...lifecycleFor(provider),
            ...(instanceId === localAccount ? { update: null } : {}),
            ...(instanceId === CODEX_WORK_INSTANCE_ID ? {} : { installPath: "/bin/codex" }),
          }),
        prepareUpdate: (instanceIds) =>
          Effect.sync(() => log.push(`prepared ${instanceIds.join(",")}`)),
      });
      const gate = yield* ProviderInstallationGate.ProviderInstallationGate;

      const update = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
      yield* Deferred.await(updateStarted);
      const shared = yield* gate
        .execute(
          CODEX_WORK_INSTANCE_ID,
          Effect.sync(() => log.push("shared installation ran")),
        )
        .pipe(Effect.forkScoped);
      const other = yield* gate
        .execute(
          OPENCODE_INSTANCE_ID,
          Effect.sync(() => log.push("other driver ran")),
        )
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(update);
      yield* Fiber.join(shared);
      yield* Fiber.join(other);

      assert.deepStrictEqual(log, [
        `prepared ${CODEX_INSTANCE_ID},${CODEX_WORK_INSTANCE_ID},${localAccount}`,
        "other driver ran",
        "update command exited",
        "shared installation ran",
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ProviderInstallationGate.layer,
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner(() => ({
            exitCode: Deferred.succeed(updateStarted, undefined).pipe(
              Effect.andThen(Effect.sleep("1 minute")),
              Effect.andThen(Effect.sync(() => log.push("update command exited"))),
              Effect.as(ChildProcessSpawner.ExitCode(0)),
            ),
          })),
        ),
      ),
    );
  });

  it.effect(
    "keeps the update command running and records its result when the caller is interrupted",
    () =>
      Effect.gen(function* () {
        const kills: Array<string> = [];
        const spawned = yield* Deferred.make<void>();
        const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        const finished = yield* Deferred.make<ServerProviderUpdateState>();
        const spawner = ChildProcessSpawner.make(() =>
          Deferred.succeed(spawned, undefined).pipe(
            Effect.as(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Deferred.await(exit),
                exitStatus: Effect.map(Deferred.await(exit), (code) => ({
                  _tag: "Exited",
                  code,
                })),
                isRunning: Effect.succeed(true),
                kill: () => Effect.sync(() => kills.push("kill")),
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.make(encoder.encode("added 1 package")),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const { registry } = yield* makeRegistry(baseOpenCodeProvider);
          const updater = yield* makeTestRunner({
            ...registry,
            setProviderMaintenanceActionState: Effect.fn(
              "providerMaintenanceRunner.test.recordFinishedState",
            )(function* (input) {
              const providers = yield* registry.setProviderMaintenanceActionState(input);
              const status = input.state?.status;
              if (input.state && status !== "queued" && status !== "running") {
                yield* Deferred.succeed(finished, input.state);
              }
              return providers;
            }),
          });

          const caller = yield* updater.updateProvider(OPENCODE_DRIVER).pipe(Effect.forkChild);
          yield* Deferred.await(spawned);
          yield* Fiber.interrupt(caller);

          assert.deepStrictEqual(
            kills,
            [],
            "interrupting the updateProvider caller killed the running npm install",
          );

          yield* Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0));
          const finalState = yield* Deferred.await(finished);
          assert.strictEqual(finalState.status, "succeeded");
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              layerNonWindowsPlatform,
              layerLatestVersionHttpClient("0.0.0"),
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            ),
          ),
        );
      }),
  );

  it.effect("resolves npm to a .cmd shim from the provider's PATH on win32", () => {
    const captured: Array<{
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly shell: boolean | string | undefined;
      readonly env: NodeJS.ProcessEnv | undefined;
    }> = [];
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry(baseProvider, {
        installedVersionAfterUpdate: "1.0.0",
      });
      const runner = yield* makeTestRunner({
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed(
            makeProviderMaintenanceCapabilities({
              provider: CODEX_DRIVER,
              packageName: "@openai/codex",
              updateExecutable: "npm",
              updateArgs: ["install", "-g", "@openai/codex@latest"],
              updateLockKey: "npm-global",
              env: { PATH: "C:\\fake\\npm" },
            }),
          ),
      });

      const result = yield* runner.updateProvider(CODEX_DRIVER);

      assert.strictEqual(captured.length, 1);
      const call = captured[0];
      assert.ok(call, "expected the spawner to be invoked once");
      assert.strictEqual(
        call.command,
        '^"C:\\fake\\npm\\npm.cmd^" ^"install^" ^"-g^" ^"@openai/codex@latest^"',
      );
      assert.deepEqual(call.args, []);
      assert.strictEqual(call.shell, true);
      assert.strictEqual(call.env?.PATH, "C:\\fake\\npm");
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, "win32"),
          // Only the provider's PATH has npm.
          Layer.succeed(HostProcess.Environment, {
            PATH: "C:\\Windows\\System32",
            PATHEXT: ".COM;.EXE;.BAT;.CMD",
          }),
          Layer.succeed(SpawnExecutableResolution, (command, _platform, env) =>
            command === "npm" && env.PATH === "C:\\fake\\npm"
              ? "C:\\fake\\npm\\npm.cmd"
              : undefined,
          ),
          layerLatestVersionHttpClient("1.0.0"),
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              const childProcess = command as unknown as {
                readonly command: string;
                readonly args: ReadonlyArray<string>;
                readonly options: {
                  readonly shell?: boolean | string | undefined;
                  readonly env?: NodeJS.ProcessEnv | undefined;
                };
              };
              captured.push({
                command: childProcess.command,
                args: childProcess.args,
                shell: childProcess.options.shell,
                env: childProcess.options.env,
              });
              return Effect.succeed(mockHandle({ stdout: "updated" }));
            }),
          ),
        ),
      ),
    );
  });
});

it.effect.each([
  {
    mode: "default-precurrent",
    version: "1.14.19",
    installation: { installedVersion: "1.14.20" },
    status: "succeeded",
  },
  {
    mode: "default",
    version: "1.14.19",
    installation: { installedVersion: "1.14.20" },
    status: "succeeded",
  },
  {
    mode: "targeted",
    version: "1.14.19",
    installation: { installedVersion: "1.14.20" },
    status: "succeeded",
  },
  {
    mode: "targeted-current",
    version: "1.14.20",
    installation: { installedVersion: "1.14.20" },
    status: "succeeded",
  },
  {
    mode: "unknown",
    version: "1.14.19",
    installation: { installedVersion: null },
    status: "unchanged",
  },
  { mode: "legacy", version: "1.14.20", installation: {}, status: "succeeded" },
] as const)(
  "verifies the $mode OpenCode update using the refreshed installation",
  ({ mode, version, installation, status }) => {
    const calls: string[] = [];
    const capabilities = lifecycleFor(OPENCODE_DRIVER);
    const pinnedCapabilities = {
      ...capabilities,
      update: { ...capabilities.update!, lockKey: "npm-global:/fixture" },
    };
    const manifest: ModelManifest.ModelManifestData = {
      version: 1,
      currentModels: {},
      compatibility: [
        {
          driver: OPENCODE_DRIVER,
          t3CodeRange: ">=0.0.42",
          recommendedVersion: "1.14.20",
          ranges: [{ range: "=1.14.20", status: "supported" }],
        },
      ],
    };
    return Effect.gen(function* () {
      const { registry, providersRef } = yield* makeRegistry({ ...baseOpenCodeProvider, version });
      const httpClient = yield* HttpClient.HttpClient;
      const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
      const updater = yield* makeTestRunner(
        {
          ...registry,
          refreshInstance: () =>
            Ref.updateAndGet(providersRef, (providers) =>
              providers.map((provider) => ({
                ...provider,
                ...(mode === "default-precurrent" ? installation : {}),
                checkedAt: "2026-04-10T00:00:01.000Z",
              })),
            ),
          getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(pinnedCapabilities),
          refreshAfterUpdate: () =>
            Effect.gen(function* () {
              assert.strictEqual(calls.length, 1);
              const refreshed = yield* enrichProviderSnapshotWithVersionAdvisory(
                { ...baseOpenCodeProvider, version, ...installation },
                pinnedCapabilities,
              ).pipe(
                Effect.provideService(HttpClient.HttpClient, httpClient),
                Effect.provideService(
                  ProviderLatestVersions.ProviderLatestVersions,
                  latestVersions,
                ),
              );
              return yield* Ref.updateAndGet(providersRef, (providers) =>
                providers.map((provider) => ({ ...provider, ...refreshed })),
              );
            }),
        },
        manifest,
      );

      const result = yield* updater.updateProvider({
        provider: OPENCODE_DRIVER,
        ...(mode.startsWith("default") ? {} : { targetVersion: "1.14.20" }),
      });

      assert.deepStrictEqual(
        calls,
        mode === "default-precurrent"
          ? []
          : [`npm install -g opencode-ai@${mode.startsWith("default") ? "latest" : "1.14.20"}`],
      );
      const provider = result.providers[0];
      assert.ok(provider);
      assert.strictEqual(provider.updateState?.status, status);
      if (mode === "default" || mode === "default-precurrent" || mode === "targeted") {
        assert.strictEqual(
          provider.updateState?.message,
          "OpenCode CLI updated. Restart the configured local OpenCode server to use the new version.",
        );
      }
      assert.strictEqual(provider.version, version);
      assert.strictEqual("installedVersion" in provider, mode !== "legacy");
      if (mode === "default-precurrent") return;
      assert.strictEqual(
        provider.versionAdvisory?.status,
        mode === "unknown" ? "unknown" : "current",
      );
      assert.strictEqual(
        provider.versionAdvisory?.currentVersion,
        mode === "unknown" ? null : "1.14.20",
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          ProviderLatestVersions.layer,
          layerLatestVersionHttpClient("1.14.20"),
          layerMockSpawner((command, args) => {
            calls.push([command, ...args].join(" "));
            return { stdout: "installed" };
          }),
        ),
      ),
    );
  },
);

it.effect("refuses incompatible latest versions and unapproved or unpinnable targets", () => {
  const calls: string[] = [];
  const manifest: ModelManifest.ModelManifestData = {
    version: 1,
    currentModels: {},
    compatibility: [
      {
        driver: "codex",
        t3CodeRange: ">=0.0.42",
        recommendedVersion: "2.0.0",
        ranges: [
          { range: "=2.0.0", status: "supported" },
          { range: ">2.0.0", status: "broken" },
        ],
      },
    ],
  };
  return Effect.gen(function* () {
    const { registry, providersRef } = yield* makeRegistry();
    const pinnedCapabilities = makeProviderMaintenanceCapabilities({
      provider: CODEX_DRIVER,
      packageName: "@openai/codex",
      updateExecutable: "npm",
      updateArgs: ["install", "-g", "@openai/codex@latest"],
      updateLockKey: "npm-global:/fixture",
    });
    const updater = yield* makeTestRunner(
      {
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(pinnedCapabilities),
      },
      manifest,
    );
    for (const targetVersion of [undefined, "", "1.0.0", "2.0.0; echo unsafe"]) {
      const result = yield* updater.updateProvider({
        provider: CODEX_DRIVER,
        ...(targetVersion !== undefined ? { targetVersion } : {}),
      });
      assert.strictEqual(result.providers[0]?.updateState?.status, "failed");
    }
    assert.deepStrictEqual(calls, []);
    yield* Ref.update(providersRef, (providers) =>
      providers.map((entry) => ({ ...entry, version: "2.0.0" })),
    );
    const installed = yield* updater.updateProvider({
      provider: CODEX_DRIVER,
      targetVersion: "2.0.0",
    });
    assert.deepStrictEqual(calls, ["install -g @openai/codex@2.0.0"]);
    assert.strictEqual(installed.providers[0]?.updateState?.status, "succeeded");
    yield* Ref.update(providersRef, (providers) =>
      providers.map((entry) => ({ ...entry, version: "1.0.0" })),
    );
    const unchanged = yield* updater.updateProvider({
      provider: CODEX_DRIVER,
      targetVersion: "2.0.0",
    });
    assert.strictEqual(unchanged.providers[0]?.updateState?.status, "unchanged");
    const nativeUpdater = yield* makeTestRunner(
      {
        ...registry,
        getProviderMaintenanceCapabilitiesForInstance: () =>
          Effect.succeed({
            ...pinnedCapabilities,
            update: { ...pinnedCapabilities.update!, lockKey: "codex-native" },
          }),
      },
      manifest,
    );
    const refused = yield* nativeUpdater.updateProvider({
      provider: CODEX_DRIVER,
      targetVersion: "2.0.0",
    });
    assert.strictEqual(refused.providers[0]?.updateState?.status, "failed");
    assert.strictEqual(calls.length, 2);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerNonWindowsPlatform,
        layerLatestVersionHttpClient("3.0.0"),
        layerMockSpawner((_command, args) => {
          calls.push(args.join(" "));
          return { stdout: "installed" };
        }),
      ),
    ),
  );
});

it.effect(
  "refuses unpinned updates when requireVerifiedLatestVersion lookup fails or is broken",
  () => {
    const calls: string[] = [];
    let channelVersion: string | null = null;
    const manifest: ModelManifest.ModelManifestData = {
      version: 1,
      currentModels: {},
      compatibility: [
        {
          driver: CODEX_DRIVER,
          t3CodeRange: ">=0.0.42",
          recommendedVersion: "1.5.22",
          ranges: [{ range: "=1.5.25", status: "broken" }],
        },
      ],
    };
    return Effect.gen(function* () {
      const { registry } = yield* makeRegistry();
      const capabilities = {
        ...makeProviderMaintenanceCapabilities({
          provider: CODEX_DRIVER,
          packageName: null,
          updateExecutable: "/home/dev/.local/bin/agy",
          updateArgs: ["update"],
          updateLockKey: "antigravity-path:/home/dev/.local/bin/agy",
          updateCommand: "agy update",
          latestVersion: null,
          lookupLatestVersion: Effect.sync(() => channelVersion),
        }),
        latestVersionCacheKey: "antigravity-cli-manifest",
        requireVerifiedLatestVersion: true,
      };
      const updater = yield* makeTestRunner(
        {
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(capabilities),
        },
        manifest,
      );

      const unverified = yield* updater.updateProvider({ provider: CODEX_DRIVER });
      assert.strictEqual(unverified.providers[0]?.updateState?.status, "failed");
      assert.match(unverified.providers[0]?.updateState?.message ?? "", /Could not verify/);
      assert.deepStrictEqual(calls, []);

      channelVersion = "1.5.25";
      const withdrawn = yield* updater.updateProvider({ provider: CODEX_DRIVER });
      assert.strictEqual(withdrawn.providers[0]?.updateState?.status, "failed");
      assert.match(withdrawn.providers[0]?.updateState?.message ?? "", /incompatible/);
      assert.deepStrictEqual(calls, []);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.5.22"),
          layerMockSpawner((_command, args) => {
            calls.push(args.join(" "));
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  },
);

it.effect(
  "rechecks requireVerifiedLatestVersion after waiting for active provider work to finish",
  () => {
    const calls: string[] = [];
    let channelVersion: string | null = "1.5.22";
    let markLatestBrokenOnLookup = false;
    const baseManifest: ModelManifest.ModelManifestData = {
      version: 1,
      currentModels: {},
      compatibility: [
        {
          driver: CODEX_DRIVER,
          t3CodeRange: ">=0.0.42",
          recommendedVersion: "1.5.22",
          ranges: [{ range: "=1.5.25", status: "broken" }],
        },
      ],
    };
    let currentManifest = baseManifest;
    return Effect.gen(function* () {
      let waitingForDrain = Deferred.makeUnsafe<void>();
      const { registry } = yield* makeRegistry();
      const capabilities = {
        ...makeProviderMaintenanceCapabilities({
          provider: CODEX_DRIVER,
          packageName: null,
          updateExecutable: "/home/dev/.local/bin/agy",
          updateArgs: ["update"],
          updateLockKey: "antigravity-path:/home/dev/.local/bin/agy",
          updateCommand: "agy update",
          latestVersion: null,
          lookupLatestVersion: Effect.sync(() => {
            if (markLatestBrokenOnLookup) {
              currentManifest = {
                ...baseManifest,
                compatibility: [
                  {
                    driver: CODEX_DRIVER,
                    t3CodeRange: ">=0.0.42",
                    recommendedVersion: "1.5.21",
                    ranges: [
                      { range: "=1.5.25", status: "broken" },
                      { range: "=1.5.22", status: "broken" },
                    ],
                  },
                ],
              };
            }
            return channelVersion;
          }),
        }),
        latestVersionCacheKey: "antigravity-cli-manifest",
        requireVerifiedLatestVersion: true,
      };
      const updater = yield* makeTestRunner(
        {
          ...registry,
          getProviderMaintenanceCapabilitiesForInstance: () => Effect.succeed(capabilities),
          setProviderMaintenanceActionState: (input) =>
            registry
              .setProviderMaintenanceActionState(input)
              .pipe(
                Effect.tap(() =>
                  input.state?.message === "Waiting for running provider work to finish."
                    ? Deferred.succeed(waitingForDrain, undefined).pipe(Effect.asVoid)
                    : Effect.void,
                ),
              ),
        },
        () => currentManifest,
      );
      const gate = yield* ProviderInstallationGate.ProviderInstallationGate;

      const runWithPostDrainVersion = (
        nextVersion: string | null,
        options?: { readonly breakDuringRecheck?: boolean },
      ) =>
        Effect.gen(function* () {
          currentManifest = baseManifest;
          markLatestBrokenOnLookup = false;
          channelVersion = "1.5.22";
          waitingForDrain = Deferred.makeUnsafe<void>();
          const workStarted = Deferred.makeUnsafe<void>();
          const releaseWork = Deferred.makeUnsafe<void>();
          const activeWork = yield* gate
            .execute(
              CODEX_INSTANCE_ID,
              Deferred.succeed(workStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseWork)),
              ),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(workStarted);

          const updateFiber = yield* updater
            .updateProvider({ provider: CODEX_DRIVER })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(waitingForDrain);
          channelVersion = nextVersion;
          markLatestBrokenOnLookup = options?.breakDuringRecheck ?? false;
          yield* Deferred.succeed(releaseWork, undefined);
          yield* Fiber.join(activeWork);
          return yield* Fiber.join(updateFiber);
        });

      const unverified = yield* runWithPostDrainVersion(null);
      assert.strictEqual(unverified.providers[0]?.updateState?.status, "failed");
      assert.match(unverified.providers[0]?.updateState?.message ?? "", /Could not verify/);
      assert.deepStrictEqual(calls, []);

      const withdrawn = yield* runWithPostDrainVersion("1.5.25");
      assert.strictEqual(withdrawn.providers[0]?.updateState?.status, "failed");
      assert.match(withdrawn.providers[0]?.updateState?.message ?? "", /incompatible/);
      assert.deepStrictEqual(calls, []);

      const manifestUpdatedDuringLookup = yield* runWithPostDrainVersion("1.5.22", {
        breakDuringRecheck: true,
      });
      assert.strictEqual(manifestUpdatedDuringLookup.providers[0]?.updateState?.status, "failed");
      assert.match(
        manifestUpdatedDuringLookup.providers[0]?.updateState?.message ?? "",
        /incompatible/,
      );
      assert.deepStrictEqual(calls, []);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ProviderInstallationGate.layer,
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.5.22"),
          layerMockSpawner((_command, args) => {
            calls.push(args.join(" "));
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  },
);

it.effect(
  "reports session wait reasons and cancels cleanly while draining without blocking queued work",
  () => {
    const calls: Array<string> = [];
    return Effect.gen(function* () {
      const waitingState = yield* Deferred.make<ServerProviderUpdateState>();
      const { registry } = yield* makeRegistry();
      const updater = yield* makeTestRunner({
        ...registry,
        setProviderMaintenanceActionState: Effect.fn("providerMaintenanceRunner.test.observeWait")(
          function* (input) {
            const providers = yield* registry.setProviderMaintenanceActionState(input);
            if (input.state?.canCancel === true) {
              yield* Deferred.succeed(waitingState, input.state);
            }
            return providers;
          },
        ),
      });
      const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
      const sessionScope = yield* Scope.make();
      const requestIdleRelease = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();

      yield* gate.execute(CODEX_INSTANCE_ID, Effect.void, {
        scope: sessionScope,
        requestIdleRelease: Deferred.succeed(requestIdleRelease, undefined),
        closed,
        getWaitReason: () => Effect.succeed("listening_server"),
      });

      const updateFiber = yield* updater
        .updateProvider({ provider: CODEX_DRIVER, instanceId: CODEX_INSTANCE_ID })
        .pipe(Effect.forkScoped);

      const observed = yield* Deferred.await(waitingState);
      yield* Deferred.await(requestIdleRelease);
      assert.strictEqual(observed.status, "running");
      assert.strictEqual(observed.canCancel, true);
      assert.strictEqual(observed.waitReason, "listening_server");
      assert.strictEqual(observed.message, "Waiting for a background server to stop.");

      // A queued execution (e.g. branch naming / new session) blocks behind the waiting update.
      const queued = yield* gate
        .execute(CODEX_INSTANCE_ID, Effect.succeed("unblocked"))
        .pipe(Effect.forkScoped({ startImmediately: true }));

      const cancelled = yield* updater.cancelProviderUpdate({
        provider: CODEX_DRIVER,
        instanceId: CODEX_INSTANCE_ID,
      });
      assert.strictEqual(cancelled.cancelled, true);
      assert.strictEqual(cancelled.providers[0]?.updateState, undefined);

      // Queued work unblocks immediately and the updateProvider caller resolves cleanly.
      assert.strictEqual(yield* Fiber.join(queued), "unblocked");
      const updatePayload = yield* Fiber.join(updateFiber);
      assert.strictEqual(updatePayload.cancelled, true);
      assert.strictEqual(updatePayload.providers[0]?.updateState, undefined);
      assert.deepStrictEqual(calls, []);

      yield* Scope.close(sessionScope, Exit.void);
      yield* Deferred.succeed(closed, undefined);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ProviderInstallationGate.layer,
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner((command, args) => {
            calls.push([command, ...args].join(" "));
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  },
);

it.effect("refuses cancellation once the installer command has started", () =>
  Effect.gen(function* () {
    const kills: Array<string> = [];
    const spawned = yield* Deferred.make<void>();
    const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
    const spawner = ChildProcessSpawner.make(() =>
      Deferred.succeed(spawned, undefined).pipe(
        Effect.as(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Deferred.await(exit),
            exitStatus: Effect.map(Deferred.await(exit), (code) => ({
              _tag: "Exited",
              code,
            })),
            isRunning: Effect.succeed(true),
            kill: () => Effect.sync(() => kills.push("kill")),
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.make(encoder.encode("updated")),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const { registry } = yield* makeRegistry(baseProvider, {
        installedVersionAfterUpdate: "1.0.0",
      });
      const updater = yield* makeTestRunner(registry);
      const updateFiber = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
      yield* Deferred.await(spawned);

      const currentState = (yield* registry.getProviders)[0]?.updateState;
      assert.strictEqual(currentState?.status, "running");
      assert.strictEqual(currentState?.canCancel, undefined);

      const attempt = yield* updater.cancelProviderUpdate({ provider: CODEX_DRIVER });
      assert.strictEqual(attempt.cancelled, false);
      assert.deepStrictEqual(kills, []);

      yield* Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0));
      const result = yield* Fiber.join(updateFiber);
      assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ProviderInstallationGate.layer,
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
  }),
);

it.effect("skips running the installer when the CLI became current during a long drain", () => {
  const calls: Array<string> = [];
  let prepared = 0;
  let refreshCount = 0;
  return Effect.gen(function* () {
    const waitingForDrain = yield* Deferred.make<void>();
    const { registry, providersRef } = yield* makeRegistry({
      ...baseProvider,
      version: "2.1.309",
      versionAdvisory: {
        status: "behind_latest",
        currentVersion: "2.1.309",
        latestVersion: "2.1.310",
        updateCommand: "npm install -g @openai/codex@latest",
        canUpdate: true,
        checkedAt: "2026-04-10T00:00:00.000Z",
        message: "Update available.",
      },
    });
    const updater = yield* makeTestRunner({
      ...registry,
      prepareUpdate: () =>
        Effect.sync(() => {
          prepared += 1;
        }),
      refreshInstance: (instanceId) => {
        refreshCount += 1;
        // First (pre-drain) probe is still behind; second (post-drain) probe sees external upgrade.
        const nextVersion = refreshCount === 1 ? "2.1.309" : "2.1.310";
        return Ref.updateAndGet(providersRef, (providers) =>
          providers.map((provider) =>
            provider.instanceId === instanceId
              ? {
                  ...provider,
                  version: nextVersion,
                  checkedAt: `2026-04-10T00:00:0${refreshCount}.000Z`,
                }
              : provider,
          ),
        );
      },
      setProviderMaintenanceActionState: (input) =>
        registry
          .setProviderMaintenanceActionState(input)
          .pipe(
            Effect.tap(() =>
              input.state?.canCancel === true
                ? Deferred.succeed(waitingForDrain, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ),
          ),
    });
    const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const workStarted = yield* Deferred.make<void>();
    const releaseWork = yield* Deferred.make<void>();
    const activeWork = yield* gate
      .execute(
        CODEX_INSTANCE_ID,
        Deferred.succeed(workStarted, undefined).pipe(Effect.andThen(Deferred.await(releaseWork))),
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(workStarted);

    const updateFiber = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
    yield* Deferred.await(waitingForDrain);
    yield* Deferred.succeed(releaseWork, undefined);
    yield* Fiber.join(activeWork);

    const result = yield* Fiber.join(updateFiber);
    assert.strictEqual(result.providers[0]?.updateState?.status, "succeeded");
    assert.strictEqual(result.providers[0]?.updateState?.message, "Already up to date.");
    assert.strictEqual(prepared, 0);
    assert.deepStrictEqual(calls, []);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ProviderInstallationGate.layer,
        layerNonWindowsPlatform,
        layerLatestVersionHttpClient("2.1.310"),
        layerMockSpawner((command, args) => {
          calls.push([command, ...args].join(" "));
          return { stdout: "updated" };
        }),
      ),
    ),
  );
});

it.effect(
  "ProviderAutoUpdate drops cleanly without holding the gate on busy or pinned sessions",
  () => {
    const installed: Array<string> = [];
    return Effect.gen(function* () {
      const settings = yield* Settings.ServerSettingsService;
      yield* settings.updateSettings({ autoUpdateProviders: true });
      const versionAdvisory = createProviderVersionAdvisory({
        driver: NATIVE_CLI_DRIVER,
        currentVersion: baseNativeCliProvider.version,
        latestVersion: "1.0.0",
        maintenanceCapabilities: lifecycleFor(NATIVE_CLI_DRIVER),
      });
      const candidate = { ...baseNativeCliProvider, versionAdvisory };
      const { registry, updateStatesRef } = yield* makeRegistry([candidate], {
        installedVersionAfterUpdate: "1.0.0",
      });
      const runner = yield* makeTestRunner(registry);
      const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
      const seen: ProviderAutoUpdate.SeenReleases = new Map();
      const sweep = ProviderAutoUpdate.sweep(Effect.succeed(false), seen).pipe(
        Effect.provideService(ProviderRegistry.ProviderRegistry, registry),
        Effect.provideService(ProviderMaintenanceRunner.ProviderMaintenanceRunner, runner),
      );

      // Register the release and advance past its 1-day hold.
      yield* sweep;
      yield* TestClock.adjust("1 day");

      // Case 1: session pinned by a listening server drops silently with zero UI state writes.
      const pinnedScope = yield* Scope.make();
      const pinnedIdle = yield* Deferred.make<void>();
      const pinnedClosed = yield* Deferred.make<void>();
      yield* gate.execute(candidate.instanceId, Effect.void, {
        scope: pinnedScope,
        requestIdleRelease: Deferred.succeed(pinnedIdle, undefined),
        closed: pinnedClosed,
        getWaitReason: () => Effect.succeed("listening_server"),
      });
      yield* sweep;
      assert.deepStrictEqual(installed, []);
      assert.deepStrictEqual(yield* Ref.get(updateStatesRef), []);
      assert.strictEqual((yield* registry.getProviders)[0]?.updateState, undefined);
      assert.strictEqual(yield* gate.execute(candidate.instanceId, Effect.succeed("ok")), "ok");
      yield* Scope.close(pinnedScope, Exit.void);
      yield* Deferred.succeed(pinnedClosed, undefined);

      // Case 2: session without a wait reason that refuses to close times out and unblocks queued work.
      const stuckScope = yield* Scope.make();
      const stuckIdle = yield* Deferred.make<void>();
      const stuckClosed = yield* Deferred.make<void>();
      yield* gate.execute(candidate.instanceId, Effect.void, {
        scope: stuckScope,
        requestIdleRelease: Deferred.succeed(stuckIdle, undefined),
        closed: stuckClosed,
      });
      const sweepFiber = yield* sweep.pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(stuckIdle);
      const queued = yield* gate
        .execute(candidate.instanceId, Effect.succeed("unblocked"))
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(sweepFiber);
      assert.strictEqual(yield* Fiber.join(queued), "unblocked");
      assert.deepStrictEqual(installed, []);
      assert.strictEqual((yield* registry.getProviders)[0]?.updateState, undefined);

      // Once the session closes, the next sweep retries and installs cleanly (attempt wasn't burned).
      yield* Scope.close(stuckScope, Exit.void);
      yield* Deferred.succeed(stuckClosed, undefined);
      yield* sweep;
      assert.deepStrictEqual(installed, ["native-agent"]);
      assert.strictEqual((yield* registry.getProviders)[0]?.updateState?.status, "succeeded");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          Settings.ServerSettingsService.layerTest(),
          ProviderInstallationGate.layer,
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner((command) => {
            installed.push(command);
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  },
);

it.effect(
  "cancelling via a sibling instance clears state on all siblings without resurrecting old failures",
  () => {
    const CODEX_WORK_INSTANCE_ID = ProviderInstanceId.make("codex_work");
    const priorFailedState: ServerProviderUpdateState = {
      status: "failed",
      startedAt: "2026-04-09T00:00:00.000Z",
      finishedAt: "2026-04-09T00:01:00.000Z",
      message: "Previous failure that should not return.",
      output: null,
    };
    return Effect.gen(function* () {
      const waiting = yield* Deferred.make<void>();
      const { registry } = yield* makeRegistry([
        { ...baseProvider, instanceId: CODEX_INSTANCE_ID, updateState: priorFailedState },
        { ...baseProvider, instanceId: CODEX_WORK_INSTANCE_ID },
      ]);
      const updater = yield* makeTestRunner({
        ...registry,
        setProviderMaintenanceActionState: (input) =>
          registry
            .setProviderMaintenanceActionState(input)
            .pipe(
              Effect.tap(() =>
                input.state?.canCancel === true
                  ? Deferred.succeed(waiting, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              ),
            ),
      });
      const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
      const workStarted = yield* Deferred.make<void>();
      const releaseWork = yield* Deferred.make<void>();
      const activeWork = yield* gate
        .execute(
          CODEX_INSTANCE_ID,
          Deferred.succeed(workStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseWork)),
          ),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(workStarted);

      const updateFiber = yield* updater
        .updateProvider({ provider: CODEX_DRIVER, instanceId: CODEX_INSTANCE_ID })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(waiting);

      const cancelled = yield* updater.cancelProviderUpdate({
        provider: CODEX_DRIVER,
        instanceId: CODEX_WORK_INSTANCE_ID,
      });
      assert.strictEqual(cancelled.cancelled, true);
      assert.deepStrictEqual(
        cancelled.providers.map((provider) => provider.updateState),
        [undefined, undefined],
      );

      const updateResult = yield* Fiber.join(updateFiber);
      assert.strictEqual(updateResult.cancelled, true);
      assert.deepStrictEqual(
        updateResult.providers.map((provider) => provider.updateState),
        [undefined, undefined],
      );
      yield* Deferred.succeed(releaseWork, undefined);
      yield* Fiber.join(activeWork);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ProviderInstallationGate.layer,
          layerNonWindowsPlatform,
          layerLatestVersionHttpClient("1.0.0"),
          layerMockSpawner(() => ({ stdout: "updated" })),
        ),
      ),
    );
  },
);

it.effect("clears canCancel before prepareUpdate and refuses late cancel while preparing", () =>
  Effect.gen(function* () {
    const prepareEntered = yield* Deferred.make<void>();
    const releasePrepare = yield* Deferred.make<void>();
    let stateDuringPrepare: ServerProviderUpdateState | undefined;
    const { registry } = yield* makeRegistry(baseProvider, {
      installedVersionAfterUpdate: "1.0.0",
    });
    const updater = yield* makeTestRunner({
      ...registry,
      prepareUpdate: Effect.fn("providerMaintenanceRunner.test.prepareUpdate")(function* () {
        stateDuringPrepare = (yield* registry.getProviders)[0]?.updateState;
        yield* Deferred.succeed(prepareEntered, undefined);
        yield* Deferred.await(releasePrepare);
      }),
    });
    const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const workStarted = yield* Deferred.make<void>();
    const releaseWork = yield* Deferred.make<void>();
    const activeWork = yield* gate
      .execute(
        CODEX_INSTANCE_ID,
        Deferred.succeed(workStarted, undefined).pipe(Effect.andThen(Deferred.await(releaseWork))),
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(workStarted);

    const updateFiber = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
    yield* Deferred.succeed(releaseWork, undefined);
    yield* Fiber.join(activeWork);
    yield* Deferred.await(prepareEntered);

    assert.strictEqual(stateDuringPrepare?.status, "running");
    assert.strictEqual(stateDuringPrepare?.canCancel, undefined);
    assert.strictEqual(stateDuringPrepare?.waitReason, undefined);
    assert.strictEqual(stateDuringPrepare?.message, "Preparing update");

    const attempt = yield* updater.cancelProviderUpdate({ provider: CODEX_DRIVER });
    assert.strictEqual(attempt.cancelled, false);
    assert.strictEqual(attempt.providers[0]?.updateState?.canCancel, undefined);

    yield* Deferred.succeed(releasePrepare, undefined);
    const finished = yield* Fiber.join(updateFiber);
    assert.strictEqual(finished.providers[0]?.updateState?.status, "succeeded");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ProviderInstallationGate.layer,
        layerNonWindowsPlatform,
        layerLatestVersionHttpClient("1.0.0"),
        layerMockSpawner(() => ({ stdout: "updated" })),
      ),
    ),
  ),
);

it.effect(
  "post-drain Already up to date refreshes siblings, invalidates latest cache, and settles concurrent cancel cleanly",
  () => {
    const CODEX_WORK_INSTANCE_ID = ProviderInstanceId.make("codex_work");
    const calls: Array<string> = [];
    let registryLatest = "2.1.310";
    const refreshedSiblingIds: Array<ProviderInstanceId> = [];
    return Effect.gen(function* () {
      const siblingRefreshEntered = yield* Deferred.make<void>();
      const releaseSiblingRefresh = yield* Deferred.make<void>();
      const waitingForDrain = yield* Deferred.make<void>();
      let primaryRefreshCount = 0;
      const behindAdvisory = {
        status: "behind_latest" as const,
        currentVersion: "2.1.309",
        latestVersion: "2.1.310",
        updateCommand: "npm install -g @openai/codex@latest",
        canUpdate: true,
        checkedAt: "2026-04-10T00:00:00.000Z",
        message: "Update available.",
      };
      const { registry, providersRef } = yield* makeRegistry([
        {
          ...baseProvider,
          instanceId: CODEX_INSTANCE_ID,
          version: "2.1.309",
          versionAdvisory: behindAdvisory,
        },
        {
          ...baseProvider,
          instanceId: CODEX_WORK_INSTANCE_ID,
          version: "2.1.309",
          versionAdvisory: behindAdvisory,
        },
      ]);
      const updater = yield* makeTestRunner({
        ...registry,
        refreshInstance: Effect.fn("providerMaintenanceRunner.test.refreshInstance")(
          function* (instanceId) {
            if (instanceId === CODEX_WORK_INSTANCE_ID) {
              refreshedSiblingIds.push(instanceId);
              yield* Deferred.succeed(siblingRefreshEntered, undefined);
              yield* Deferred.await(releaseSiblingRefresh);
              return yield* Ref.updateAndGet(providersRef, (providers) =>
                providers.map((provider) =>
                  provider.instanceId === CODEX_WORK_INSTANCE_ID
                    ? {
                        ...provider,
                        version: "2.1.310",
                        checkedAt: "2026-04-10T00:00:09.000Z",
                      }
                    : provider,
                ),
              );
            }
            primaryRefreshCount += 1;
            const nextVersion = primaryRefreshCount === 1 ? "2.1.309" : "2.1.310";
            return yield* Ref.updateAndGet(providersRef, (providers) =>
              providers.map((provider) =>
                provider.instanceId === instanceId
                  ? {
                      ...provider,
                      version: nextVersion,
                      checkedAt: `2026-04-10T00:00:0${primaryRefreshCount}.000Z`,
                    }
                  : provider,
              ),
            );
          },
        ),
        setProviderMaintenanceActionState: (input) =>
          registry
            .setProviderMaintenanceActionState(input)
            .pipe(
              Effect.tap(() =>
                input.state?.canCancel === true
                  ? Deferred.succeed(waitingForDrain, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              ),
            ),
      });
      const gate = yield* ProviderInstallationGate.ProviderInstallationGate;

      // Case 1: externally upgraded to 2.1.310 (still latest) — refreshes sibling and blocks
      // a racing cancel until the settled "Already up to date." state is published.
      const workStarted = yield* Deferred.make<void>();
      const releaseWork = yield* Deferred.make<void>();
      const activeWork = yield* gate
        .execute(
          CODEX_INSTANCE_ID,
          Deferred.succeed(workStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseWork)),
          ),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(workStarted);

      const updateFiber = yield* updater.updateProvider(CODEX_DRIVER).pipe(Effect.forkScoped);
      yield* Deferred.await(waitingForDrain);
      yield* Deferred.succeed(releaseWork, undefined);
      yield* Fiber.join(activeWork);
      yield* Deferred.await(siblingRefreshEntered);

      const racingCancel = yield* updater
        .cancelProviderUpdate({ provider: CODEX_DRIVER })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.succeed(releaseSiblingRefresh, undefined);

      const cancelResult = yield* Fiber.join(racingCancel);
      assert.strictEqual(cancelResult.cancelled, false);
      assert.strictEqual(cancelResult.providers[0]?.updateState?.status, "succeeded");
      assert.strictEqual(cancelResult.providers[0]?.updateState?.message, "Already up to date.");
      assert.strictEqual(cancelResult.providers[0]?.updateState?.canCancel, undefined);

      const updateResult = yield* Fiber.join(updateFiber);
      assert.strictEqual(updateResult.providers[0]?.updateState?.status, "succeeded");
      assert.strictEqual(updateResult.providers[1]?.version, "2.1.310");
      assert.deepStrictEqual(refreshedSiblingIds, [CODEX_WORK_INSTANCE_ID]);
      assert.deepStrictEqual(calls, []);

      // Case 2: a newer release (2.1.311) lands during drain, so cache invalidation prevents a
      // false "Already up to date." skip and runs the installer.
      const waitingForSecondDrain = yield* Deferred.make<void>();
      const { registry: secondRegistry, providersRef: secondProvidersRef } = yield* makeRegistry({
        ...baseProvider,
        version: "2.1.309",
        versionAdvisory: behindAdvisory,
      });
      let secondRefreshCount = 0;
      const secondUpdater = yield* makeTestRunner({
        ...secondRegistry,
        refreshInstance: (instanceId) => {
          secondRefreshCount += 1;
          const nextVersion = secondRefreshCount === 1 ? "2.1.309" : "2.1.310";
          return Ref.updateAndGet(secondProvidersRef, (providers) =>
            providers.map((provider) =>
              provider.instanceId === instanceId
                ? {
                    ...provider,
                    version: nextVersion,
                    checkedAt: `2026-04-10T00:01:0${secondRefreshCount}.000Z`,
                  }
                : provider,
            ),
          );
        },
        setProviderMaintenanceActionState: (input) =>
          secondRegistry
            .setProviderMaintenanceActionState(input)
            .pipe(
              Effect.tap(() =>
                input.state?.canCancel === true
                  ? Deferred.succeed(waitingForSecondDrain, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              ),
            ),
      });
      const secondWorkStarted = yield* Deferred.make<void>();
      const releaseSecondWork = yield* Deferred.make<void>();
      const secondWork = yield* gate
        .execute(
          CODEX_INSTANCE_ID,
          Deferred.succeed(secondWorkStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseSecondWork)),
          ),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(secondWorkStarted);

      const secondUpdate = yield* secondUpdater
        .updateProvider(CODEX_DRIVER)
        .pipe(Effect.forkScoped);
      yield* Deferred.await(waitingForSecondDrain);
      registryLatest = "2.1.311";
      yield* Deferred.succeed(releaseSecondWork, undefined);
      yield* Fiber.join(secondWork);
      yield* Fiber.join(secondUpdate);
      assert.strictEqual(calls.length, 1);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ProviderInstallationGate.layer,
          layerNonWindowsPlatform,
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(JSON.stringify({ version: registryLatest }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
                ),
              ),
            ),
          ),
          layerMockSpawner((command, args) => {
            calls.push([command, ...args].join(" "));
            return { stdout: "updated" };
          }),
        ),
      ),
    );
  },
);
