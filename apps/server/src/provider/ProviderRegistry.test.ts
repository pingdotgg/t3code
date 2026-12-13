import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS } from "@t3tools/contracts/provider";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ServerProvider,
  type ServerProviderSlashCommand,
  type ServerProviderUpdateState,
  type ServerProviderVersionAdvisoryStatus,
} from "@t3tools/contracts/server";
import {
  ClaudeSettings,
  CodexSettings,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as ContractServerSettings,
  ServerSettings,
  ServerSettingsError,
} from "@t3tools/contracts/settings";
import * as ApiCreditBalance from "./ApiCreditBalance.ts";
import { layerNoSpend } from "./ApiCreditBalance.testkit.ts";
import * as CodexErrors from "effect-codex-app-server/errors";
import { vi } from "vite-plus/test";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { describe, it, assert, expect } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { WindowsShellEnvironment } from "@t3tools/shared/shell";
import { deepMerge } from "@t3tools/shared/Struct";
import { createModelCapabilities } from "@t3tools/shared/model";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";

import {
  checkCodexProviderStatus,
  codexWorkspaceFunding,
  mapCodexModelCapabilities,
  type CodexAppServerProviderSnapshot,
} from "./CodexProvider.ts";
import { BUNDLED_CLAUDE_MODEL_CATALOG } from "./ClaudeModelCatalog.ts";
import { checkClaudeProviderStatus } from "./ClaudeProvider.ts";
import { ClaudeTermsReviewRequiredError } from "./Drivers/ClaudeHome.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as ModelManifest from "./ModelManifest.ts";
import { applyProviderCompatibility } from "./providerCompatibility.ts";
import * as ResetCreditCoordinator from "./resetCreditCoordinator.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as OpenCodeRuntime from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as OpenCodeServerLedger from "@t3tools/provider-opencode/server/OpenCodeServerLedger";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderInstanceRegistryHydration from "./ProviderInstanceRegistryHydration.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SharedSettings from "../sharedSettings/SharedSettings.ts";
import {
  readProviderStatusCache,
  resolveProviderStatusCachePath,
  writeProviderStatusCache,
} from "./providerStatusCache.ts";
import { COMPACT_SLASH_COMMAND } from "@t3tools/provider-core/server/snapshotProbe";
import type {
  AnyProviderDriver,
  ProviderInstance,
  ProviderWorkspaceSnapshot,
} from "@t3tools/provider-core/server/driver";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import { buildUnavailableProviderSnapshot } from "./unavailableProviderSnapshot.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import {
  applyUsageLimitsUpdate,
  resolveUsageLimitsAfterProbe,
} from "@t3tools/provider-core/server/usageLimits";
import { claudeRateLimitEventToUpdate } from "./claudeUsageLimits.ts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as ProviderHostPathWatcher from "./ProviderHostPathWatcher.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import { providerHostEnvironment } from "../policy/managedProviders.ts";
vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const decodeServerProvider = Schema.decodeSync(ServerProvider);
const encodeServerProvider = Schema.encodeSync(ServerProvider);
const decodeServerSettings = Schema.decodeSync(ServerSettings);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodedDefaultServerSettings = encodeServerSettings(DEFAULT_SERVER_SETTINGS);

const disabledDefaultSlots = (
  ...drivers: ReadonlyArray<string>
): ContractServerSettings["providerInstances"] =>
  Object.fromEntries(
    drivers.map((driver) => [
      ProviderInstanceId.make(driver),
      { driver: ProviderDriverKind.make(driver), enabled: false },
    ]),
  );

const defaultClaudeSettings: ClaudeSettings = Schema.decodeSync(ClaudeSettings)({});
const decodeCodexSettings = Schema.decodeSync(CodexSettings);
const defaultCodexSettings: CodexSettings = Schema.decodeSync(CodexSettings)({});

process.env.T3CODE_CURSOR_ENABLED = "1";

const encoder = new TextEncoder();
const TEST_EPOCH = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");
const withBundledCompatibility = (snapshot: ServerProvider) =>
  applyProviderCompatibility(
    snapshot,
    undefined,
    ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
  );

const layerUnusedMutator = Layer.mock(
  ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
)({});

const layerTestHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
  ),
).pipe(Layer.provideMerge(ModelManifest.layerTest));

const layerBackgroundPolicyAlwaysRun = Layer.mock(BackgroundPolicy.BackgroundPolicy)({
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
});

const makeWorkspaceRescanHarness = Effect.gen(function* () {
  const instanceId = ProviderInstanceId.make("claude");
  const driver = ProviderDriverKind.make("claudeCode");
  const provider = {
    instanceId,
    driver,
    status: "ready",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    checkedAt: "1970-01-01T00:00:00.000Z",
    version: "1.0.0",
    models: [],
    slashCommands: [],
    skills: [],
  } as const satisfies ServerProvider;
  const scans = yield* Queue.unbounded<{
    readonly cwd: string;
    readonly result: Deferred.Deferred<ProviderWorkspaceSnapshot>;
  }>();
  const makeInstance = Effect.gen(function* () {
    const rescans = yield* Queue.unbounded<string>();
    const reports = yield* Queue.unbounded<string>();
    const instance: ProviderInstance = {
      instanceId,
      driverKind: driver,
      continuationIdentity: { driverKind: driver, continuationKey: "claude:rescan-test" },
      displayName: undefined,
      enabled: true,
      snapshot: {
        resolveMaintenance: () =>
          Effect.succeed(
            makeManualOnlyProviderMaintenanceCapabilities({
              provider: driver,
              packageName: null,
            }),
          ),
        getSnapshot: Effect.succeed(provider),
        refresh: Effect.succeed(provider),
        streamChanges: Stream.empty,
        bindUsageLimits: Effect.succeed(() => Effect.void),
        refreshAfterRedemption: Effect.die("unused"),
      },
      // A pull-based stream pulls the next report only after the registry queued the last.
      workspaceRescans: Stream.fromQueue(rescans).pipe(
        Stream.tap((cwd) => Queue.offer(reports, cwd)),
      ),
      snapshotForCwd: (cwd) =>
        Effect.gen(function* () {
          const result = yield* Deferred.make<ProviderWorkspaceSnapshot>();
          yield* Queue.offer(scans, { cwd, result });
          return yield* Deferred.await(result);
        }),
      orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
      textGeneration: {} as ProviderInstance["textGeneration"],
    };
    return { instance, rescans, reports };
  });
  const first = yield* makeInstance;
  const instances = yield* Ref.make([first.instance]);
  const changes = yield* PubSub.unbounded<void>();
  const scope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
  const services = yield* Layer.build(
    ProviderRegistry.layer.pipe(
      Layer.provide(layerUnusedMutator),
      Layer.provideMerge(
        Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
          getInstance: (id) =>
            Ref.get(instances).pipe(Effect.map((all) => all.find((i) => i.instanceId === id))),
          listInstances: Ref.get(instances),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.fromPubSub(changes),
          subscribeChanges: PubSub.subscribe(changes),
        }),
      ),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-workspace-rescan-" })),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ).pipe(Scope.provide(scope));
  const registry = yield* ProviderRegistry.ProviderRegistry.pipe(Effect.provide(services));
  const snapshot = (name: string): ProviderWorkspaceSnapshot => ({
    ...provider,
    skills: [{ name, path: `/workspace/${name}/SKILL.md`, enabled: true }],
  });
  const nextScan = Effect.fnUntraced(function* (cwd: string) {
    const scan = yield* Queue.take(scans);
    assert.equal(scan.cwd, cwd);
    return (name: string, workspaceModels?: ProviderWorkspaceSnapshot["workspaceModels"]) =>
      Deferred.succeed(scan.result, {
        ...snapshot(name),
        ...(workspaceModels ? { workspaceModels } : {}),
      });
  });
  const refresh = (cwd: string, fresh = false) =>
    registry.refreshWorkspaceSnapshot({ instanceId, cwd, fresh });
  const seed = Effect.fnUntraced(function* (cwd: string) {
    const pending = yield* refresh(cwd).pipe(Effect.forkChild);
    const complete = yield* nextScan(cwd);
    yield* complete("initial");
    yield* Fiber.join(pending);
  });
  // A later requested cwd reaching the serial consumer proves the previous rescan settled,
  // including when that rescan correctly publishes no change. Seed "/barrier" first; it rescans
  // to the skills it was seeded with, so it never stamps workspaceRescannedAt.
  const drainRescans = Effect.gen(function* () {
    yield* Queue.offer(first.rescans, "/barrier");
    const complete = yield* nextScan("/barrier");
    yield* complete("initial");
  });
  const skillsOf = (cwd: string) =>
    Effect.map(registry.getProviders, (providers) =>
      providers[0]?.workspaceSnapshots?.find((s) => s.cwd === cwd)?.skills?.map((s) => s.name),
    );
  const rescannedAtOf = Effect.map(
    registry.getProviders,
    (providers) => providers[0]?.workspaceRescannedAt,
  );
  return {
    first,
    makeInstance,
    instances,
    changes,
    registry,
    scans,
    nextScan,
    refresh,
    seed,
    drainRescans,
    skillsOf,
    rescannedAtOf,
  };
});

function selectDescriptor(
  id: string,
  label: string,
  options: ReadonlyArray<{ id: string; label: string; isDefault?: boolean }>,
) {
  return {
    id,
    label,
    type: "select" as const,
    options: [...options],
    ...(options.find((option) => option.isDefault)?.id
      ? { currentValue: options.find((option) => option.isDefault)?.id }
      : {}),
  };
}

function booleanDescriptor(id: string, label: string) {
  return {
    id,
    label,
    type: "boolean" as const,
  };
}

type TestClaudeCapabilities = {
  readonly email: string | undefined;
  readonly subscriptionType: string | undefined;
  readonly tokenSource: string | undefined;
  readonly apiKeySource: string | undefined;
  readonly apiProvider: string | undefined;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly models?: ReadonlyArray<ModelInfo>;
};

function claudeCapabilities(overrides: Partial<TestClaudeCapabilities> = {}) {
  return () =>
    Effect.succeed({
      email: undefined,
      subscriptionType: undefined,
      tokenSource: undefined,
      apiKeySource: undefined,
      apiProvider: undefined,
      slashCommands: [],
      ...overrides,
    });
}

function mockHandle(result: { stdout: string; stderr: string; code: number }) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.code)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(result.stdout)),
    stderr: Stream.make(encoder.encode(result.stderr)),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function layerMockSpawner(
  handler: (args: ReadonlyArray<string>) =>
    | {
        stdout: string;
        stderr: string;
        code: number;
      }
    | ChildProcessSpawner.ChildProcessHandle,
) {
  // Claude's settings worker reads another account's settings files, so it runs for real.
  return Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (real) =>
      ChildProcessSpawner.make((command) => {
        const cmd = command as unknown as { args: ReadonlyArray<string> };
        if (cmd.args.some((arg) => arg.endsWith("claude-history-worker.ts"))) {
          return real.spawn(command);
        }
        const result = handler(cmd.args);
        return Effect.succeed("exitCode" in result ? result : mockHandle(result));
      }),
    ),
  ).pipe(Layer.provide(NodeServices.layer));
}

// A Codex CLI on disk whose `app-server` and `--version` behave as `script` says.
const writeFakeCodexCli = Effect.fn("writeFakeCodexCli")(function* (script: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fake-codex-" });
  const binaryPath = path.join(directory, "codex");
  yield* fs.writeFileString(binaryPath, `#!/bin/sh\n${script}\n`);
  yield* fs.chmod(binaryPath, 0o755);
  return { directory, binaryPath };
});

// The npm `@openai/codex` 0.1 CLI treats `app-server` as a prompt and exits 1.
const OBSOLETE_CODEX_APP_SERVER = `echo "Missing OpenAI API key." >&2; exit 1`;

const codexModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    selectDescriptor("reasoningEffort", "Reasoning", [
      { id: "high", label: "High", isDefault: true },
      { id: "low", label: "Low" },
    ]),
    booleanDescriptor("fastMode", "Fast Mode"),
  ],
}) satisfies NonNullable<ServerProvider["models"][number]["capabilities"]>;

function makeCodexProbeSnapshot(
  input: Partial<CodexAppServerProviderSnapshot> = {},
): CodexAppServerProviderSnapshot {
  return {
    version: "1.0.0",
    account: {
      account: {
        type: "chatgpt",
        email: "test@example.com",
        planType: "pro",
      },
      requiresOpenaiAuth: false,
    },
    models: [
      {
        slug: "gpt-live-codex",
        name: "GPT Live Codex",
        isCustom: false,
        capabilities: codexModelCapabilities,
      },
    ],
    skills: [],
    ...input,
  };
}

function makeMutableServerSettingsService(
  initial: ContractServerSettings = DEFAULT_SERVER_SETTINGS,
) {
  return Effect.gen(function* () {
    const settingsRef = yield* Ref.make(initial);
    const changes = yield* PubSub.unbounded<ContractServerSettings>();

    return {
      start: Effect.void,
      ready: Effect.void,
      getSettings: Ref.get(settingsRef),
      updateSettings: (patch) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(settingsRef);
          const next = applyServerSettingsPatch(current, patch);
          encodeServerSettings(next);
          yield* Ref.set(settingsRef, next);
          yield* PubSub.publish(changes, next);
          return next;
        }),
      updateProviderInstance: (mutation, patch = {}) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(settingsRef);
          const resolved = ServerSettingsModule.providerInstanceMutations(current, mutation);
          if (resolved === undefined) return yield* Effect.die("Invalid provider mutation");
          const next = resolved.reduce(
            ServerSettingsModule.applyProviderInstanceMutation,
            applyServerSettingsPatch(current, patch),
          );
          encodeServerSettings(next);
          yield* Ref.set(settingsRef, next);
          yield* PubSub.publish(changes, next);
          return next;
        }),
      updateProjectScripts: () => Effect.die("Unexpected action change"),
      withSettingsSnapshot: (use) => Ref.get(settingsRef).pipe(Effect.flatMap(use)),
      get streamChanges() {
        return Stream.fromPubSub(changes);
      },
      get subscribeChanges() {
        return PubSub.subscribe(changes).pipe(
          Effect.map((subscription) => Stream.fromSubscription(subscription)),
        );
      },
    } satisfies ServerSettingsModule.ServerSettingsService["Service"];
  });
}

const awaitPersistedProvider = (
  registry: ProviderRegistry.ProviderRegistry["Service"],
  checkedAt: string,
) =>
  registry.streamChanges.pipe(
    Stream.filter((providers) => providers.some((provider) => provider.checkedAt === checkedAt)),
    Stream.take(1),
    Stream.runDrain,
    Effect.forkScoped,
  );

const codexUpdateSnapshot = (advisory: ServerProviderVersionAdvisoryStatus) =>
  ({
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    status: "ready",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    checkedAt: "2026-06-10T00:00:00.000Z",
    version: "1.0.0",
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: advisory,
      currentVersion: "1.0.0",
      latestVersion: advisory === "unknown" ? null : advisory === "current" ? "1.0.0" : "2.0.0",
      updateCommand: null,
      canUpdate: true,
      checkedAt: "2026-06-10T00:00:00.000Z",
      message: null,
    },
  }) as const satisfies ServerProvider;

const makeUpdateState = (status: ServerProviderUpdateState["status"]) =>
  ({
    status,
    startedAt: "2026-06-10T00:00:00.000Z",
    finishedAt: status === "queued" || status === "running" ? null : "2026-06-10T00:01:00.000Z",
    message: `update ${status}`,
    output: null,
  }) satisfies ServerProviderUpdateState;

// One instance whose probe returns whatever `snapshot` currently holds.
const buildRegistryOverSnapshot = Effect.fn("buildRegistryOverSnapshot")(function* (
  snapshot: Ref.Ref<ServerProvider>,
  boot?: {
    readonly cached: ServerProvider;
    readonly confirmCredentialOwner: NonNullable<ProviderInstance["confirmCredentialOwner"]>;
  },
) {
  const initial = yield* Ref.get(snapshot);
  const { driver, instanceId } = initial;
  const instance = {
    instanceId,
    driverKind: driver,
    continuationIdentity: {
      driverKind: driver,
      continuationKey: `${driver}:instance:${instanceId}`,
    },
    ...(boot && { confirmCredentialOwner: boot.confirmCredentialOwner }),
    displayName: undefined,
    enabled: true,
    snapshot: {
      resolveMaintenance: () =>
        Effect.succeed(
          makeManualOnlyProviderMaintenanceCapabilities({ provider: driver, packageName: null }),
        ),
      getSnapshot: Ref.get(snapshot),
      isAwaitingFirstCheck: Ref.get(snapshot).pipe(
        Effect.map((current) => boot !== undefined && current === initial),
      ),
      refresh: Ref.get(snapshot),
      streamChanges: Stream.empty,
      bindUsageLimits: Effect.succeed(() => Effect.void),
      refreshAfterRedemption: Effect.die("unused"),
    },
    orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
    textGeneration: {} as ProviderInstance["textGeneration"],
  } satisfies ProviderInstance;
  const layerInstanceRegistry = Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (instanceId) =>
      Effect.succeed(instanceId === instance.instanceId ? instance : undefined),
    listInstances: Effect.succeed([instance]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
  });
  const scope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
  return yield* Layer.build(
    ProviderRegistry.layer.pipe(
      Layer.provide(layerUnusedMutator),
      Layer.provideMerge(layerInstanceRegistry),
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-provider-registry-update-state-",
        }).pipe(
          Layer.tap((context) =>
            Effect.gen(function* () {
              if (!boot) return;
              const config = yield* ServerConfig.ServerConfig.pipe(Effect.provide(context));
              const filePath = yield* resolveProviderStatusCachePath({
                cacheDir: config.providerStatusCacheDir,
                instanceId,
              });
              yield* writeProviderStatusCache({ filePath, provider: boot.cached });
            }),
          ),
        ),
      ),
      Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ).pipe(Scope.provide(scope));
});

/**
 * The provider registry over real provider instances and the given settings. It still needs the
 * platform services, so a test can change one of them before providing them.
 */
const layerHydratedProviderRegistry = (
  serverSettings: ServerSettingsModule.ServerSettingsService["Service"],
) =>
  ProviderRegistry.layer.pipe(
    Layer.provideMerge(
      ProviderInstanceRegistryHydration.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            PortScanner.layerTest,
            ProviderInstallationGate.layer,
            SqlitePersistence.layerMemory,
          ),
        ),
      ),
    ),
    Layer.provideMerge(AntigravityInstallation.AntigravityInstallation.layer),
    Layer.provideMerge(Layer.succeed(ServerSettingsModule.ServerSettingsService, serverSettings)),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-provider-registry-",
      }),
    ),
    Layer.provideMerge(layerTestHttpClient),
    Layer.provideMerge(
      Layer.succeed(
        ProviderEventLoggers.ProviderEventLoggers,
        ProviderEventLoggers.NoOpProviderEventLoggers,
      ),
    ),
    Layer.provideMerge(ProviderLatestVersions.layer),
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provideMerge(ModelManifest.layerTest),
    Layer.provideMerge(ResetCreditCoordinator.layerTest),
    Layer.provideMerge(OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest))),
    Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
  );

const layerTestNodeServices = Layer.mergeAll(
  ProviderLatestVersions.layer,
  NodeServices.layer,
  NodeCrypto.layer,
  Layer.mock(CodexManagedTokenBroker.CodexManagedTokenBroker)({
    endpoint: Effect.succeed("unused-private-pipe"),
  }),
  Layer.mock(CodexInstallation.CodexInstallation)({
    managedDirectory: "unused-managed-installation",
  }),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make("00000000-0000-4000-8000-000000000001")),
  }),
  // A login shell that prints nothing, so refreshes never take PATH from the developer's profile.
  Layer.effect(
    HostProcess.Environment,
    Effect.sync(() => ({ ...process.env, SHELL: "/usr/bin/true" })),
  ),
  // An empty home, so the developer's own Claude settings never reach provider probes.
  Layer.effect(
    HostProcess.HomeDirectory,
    Effect.gen(function* () {
      return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    }),
  ).pipe(Layer.provide(NodeServices.layer)),
);

// The mock app-server launches through a Bash wrapper.
it.live.skipIf(isWindowsHost)(
  "names a proxied login by its saved ChatGPT email only when Codex reads that file",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const codexHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-codex-home-" });
      const claims = {
        email: "same@example.com",
        "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" },
      };
      const idToken = `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
      yield* fileSystem.writeFileString(
        path.join(codexHome, "auth.json"),
        JSON.stringify({ tokens: { id_token: idToken } }),
      );
      const scriptPath = path.join(codexHome, "script.json");
      const binaryPath = path.join(import.meta.dirname, "testFixtures", "codexCollabMockPeer.sh");
      // A model provider that skips OpenAI auth hides the account, yet usage still names one.
      const proxied = Effect.fn(function* (accountId: string, store: string) {
        yield* fileSystem.writeFileString(
          scriptPath,
          JSON.stringify({
            codexHome,
            account: null,
            config: { cli_auth_credentials_store: store },
            rateLimits: { accountId, rateLimits: { primary: { usedPercent: 7 } } },
          }),
        );
        return yield* checkCodexProviderStatus({ ...defaultCodexSettings, binaryPath }, undefined, {
          ...process.env,
          T3_CODEX_COLLAB_SCRIPT: scriptPath,
        });
      });
      const matching = yield* proxied("acct-1", "file");
      assert.strictEqual(matching.auth.email, "same@example.com");
      assert.strictEqual(matching.auth.workspaceId, "acct-1");
      // A teammate signed in through the keyring can leave another seat's auth.json behind.
      const keyring = yield* proxied("acct-1", "keyring");
      assert.strictEqual(keyring.auth.email, undefined);
      const otherAccount = yield* proxied("acct-2", "file");
      assert.strictEqual(otherAccount.auth.email, undefined);
      assert.strictEqual(otherAccount.auth.workspaceId, "acct-2");
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(layerTestNodeServices, ServerSettingsModule.layerTest())),
    ),
);

it.layer(
  Layer.mergeAll(layerTestNodeServices, ServerSettingsModule.layerTest(), layerTestHttpClient),
)("ProviderRegistry", (it) => {
  describe("checkCodexProviderStatus", () => {
    it.effect("uses the app-server account and model list for provider status", () =>
      Effect.gen(function* () {
        const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
          Effect.succeed(
            makeCodexProbeSnapshot({
              skills: [
                {
                  name: "github:gh-fix-ci",
                  path: "/Users/test/.codex/skills/gh-fix-ci/SKILL.md",
                  enabled: true,
                  displayName: "CI Debug",
                  shortDescription: "Debug failing GitHub Actions checks",
                },
              ],
            }),
          ),
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.installed, true);
        assert.strictEqual(status.version, "1.0.0");
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.type, "chatgpt");
        assert.strictEqual(status.auth.label, "ChatGPT Pro 200 Subscription");
        assert.strictEqual(status.auth.email, "test@example.com");
        assert.deepStrictEqual(status.setup, { canAuthenticate: false, canInstall: false });
        assert.deepStrictEqual(status.models, [
          {
            slug: "gpt-live-codex",
            name: "GPT Live Codex",
            isCustom: false,
            capabilities: codexModelCapabilities,
          },
        ]);
        assert.deepStrictEqual(status.skills, [
          {
            name: "github:gh-fix-ci",
            path: "/Users/test/.codex/skills/gh-fix-ci/SKILL.md",
            enabled: true,
            displayName: "CI Debug",
            shortDescription: "Debug failing GitHub Actions checks",
          },
        ]);
        assert.deepStrictEqual(status.slashCommands.slice(1), [
          {
            name: "goal",
            description: "Set a goal Codex keeps working toward until it is done",
            input: { hint: "Objective, or pause, resume, clear" },
          },
          {
            name: "feedback",
            description: "Send this thread and Codex logs to OpenAI",
            input: { hint: "Describe the issue (optional)" },
          },
        ]);
      }),
    );

    it.effect("allows a slow successful Codex probe with a configured budget", () =>
      Effect.gen(function* () {
        const fiber = yield* checkCodexProviderStatus(
          defaultCodexSettings,
          () => Effect.sleep("22 seconds").pipe(Effect.as(makeCodexProbeSnapshot())),
          { T3CODE_CODEX_PROBE_TIMEOUT_MS: "60000" },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("22 seconds");
        const status = yield* Fiber.join(fiber);
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
      }),
    );

    it.effect("labels the plan the usage read reports over the cached login plan", () =>
      Effect.gen(function* () {
        const statusWithUsagePlan = (planType: string | null) =>
          checkCodexProviderStatus(defaultCodexSettings, () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                rateLimits: { rateLimits: { planType } },
              }),
            ),
          );

        const downgraded = yield* statusWithUsagePlan("free");
        assert.strictEqual(downgraded.auth.label, "ChatGPT Free Subscription");

        const unreported = yield* statusWithUsagePlan(null);
        assert.strictEqual(unreported.auth.label, "ChatGPT Pro 200 Subscription");

        const unknown = yield* statusWithUsagePlan("unknown");
        assert.strictEqual(unknown.auth.label, "ChatGPT Pro 200 Subscription");
      }),
    );

    it.effect(
      "requires destination funding for standard ChatGPT and excludes usage-based entitlements",
      () =>
        Effect.gen(function* () {
          for (const [planType, funding] of [
            ["pro", "unknown"],
            ["enterprise_cbp_usage_based", "metered"],
            ["self_serve_business_usage_based", "metered"],
          ] as const) {
            const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
              Effect.succeed(
                makeCodexProbeSnapshot({
                  account: {
                    account: { type: "chatgpt", email: "member@example.test", planType: "pro" },
                    requiresOpenaiAuth: true,
                  },
                  usesNativeOpenAiBackend: true,
                  rateLimits: { accountId: "workspace", rateLimits: { planType } },
                }),
              ),
            );
            assert.equal(status.auth.funding, funding);
            if (planType === "pro") assert.equal(status.auth.fundingScope, "workspace");
          }
        }),
    );

    it.effect(
      "reads the backend in the destination working directory and binds the active entitlement",
      () =>
        Effect.gen(function* () {
          const provider = {
            checkedAt: "2026-11-26T12:00:00Z",
            auth: {
              status: "authenticated" as const,
              type: "chatgpt",
              workspaceId: "acct-live",
              email: "member@example.test",
            },
          };
          const read = (cwd: string, planType = "plus", accountId = "acct-live") => {
            const client = {
              request: (method: string, params: { cwd?: string } | null) => {
                if (method === "config/read") {
                  assert.equal(params?.cwd, cwd);
                  if (cwd === "/redirected-chatgpt")
                    return Effect.succeed({
                      config: { chatgpt_base_url: "https://proxy.example.test/backend-api/" },
                    });
                  if (cwd === "/redirected")
                    return Effect.succeed({ config: { model_provider: "paid" } });
                  if (cwd === "/shadowed")
                    return Effect.succeed({
                      config: {
                        model_providers: { openai: { base_url: "https://metered.example" } },
                      },
                    });
                  return Effect.succeed({
                    config: { chatgpt_base_url: "https://chatgpt.com/backend-api/" },
                  });
                }
                if (method === "account/read")
                  return Effect.succeed({
                    requiresOpenaiAuth: true,
                    account: { type: "chatgpt", email: provider.auth.email, planType: "pro" },
                  });
                assert.equal(method, "account/rateLimits/read");
                return Effect.succeed({
                  accountId,
                  rateLimits: { planType, primary: { usedPercent: 10, windowDurationMins: 300 } },
                });
              },
            } as unknown as Parameters<typeof codexWorkspaceFunding>[0];
            return codexWorkspaceFunding(client, { cwd, provider }, {});
          };
          assert.equal(yield* read("/subscription"), "included");
          assert.equal(yield* read("/redirected"), "unknown");
          assert.equal(yield* read("/redirected-chatgpt"), "unknown");
          assert.equal(yield* read("/shadowed"), "unknown");
          assert.equal(yield* read("/subscription", "enterprise_cbp_usage_based"), "metered");
          assert.equal(yield* read("/subscription", "plus", "other-workspace"), "unknown");
          assert.equal(yield* read("/subscription", "enterprise"), "unknown");
          assert.equal(yield* read("/subscription", "edu"), "unknown");
          assert.equal(yield* read("/subscription", "self_serve_business_prolite"), "included");
          assert.equal(yield* read("/subscription", "future-plan"), "unknown");
        }),
    );

    it.effect("reads a ChatGPT-shared account's limits only through its own Codex login", () =>
      Effect.gen(function* () {
        // A sharing launch reports no account; the saved login names it once the backend agrees.
        const statusFor = (
          email: string,
          rateLimits: CodexAppServerProviderSnapshot["rateLimits"] = {
            accountId: "workspace-1",
            rateLimits: {
              planType: "plus",
              primary: { usedPercent: 78, windowDurationMins: 10080 },
            },
          },
          workspaceId: string | null = "workspace-1",
        ) =>
          checkCodexProviderStatus(
            defaultCodexSettings,
            () =>
              Effect.succeed(
                makeCodexProbeSnapshot({
                  account: { account: null, requiresOpenaiAuth: false },
                  storedLogin: { email: "test@example.com", accountId: "workspace-1" },
                  rateLimits,
                }),
              ),
            undefined,
            {
              status: "authenticated",
              subscriptionSharing: true,
              label: "ChatGPT",
              email,
              ...(workspaceId ? { workspaceId } : {}),
            },
          );

        const same = yield* statusFor("Test@Example.com");
        assert.strictEqual(same.auth.email, "Test@Example.com");
        assert.deepStrictEqual(
          same.usageLimits?.windows.map((window) => [window.kind, window.usedPercent]),
          [["weekly", 78]],
        );
        assert.strictEqual((yield* statusFor("other@example.com")).usageLimits, undefined);
        for (const workspaceId of ["workspace-2", null]) {
          const otherPayer = yield* statusFor("test@example.com", undefined, workspaceId);
          assert.strictEqual(otherPayer.auth.status, "authenticated");
          assert.strictEqual(otherPayer.usageLimits, undefined);
        }
        const unconfirmed = yield* statusFor("test@example.com", {
          accountId: "workspace-2",
          rateLimits: { primary: { usedPercent: 10 } },
        });
        assert.strictEqual(unconfirmed.usageLimits, undefined);
        const signedOut = yield* statusFor("test@example.com", { failure: "Signed out." });
        assert.deepStrictEqual(signedOut.usageLimits?.unavailable, {
          reason: "probeFailed",
          message: "Signed out.",
        });
      }),
    );

    it.effect("returns unauthenticated when app-server requires OpenAI auth", () =>
      Effect.gen(function* () {
        const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
          Effect.succeed(
            makeCodexProbeSnapshot({
              account: {
                account: null,
                requiresOpenaiAuth: true,
              },
            }),
          ),
        );

        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.auth.status, "unauthenticated");
        assert.strictEqual(
          status.message,
          "Codex CLI is not authenticated. Sign in in Settings → Providers & models → Codex, or run `codex login`.",
        );
        assert.deepStrictEqual(status.usageLimits?.unavailable, {
          reason: "probeFailed",
          message:
            "Codex CLI is not authenticated. Sign in in Settings → Providers & models → Codex, or run `codex login`.",
        });
      }),
    );

    it.effect("returns unauthenticated when Codex rejects the saved login", () =>
      Effect.gen(function* () {
        const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
          Effect.fail(
            new CodexErrors.CodexAppServerRequestError({
              code: -32603,
              errorMessage: "workspace routing discovery unauthorized (401)",
              method: "account/read",
            }),
          ),
        ).pipe(
          Effect.provide(
            layerMockSpawner(() => ({ stdout: "codex-cli 0.156.1\n", stderr: "", code: 0 })),
          ),
        );

        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.auth.status, "unauthenticated");
        assert.match(status.message ?? "", /rejected this account's login/);
      }),
    );

    it.effect("names the instance's CODEX_HOME in the sign-in hint for a custom home", () =>
      Effect.gen(function* () {
        const homePath = "/srv/codex-work-home";
        const status = yield* checkCodexProviderStatus(
          decodeCodexSettings({ binaryPath: "codex", homePath }),
          () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                account: { account: null, requiresOpenaiAuth: true },
              }),
            ),
        );

        assert.strictEqual(status.auth.status, "unauthenticated");
        assert.include(status.message ?? "", "CODEX_HOME");
        assert.include(status.message ?? "", homePath);
      }),
    );

    it.effect("returns ready with unknown auth when app-server does not require OpenAI auth", () =>
      Effect.gen(function* () {
        const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
          Effect.succeed(
            makeCodexProbeSnapshot({
              account: {
                account: null,
                requiresOpenaiAuth: false,
              },
            }),
          ),
        );

        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "unknown");
      }),
    );

    it.effect("offers cyber access only on catalog models that advertise it", () =>
      Effect.gen(function* () {
        const catalogModel = (slug: string, cyber?: Array<"standard" | "daybreakBlue">) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: mapCodexModelCapabilities({
            additionalSpeedTiers: [],
            ...(cyber ? { availableAccessPrograms: { cyber } } : {}),
            defaultReasoningEffort: "medium",
            description: slug,
            displayName: slug,
            hidden: false,
            id: slug,
            isDefault: false,
            model: slug,
            supportedReasoningEfforts: [],
          }),
        });
        const defaultPrograms = (snapshot: Partial<CodexAppServerProviderSnapshot>) =>
          checkCodexProviderStatus(decodeCodexSettings({ customModels: ["my-model"] }), () =>
            Effect.succeed(
              makeCodexProbeSnapshot({
                models: [
                  catalogModel("both", ["standard", "daybreakBlue"]),
                  catalogModel("daybreak-only", ["daybreakBlue"]),
                  catalogModel("plain"),
                ],
                ...snapshot,
              }),
            ),
          ).pipe(
            Effect.map((status) =>
              Object.fromEntries(
                status.models.map((model) => {
                  const descriptor = model.capabilities?.optionDescriptors?.find(
                    (option) => option.id === "cyberAccessProgram",
                  );
                  return [
                    model.slug,
                    descriptor?.type === "select"
                      ? (descriptor.currentValue ?? "no default")
                      : null,
                  ];
                }),
              ),
            ),
          );

        assert.deepStrictEqual(yield* defaultPrograms({ daybreakEnabled: false }), {
          both: "standard",
          "daybreak-only": "daybreakBlue",
          plain: null,
          "my-model": null,
        });
        assert.deepStrictEqual(yield* defaultPrograms({ daybreakEnabled: true }), {
          both: "daybreakBlue",
          "daybreak-only": "daybreakBlue",
          plain: null,
          "my-model": null,
        });
        // An unread config keeps the choice but cannot know Codex's default.
        assert.deepStrictEqual(yield* defaultPrograms({}), {
          both: "no default",
          "daybreak-only": "no default",
          plain: null,
          "my-model": null,
        });
        assert.deepStrictEqual(
          yield* defaultPrograms({
            account: { account: { type: "apiKey" }, requiresOpenaiAuth: false },
            cyberAccessProgramsUnavailable: true,
          }),
          { both: null, "daybreak-only": null, plain: null, "my-model": null },
        );
      }),
    );

    it.effect.skipIf(isWindowsHost)(
      "reads the version of a Codex CLI too old to run app-server (#20351)",
      () =>
        Effect.gen(function* () {
          const codexHome = yield* FileSystem.FileSystem.pipe(
            Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "t3-codex-home-" })),
          );
          const { binaryPath } = yield* writeFakeCodexCli(
            [
              `if [ "$1" = "--version" ]; then`,
              // The fallback runs with the provider's environment and CODEX_HOME.
              `  [ "$CODEX_HOME" = "${codexHome}" ] && [ "$FAKE_CODEX_ENV" = "kept" ] || exit 2`,
              `  echo 0.1.4161006; exit 0`,
              `fi`,
              OBSOLETE_CODEX_APP_SERVER,
            ].join("\n"),
          );
          const settings = decodeCodexSettings({ binaryPath, homePath: codexHome });

          const status = yield* checkCodexProviderStatus(settings, undefined, {
            ...process.env,
            FAKE_CODEX_ENV: "kept",
          });

          assert.strictEqual(status.status, "error");
          assert.strictEqual(status.installed, true);
          assert.strictEqual(status.version, "0.1.4161006");
          assert.match(status.message ?? "", /^Codex app-server provider probe failed: /);
          const classified = withBundledCompatibility({
            ...status,
            instanceId: ProviderInstanceId.make("codex"),
            driver: ProviderDriverKind.make("codex"),
          });
          assert.strictEqual(classified.compatibilityAdvisory?.status, "broken");
        }),
    );

    it.effect.skipIf(isWindowsHost)(
      "keeps a prerelease --version unclassified instead of reading it as stable",
      () =>
        Effect.gen(function* () {
          const { binaryPath } = yield* writeFakeCodexCli(
            [
              `[ "$1" = "--version" ] && { echo "codex-cli 0.159.0-alpha.1"; exit 0; }`,
              OBSOLETE_CODEX_APP_SERVER,
            ].join("\n"),
          );

          const status = yield* checkCodexProviderStatus(decodeCodexSettings({ binaryPath }));

          assert.strictEqual(status.version, "0.159.0-alpha.1");
          const classified = withBundledCompatibility({
            ...status,
            instanceId: ProviderInstanceId.make("codex"),
            driver: ProviderDriverKind.make("codex"),
          });
          assert.strictEqual(classified.compatibilityAdvisory?.status, "unknown");
        }),
    );

    it.effect.skipIf(isWindowsHost)(
      "keeps the probe failure without a version when --version also fails",
      () =>
        Effect.gen(function* () {
          const { binaryPath } = yield* writeFakeCodexCli(
            [
              `[ "$1" = "--version" ] && { echo "codex 0.1.0" >&2; exit 3; }`,
              OBSOLETE_CODEX_APP_SERVER,
            ].join("\n"),
          );

          const status = yield* checkCodexProviderStatus(decodeCodexSettings({ binaryPath }));

          assert.strictEqual(status.status, "error");
          assert.strictEqual(status.installed, true);
          assert.strictEqual(status.version, null);
          assert.match(status.message ?? "", /^Codex app-server provider probe failed: /);
        }),
    );

    it.effect("bounds a hanging Codex --version fallback and releases its process scope", () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const released = yield* Deferred.make<void>();
        const spawner = ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() => Deferred.succeed(released, undefined));
            return ChildProcessSpawner.makeHandle({
              ...mockHandle({ stdout: "", stderr: "", code: 0 }),
              exitCode: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
            });
          }),
        );
        const fiber = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
          Effect.fail(
            new CodexErrors.CodexAppServerProcessExitedError({
              code: 1,
              stderr: "Error: token sk-abcdefghijklmnop was rejected",
            }),
          ),
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.forkChild,
        );
        yield* Deferred.await(started);
        yield* TestClock.adjust("4 seconds");
        const status = yield* Fiber.join(fiber);
        assert.strictEqual(status.version, null);
        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.installed, true);
        assert.strictEqual(
          status.message,
          "Codex app-server provider probe failed: Codex App Server process exited with code 1: Error: token [redacted] was rejected",
        );
        assert.isTrue(yield* Deferred.isDone(released));
      }),
    );

    it.effect("shows Codex usage that answers after three seconds inside the probe budget", () =>
      Effect.gen(function* () {
        const usageRequested = yield* Deferred.make<void>();
        const spawner = ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            const scope = yield* Effect.scope;
            const output = yield* Queue.unbounded<Uint8Array>();
            const send = (message: unknown) =>
              Queue.offer(output, encoder.encode(`${JSON.stringify(message)}\n`));
            const results: Record<string, unknown> = {
              initialize: {
                userAgent: "codex_cli_rs/0.167.0",
                codexHome: "/nonexistent-codex-home",
                platformFamily: "unix",
                platformOs: "linux",
              },
              "account/read": {
                account: { type: "chatgpt", email: "test@example.com", planType: "pro" },
                requiresOpenaiAuth: true,
              },
              "config/read": {
                config: { chatgpt_base_url: "https://chatgpt.com/backend-api/" },
                origins: {},
              },
              "skills/list": { data: [] },
              "model/list": { data: [] },
            };
            const answer = (line: string) => {
              const { id, method } = JSON.parse(line) as { id?: number; method?: string };
              if (id === undefined || method === undefined) return Effect.void;
              if (method !== "account/rateLimits/read") {
                return send({ id, result: results[method] ?? {} });
              }
              return Deferred.succeed(usageRequested, undefined).pipe(
                Effect.andThen(Effect.sleep("4 seconds")),
                Effect.andThen(
                  send({
                    id,
                    result: {
                      rateLimits: {
                        limitId: "codex",
                        planType: "pro",
                        primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 2e9 },
                      },
                      rateLimitsByLimitId: null,
                      rateLimitResetCredits: null,
                      accountId: null,
                    },
                  }),
                ),
                Effect.forkIn(scope),
              );
            };
            const decoder = new TextDecoder();
            let buffered = "";
            return ChildProcessSpawner.makeHandle({
              ...mockHandle({ stdout: "", stderr: "", code: 0 }),
              exitCode: Effect.never,
              isRunning: Effect.succeed(true),
              stdin: Sink.forEach((chunk: Uint8Array) => {
                buffered += decoder.decode(chunk, { stream: true });
                const lines = buffered.split("\n");
                buffered = lines.pop() ?? "";
                return Effect.forEach(lines.filter(Boolean), answer, { discard: true });
              }),
              stdout: Stream.fromQueue(output),
            });
          }),
        );
        const fiber = yield* checkCodexProviderStatus(defaultCodexSettings).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.forkChild,
        );
        yield* Deferred.await(usageRequested);
        yield* TestClock.adjust("25 seconds");
        const status = yield* Fiber.join(fiber);

        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.funding, "unknown");
        assert.strictEqual(status.auth.fundingScope, "workspace");
        assert.isUndefined(status.usageLimits?.unavailable);
        assert.strictEqual(status.usageLimits?.windows[0]?.usedPercent, 42);
      }),
    );

    it.effect.skipIf(isWindowsHost)(
      "does not run --version when the Codex executable cannot start",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { directory, binaryPath } = yield* writeFakeCodexCli(
            `touch "$(dirname "$0")/ran"; echo 0.1.4161006`,
          );

          const status = yield* checkCodexProviderStatus(decodeCodexSettings({ binaryPath }), () =>
            Effect.fail(
              new CodexErrors.CodexAppServerSpawnError({
                command: `${binaryPath} app-server`,
                cause: new Error("spawn ENOENT"),
              }),
            ),
          );

          assert.strictEqual(status.installed, false);
          assert.strictEqual(status.version, null);
          assert.isFalse(yield* fs.exists(path.join(directory, "ran")));
        }),
    );
  });

  describe("ProviderRegistry.layer", () => {
    it("marks folder catalogs pending when a machine refresh changes the machine models", () => {
      const machineModel = {
        slug: "opencode/big-pickle",
        name: "Big Pickle",
        isCustom: false,
        capabilities: null,
      } satisfies ServerProvider["models"][number];
      const projectModel = { ...machineModel, slug: "uni/medium-gpt", name: "Medium GPT" };
      const addedModel = { ...machineModel, slug: "opencode/new", name: "New" };
      const provider = {
        instanceId: ProviderInstanceId.make("opencode"),
        driver: ProviderDriverKind.make("opencode"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-03-25T00:00:00.000Z",
        version: "2.0.0",
        models: [machineModel],
        slashCommands: [],
        skills: [],
      } satisfies ServerProvider;
      const withCatalog = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        ProviderRegistry.upsertProviderWorkspaceSnapshot(provider, "/project", {
          ...provider,
          workspaceModels: [machineModel, projectModel],
        }),
        "/plain",
        provider,
      );

      const unchanged = ProviderRegistry.mergeProviderSnapshot(withCatalog, provider);
      assert.deepStrictEqual(
        unchanged.workspaceSnapshots?.map((snapshot) => snapshot.cwd),
        ["/project", "/plain"],
      );
      // A machine health refresh must not read as a rescan, nor erase the last one.
      const rescanned = { ...withCatalog, workspaceRescannedAt: "2026-03-25T00:01:00.000Z" };
      assert.equal(
        ProviderRegistry.mergeProviderSnapshot(rescanned, provider).workspaceRescannedAt,
        "2026-03-25T00:01:00.000Z",
      );
      assert.equal(
        ProviderRegistry.mergeProviderSnapshot(rescanned, {
          ...provider,
          workspaceRescannedAt: "2026-03-25T00:02:00.000Z",
        }).workspaceRescannedAt,
        "2026-03-25T00:02:00.000Z",
      );
      assert.equal(unchanged.workspaceRescannedAt, undefined);
      const changed = ProviderRegistry.mergeProviderSnapshot(withCatalog, {
        ...provider,
        models: [machineModel, addedModel],
      });
      assert.deepStrictEqual(
        changed.workspaceSnapshots?.map(({ cwd, models, modelsPending }) => ({
          cwd,
          models,
          modelsPending,
        })),
        [
          { cwd: "/project", models: [machineModel, projectModel], modelsPending: true },
          // Its folder may define a model the machine catalog just dropped.
          { cwd: "/plain", models: undefined, modelsPending: true },
        ],
      );
    });

    it.effect("rejects invalid API links and preserves exhaustion through healthy refreshes", () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const planId = ProviderInstanceId.make("plan");
        const apiId = ProviderInstanceId.make("api");
        const secondPlanId = ProviderInstanceId.make("plan_2");
        const secondApiId = ProviderInstanceId.make("api_2");
        const makeSnapshot = (instanceId: ProviderInstanceId): ServerProvider => ({
          instanceId,
          driver,
          enabled: true,
          installed: true,
          version: "2.1.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-11-19T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
          billingKind: [apiId, secondApiId].includes(instanceId) ? "payPerUse" : "plan",
        });
        const instances = [planId, apiId, secondPlanId, secondApiId].map(
          (instanceId): ProviderInstance => ({
            instanceId,
            driverKind: driver,
            continuationIdentity: { driverKind: driver, continuationKey: instanceId },
            displayName: undefined,
            enabled: true,
            snapshot: {
              getSnapshot: Effect.succeed(makeSnapshot(instanceId)),
              refresh: Effect.succeed(makeSnapshot(instanceId)),
              streamChanges: Stream.empty,
              bindUsageLimits: Effect.succeed(() => Effect.void),
              refreshAfterRedemption: Effect.die("unused"),
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyProviderMaintenanceCapabilities({
                    provider: driver,
                    packageName: null,
                  }),
                ),
            },
            orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          }),
        );
        const config = {
          ...defaultClaudeSettings,
          billingKind: "payPerUse" as const,
          apiKey: "test-only-key",
          linkedPlanInstanceId: "missing",
          apiCreditGrantUsd: 100,
          apiCreditCycleEnd: "2026-12-01T00:00:00.000Z",
        };
        const settings = yield* ServerSettingsModule.ServerSettingsService.pipe(
          Effect.provide(
            ServerSettingsModule.layerTest({
              providerInstances: {
                [planId]: { driver, enabled: true },
                [apiId]: { driver, enabled: true, config },
              },
            }),
          ),
        );
        const balance = yield* ApiCreditBalance.make.pipe(Effect.provide(layerNoSpend()));
        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          assert.equal(
            (yield* registry.getProviders).find((p) => p.instanceId === apiId)?.availability,
            "unavailable",
          );
          yield* settings.updateSettings({
            providerInstances: {
              [apiId]: {
                driver,
                enabled: true,
                config: { ...config, linkedPlanInstanceId: planId },
              },
            },
          });
          assert.equal(
            (yield* registry.getProviders).find((p) => p.instanceId === apiId)?.payPerUse
              ?.balanceState,
            "available",
          );
          assert.equal(
            (yield* registry.refreshUsageIfStale({
              instanceIds: [],
              staleObservations: () => [],
              waitMs: 0,
            })).find((p) => p.instanceId === apiId)?.payPerUse?.balanceState,
            "available",
          );
          const sameKey = (reference: string) =>
            settings
              .updateSettings({
                providerInstances: Object.fromEntries(
                  [
                    [apiId, planId, "op://vault/one/key"] as const,
                    [secondApiId, secondPlanId, reference] as const,
                  ].map(([id, linkedPlanInstanceId, ref]) => [
                    id,
                    {
                      driver,
                      enabled: true,
                      config: {
                        ...config,
                        linkedPlanInstanceId,
                        apiKey: { provider: "onepassword", reference: ref },
                      },
                    },
                  ]),
                ),
              })
              .pipe(
                Effect.andThen(registry.getProviders),
                Effect.map((providers) =>
                  [apiId, secondApiId].map(
                    (id) => providers.find((p) => p.instanceId === id)?.availability ?? "available",
                  ),
                ),
              );
          assert.deepEqual(yield* sameKey("op://vault/one/key"), ["unavailable", "unavailable"]);
          assert.deepEqual(yield* sameKey("op://vault/two/key"), ["available", "available"]);
          yield* balance.recordFailure(apiId, "claudeAgent", "Credit balance is too low");
          yield* registry.refreshInstance(apiId);
          assert.equal(
            (yield* registry.getProviders).find((p) => p.instanceId === apiId)?.payPerUse
              ?.balanceState,
            "exhausted",
          );
          yield* settings.updateSettings({
            providerInstances: {
              [apiId]: {
                driver,
                enabled: true,
                config: { ...config, linkedPlanInstanceId: apiId },
              },
            },
          });
          assert.equal(
            (yield* registry.getProviders).find((p) => p.instanceId === apiId)?.payPerUse,
            undefined,
          );
          // Consolidated Claude subscription account: attaches API credits enabled by default,
          // and keeps the subscription available even when API credit settings are incomplete.
          yield* settings.updateSettings({
            providerInstances: {
              [planId]: {
                driver,
                enabled: true,
                config: {
                  ...defaultClaudeSettings,
                  apiKey: "plan-only-key",
                  apiCreditGrantUsd: 200,
                  apiCreditCycleEnd: "2026-12-11T00:00:00Z",
                },
              },
              [secondPlanId]: {
                driver,
                enabled: true,
                config: {
                  ...defaultClaudeSettings,
                  apiKey: "partial-key",
                  apiCreditGrantUsd: 0,
                  apiCreditCycleEnd: "",
                },
              },
            },
          });
          const consolidated = yield* registry.getProviders;
          const validPlan = consolidated.find((p) => p.instanceId === planId);
          assert.equal(validPlan?.status, "ready");
          // Migrates the previously exhausted balance row from `apiId` onto `planId`.
          assert.equal(validPlan?.payPerUse?.balanceState, "exhausted");
          assert.equal(validPlan?.payPerUse?.enabled, true);
          assert.equal(validPlan?.payPerUse?.linkedPlanInstanceId, planId);
          const partialPlan = consolidated.find((p) => p.instanceId === secondPlanId);
          assert.equal(partialPlan?.status, "ready");
          assert.equal(partialPlan?.auth.status, "authenticated");
          assert.isString(partialPlan?.payPerUse?.configurationError);
        }).pipe(
          Effect.provide(
            ProviderRegistry.layer.pipe(
              Layer.provide(layerUnusedMutator),
              Layer.provide(Layer.succeed(ApiCreditBalance.ApiCreditBalance, balance)),
              Layer.provide(Layer.succeed(ServerSettingsModule.ServerSettingsService, settings)),
              Layer.provide(
                Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
                  getInstance: (id) =>
                    Effect.succeed(instances.find((instance) => instance.instanceId === id)),
                  listInstances: Effect.succeed(instances),
                  listUnavailable: Effect.succeed([]),
                  streamChanges: Stream.empty,
                  subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
                }),
              ),
              Layer.provide(ModelManifest.layerTest),
              Layer.provide(
                ServerConfig.layerTest(process.cwd(), { prefix: "api-registry-validation-" }),
              ),
            ),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect(
      "surfaces locked optional apiKey on live Claude plan without attaching payPerUse to unavailable snapshots",
      () =>
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("claudeAgent");
          const livePlanId = ProviderInstanceId.make("claudeAgent");
          const unavailableId = ProviderInstanceId.make("claudeAgent_unavailable");
          const liveSnapshot = {
            instanceId: livePlanId,
            driver,
            enabled: true,
            installed: true,
            version: "2.1.340",
            status: "ready" as const,
            auth: { status: "authenticated" as const, label: "Claude Ultra Subscription" },
            checkedAt: "2026-12-09T11:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
          };
          const unavailableSnapshot = yield* buildUnavailableProviderSnapshot({
            driverKind: driver,
            instanceId: unavailableId,
            displayName: "Blocked",
            reason: "Blocked by policy.",
            checkedAt: "2026-12-09T11:00:00.000Z",
          });
          assert.equal(unavailableSnapshot.status, "error");
          assert.equal(unavailableSnapshot.availability, "unavailable");
          assert.equal(unavailableSnapshot.enabled, false);

          const liveInstance = {
            instanceId: livePlanId,
            driverKind: driver,
            enabled: true,
            optionalSecretIssues: {
              apiKey: {
                status: "unreadable" as const,
                providerLabel: "1Password",
                readFailureHint: "Check the server's service account token.",
              },
            },
            snapshot: {
              getSnapshot: Effect.succeed(liveSnapshot),
              refresh: Effect.succeed(liveSnapshot),
              streamChanges: Stream.empty,
            },
          } as unknown as ProviderInstance;
          const settings = yield* ServerSettingsModule.ServerSettingsService.pipe(
            Effect.provide(
              ServerSettingsModule.layerTest({
                providerInstances: {
                  [livePlanId]: {
                    driver,
                    enabled: true,
                    config: {
                      ...defaultClaudeSettings,
                      apiKey: { provider: "1password", reference: "op://Vault/Claude/key" },
                      apiCreditGrantUsd: 200,
                      apiCreditCycleEnd: "2026-12-26T00:00:00Z",
                    },
                  },
                  [unavailableId]: {
                    driver,
                    enabled: true,
                    config: {
                      ...defaultClaudeSettings,
                      apiKey: { provider: "1password", reference: "op://Vault/Blocked/key" },
                      apiCreditGrantUsd: 200,
                      apiCreditCycleEnd: "2026-12-26T00:00:00Z",
                    },
                  },
                },
              }),
            ),
          );
          yield* TestClock.setTime(Date.parse("2026-12-09T11:00:00.000Z"));
          const balance = yield* ApiCreditBalance.make.pipe(Effect.provide(layerNoSpend()));
          yield* balance.configure(livePlanId, {
            linkedPlanInstanceId: livePlanId,
            grantUsd: 200,
            cycleEnd: "2026-12-26T00:00:00Z",
          });
          yield* balance.recordCheckSpend(livePlanId, 12.5);
          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            const providers = yield* registry.getProviders;
            const livePlan = providers.find((p) => p.instanceId === livePlanId);
            assert.equal(livePlan?.status, "ready");
            assert.equal(livePlan?.auth.status, "authenticated");
            assert.equal(
              livePlan?.payPerUse?.configurationError,
              "Could not read the API credits key from 1Password. Check the server's service account token. Then refresh.",
            );
            assert.equal(livePlan?.payPerUse?.balanceState, "exhausted");
            assert.equal(livePlan?.payPerUse?.grantUsd, 200);
            assert.equal(livePlan?.payPerUse?.cycleEnd, "2026-12-26T00:00:00.000Z");
            assert.equal(livePlan?.payPerUse?.spendUsd, 12.5);

            // A rolled-forward past anchor matches the active persisted cycle instead of emitting a past date.
            yield* settings.updateSettings({
              providerInstances: {
                [livePlanId]: {
                  driver,
                  enabled: true,
                  config: {
                    ...defaultClaudeSettings,
                    apiKey: { provider: "1password", reference: "op://Vault/Claude/key" },
                    apiCreditGrantUsd: 200,
                    apiCreditCycleEnd: "2026-11-26T00:00:00.000Z",
                  },
                },
              },
            });
            const rolled = (yield* registry.getProviders).find((p) => p.instanceId === livePlanId);
            assert.equal(rolled?.payPerUse?.cycleEnd, "2026-12-26T00:00:00.000Z");
            assert.equal(rolled?.payPerUse?.spendUsd, 12.5);

            // Changing the configured grant rejects stale persisted spend while still normalizing the cycle.
            yield* settings.updateSettings({
              providerInstances: {
                [livePlanId]: {
                  driver,
                  enabled: true,
                  config: {
                    ...defaultClaudeSettings,
                    apiKey: { provider: "1password", reference: "op://Vault/Claude/key" },
                    apiCreditGrantUsd: 300,
                    apiCreditCycleEnd: "2026-12-26T00:00:00Z",
                  },
                },
              },
            });
            const changedGrant = (yield* registry.getProviders).find(
              (p) => p.instanceId === livePlanId,
            );
            assert.equal(changedGrant?.payPerUse?.grantUsd, 300);
            assert.equal(changedGrant?.payPerUse?.cycleEnd, "2026-12-26T00:00:00.000Z");
            assert.equal(changedGrant?.payPerUse?.spendUsd, null);

            // Unavailable snapshots never receive a fabricated healthy payPerUse.
            const blocked = providers.find((p) => p.instanceId === unavailableId);
            assert.equal(blocked?.availability, "unavailable");
            assert.equal(blocked?.payPerUse, undefined);

            // Turning included API credits off clears locked-secret and incomplete-config errors.
            yield* settings.updateSettings({
              providerInstances: {
                [livePlanId]: {
                  driver,
                  enabled: true,
                  config: {
                    ...defaultClaudeSettings,
                    apiCreditsEnabled: false,
                    apiKey: "",
                    apiCreditGrantUsd: 200,
                    apiCreditCycleEnd: "2026-12-26T00:00:00Z",
                  },
                },
              },
            });
            const paused = (yield* registry.getProviders).find((p) => p.instanceId === livePlanId);
            assert.equal(paused?.payPerUse?.enabled, false);
            assert.equal(paused?.payPerUse?.configurationError, undefined);
            assert.equal(paused?.payPerUse?.reason, undefined);
          }).pipe(
            Effect.provide(
              ProviderRegistry.layer.pipe(
                Layer.provide(layerUnusedMutator),
                Layer.provide(Layer.succeed(ApiCreditBalance.ApiCreditBalance, balance)),
                Layer.provide(Layer.succeed(ServerSettingsModule.ServerSettingsService, settings)),
                Layer.provide(
                  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
                    getInstance: (id) =>
                      Effect.succeed(id === livePlanId ? liveInstance : undefined),
                    listInstances: Effect.succeed([liveInstance]),
                    listUnavailable: Effect.succeed([unavailableSnapshot]),
                    streamChanges: Stream.empty,
                    subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
                  }),
                ),
                Layer.provide(ModelManifest.layerTest),
                Layer.provide(
                  ServerConfig.layerTest(process.cwd(), { prefix: "api-registry-locked-secret-" }),
                ),
              ),
            ),
          );
        }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
    );

    it.effect(
      "publishes streamChanges when a live Claude instance transitions optionalSecretIssues in place",
      () =>
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("claudeAgent");
          const livePlanId = ProviderInstanceId.make("claudeAgent");
          const liveSnapshot = {
            instanceId: livePlanId,
            driver,
            enabled: true,
            installed: true,
            version: "2.1.340",
            status: "ready" as const,
            auth: { status: "authenticated" as const, label: "Claude Ultra Subscription" },
            checkedAt: "2026-12-09T11:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
          };
          let currentIssues: ProviderInstance["optionalSecretIssues"] = {
            apiKey: { status: "reading", providerLabel: "1Password" },
          };
          const liveInstance = {
            instanceId: livePlanId,
            driverKind: driver,
            enabled: true,
            get optionalSecretIssues() {
              return currentIssues;
            },
            snapshot: {
              getSnapshot: Effect.succeed(liveSnapshot),
              refresh: Effect.succeed(liveSnapshot),
              streamChanges: Stream.empty,
            },
          } as unknown as ProviderInstance;
          const instanceChanges = yield* PubSub.unbounded<void>();
          const settings = yield* ServerSettingsModule.ServerSettingsService.pipe(
            Effect.provide(
              ServerSettingsModule.layerTest({
                providerInstances: {
                  [livePlanId]: {
                    driver,
                    enabled: true,
                    config: {
                      ...defaultClaudeSettings,
                      apiKey: { provider: "1password", reference: "op://Vault/Claude/key" },
                      apiCreditGrantUsd: 200,
                      apiCreditCycleEnd: "2026-12-26T00:00:00Z",
                    },
                  },
                },
              }),
            ),
          );
          const balance = yield* ApiCreditBalance.make.pipe(Effect.provide(layerNoSpend()));
          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            const before = (yield* registry.getProviders).find((p) => p.instanceId === livePlanId);
            assert.equal(
              before?.payPerUse?.configurationError,
              "Reading API credits key from 1Password…",
            );
            const nextPublished = yield* registry.streamChanges.pipe(
              Stream.runHead,
              Effect.forkChild,
            );
            yield* Effect.yieldNow;
            currentIssues = {
              apiKey: { status: "unreadable", providerLabel: "1Password" },
            };
            yield* PubSub.publish(instanceChanges, undefined);
            const emitted = yield* Fiber.join(nextPublished);
            if (!Option.isSome(emitted)) {
              assert.fail("Expected ProviderRegistry.streamChanges to publish updated providers");
            }
            const updated = emitted.value.find((p) => p.instanceId === livePlanId);
            assert.equal(
              updated?.payPerUse?.configurationError,
              "Could not read the API credits key from 1Password. Check the reference and vault access. Then refresh.",
            );
          }).pipe(
            Effect.provide(
              ProviderRegistry.layer.pipe(
                Layer.provide(layerUnusedMutator),
                Layer.provide(Layer.succeed(ApiCreditBalance.ApiCreditBalance, balance)),
                Layer.provide(Layer.succeed(ServerSettingsModule.ServerSettingsService, settings)),
                Layer.provide(
                  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
                    getInstance: (id) =>
                      Effect.succeed(id === livePlanId ? liveInstance : undefined),
                    listInstances: Effect.succeed([liveInstance]),
                    listUnavailable: Effect.succeed([]),
                    streamChanges: Stream.fromPubSub(instanceChanges),
                    subscribeChanges: PubSub.subscribe(instanceChanges),
                  }),
                ),
                Layer.provide(ModelManifest.layerTest),
                Layer.provide(
                  ServerConfig.layerTest(process.cwd(), {
                    prefix: "api-registry-stream-issues-",
                  }),
                ),
              ),
            ),
          );
        }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
    );

    it("stores workspace skills, commands and options without changing machine metadata", () => {
      const provider = {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-03-25T00:00:00.000Z",
        version: "1.0.0",
        models: [],
        slashCommands: [{ name: "global" }],
        skills: [{ name: "global", path: "/global/SKILL.md", enabled: true }],
      } satisfies ServerProvider;
      const projectModels = [
        { slug: "project-model", name: "Project Model", isCustom: false, capabilities: null },
      ] satisfies ServerProvider["models"];
      const scopedSnapshot = {
        ...provider,
        checkedAt: "2026-03-25T00:01:00.000Z",
        slashCommands: [{ name: "project" }],
        skills: [{ name: "project", path: "/project/SKILL.md", enabled: true }],
        workspaceModels: projectModels,
        optionDescriptors: [
          {
            id: "agent",
            label: "Agent",
            type: "select",
            options: [{ id: "readonly", label: "Readonly" }],
          },
        ],
      } satisfies ProviderWorkspaceSnapshot;

      const result = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        provider,
        "/project",
        scopedSnapshot,
      );

      assert.deepStrictEqual(result.slashCommands, provider.slashCommands);
      assert.deepStrictEqual(result.skills, provider.skills);
      assert.strictEqual(result.models, provider.models);
      const decoded = decodeServerProvider(encodeServerProvider(result));
      assert.deepStrictEqual(decoded.workspaceSnapshots, [
        {
          cwd: "/project",
          checkedAt: scopedSnapshot.checkedAt,
          slashCommands: scopedSnapshot.slashCommands,
          skills: scopedSnapshot.skills,
          optionDescriptors: scopedSnapshot.optionDescriptors,
          models: projectModels,
        },
      ]);

      const pendingSnapshot = {
        ...scopedSnapshot,
        slashCommands: [COMPACT_SLASH_COMMAND],
        slashCommandsPending: true,
        workspaceModelsPending: true,
      } satisfies ProviderWorkspaceSnapshot;
      const partial = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        result,
        "/project",
        pendingSnapshot,
      );
      assert.deepStrictEqual(partial.workspaceSnapshots?.[0]?.slashCommands, [{ name: "project" }]);
      assert.strictEqual(partial.workspaceSnapshots?.[0]?.slashCommandsPending, true);
      assert.deepStrictEqual(partial.workspaceSnapshots?.[0]?.models, projectModels);
      assert.strictEqual(partial.workspaceSnapshots?.[0]?.modelsPending, true);
      const otherProject = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        partial,
        "/other-project",
        pendingSnapshot,
      );
      assert.deepStrictEqual(otherProject.workspaceSnapshots?.[1]?.slashCommands, [
        COMPACT_SLASH_COMMAND,
      ]);
      const recovered = ProviderRegistry.upsertProviderWorkspaceSnapshot(partial, "/project", {
        ...scopedSnapshot,
        slashCommands: [COMPACT_SLASH_COMMAND, { name: "replacement" }],
      });
      assert.deepStrictEqual(recovered.workspaceSnapshots?.[0]?.slashCommands, [
        COMPACT_SLASH_COMMAND,
        { name: "replacement" },
      ]);
      assert.strictEqual(recovered.workspaceSnapshots?.[0]?.slashCommandsPending, undefined);
      assert.deepStrictEqual(recovered.workspaceSnapshots?.[0]?.models, projectModels);
      assert.strictEqual(recovered.workspaceSnapshots?.[0]?.modelsPending, undefined);
      const withoutModels = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        recovered,
        "/project",
        { ...scopedSnapshot, workspaceModels: undefined },
      );
      assert.strictEqual(withoutModels.workspaceSnapshots?.[0]?.models, undefined);

      const { optionDescriptors, ...failedSnapshot } = scopedSnapshot;
      const firstFailure = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        provider,
        "/project",
        failedSnapshot,
      );
      assert.strictEqual(
        Object.hasOwn(firstFailure.workspaceSnapshots![0]!, "optionDescriptors"),
        false,
      );
      const failedOtherProject = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        recovered,
        "/other-project",
        failedSnapshot,
      );
      assert.strictEqual(
        Object.hasOwn(failedOtherProject.workspaceSnapshots![1]!, "optionDescriptors"),
        false,
      );

      for (const clearedDescriptors of [[], [{ ...optionDescriptors[0]!, options: [] }]]) {
        const cleared = ProviderRegistry.upsertProviderWorkspaceSnapshot(recovered, "/project", {
          ...scopedSnapshot,
          optionDescriptors: clearedDescriptors,
        });
        assert.deepStrictEqual(
          cleared.workspaceSnapshots?.[0]?.optionDescriptors,
          clearedDescriptors,
        );
      }

      const failedRefresh = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        failedOtherProject,
        "/project",
        failedSnapshot,
      );
      assert.deepStrictEqual(
        failedRefresh.workspaceSnapshots?.[1]?.optionDescriptors,
        optionDescriptors,
      );
    });

    it("preserves previously discovered provider models when a refresh returns none", () => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make("cursor"),
        driver: ProviderDriverKind.make("cursor"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-04-14T00:00:00.000Z",
        version: "2026.04.09-f2b0fcd",
        models: [
          {
            slug: "claude-opus-4-6",
            name: "Opus 4.6",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                selectDescriptor("reasoning", "Reasoning", [
                  { id: "high", label: "High", isDefault: true },
                ]),
                booleanDescriptor("fastMode", "Fast Mode"),
                booleanDescriptor("thinking", "Thinking"),
              ],
            }),
          },
        ],
        slashCommands: [{ name: "review", description: "Review changes" }],
        skills: [
          {
            name: "typescript",
            description: "TypeScript help",
            path: "/skills/typescript/SKILL.md",
            enabled: true,
          },
        ],
      } as const satisfies ServerProvider;
      const refreshedProvider = {
        ...previousProvider,
        status: "warning",
        checkedAt: "2026-04-14T00:01:00.000Z",
        models: [],
        slashCommands: [],
        skills: [],
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models,
        [...previousProvider.models],
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).slashCommands,
        [],
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).skills,
        [],
      );
    });

    it("does not bring back models the installed CLI is too old to run", () => {
      const pendingProvider = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver: ProviderDriverKind.make("claudeAgent"),
        status: "warning",
        enabled: true,
        installed: false,
        auth: { status: "unknown" },
        checkedAt: "2026-04-14T00:00:00.000Z",
        version: null,
        models: [
          { slug: "claude-old", name: "Old", isCustom: false, capabilities: null },
          { slug: "claude-next", name: "Next", isCustom: false, capabilities: null },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const probedProvider = {
        ...pendingProvider,
        status: "ready",
        installed: true,
        auth: { status: "authenticated" },
        version: "1.0.0",
        models: [pendingProvider.models[0]],
        updateRequiredModels: [{ slug: "claude-next", name: "Next", minVersion: "1.1.0" }],
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(pendingProvider, probedProvider).models,
        [...probedProvider.models],
      );
    });

    it("does not bring back models on a sub-provider that is now unavailable", () => {
      const subProviderModel = (slug: string, subProvider: string) => ({
        slug,
        name: slug,
        subProvider,
        isCustom: false,
        capabilities: null,
      });
      const previousProvider = {
        instanceId: ProviderInstanceId.make("fx"),
        driver: ProviderDriverKind.make("fx"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-04-14T00:00:00.000Z",
        version: "0.0.17",
        models: [subProviderModel("gateway:a", "Gateway"), subProviderModel("codex:b", "Codex")],
        subProviders: [{ name: "Gateway" }, { name: "Codex" }],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const refreshedProvider = {
        ...previousProvider,
        status: "warning",
        models: [],
        subProviders: [{ name: "Gateway" }, { name: "Codex", unavailableReason: "Signed out." }],
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models,
        [previousProvider.models[0]],
      );
    });

    it("retains ACP Registry models while discovery has not completed", () => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make("acpRegistry_codex"),
        driver: ProviderDriverKind.make("acpRegistry"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-08-13T00:00:00.000Z",
        version: "1.2.0",
        models: [{ slug: "gpt-5.6-sol", name: "GPT-5.6-Sol", isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const checkingProvider = {
        ...previousProvider,
        checkedAt: "2026-08-13T00:01:00.000Z",
        auth: { status: "unknown" },
        message: "Checking ACP authentication, models, and commands in the background...",
        models: [{ slug: "default", name: "Default", isCustom: false, capabilities: null }],
      } satisfies ServerProvider;
      const confirmedCheckingProvider = {
        ...checkingProvider,
        auth: { status: "authenticated" },
      } satisfies ServerProvider;
      const failedProbeProvider = {
        ...checkingProvider,
        status: "warning",
        message: "ACP discovery failed.",
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, checkingProvider).models,
        [
          { slug: "default", name: "Default", isCustom: false, capabilities: null },
          { slug: "gpt-5.6-sol", name: "GPT-5.6-Sol", isCustom: false, capabilities: null },
        ],
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, confirmedCheckingProvider).models,
        [
          { slug: "default", name: "Default", isCustom: false, capabilities: null },
          { slug: "gpt-5.6-sol", name: "GPT-5.6-Sol", isCustom: false, capabilities: null },
        ],
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, failedProbeProvider).models,
        [
          { slug: "default", name: "Default", isCustom: false, capabilities: null },
          { slug: "gpt-5.6-sol", name: "GPT-5.6-Sol", isCustom: false, capabilities: null },
        ],
      );
    });

    it.each([
      ["grok", "warning"],
      ["cursor", "error"],
      ["muse", "error"],
      ["fx", "warning"],
    ] as const)("drops %s models a completed listing no longer returns", (driver, failedStatus) => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make(driver),
        driver: ProviderDriverKind.make(driver),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-10-30T00:00:00.000Z",
        version: "1.0.0",
        models: [
          { slug: "current-model", name: "Current", isCustom: false, capabilities: null },
          { slug: "retired-model", name: "Retired", isCustom: false, capabilities: null },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const refreshedProvider = {
        ...previousProvider,
        checkedAt: "2026-10-30T00:01:00.000Z",
        models: [previousProvider.models[0]],
      } satisfies ServerProvider;
      const failedProvider = {
        ...refreshedProvider,
        status: failedStatus,
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models,
        [previousProvider.models[0]],
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, failedProvider).models,
        [...previousProvider.models],
      );
    });

    it("marks a ready catalog retained for one failed check", () => {
      const readyProvider = {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-10-30T00:00:00.000Z",
        version: "1.0.0",
        models: [{ slug: "gpt-5.5", name: "GPT-5.5", isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const failedProvider = {
        ...readyProvider,
        status: "error",
        auth: { status: "unknown" },
        checkedAt: "2026-10-30T00:01:00.000Z",
        models: [],
      } as const satisfies ServerProvider;
      const merge = ProviderRegistry.mergeProviderSnapshot;

      const failedOnce = merge(readyProvider, failedProvider);
      assert.deepStrictEqual(failedOnce.models, [...readyProvider.models]);
      assert.strictEqual(failedOnce.modelsRetained, true);
      assert.strictEqual(merge(failedOnce, failedProvider).modelsRetained, true);
      assert.strictEqual(
        merge(failedOnce, { ...failedProvider, checkedAt: "2026-10-30T00:02:00.000Z" })
          .modelsRetained,
        undefined,
      );
      assert.strictEqual(merge(failedOnce, readyProvider).modelsRetained, undefined);
      const customOnly = {
        ...readyProvider,
        models: [{ slug: "bailian", name: "bailian", isCustom: true, capabilities: null }],
      } satisfies ServerProvider;
      assert.strictEqual(
        merge(customOnly, { ...failedProvider, models: customOnly.models }).modelsRetained,
        true,
      );
      assert.strictEqual(
        merge(readyProvider, { ...failedProvider, installed: false }).modelsRetained,
        undefined,
      );
      assert.strictEqual(
        merge(readyProvider, { ...failedProvider, auth: { status: "unauthenticated" } })
          .modelsRetained,
        undefined,
      );
    });

    it.each(["kiro", "claudeAgent"] as const)(
      "keeps %s models a ready probe can omit",
      (driver) => {
        const previousProvider = {
          instanceId: ProviderInstanceId.make(driver),
          driver: ProviderDriverKind.make(driver),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-10-30T00:00:00.000Z",
          version: "1.0.0",
          models: [
            { slug: "built-in-model", name: "Built-in", isCustom: false, capabilities: null },
            { slug: "listed-model", name: "Listed", isCustom: false, capabilities: null },
          ],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const partialProvider = {
          ...previousProvider,
          checkedAt: "2026-10-30T00:01:00.000Z",
          models: [previousProvider.models[0]],
        } satisfies ServerProvider;

        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(previousProvider, partialProvider).models,
          [...previousProvider.models],
        );
      },
    );

    it("retains stale OpenCode models when a refresh fails or lists none", () => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make("opencode"),
        driver: ProviderDriverKind.make("opencode"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-07-17T00:00:00.000Z",
        version: "1.0.0",
        models: [
          {
            slug: "github/gpt-5",
            name: "GPT-5",
            subProvider: "GitHub",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [{ name: "review", description: "Review changes" }],
        skills: [
          {
            name: "typescript",
            description: "TypeScript help",
            path: "/skills/typescript/SKILL.md",
            enabled: true,
          },
        ],
      } as const satisfies ServerProvider;
      const refreshedProvider = {
        ...previousProvider,
        status: "error",
        auth: { status: "unknown" },
        checkedAt: "2026-07-17T00:01:00.000Z",
        models: [],
        message: "Failed to refresh OpenCode models.",
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models,
        [...previousProvider.models],
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).slashCommands,
        previousProvider.slashCommands,
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).skills,
        previousProvider.skills,
      );

      const emptyCatalogProvider = {
        ...refreshedProvider,
        status: "warning",
        message: "OpenCode 2 is running, but it did not list any models yet.",
        slashCommands: [],
        skills: [],
      } satisfies ServerProvider;
      const mergedEmptyCatalog = ProviderRegistry.mergeProviderSnapshot(
        previousProvider,
        emptyCatalogProvider,
      );
      assert.deepStrictEqual(mergedEmptyCatalog.models, [...previousProvider.models]);
      assert.deepStrictEqual(mergedEmptyCatalog.slashCommands, previousProvider.slashCommands);
      assert.deepStrictEqual(mergedEmptyCatalog.skills, previousProvider.skills);
    });

    describe("Pi model inventories", () => {
      const defaultModel = {
        slug: "default",
        name: "Pi default",
        isCustom: false,
        capabilities: null,
      } as const;
      const currentModel = {
        slug: "openai/gpt-6.1-sol",
        name: "GPT-6.1-Sol",
        isCustom: false,
        capabilities: null,
      } as const;
      const removedModel = {
        slug: "openrouter/google/gemini-2.5-pro",
        name: "Google: Gemini 2.5 Pro",
        isCustom: false,
        capabilities: null,
      } as const;
      const customModel = {
        slug: "custom-model",
        name: "Custom model",
        isCustom: true,
        capabilities: null,
      } as const;
      const cachedProvider = {
        instanceId: ProviderInstanceId.make("pi-personal"),
        driver: ProviderDriverKind.make("pi"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated", type: "pi" },
        checkedAt: "2026-10-03T00:00:00.000Z",
        version: "1.0.0",
        models: [
          defaultModel,
          currentModel,
          removedModel,
          { ...customModel, slug: "removed-custom" },
        ],
        slashCommands: [],
        skills: [],
      } satisfies ServerProvider;
      const refreshedProvider = {
        ...cachedProvider,
        checkedAt: "2026-10-03T00:01:00.000Z",
        models: [defaultModel, currentModel, customModel],
      } satisfies ServerProvider;
      const pendingProvider = {
        ...cachedProvider,
        status: "warning",
        version: null,
        auth: { status: "unknown" },
        models: [defaultModel, customModel],
      } satisfies ServerProvider;
      const failedProvider = {
        ...pendingProvider,
        checkedAt: "2026-10-03T00:02:00.000Z",
        status: "ready",
        version: "1.0.0",
        message: "Pi is available, but T3.CodeShip could not refresh its models and commands.",
      } satisfies ServerProvider;

      it("retains Pi inventories during incomplete probes without restoring removed custom models", () => {
        const incompleteProviders = [
          pendingProvider,
          { ...pendingProvider, installed: false },
          failedProvider,
          { ...failedProvider, status: "error" },
        ] satisfies ReadonlyArray<ServerProvider>;

        for (const provider of incompleteProviders) {
          assert.deepStrictEqual(
            ProviderRegistry.mergeProviderSnapshot(cachedProvider, provider).models,
            [defaultModel, customModel, currentModel, removedModel],
          );
        }
      });

      it("does not restore disconnected Pi models after a later discovery failure", () => {
        const afterRemoval = ProviderRegistry.mergeProviderSnapshot(
          cachedProvider,
          refreshedProvider,
        );
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(afterRemoval, failedProvider).models,
          [defaultModel, customModel, currentModel],
        );
      });

      it.effect(
        "persists Pi inventory removals across failed refreshes and registry restarts",
        () =>
          Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            const filePath = yield* resolveProviderStatusCachePath({
              cacheDir: config.providerStatusCacheDir,
              instanceId: cachedProvider.instanceId,
            });
            yield* writeProviderStatusCache({ filePath, provider: cachedProvider });
            const nextProvider = yield* Ref.make<ServerProvider>(refreshedProvider);
            const currentProvider = yield* Ref.make<ServerProvider>(pendingProvider);
            const instance = {
              instanceId: cachedProvider.instanceId,
              driverKind: cachedProvider.driver,
              continuationIdentity: {
                driverKind: cachedProvider.driver,
                continuationKey: "pi:instance:pi-personal",
              },
              displayName: undefined,
              enabled: true,
              snapshot: {
                resolveMaintenance: () =>
                  Effect.succeed(
                    makeManualOnlyProviderMaintenanceCapabilities({
                      provider: cachedProvider.driver,
                      packageName: null,
                    }),
                  ),
                getSnapshot: Ref.get(currentProvider),
                refresh: Ref.get(nextProvider).pipe(
                  Effect.tap((provider) => Ref.set(currentProvider, provider)),
                ),
                streamChanges: Stream.empty,
                bindUsageLimits: Effect.succeed(() => Effect.void),
                refreshAfterRedemption: Effect.die("unused"),
              },
              orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
              textGeneration: {} as ProviderInstance["textGeneration"],
            } satisfies ProviderInstance;
            const layerInstanceRegistry = Layer.succeed(
              ProviderInstanceRegistry.ProviderInstanceRegistry,
              {
                getInstance: (id) =>
                  Effect.succeed(id === instance.instanceId ? instance : undefined),
                listInstances: Effect.succeed([instance]),
                listUnavailable: Effect.succeed([]),
                streamChanges: Stream.empty,
                subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
              },
            );
            const retainedModels = [defaultModel, customModel, currentModel];

            for (const restarted of [false, true]) {
              yield* Ref.set(currentProvider, pendingProvider);
              yield* Effect.gen(function* () {
                const registry = yield* ProviderRegistry.ProviderRegistry;
                assert.deepStrictEqual(
                  (yield* registry.getProviders)[0]?.models,
                  restarted
                    ? retainedModels
                    : [defaultModel, customModel, currentModel, removedModel],
                );

                yield* registry.refreshInstance(instance.instanceId);
                assert.deepStrictEqual(
                  (yield* readProviderStatusCache(filePath))?.models,
                  restarted ? retainedModels : refreshedProvider.models,
                );

                yield* Ref.set(nextProvider, failedProvider);
                const afterFailure = yield* registry.refreshInstance(instance.instanceId);
                assert.deepStrictEqual(afterFailure[0]?.models, retainedModels);
                assert.deepStrictEqual(
                  (yield* readProviderStatusCache(filePath))?.models,
                  retainedModels,
                );
              }).pipe(
                Effect.provide(
                  ProviderRegistry.layer.pipe(
                    Layer.provide(layerInstanceRegistry),
                    Layer.provide(layerUnusedMutator),
                  ),
                ),
                Effect.scoped,
              );
            }
          }).pipe(
            Effect.provide(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-pi-model-cache-",
              }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
            ),
          ),
      );
    });

    it.effect.each([
      "replay",
      "in-flight missing",
      "in-flight installed",
      "installed error",
    ] as const)("recovers a copied driver environment after late PATH (%s)", (mode) =>
      Effect.gen(function* () {
        // "installed error": the CLI is found on the early PATH but its check fails until the late
        // PATH. Installed instances may hold live sessions, so it must not be rebuilt.
        const failsEarly = mode === "installed error";
        const replay = mode === "replay" || failsEarly;
        const host = { PATH: "/early/bin", T3CODE_CODEX_LAUNCH_ARGS: "hidden" };
        const environment = providerHostEnvironment(
          { organization: "PATH test", lockedSettings: [] },
          host,
        );
        const updates = yield* DesktopTelemetryReceiver.makeDesktopShellEnvironmentUpdates(
          host,
          "linux",
        );
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const finished = yield* Deferred.make<void>();
        const paths: Array<string | undefined> = [];
        let first = true;
        const driverKind = ProviderDriverKind.make("pi");
        const instanceId = ProviderInstanceId.make("late-path");
        const driver: AnyProviderDriver = {
          driverKind,
          metadata: { displayName: "PATH fixture" },
          configSchema: Schema.Unknown,
          defaultConfig: () => ({}),
          create: (input) =>
            Effect.gen(function* () {
              const copied = { ...environment };
              paths.push(copied.PATH);
              const late = copied.PATH?.includes("/late/bin") === true;
              const installed = mode === "in-flight installed" || failsEarly || late;
              const ready = failsEarly ? late : installed;
              const snapshot: ServerProvider = {
                instanceId,
                driver: driverKind,
                enabled: true,
                installed: false,
                status: "warning",
                auth: { status: "unknown" },
                version: null,
                checkedAt: "2026-10-03T00:00:00.000Z",
                models: [],
                slashCommands: [],
                skills: [],
              };
              const current = yield* Ref.make(snapshot);
              return {
                instanceId: input.instanceId,
                driverKind,
                enabled: true,
                displayName: undefined,
                continuationIdentity: { driverKind, continuationKey: `${driverKind}:late-path` },
                snapshot: {
                  resolveMaintenance: () =>
                    Effect.succeed(
                      makeManualOnlyProviderMaintenanceCapabilities({
                        provider: driverKind,
                        packageName: null,
                      }),
                    ),
                  getSnapshot: Ref.get(current),
                  refresh: Effect.gen(function* () {
                    if (first && !replay) {
                      first = false;
                      yield* Deferred.succeed(entered, undefined);
                      yield* Deferred.await(release);
                    }
                    const checked = {
                      ...snapshot,
                      installed,
                      status: ready ? ("ready" as const) : ("error" as const),
                      ...(ready
                        ? {}
                        : {
                            message: "Provider probe failed: transport failed.",
                          }),
                    };
                    yield* Ref.set(current, checked);
                    return checked;
                  }),
                  streamChanges: Stream.empty,
                  bindUsageLimits: Effect.succeed(() => Effect.void),
                  refreshAfterRedemption: Effect.die("unused"),
                },
                orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
                textGeneration: {} as ProviderInstance["textGeneration"],
              } satisfies ProviderInstance;
            }),
        };
        const built = yield* ProviderInstanceRegistry.makeProviderInstanceRegistry({
          drivers: [driver],
          configMap: { [instanceId]: { driver: driverKind, enabled: true } },
        }).pipe(Effect.provide(Layer.mock(SecretResolver.SecretResolver)({})));
        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const running = replay ? undefined : yield* registry.refresh().pipe(Effect.forkScoped);
          if (running) yield* Deferred.await(entered);
          yield* updates.apply({
            version: 1,
            type: "shellEnvironment",
            platform: "linux",
            discovered: true,
            environment: { PATH: "/early/bin:/late/bin" },
          });
          expect(paths).toEqual(["/early/bin"]);
          if (replay) {
            yield* Layer.build(
              ProviderHostPathWatcher.layer.pipe(
                Layer.provide(
                  DesktopTelemetryReceiver.layerTest({ pathChanges: updates.pathChanges }),
                ),
                Layer.provide(
                  Layer.succeed(ProviderRegistry.ProviderRegistry, {
                    ...registry,
                    rebuildMissingAndRefresh: registry.rebuildMissingAndRefresh.pipe(
                      Effect.tap(() => Deferred.succeed(finished, undefined)),
                    ),
                  }),
                ),
              ),
            );
          } else {
            yield* registry.rebuildMissingAndRefresh.pipe(
              Effect.tap(() => Deferred.succeed(finished, undefined)),
              Effect.forkScoped({ startImmediately: true }),
            );
            expect(paths).toEqual(["/early/bin"]);
          }
          yield* Deferred.succeed(release, undefined);
          if (running) yield* Fiber.join(running);
          yield* Deferred.await(finished);
          expect(
            (yield* registry.getProviders).find((row) => row.instanceId === instanceId)?.installed,
          ).toBe(true);
          expect(paths).toEqual(
            mode === "in-flight installed" || mode === "installed error"
              ? ["/early/bin"]
              : ["/early/bin", "/early/bin:/late/bin"],
          );
        }).pipe(
          Effect.provide(
            ProviderRegistry.layer.pipe(
              Layer.provide(
                Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, built.registry),
              ),
              Layer.provide(
                Layer.succeed(
                  ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
                  built.mutator,
                ),
              ),
            ),
          ),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-late-path-" }).pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
    );

    describe("Codex model inventories", () => {
      const cachedProvider = {
        instanceId: ProviderInstanceId.make("codex-personal"),
        driver: ProviderDriverKind.make("codex"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-09-04T19:00:00.000Z",
        version: "0.153.3",
        models: ["vega-alpha", "joule-alpha", "kindle-alpha", "ultima-alpha", "solstice-alpha"].map(
          (slug) => ({ slug, name: slug, isCustom: false, capabilities: null }),
        ),
        slashCommands: [],
        skills: [],
      } satisfies ServerProvider;
      const customModel = {
        slug: "custom-model",
        name: "Custom model",
        isCustom: true,
        capabilities: null,
      } as const;
      const refreshedProvider = {
        ...cachedProvider,
        checkedAt: "2026-09-04T19:01:00.000Z",
        models: [
          { slug: "gpt-6-astra", name: "GPT 6 Astra", isCustom: false, capabilities: null },
          cachedProvider.models[0]!,
          customModel,
        ],
      } satisfies ServerProvider;
      const pendingProvider = {
        ...cachedProvider,
        status: "warning",
        installed: false,
        auth: { status: "unknown" },
        models: [customModel],
      } satisfies ServerProvider;
      const failedProvider = {
        ...pendingProvider,
        checkedAt: "2026-09-04T19:02:00.000Z",
        status: "error",
        installed: true,
      } satisfies ServerProvider;

      it.effect("persists removals across failed refreshes and registry restarts", () =>
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: cachedProvider.instanceId,
          });
          yield* writeProviderStatusCache({ filePath, provider: cachedProvider });
          const nextProvider = yield* Ref.make<ServerProvider>(refreshedProvider);
          const currentProvider = yield* Ref.make<ServerProvider>(pendingProvider);
          const instance = {
            instanceId: cachedProvider.instanceId,
            driverKind: cachedProvider.driver,
            continuationIdentity: {
              driverKind: cachedProvider.driver,
              continuationKey: "codex:instance:codex-personal",
            },
            displayName: undefined,
            enabled: true,
            snapshot: {
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyProviderMaintenanceCapabilities({
                    provider: cachedProvider.driver,
                    packageName: null,
                  }),
                ),
              getSnapshot: Ref.get(currentProvider),
              isAwaitingFirstCheck: Ref.get(currentProvider).pipe(
                Effect.map((provider) => provider === pendingProvider),
              ),
              refresh: Ref.get(nextProvider).pipe(
                Effect.tap((provider) => Ref.set(currentProvider, provider)),
              ),
              streamChanges: Stream.empty,
              bindUsageLimits: Effect.succeed(() => Effect.void),
              refreshAfterRedemption: Effect.die("unused"),
            },
            orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          } satisfies ProviderInstance;
          const layerInstanceRegistry = Layer.succeed(
            ProviderInstanceRegistry.ProviderInstanceRegistry,
            {
              getInstance: (id) =>
                Effect.succeed(id === instance.instanceId ? instance : undefined),
              listInstances: Effect.succeed([instance]),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
            },
          );
          const retainedModels = [
            customModel,
            ...refreshedProvider.models.filter((model) => !model.isCustom),
          ];

          for (const restarted of [false, true]) {
            yield* Ref.set(currentProvider, pendingProvider);
            yield* Effect.gen(function* () {
              const registry = yield* ProviderRegistry.ProviderRegistry;
              const expectedModels = restarted
                ? retainedModels
                : [customModel, ...cachedProvider.models];
              assert.deepStrictEqual((yield* registry.getProviders)[0]?.models, expectedModels);
              if (!restarted) {
                const probeFields = ({ status, installed, auth, version }: ServerProvider) => ({
                  status,
                  installed,
                  auth,
                  version,
                });
                // Boot reads the probe state from the cache, not the pending snapshot, and never persists the pending one.
                assert.deepStrictEqual(
                  probeFields((yield* registry.getProviders)[0]!),
                  probeFields(cachedProvider),
                );
                assert.deepStrictEqual(
                  probeFields((yield* readProviderStatusCache(filePath))!),
                  probeFields(cachedProvider),
                );
              }

              yield* registry.refreshInstance(instance.instanceId);
              assert.deepStrictEqual(
                (yield* readProviderStatusCache(filePath))?.models,
                restarted ? retainedModels : refreshedProvider.models,
              );

              yield* Ref.set(nextProvider, failedProvider);
              const afterFailure = yield* registry.refreshInstance(instance.instanceId);
              assert.deepStrictEqual(afterFailure[0]?.models, retainedModels);
              assert.deepStrictEqual(
                (yield* readProviderStatusCache(filePath))?.models,
                retainedModels,
              );
            }).pipe(
              Effect.provide(
                ProviderRegistry.layer.pipe(
                  Layer.provide(layerInstanceRegistry),
                  Layer.provide(layerUnusedMutator),
                ),
              ),
              Effect.scoped,
            );
          }
        }).pipe(
          Effect.provide(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "t3-codex-retired-model-cache-",
            }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
          ),
        ),
      );
      it.effect("keeps a check that finished before boot over the cached status", () =>
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: cachedProvider.instanceId,
          });
          const instance = {
            instanceId: cachedProvider.instanceId,
            driverKind: cachedProvider.driver,
            continuationIdentity: {
              driverKind: cachedProvider.driver,
              continuationKey: "codex:instance:codex-personal",
            },
            displayName: undefined,
            enabled: true,
            snapshot: {
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyProviderMaintenanceCapabilities({
                    provider: cachedProvider.driver,
                    packageName: null,
                  }),
                ),
              getSnapshot: Effect.succeed(failedProvider),
              isAwaitingFirstCheck: Effect.succeed(false),
              refresh: Effect.succeed(failedProvider),
              streamChanges: Stream.empty,
              bindUsageLimits: Effect.succeed(() => Effect.void),
              refreshAfterRedemption: Effect.die("unused"),
            },
            orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          } satisfies ProviderInstance;
          const layerInstanceRegistry = Layer.succeed(
            ProviderInstanceRegistry.ProviderInstanceRegistry,
            {
              getInstance: (id) =>
                Effect.succeed(id === instance.instanceId ? instance : undefined),
              listInstances: Effect.succeed([instance]),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
            },
          );

          // First boot has no cache file; the second has a stale ready one.
          for (const hasCache of [false, true]) {
            if (hasCache) {
              yield* writeProviderStatusCache({
                filePath,
                provider: { ...cachedProvider, status: "ready" },
              });
            }
            yield* Effect.gen(function* () {
              const registry = yield* ProviderRegistry.ProviderRegistry;
              assert.strictEqual((yield* registry.getProviders)[0]?.status, failedProvider.status);
              assert.strictEqual(
                (yield* readProviderStatusCache(filePath))?.status,
                failedProvider.status,
              );
            }).pipe(
              Effect.provide(
                ProviderRegistry.layer.pipe(
                  Layer.provide(layerInstanceRegistry),
                  Layer.provide(layerUnusedMutator),
                ),
              ),
              Effect.scoped,
            );
          }
        }).pipe(
          Effect.provide(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "t3-codex-probed-before-boot-",
            }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
          ),
        ),
      );
    });

    describe("Antigravity model inventories", () => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make("antigravity-personal"),
        driver: ProviderDriverKind.make("antigravity"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-09-02T00:00:00.000Z",
        version: "0.1.3",
        models: [
          {
            slug: "gemini-3.1-pro-high",
            name: "Gemini 3.1 Pro High",
            isCustom: false,
            capabilities: null,
          },
          {
            slug: "gemini-3-flash",
            name: "Gemini 3 Flash",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;

      it("replaces cached thinking levels when the same model reports no options", () => {
        const neon = {
          slug: "gemini-neon",
          name: "Neon",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              selectDescriptor("thinking", "Thinking", [{ id: "xhigh", label: "Extra high" }]),
            ],
          }),
        };
        const cached = { ...previousProvider, models: [neon] };
        const refreshed = (capabilities: ServerProvider["models"][number]["capabilities"]) =>
          ProviderRegistry.mergeProviderSnapshot(cached, {
            ...previousProvider,
            models: [{ ...neon, capabilities }],
          }).models[0]?.capabilities;
        assert.deepStrictEqual(refreshed(null), neon.capabilities);
        const noThinking = createModelCapabilities({ optionDescriptors: [] });
        assert.deepStrictEqual(refreshed(noThinking), noThinking);
      });

      it("clears models after sign-out, disable, or uninstall, and retains cached models on an empty catalog", () => {
        const emptyProvider = {
          ...previousProvider,
          checkedAt: "2026-09-02T00:01:00.000Z",
          models: [],
        } satisfies ServerProvider;
        const clearedProviders = [
          { ...emptyProvider, status: "warning", auth: { status: "unauthenticated" } },
          { ...emptyProvider, status: "error", auth: { status: "unauthenticated" } },
          { ...emptyProvider, status: "disabled", enabled: false },
          { ...emptyProvider, status: "error", enabled: false },
          { ...emptyProvider, status: "error", installed: false, auth: { status: "unknown" } },
        ] satisfies ReadonlyArray<ServerProvider>;

        for (const provider of clearedProviders) {
          const afterRemoval = ProviderRegistry.mergeProviderSnapshot(previousProvider, provider);
          assert.deepStrictEqual(afterRemoval.models, []);

          const afterFailure = ProviderRegistry.mergeProviderSnapshot(afterRemoval, {
            ...emptyProvider,
            status: "error",
            auth: { status: "unknown" },
          });
          assert.deepStrictEqual(afterFailure.models, []);
        }

        const retainedOnEmptyReady = ProviderRegistry.mergeProviderSnapshot(
          previousProvider,
          emptyProvider,
        );
        assert.deepStrictEqual(retainedOnEmptyReady.models, [...previousProvider.models]);
      });

      it("retains cached models and modelsRetained across local health checks while degraded", () => {
        const degraded = {
          ...previousProvider,
          status: "warning",
          checkedAt: "2026-09-02T00:01:00.000Z",
          message:
            "Antigravity could not load its model catalog. Using cached models until a refresh succeeds.",
          models: [],
        } satisfies ServerProvider;

        const firstDegraded = ProviderRegistry.mergeProviderSnapshot(previousProvider, degraded);
        assert.deepStrictEqual(firstDegraded.models, [...previousProvider.models]);
        assert.strictEqual(firstDegraded.modelsRetained, true);

        const secondTick = ProviderRegistry.mergeProviderSnapshot(firstDegraded, {
          ...degraded,
          checkedAt: "2026-09-02T00:02:00.000Z",
        });
        assert.deepStrictEqual(secondTick.models, [...previousProvider.models]);
        assert.strictEqual(secondTick.modelsRetained, true);

        const thirdTick = ProviderRegistry.mergeProviderSnapshot(secondTick, {
          ...degraded,
          checkedAt: "2026-09-02T00:03:00.000Z",
        });
        assert.deepStrictEqual(thirdTick.models, [...previousProvider.models]);
        assert.strictEqual(thirdTick.modelsRetained, true);

        const recovered = ProviderRegistry.mergeProviderSnapshot(thirdTick, {
          ...previousProvider,
          checkedAt: "2026-09-02T00:04:00.000Z",
          models: [previousProvider.models[0]!],
        });
        assert.deepStrictEqual(recovered.models, [previousProvider.models[0]!]);
        assert.strictEqual(recovered.modelsRetained, undefined);
      });
    });

    describe("Antigravity saved account", () => {
      const signedIn = {
        instanceId: ProviderInstanceId.make("antigravity-personal"),
        driver: ProviderDriverKind.make("antigravity"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
        checkedAt: "2026-09-05T00:00:00.000Z",
        version: "1.5.12",
        models: [
          {
            slug: "gemini-3.7-flash-high",
            name: "Gemini 3.7 Flash",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [{ name: "plan" }],
        skills: [],
      } as const satisfies ServerProvider;
      const uncheckedMessage =
        "Antigravity is installed. Google account access is not checked yet.";
      const restartProbe = {
        ...signedIn,
        status: "warning",
        auth: { status: "unknown" },
        checkedAt: "2026-09-05T00:01:00.000Z",
        message: uncheckedMessage,
        models: [],
      } as const satisfies ServerProvider;

      it("keeps the saved Google account through restart health checks", () => {
        const merged = ProviderRegistry.mergeProviderSnapshot(signedIn, restartProbe);
        const { message: _uncheckedMessage, ...probeWithoutMessage } = restartProbe;
        assert.deepStrictEqual(merged, {
          ...probeWithoutMessage,
          status: "ready",
          auth: signedIn.auth,
          models: signedIn.models,
        });
        assert.equal("message" in merged, false);
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(merged, restartProbe),
          merged,
        );
      });

      it("retains catalog descriptions without admitting an earlier login or an unreported model", () => {
        const previouslyFunded = {
          ...signedIn,
          auth: { ...signedIn.auth, funding: "included" as const },
          models: signedIn.models.map((model) => ({ ...model, funding: "included" as const })),
        };
        const restored = ProviderRegistry.mergeProviderSnapshot(previouslyFunded, restartProbe);
        assert.notEqual(restored.auth.funding, "included");
        assert.notEqual(restored.models[0]?.funding, "included");
        const changedLogin = ProviderRegistry.mergeProviderSnapshot(previouslyFunded, {
          ...restartProbe,
          status: "error",
          auth: { ...signedIn.auth, email: "new@example.test", funding: "included" },
        });
        assert.equal(changedLogin.models[0]?.slug, signedIn.models[0].slug);
        assert.equal(changedLogin.models[0]?.funding, "unknown");
      });

      it("does not invent an account after sign-out, disable, uninstall, or for other providers", () => {
        const untouched = [
          { ...restartProbe, auth: { status: "unauthenticated" } },
          { ...restartProbe, status: "disabled", enabled: false },
          { ...restartProbe, status: "error", installed: false },
          { ...restartProbe, driver: ProviderDriverKind.make("codex") },
          { ...restartProbe, auth: { status: "unknown", type: "gemini-api-key" } },
        ] satisfies ReadonlyArray<ServerProvider>;
        for (const next of untouched) {
          const merged = ProviderRegistry.mergeProviderSnapshot(signedIn, next);
          assert.deepStrictEqual(merged.auth, next.auth);
          assert.equal(merged.status, next.status);
          assert.equal(merged.message, next.message);
        }
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(
            { ...signedIn, auth: { status: "unknown" } },
            restartProbe,
          ).auth,
          { status: "unknown" },
        );
        assert.equal(
          ProviderRegistry.mergeProviderSnapshot(
            { ...signedIn, driver: ProviderDriverKind.make("codex") },
            restartProbe,
          ).auth.status,
          "unknown",
        );
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(signedIn, {
            ...restartProbe,
            auth: { status: "unknown", type: "oauth-personal" },
          }).auth,
          signedIn.auth,
        );
      });

      it("keeps scanned folders through health checks until Antigravity cannot run", () => {
        const scanned = ["/project", "/plain"].reduce<ServerProvider>(
          (provider, cwd) =>
            ProviderRegistry.upsertProviderWorkspaceSnapshot(provider, cwd, {
              ...signedIn,
              skills: [{ name: "review", path: `${cwd}/SKILL.md`, enabled: true }],
            }),
          signedIn,
        );
        const healthCheck = { ...signedIn, checkedAt: "2026-09-05T00:01:00.000Z" };
        const sessionFolder = {
          cwd: "/project",
          checkedAt: healthCheck.checkedAt,
          slashCommands: [{ name: "swarm" }],
          skills: [],
        };
        const kept = [
          healthCheck,
          restartProbe,
          { ...restartProbe, installed: false, version: null },
        ] satisfies ReadonlyArray<ServerProvider>;
        for (const next of kept) {
          assert.deepStrictEqual(
            ProviderRegistry.mergeProviderSnapshot(scanned, { ...next, workspaceSnapshots: [] })
              .workspaceSnapshots,
            scanned.workspaceSnapshots,
          );
        }
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(scanned, {
            ...healthCheck,
            workspaceSnapshots: [sessionFolder],
          }).workspaceSnapshots,
          [...scanned.workspaceSnapshots!.slice(1), sessionFolder],
        );
        const cleared = [
          { ...healthCheck, auth: { status: "unauthenticated" } },
          { ...healthCheck, status: "disabled", enabled: false },
          { ...healthCheck, status: "error", installed: false },
        ] satisfies ReadonlyArray<ServerProvider>;
        for (const next of cleared) {
          assert.deepStrictEqual(
            ProviderRegistry.mergeProviderSnapshot(scanned, { ...next, workspaceSnapshots: [] })
              .workspaceSnapshots,
            [],
          );
        }
      });
    });

    it("fills missing capabilities from the previous provider snapshot", () => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make("cursor"),
        driver: ProviderDriverKind.make("cursor"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-04-14T00:00:00.000Z",
        version: "2026.04.09-f2b0fcd",
        models: [
          {
            slug: "claude-opus-4-6",
            name: "Opus 4.6",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [
                selectDescriptor("reasoning", "Reasoning", [
                  { id: "high", label: "High", isDefault: true },
                ]),
                booleanDescriptor("fastMode", "Fast Mode"),
                booleanDescriptor("thinking", "Thinking"),
              ],
            }),
          },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const refreshedProvider = {
        ...previousProvider,
        checkedAt: "2026-04-14T00:01:00.000Z",
        models: [
          {
            slug: "claude-opus-4-6",
            name: "Opus 4.6",
            isCustom: false,
            capabilities: createModelCapabilities({
              optionDescriptors: [],
            }),
          },
        ],
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models,
        [...previousProvider.models],
      );
      const differentLogin = {
        ...refreshedProvider,
        auth: { ...refreshedProvider.auth, profileId: "second-login" },
      };
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, differentLogin).models,
        differentLogin.models,
      );
    });

    it.effect("invalidates model caches only for an explicit model refresh", () =>
      Effect.gen(function* () {
        const forceRefreshCalls = yield* Ref.make(0);
        const usageRetries = yield* Ref.make<ReadonlyArray<string>>([]);
        const manifest = yield* Ref.make(ModelManifest.BUNDLED_MODEL_MANIFEST);
        const updateEvents = yield* Ref.make<ReadonlyArray<string>>([]);
        const hookFails = yield* Ref.make(false);
        const makeInstance = (name: string) =>
          Effect.gen(function* () {
            const driver = ProviderDriverKind.make("codex");
            const instanceId = ProviderInstanceId.make(name);
            const provider = {
              instanceId,
              driver,
              status: "ready",
              enabled: true,
              installed: true,
              auth: { status: "authenticated" },
              checkedAt: "2026-06-10T00:00:00.000Z",
              version: "1.0.0",
              models: [],
              slashCommands: [],
              skills: [],
            } as const satisfies ServerProvider;
            const invalidations = yield* Ref.make(0);
            const probes = yield* Ref.make(0);
            const maintenanceReads = yield* Ref.make<ReadonlyArray<boolean | "afterUpdate">>([]);
            const instance = {
              instanceId,
              driverKind: driver,
              continuationIdentity: {
                driverKind: driver,
                continuationKey: `codex:instance:${name}`,
              },
              displayName: undefined,
              enabled: true,
              snapshot: {
                resolveMaintenance: (options) =>
                  Ref.update(maintenanceReads, (reads) => [...reads, options?.fresh === true]).pipe(
                    Effect.as(
                      makeManualOnlyProviderMaintenanceCapabilities({
                        provider: driver,
                        packageName: `${name}-package`,
                      }),
                    ),
                  ),
                getSnapshot: Effect.succeed(provider),
                refresh: Ref.update(probes, (count) => count + 1).pipe(Effect.as(provider)),
                streamChanges: Stream.empty,
                bindUsageLimits: Effect.succeed(() => Effect.void),
                refreshAfterRedemption: Effect.die("unused"),
              },
              retryFailedUsage: Ref.update(usageRetries, (names) => [...names, name]),
              invalidateCaches: Ref.update(invalidations, (count) => count + 1).pipe(
                Effect.andThen(
                  Ref.update(updateEvents, (events) => [...events, `invalidate:${name}`]),
                ),
              ),
              afterUpdate: Ref.update(maintenanceReads, (reads) => [
                ...reads,
                "afterUpdate" as const,
              ]).pipe(
                Effect.andThen(
                  Ref.update(updateEvents, (events) => [...events, `afterUpdate:${name}`]),
                ),
                Effect.andThen(Ref.get(hookFails)),
                Effect.flatMap((fails) =>
                  fails
                    ? Effect.fail(new ProviderDriverError({ driver, instanceId, detail: "hook" }))
                    : Effect.void,
                ),
              ),
              orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
              textGeneration: {} as ProviderInstance["textGeneration"],
            } satisfies ProviderInstance;
            const takeMaintenanceReads = Ref.getAndSet(maintenanceReads, []);
            return { instance, invalidations, probes, takeMaintenanceReads };
          });
        const first = yield* makeInstance("codex_first");
        const second = yield* makeInstance("codex_second");
        const instances = [first.instance, second.instance];
        const layerInstanceRegistry = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (instanceId) =>
              Effect.succeed(instances.find((instance) => instance.instanceId === instanceId)),
            listInstances: Effect.succeed(instances),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
          },
        );
        const layerModelManifest = Layer.succeed(ModelManifest.ModelManifest, {
          current: Ref.get(manifest),
          refresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
          forceRefresh: Ref.update(forceRefreshCalls, (count) => count + 1).pipe(
            Effect.as(ModelManifest.BUNDLED_MODEL_MANIFEST),
          ),
          refreshOnDemand: Ref.get(manifest),
          refreshInBackground: Effect.void,
        });
        const layerLatestVersions = Layer.effect(
          ProviderLatestVersions.ProviderLatestVersions,
          ProviderLatestVersions.make([
            ["codex_first-package", "1.0.0"],
            ["codex_second-package", "1.0.0"],
          ]),
        );
        const readCachedVersion = (key: string, latest = "2.0.0") =>
          ProviderLatestVersions.ProviderLatestVersions.use((latestVersions) =>
            latestVersions.cached(key, Effect.succeed(latest)),
          );

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;

          yield* registry.refreshInstance(first.instance.instanceId);
          yield* registry.refresh();
          assert.deepStrictEqual(yield* Ref.get(usageRetries), []);
          yield* registry.retryFailedUsage(first.instance.instanceId);
          assert.deepStrictEqual(yield* Ref.getAndSet(usageRetries, []), ["codex_first"]);
          yield* registry.retryFailedUsage();
          assert.deepStrictEqual(yield* Ref.get(usageRetries), ["codex_first", "codex_second"]);
          assert.strictEqual(yield* Ref.get(forceRefreshCalls), 0);
          assert.strictEqual(yield* Ref.get(first.invalidations), 0);
          assert.strictEqual(yield* readCachedVersion("codex_first-package"), "1.0.0");
          yield* first.takeMaintenanceReads;

          yield* registry.invalidateModelCaches({ instanceId: first.instance.instanceId });
          // The instance refresh that follows resolves installer metadata fresh itself.
          assert.deepStrictEqual(yield* first.takeMaintenanceReads, [false]);
          assert.strictEqual(yield* Ref.get(forceRefreshCalls), 1);
          assert.strictEqual(yield* Ref.get(first.invalidations), 1);
          assert.strictEqual(yield* Ref.get(second.invalidations), 0);
          assert.strictEqual(yield* readCachedVersion("codex_first-package"), "2.0.0");
          assert.strictEqual(yield* readCachedVersion("codex_second-package"), "1.0.0");

          yield* registry.invalidateModelCaches({});
          assert.strictEqual(yield* Ref.get(first.invalidations), 2);
          assert.strictEqual(yield* Ref.get(second.invalidations), 1);
          assert.strictEqual(yield* readCachedVersion("codex_second-package"), "2.0.0");
          yield* first.takeMaintenanceReads;

          // Only a cached workspace refresh leaves the fresh resolution to this call.
          const workspace = { instanceId: first.instance.instanceId, cwd: process.cwd() };
          yield* registry.invalidateModelCaches(workspace);
          assert.deepStrictEqual(yield* first.takeMaintenanceReads, [true]);
          yield* registry.invalidateModelCaches({ ...workspace, fresh: true });
          assert.deepStrictEqual(yield* first.takeMaintenanceReads, [false]);

          // An opened model picker probes only when the manifest differs from what the last pass saw.
          const probesBefore = yield* Ref.get(second.probes);
          yield* registry.refreshModelCatalog;
          assert.strictEqual(yield* Ref.get(second.probes), probesBefore);
          assert.strictEqual(yield* readCachedVersion("codex_second-package", "3.0.0"), "2.0.0");
          yield* Ref.set(manifest, {
            ...ModelManifest.BUNDLED_MODEL_MANIFEST,
            updatedAt: "2999-01-01T00:00:00Z",
          });
          yield* registry.refreshModelCatalog;
          yield* registry.refreshModelCatalog;
          assert.strictEqual(yield* Ref.get(second.probes), probesBefore + 1);
          // A changed manifest also rechecks latest CLI versions.
          assert.strictEqual(yield* readCachedVersion("codex_second-package", "3.0.0"), "3.0.0");

          yield* first.takeMaintenanceReads;
          yield* Ref.set(updateEvents, []);
          yield* Ref.set(usageRetries, []);
          yield* registry.refreshAfterUpdate(first.instance.driverKind, first.instance.instanceId);
          assert.sameMembers([...(yield* Ref.get(usageRetries))], ["codex_first", "codex_second"]);
          assert.deepStrictEqual((yield* first.takeMaintenanceReads).slice(0, 2), [
            "afterUpdate",
            true,
          ]);
          assert.notInclude(yield* second.takeMaintenanceReads, "afterUpdate");
          // Instances sharing the replaced service must not cache its old version.
          assert.strictEqual((yield* Ref.get(updateEvents))[0], "afterUpdate:codex_first");

          // A failed hook leaves the probe to report what is running.
          yield* Ref.set(hookFails, true);
          const probesBeforeFailedHook = yield* Ref.get(first.probes);
          const refreshed = yield* registry.refreshAfterUpdate(
            first.instance.driverKind,
            first.instance.instanceId,
          );
          assert.strictEqual(yield* Ref.get(first.probes), probesBeforeFailedHook + 1);
          assert.include(
            refreshed.map((provider) => provider.instanceId),
            first.instance.instanceId,
          );
        }).pipe(
          Effect.provide(
            ProviderRegistry.layer.pipe(
              Layer.provideMerge(layerInstanceRegistry),
              Layer.provideMerge(layerModelManifest),
              Layer.provideMerge(layerLatestVersions),
              Layer.provide(layerUnusedMutator),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-model-cache-",
                }),
              ),
              Layer.provideMerge(NodeServices.layer),
            ),
          ),
        );
      }),
    );

    it.effect(
      "a second request for a cwd being scanned gets its result, even if the first leaves",
      () =>
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("codex");
          const instanceId = ProviderInstanceId.make("codex");
          const provider = {
            instanceId,
            driver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-06-10T00:00:00.000Z",
            version: "1.0.0",
            models: [
              { slug: "workspace-model", name: "Workspace", isCustom: false, capabilities: null },
            ],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const scanStarted = yield* Deferred.make<void>();
          const releaseScan = yield* Deferred.make<void>();
          const scans = yield* Ref.make(0);
          const catalogStarted = yield* Deferred.make<void>();
          const releaseCatalog = yield* Deferred.make<void>();
          const catalogReads = yield* Ref.make(0);
          const instance: ProviderInstance = {
            instanceId,
            driverKind: driver,
            continuationIdentity: { driverKind: driver, continuationKey: "codex:instance:codex" },
            displayName: undefined,
            enabled: true,
            snapshot: {
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyProviderMaintenanceCapabilities({
                    provider: driver,
                    packageName: null,
                  }),
                ),
              getSnapshot: Effect.succeed(provider),
              refresh: Effect.succeed(provider),
              streamChanges: Stream.empty,
              bindUsageLimits: Effect.succeed(() => Effect.void),
              refreshAfterRedemption: Effect.die("unused"),
            },
            fundingForWorkspace: () => Effect.succeed("included"),
            autoCatalogForCwd: (cwd) =>
              Effect.gen(function* () {
                yield* Ref.update(catalogReads, (count) => count + 1);
                yield* Deferred.succeed(catalogStarted, undefined);
                yield* Deferred.await(releaseCatalog);
                return {
                  ...provider,
                  auth:
                    cwd === "/different-login"
                      ? { ...provider.auth, workspaceId: "other" }
                      : provider.auth,
                  models: [
                    {
                      ...provider.models[0],
                      slug: cwd === "/workspace" ? "showcase" : "other",
                      funding: "included" as const,
                    },
                  ],
                };
              }),
            snapshotForCwd: () =>
              Ref.update(scans, (count) => count + 1).pipe(
                Effect.andThen(Deferred.succeed(scanStarted, undefined)),
                Effect.andThen(Deferred.await(releaseScan)),
                Effect.as(provider),
              ),
            orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          };
          const layerInstanceRegistry = Layer.succeed(
            ProviderInstanceRegistry.ProviderInstanceRegistry,
            {
              getInstance: (requestedId) =>
                Effect.succeed(requestedId === instanceId ? instance : undefined),
              listInstances: Effect.succeed([instance]),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
            },
          );
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistry.layer.pipe(
              Layer.provide(layerUnusedMutator),
              Layer.provideMerge(layerInstanceRegistry),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-shared-workspace-scan-",
                }),
              ),
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            const refresh = registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
            const first = yield* Effect.forkChild(refresh);
            yield* Deferred.await(scanStarted);
            const second = yield* Effect.forkChild(refresh, { startImmediately: true });
            yield* Fiber.interrupt(first);
            yield* Deferred.succeed(releaseScan, undefined);
            assert.deepStrictEqual(
              (yield* Fiber.join(second))[0]?.workspaceSnapshots?.map((snapshot) => snapshot.cwd),
              ["/workspace"],
            );
            assert.strictEqual(yield* Ref.get(scans), 1);
            const current = (yield* registry.getProviders)[0]!;
            const lookup = (cwd: string, cachedOnly: boolean) =>
              registry.autoWorkspaceModels!({ provider: current, cwd, cachedOnly });
            assert.isNull(yield* lookup("/workspace", true));
            const abandoned = yield* Effect.forkChild(lookup("/workspace", false));
            yield* Deferred.await(catalogStarted);
            const waiting = yield* Effect.forkChild(lookup("/workspace", false), {
              startImmediately: true,
            });
            const alsoWaiting = yield* Effect.forkChild(lookup("/workspace", false), {
              startImmediately: true,
            });
            assert.isNull(yield* lookup("/workspace", true));
            yield* Fiber.interrupt(abandoned);
            yield* Deferred.succeed(releaseCatalog, undefined);
            assert.equal((yield* Fiber.join(waiting))?.[0]?.slug, "showcase");
            assert.equal((yield* Fiber.join(alsoWaiting))?.[0]?.slug, "showcase");
            assert.equal(yield* Ref.get(catalogReads), 1);
            assert.equal((yield* lookup("/workspace", false))?.[0]?.slug, "showcase");
            assert.equal(yield* Ref.get(catalogReads), 2);
            assert.equal((yield* lookup("/workspace", true))?.[0]?.funding, "included");
            assert.isNull(yield* lookup("/other", true));
            assert.isNull(yield* lookup("/different-login", false));
            assert.isNull(yield* lookup("/different-login", true));
            assert.equal((yield* registry.getProviders)[0]?.models[0]?.slug, "workspace-model");
            const input = { provider: current, cwd: "/workspace", model: "workspace-model" };
            assert.strictEqual(yield* registry.observedWorkspaceFunding!(input), "unknown");
            assert.strictEqual(yield* registry.fundingForWorkspace!(input), "included");
            assert.strictEqual(yield* registry.observedWorkspaceFunding!(input), "included");
            assert.strictEqual(
              yield* registry.observedWorkspaceFunding!({ ...input, cwd: "/other" }),
              "unknown",
            );
            assert.strictEqual(
              yield* registry.observedWorkspaceFunding!({ ...input, model: "other" }),
              "unknown",
            );
            yield* TestClock.adjust(60_001);
            assert.isNull(yield* lookup("/workspace", true));
            assert.strictEqual(yield* registry.observedWorkspaceFunding!(input), "unknown");
          }).pipe(Effect.provide(runtimeServices));
        }),
    );

    // A login shell stand-in that prints the capture with one more PATH entry, as a profile edited
    // after launch would.
    const withLateLoginShell = <A, E, R>(effect: (shell: string) => Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-login-shell-" });
        const shell = `${dir}/sh`;
        yield* fs.writeFileString(
          shell,
          '#!/bin/sh\nPATH=/opt/late:/usr/bin exec /bin/sh -c "$2"\n',
        );
        yield* fs.chmod(shell, 0o755);
        return yield* effect(shell);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

    const lateHostPathRows = [
      {
        name: "Windows PATH",
        platform: "win32" as const,
        path: "C:\\Windows",
        expectedPath: "C:\\Windows;C:\\Tools",
      },
      {
        name: "login-shell PATH",
        platform: "linux" as const,
        path: "/usr/bin",
        expectedPath: "/opt/late:/usr/bin",
      },
    ] as const;

    for (const host of lateHostPathRows) {
      // The login-shell stand-in is a `/bin/sh` script a Windows host cannot run.
      const register = it.effect.skipIf(host.platform === "linux" && isWindowsHost);
      register(
        `rebuilds only instances missing their CLI when a refresh finds a new ${host.name}`,
        () =>
          withLateLoginShell((shell) => {
            const env: NodeJS.ProcessEnv = { PATH: host.path, SHELL: shell };
            return Effect.gen(function* () {
              const driver = ProviderDriverKind.make("codex");
              const makeInstance = (id: string, installed: boolean): ProviderInstance => {
                const instanceId = ProviderInstanceId.make(id);
                const provider = {
                  instanceId,
                  driver,
                  status: installed ? "ready" : "error",
                  enabled: true,
                  installed,
                  auth: { status: "unknown" },
                  checkedAt: "1970-01-01T00:00:00.000Z",
                  version: null,
                  models: [],
                  slashCommands: [],
                  skills: [],
                } as const satisfies ServerProvider;
                return {
                  instanceId,
                  driverKind: driver,
                  continuationIdentity: { driverKind: driver, continuationKey: `codex:${id}` },
                  displayName: undefined,
                  enabled: true,
                  snapshot: {
                    resolveMaintenance: () =>
                      Effect.succeed(
                        makeManualOnlyProviderMaintenanceCapabilities({
                          provider: driver,
                          packageName: null,
                        }),
                      ),
                    getSnapshot: Effect.succeed(provider),
                    refresh: Effect.succeed(provider),
                    streamChanges: Stream.empty,
                    bindUsageLimits: Effect.succeed(() => Effect.void),
                    refreshAfterRedemption: Effect.die("unused"),
                  },
                  orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
                  textGeneration: {} as ProviderInstance["textGeneration"],
                };
              };
              const instances = [makeInstance("present", true), makeInstance("missing", false)];
              const rebuilt: Array<ReadonlyArray<ProviderInstanceId>> = [];
              const changes = yield* PubSub.unbounded<void>();
              const registry = yield* ProviderRegistry.ProviderRegistry.pipe(
                Effect.provide(
                  ProviderRegistry.layer.pipe(
                    Layer.provide(
                      Layer.mock(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator)({
                        rebuild: (ids) => Effect.sync(() => void rebuilt.push(ids)),
                      }),
                    ),
                    Layer.provideMerge(
                      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
                        getInstance: (id) =>
                          Effect.succeed(instances.find((i) => i.instanceId === id)),
                        listInstances: Effect.succeed(instances),
                        listUnavailable: Effect.succeed([]),
                        streamChanges: Stream.fromPubSub(changes),
                        subscribeChanges: PubSub.subscribe(changes),
                      }),
                    ),
                    Layer.provideMerge(
                      ServerConfig.layerTest(process.cwd(), {
                        prefix: "t3-provider-registry-path-",
                      }),
                    ),
                    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                  ),
                ),
              );

              yield* registry.refresh();

              assert.strictEqual(env.PATH, host.expectedPath);
              assert.deepStrictEqual(rebuilt, [[ProviderInstanceId.make("missing")]]);
            }).pipe(
              Effect.provideService(HostProcess.Platform, host.platform),
              Effect.provideService(HostProcess.Environment, env),
              Effect.provideService(WindowsShellEnvironment, () =>
                Effect.succeed({ PATH: "C:\\Windows;C:\\Tools" }),
              ),
            );
          }),
      );
    }

    it.effect("publishes a new label for an instance the registry kept live", () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("antigravity");
        const instanceId = ProviderInstanceId.make("account-a");
        let displayName = "Account A";
        const instance: ProviderInstance = {
          instanceId,
          driverKind: driver,
          continuationIdentity: { driverKind: driver, continuationKey: "antigravity:account-a" },
          get displayName() {
            return displayName;
          },
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: driver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.sync(() => ({
              instanceId,
              driver,
              displayName,
              status: "ready" as const,
              enabled: true,
              installed: true,
              auth: { status: "authenticated" as const },
              checkedAt: "1970-01-01T00:00:00.000Z",
              version: "1.0.0",
              models: [],
              slashCommands: [],
              skills: [],
            })),
            refresh: Effect.die("unused"),
            streamChanges: Stream.empty,
            bindUsageLimits: Effect.succeed(() => Effect.void),
            refreshAfterRedemption: Effect.die("unused"),
          },
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        };
        const changes = yield* PubSub.unbounded<void>();
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const services = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(
              Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
                getInstance: () => Effect.succeed(instance),
                listInstances: Effect.succeed([instance]),
                listUnavailable: Effect.succeed([]),
                streamChanges: Stream.fromPubSub(changes),
                subscribeChanges: PubSub.subscribe(changes),
              }),
            ),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-registry-label-" }),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ).pipe(Scope.provide(scope));
        const registry = yield* ProviderRegistry.ProviderRegistry.pipe(Effect.provide(services));
        const relabelled = yield* registry.streamChanges.pipe(
          Stream.filter((providers) => providers[0]?.displayName === "Account B"),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        displayName = "Account B";
        yield* PubSub.publish(changes, undefined);
        assert.isTrue(Option.isSome(yield* Fiber.join(relabelled)));
      }),
    );

    it.effect("reports a provider's mode limits, and none where it has no say", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        const limitsOf = (id: ProviderInstanceId) =>
          h.registry.runtimeModeLimits({ instanceId: id, scanCwd: "/workspace" });
        assert.deepEqual(yield* limitsOf(h.first.instance.instanceId), []);
        assert.deepEqual(yield* limitsOf(ProviderInstanceId.make("removed")), []);
        yield* Ref.set(h.instances, [
          {
            ...h.first.instance,
            runtimeModeLimitsForCwd: (cwd) =>
              Effect.succeed(
                cwd === "/workspace" ? [{ mode: "auto", reason: "project-settings" }] : [],
              ),
          },
        ]);
        assert.deepEqual(yield* limitsOf(h.first.instance.instanceId), [
          { mode: "auto", reason: "project-settings" },
        ]);
      }),
    );

    it.effect("rescans a requested cwd whose snapshot is still current", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        yield* h.seed("/workspace");
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["initial"]);
        yield* Queue.offer(h.first.rescans, "/workspace");
        const complete = yield* h.nextScan("/workspace");
        yield* complete("hook");
        yield* h.drainRescans;
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["hook"]);
        // Clients that fetched the old skills are told to fetch again.
        const scannedAt = (yield* h.registry.getProviders)[0]?.workspaceSnapshots?.find(
          (snapshot) => snapshot.cwd === "/workspace",
        )?.checkedAt;
        assert.isString(scannedAt);
        assert.equal(yield* h.rescannedAtOf, scannedAt);
      }),
    );

    it.effect("stamps a rescan whose awaited scan already published the change", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        yield* h.seed("/workspace");
        const ordinary = yield* h.refresh("/workspace", true).pipe(Effect.forkChild);
        const completeOrdinary = yield* h.nextScan("/workspace");
        yield* Queue.offer(h.first.rescans, "/workspace");
        yield* Queue.take(h.first.reports);
        // Let the consumer reach its wait on the running scan.
        yield* TestClock.adjust(0);
        yield* completeOrdinary("hook");
        yield* Fiber.join(ordinary);
        const completeRescan = yield* h.nextScan("/workspace");
        yield* completeRescan("hook");
        yield* h.drainRescans;
        assert.isString(yield* h.rescannedAtOf);
      }),
    );

    it.effect("stamps a rescan that changed only the directory's models", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        yield* h.seed("/workspace");
        yield* Queue.offer(h.first.rescans, "/workspace");
        const complete = yield* h.nextScan("/workspace");
        yield* complete("initial", [
          { slug: "vendor/live", name: "Live", isCustom: false, capabilities: null },
        ]);
        yield* h.drainRescans;
        assert.isString(yield* h.rescannedAtOf);
      }),
    );

    it.effect("leaves workspaceRescannedAt unset when a rescan changes nothing", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        yield* h.seed("/workspace");
        yield* Queue.offer(h.first.rescans, "/workspace");
        const complete = yield* h.nextScan("/workspace");
        yield* complete("initial");
        yield* h.drainRescans;
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["initial"]);
        assert.equal(yield* h.rescannedAtOf, undefined);
      }),
    );

    it.effect("starts no scan for a reported cwd nobody requested", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        yield* Queue.offer(h.first.rescans, "/unrequested");
        // The next scan being the barrier's shows the report started none.
        yield* h.drainRescans;
        assert.deepEqual(yield* h.skillsOf("/unrequested"), undefined);
      }),
    );

    it.effect("rescans after an initial scan in flight when the hook report arrives", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        const initial = yield* h.refresh("/workspace").pipe(Effect.forkChild);
        const completeInitial = yield* h.nextScan("/workspace");
        yield* Queue.offer(h.first.rescans, "/workspace");
        yield* Queue.take(h.first.reports);
        // Let the consumer reach its wait on the running scan.
        yield* TestClock.adjust(0);
        yield* completeInitial("initial");
        // The requesting client's reply is its only copy of the scan, so the rescan must not
        // supersede it.
        const reply = yield* Fiber.join(initial);
        assert.deepEqual(
          reply[0]?.workspaceSnapshots
            ?.find((s) => s.cwd === "/workspace")
            ?.skills?.map((s) => s.name),
          ["initial"],
        );
        const completeRescan = yield* h.nextScan("/workspace");
        yield* completeRescan("hook");
        yield* h.drainRescans;
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["hook"]);
      }),
    );

    it.effect("lets a fresh refresh started while a rescan waits keep its own result", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        const initial = yield* h.refresh("/workspace").pipe(Effect.forkChild);
        const completeInitial = yield* h.nextScan("/workspace");
        yield* Queue.offer(h.first.rescans, "/workspace");
        yield* Queue.take(h.first.reports);
        // Let the consumer reach its wait on the running scan.
        yield* TestClock.adjust(0);
        const fresh = yield* h.refresh("/workspace", true).pipe(Effect.forkChild);
        const completeFresh = yield* h.nextScan("/workspace");
        yield* completeInitial("initial");
        yield* completeFresh("fresh");
        yield* Fiber.join(initial);
        const reply = yield* Fiber.join(fresh);
        assert.deepEqual(
          reply[0]?.workspaceSnapshots
            ?.find((s) => s.cwd === "/workspace")
            ?.skills?.map((s) => s.name),
          ["fresh"],
        );
        // The rescan joins the fresh scan, so the next scan started is the barrier's.
        yield* h.drainRescans;
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["fresh"]);
      }),
    );

    it.effect("ignores a queued rescan from a replaced instance", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/workspace");
        const replacement = yield* h.makeInstance;
        const rebuilt = yield* h.registry.streamChanges.pipe(
          Stream.filter((providers) => providers[0]?.workspaceSnapshots === undefined),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Ref.set(h.instances, [replacement.instance]);
        yield* PubSub.publish(h.changes, undefined);
        yield* Fiber.join(rebuilt);
        yield* h.seed("/workspace");
        yield* h.seed("/barrier");
        // The forwarder pulls the second report only after queueing the first.
        yield* Queue.offerAll(h.first.rescans, ["/workspace", "/workspace"]);
        yield* Queue.take(h.first.reports);
        yield* Queue.take(h.first.reports);
        yield* Queue.offer(replacement.rescans, "/barrier");
        // A scan started for the stale report would come before the barrier's.
        const completeBarrier = yield* h.nextScan("/barrier");
        yield* completeBarrier("barrier");
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["initial"]);
      }),
    );

    it.effect("scans scanCwd and keys the workspace snapshot by cwd", () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex");
        const provider = {
          instanceId,
          driver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const scannedDirectories = yield* Ref.make<ReadonlyArray<string>>([]);
        const instance: ProviderInstance = {
          instanceId,
          driverKind: driver,
          continuationIdentity: { driverKind: driver, continuationKey: "codex:instance:codex" },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: driver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.succeed(provider),
            refresh: Effect.succeed(provider),
            streamChanges: Stream.empty,
            bindUsageLimits: Effect.succeed(() => Effect.void),
            refreshAfterRedemption: Effect.die("unused"),
          },
          snapshotForCwd: (directory) =>
            Ref.update(scannedDirectories, (directories) => [...directories, directory]).pipe(
              Effect.as({
                ...provider,
                skills: [{ name: "finalize", path: `${directory}/finalize`, enabled: true }],
              }),
            ),
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        };
        const layerInstanceRegistry = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (requestedId) =>
              Effect.succeed(requestedId === instanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
          },
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-scan-cwd-",
              }),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const providers = yield* registry.refreshWorkspaceSnapshot({
            instanceId,
            cwd: "/worktree",
            scanCwd: "/project",
          });
          assert.deepStrictEqual(yield* Ref.get(scannedDirectories), ["/project"]);
          assert.deepStrictEqual(
            providers[0]?.workspaceSnapshots
              ?.find((snapshot) => snapshot.cwd === "/worktree")
              ?.skills?.map((skill) => skill.path),
            ["/project/finalize"],
          );
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("publishes workspace skills while machine health is in error", () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex");
        const healthyProvider = {
          instanceId,
          driver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [COMPACT_SLASH_COMMAND],
          skills: [],
        } as const satisfies ServerProvider;
        const unhealthyProvider = {
          ...healthyProvider,
          status: "error",
          auth: { status: "unknown" },
          message: "Codex app-server provider probe failed: unauthorized (401).",
          slashCommands: [],
        } as const satisfies ServerProvider;
        const firstSkills = [{ name: "first", path: "/workspace/first/SKILL.md", enabled: true }];
        const laterSkills = [{ name: "later", path: "/workspace/later/SKILL.md", enabled: true }];
        const scanResult = yield* Ref.make<ProviderWorkspaceSnapshot>({
          ...healthyProvider,
          skills: firstSkills,
        });
        const instance: ProviderInstance = {
          instanceId,
          driverKind: driver,
          continuationIdentity: { driverKind: driver, continuationKey: "codex:instance:codex" },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: driver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.succeed(unhealthyProvider),
            refresh: Effect.succeed(unhealthyProvider),
            streamChanges: Stream.empty,
            bindUsageLimits: Effect.succeed(() => Effect.void),
            refreshAfterRedemption: Effect.die("unused"),
          },
          snapshotForCwd: () => Ref.get(scanResult),
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        };
        const layerInstanceRegistry = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (requestedId) =>
              Effect.succeed(requestedId === instanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
          },
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-unhealthy-workspace-",
              }),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const workspaceOf = Effect.map(
            registry.getProviders,
            (providers) => providers[0]?.workspaceSnapshots?.[0],
          );
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
          assert.deepStrictEqual((yield* workspaceOf)?.slashCommands, [COMPACT_SLASH_COMMAND]);

          yield* TestClock.adjust(PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS);
          yield* Ref.set(scanResult, { ...unhealthyProvider, skills: laterSkills });
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
          const unhealthy = yield* workspaceOf;
          assert.deepStrictEqual(unhealthy?.skills, laterSkills);
          assert.deepStrictEqual(unhealthy?.slashCommands, [COMPACT_SLASH_COMMAND]);
          assert.strictEqual(unhealthy?.slashCommandsPending, true);
          const provider = (yield* registry.getProviders)[0];
          assert.strictEqual(provider?.status, "error");
          assert.strictEqual(provider?.message, unhealthyProvider.message);

          yield* Ref.set(scanResult, { ...unhealthyProvider, skills: [] });
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
          assert.deepStrictEqual((yield* workspaceOf)?.skills, []);

          const discoveredCommand = { name: "review", description: "Review changes" };
          yield* Ref.set(scanResult, {
            ...unhealthyProvider,
            slashCommands: [discoveredCommand],
            slashCommandsPending: false,
          });
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
          const discovered = yield* workspaceOf;
          assert.deepStrictEqual(discovered?.slashCommands, [discoveredCommand]);
          assert.strictEqual(discovered?.slashCommandsPending, undefined);

          yield* TestClock.adjust(PROVIDER_WORKSPACE_SNAPSHOT_TTL_MS);
          yield* Ref.set(scanResult, { ...healthyProvider, skills: laterSkills });
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace" });
          const recovered = yield* workspaceOf;
          assert.deepStrictEqual(recovered?.skills, laterSkills);
          assert.deepStrictEqual(recovered?.slashCommands, [COMPACT_SLASH_COMMAND]);
          assert.strictEqual(recovered?.slashCommandsPending, undefined);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("rescans a folder whose model catalog could not be read before its TTL", () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("opencode");
        const instanceId = ProviderInstanceId.make("opencode");
        const machineModel = {
          slug: "opencode/big-pickle",
          name: "Big Pickle",
          isCustom: false,
          capabilities: null,
        } satisfies ServerProvider["models"][number];
        const projectModel = { ...machineModel, slug: "uni/medium-gpt", name: "Medium GPT" };
        const provider = {
          instanceId,
          driver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "2.0.0",
          models: [machineModel],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const machineProvider = yield* Ref.make<ServerProvider>(provider);
        const scanResult = yield* Ref.make<ProviderWorkspaceSnapshot>({
          ...provider,
          slashCommandsPending: false,
          workspaceModelsPending: true,
        });
        const instance: ProviderInstance = {
          instanceId,
          driverKind: driver,
          continuationIdentity: {
            driverKind: driver,
            continuationKey: "opencode:instance:opencode",
          },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: driver,
                  packageName: null,
                }),
              ),
            getSnapshot: Ref.get(machineProvider),
            refresh: Ref.get(machineProvider),
            streamChanges: Stream.empty,
            bindUsageLimits: Effect.succeed(() => Effect.void),
            refreshAfterRedemption: Effect.die("unused"),
          },
          snapshotForCwd: () => Ref.get(scanResult),
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        };
        const layerInstanceRegistry = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (requestedId) =>
              Effect.succeed(requestedId === instanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
          },
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-pending-workspace-models-",
              }),
            ),
            Layer.provideMerge(NodeServices.layer),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const workspaceOf = Effect.map(
            registry.getProviders,
            (providers) => providers[0]?.workspaceSnapshots?.[0],
          );
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/project" });
          const unread = yield* workspaceOf;
          assert.strictEqual(unread?.models, undefined);
          assert.strictEqual(unread?.modelsPending, true);

          const workspaceModels = [machineModel, projectModel];
          yield* Ref.set(scanResult, { ...provider, slashCommandsPending: false, workspaceModels });
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/project" });
          const recovered = yield* workspaceOf;
          assert.deepStrictEqual(recovered?.models, workspaceModels);
          assert.strictEqual(recovered?.modelsPending, undefined);

          // A fresh refresh whose machine models change still publishes the folder read it ran.
          const addedModel = { ...machineModel, slug: "opencode/new", name: "New" };
          const nextWorkspaceModels = [machineModel, addedModel, projectModel];
          yield* Ref.set(machineProvider, { ...provider, models: [machineModel, addedModel] });
          yield* Ref.set(scanResult, {
            ...provider,
            slashCommandsPending: false,
            workspaceModels: nextWorkspaceModels,
          });
          yield* registry.refreshWorkspaceSnapshot({ instanceId, cwd: "/project", fresh: true });
          const rescanned = yield* workspaceOf;
          assert.deepStrictEqual(rescanned?.models, nextWorkspaceModels);
          assert.strictEqual(rescanned?.modelsPending, undefined);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("shares one in-flight pass between concurrent untargeted refreshes", () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex");
        const provider = {
          instanceId,
          driver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const refreshCalls = yield* Ref.make(0);
        const probeStarted = yield* Deferred.make<void>();
        const releaseProbe = yield* Deferred.make<void>();
        const instances = [
          {
            instanceId,
            driverKind: driver,
            continuationIdentity: { driverKind: driver, continuationKey: "codex:instance:codex" },
            displayName: undefined,
            enabled: true,
            snapshot: {
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyProviderMaintenanceCapabilities({
                    provider: driver,
                    packageName: null,
                  }),
                ),
              getSnapshot: Effect.succeed(provider),
              refresh: Effect.gen(function* () {
                yield* Ref.update(refreshCalls, (count) => count + 1);
                yield* Deferred.succeed(probeStarted, undefined);
                yield* Deferred.await(releaseProbe);
                return provider;
              }),
              streamChanges: Stream.empty,
              bindUsageLimits: Effect.succeed(() => Effect.void),
              refreshAfterRedemption: Effect.die("unused"),
            },
            orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          },
        ] satisfies ReadonlyArray<ProviderInstance>;
        const instanceRegistryLayer = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (requestedId) =>
              Effect.succeed(instances.find((instance) => instance.instanceId === requestedId)),
            listInstances: Effect.succeed(instances),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
          },
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(instanceRegistryLayer),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-shared-refresh-",
              }),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const first = yield* registry.refresh().pipe(Effect.forkChild);
          yield* Deferred.await(probeStarted);
          const second = yield* registry.refresh().pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(refreshCalls), 1);
          yield* Deferred.succeed(releaseProbe, undefined);
          expect(yield* Fiber.join(first)).toEqual([expect.objectContaining(provider)]);
          expect(yield* Fiber.join(second)).toEqual([expect.objectContaining(provider)]);
          assert.strictEqual(yield* Ref.get(refreshCalls), 1);

          yield* registry.refresh();
          assert.strictEqual(yield* Ref.get(refreshCalls), 2);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("ignores a probe from an instance that settings replaced mid-refresh", () =>
      Effect.gen(function* () {
        const scenario = Effect.fn(function* (
          probeFails: boolean,
          run: (
            registry: ProviderRegistry.ProviderRegistry["Service"],
          ) => Effect.Effect<ReadonlyArray<ServerProvider>>,
        ) {
          const driver = ProviderDriverKind.make("codex");
          const instanceId = ProviderInstanceId.make("codex");
          const provider = {
            instanceId,
            driver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-06-10T00:00:00.000Z",
            version: "2.0.0",
            models: [],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const retiredProbe = {
            ...provider,
            status: "error",
            installed: false,
            version: "1.0.0",
            message: "Codex CLI is not installed.",
          } as const satisfies ServerProvider;
          const probeStarted = yield* Deferred.make<void>();
          const releaseProbe = yield* Deferred.make<void>();
          const makeInstance = (snapshot: ServerProvider, refresh: Effect.Effect<void>) =>
            ({
              instanceId,
              driverKind: driver,
              continuationIdentity: { driverKind: driver, continuationKey: "codex:instance:codex" },
              displayName: undefined,
              enabled: true,
              snapshot: {
                resolveMaintenance: () =>
                  Effect.succeed(
                    makeManualOnlyProviderMaintenanceCapabilities({
                      provider: driver,
                      packageName: null,
                    }),
                  ),
                getSnapshot: Effect.succeed(snapshot),
                refresh: Effect.as(refresh, snapshot),
                streamChanges: Stream.empty,
                bindUsageLimits: Effect.succeed(() => Effect.void),
                refreshAfterRedemption: Effect.die("unused"),
              },
              orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
              textGeneration: {} as ProviderInstance["textGeneration"],
            }) satisfies ProviderInstance;
          const retiredInstance = makeInstance(
            retiredProbe,
            Deferred.succeed(probeStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseProbe)),
              Effect.andThen(probeFails ? Effect.die(new Error("probe failed")) : Effect.void),
            ),
          );
          const rebuiltInstance = makeInstance(provider, Effect.void);
          const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([retiredInstance]);
          const changes = yield* PubSub.unbounded<void>();
          const instanceRegistryLayer = Layer.succeed(
            ProviderInstanceRegistry.ProviderInstanceRegistry,
            {
              getInstance: (requestedId) =>
                Ref.get(instances).pipe(
                  Effect.map((current) =>
                    current.find((instance) => instance.instanceId === requestedId),
                  ),
                ),
              listInstances: Ref.get(instances),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: PubSub.subscribe(changes),
            },
          );
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistry.layer.pipe(
              Layer.provide(layerUnusedMutator),
              Layer.provideMerge(instanceRegistryLayer),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-retired-refresh-",
                }),
              ),
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ).pipe(Scope.provide(scope));

          return yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            // Subscribed before the rebuild: a pull would subscribe only at its first pull.
            const rebuiltPublished = yield* registry.streamChanges.pipe(
              Stream.filter((providers) => providers[0]?.version === provider.version),
              Stream.runHead,
              Effect.forkChild({ startImmediately: true }),
            );
            const refresh = yield* run(registry).pipe(Effect.forkChild);
            yield* Deferred.await(probeStarted);
            yield* Ref.set(instances, [rebuiltInstance]);
            yield* PubSub.publish(changes, undefined);
            assert.isTrue(Option.isSome(yield* Fiber.join(rebuiltPublished)));
            yield* Deferred.succeed(releaseProbe, undefined);
            return {
              provider,
              result: yield* Fiber.join(refresh),
              providers: yield* registry.getProviders,
            };
          }).pipe(Effect.provide(runtimeServices));
        });
        const driver = ProviderDriverKind.make("codex");
        const instanceId = ProviderInstanceId.make("codex");

        const manual = yield* scenario(false, (registry) => registry.refresh());
        expect(manual.result).toEqual([expect.objectContaining(manual.provider)]);
        expect(manual.providers).toEqual([expect.objectContaining(manual.provider)]);

        // Neither the retired probe's failure nor its cached row can stand in for the replacement.
        for (const probeFails of [true, false]) {
          const afterUpdate = yield* scenario(probeFails, (registry) =>
            registry.refreshAfterUpdate(driver, instanceId),
          );
          expect(afterUpdate.result).toEqual([]);
          expect(afterUpdate.providers).toEqual([expect.objectContaining(afterUpdate.provider)]);
        }
      }),
    );
    it.effect("keeps an enriched snapshot that streams in before a manual refresh returns", () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("acpRegistry");
        const instanceId = ProviderInstanceId.make("gemini");
        const initialProvider = {
          instanceId,
          driver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const pendingProvider = {
          ...initialProvider,
          status: "warning",
          auth: { status: "unknown" },
          checkedAt: "2026-06-10T00:01:00.000Z",
          message: "Checking ACP authentication, models, and commands in the background...",
        } as const satisfies ServerProvider;
        const enrichedProvider = {
          ...initialProvider,
          status: "error",
          auth: { status: "unauthenticated" },
          checkedAt: "2026-06-10T00:01:01.000Z",
          message: "Sign in to Gemini to use this agent.",
        } as const satisfies ServerProvider;
        const snapshotRef = yield* Ref.make<ServerProvider>(initialProvider);
        const changes = yield* PubSub.unbounded<ServerProvider>();
        const publishSnapshot = (provider: ServerProvider) =>
          Ref.set(snapshotRef, provider).pipe(Effect.andThen(PubSub.publish(changes, provider)));
        const releaseRefresh = yield* Deferred.make<void>();
        const instance = {
          instanceId,
          driverKind: driver,
          continuationIdentity: { driverKind: driver, continuationKey: "acpRegistry:gemini" },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: driver,
                  packageName: null,
                }),
              ),
            getSnapshot: Ref.get(snapshotRef),
            // Like a managed provider: publish the probe, let enrichment publish its result,
            // then return the probe after a slow tail such as ACP's refreshMethods.
            refresh: Effect.gen(function* () {
              yield* publishSnapshot(pendingProvider);
              yield* publishSnapshot(enrichedProvider);
              yield* Deferred.await(releaseRefresh);
              return pendingProvider;
            }),
            streamChanges: Stream.fromPubSub(changes),
            bindUsageLimits: Effect.succeed(() => Effect.void),
            refreshAfterRedemption: Effect.die("unused"),
          },
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        } satisfies ProviderInstance;
        const instanceRegistryLayer = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (requestedId) =>
              Effect.succeed(requestedId === instanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
          },
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(instanceRegistryLayer),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-enriched-refresh-",
              }),
            ),
            Layer.provideMerge(NodeServices.layer),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const config = yield* ServerConfig.ServerConfig;
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId,
          });
          expect(yield* registry.getProviders).toEqual([expect.objectContaining(initialProvider)]);

          const enrichedObserved = yield* awaitPersistedProvider(
            registry,
            enrichedProvider.checkedAt,
          );
          const refreshed = yield* registry.refreshInstance(instanceId).pipe(Effect.forkChild);
          yield* Fiber.join(enrichedObserved);
          yield* Deferred.succeed(releaseRefresh, undefined);
          const returned = yield* Fiber.join(refreshed);

          const enriched = {
            status: enrichedProvider.status,
            auth: enrichedProvider.auth,
            message: enrichedProvider.message,
            checkedAt: enrichedProvider.checkedAt,
          };
          expect(
            yield* registry.getProviders,
            "getProviders should hold the enriched snapshot, not the stale pending one refresh returned",
          ).toEqual([expect.objectContaining(enriched)]);
          expect(returned).toEqual([expect.objectContaining(enriched)]);
          expect(yield* readProviderStatusCache(filePath)).toEqual(
            expect.objectContaining(enriched),
          );
        }).pipe(Effect.provide(runtimeServices));
      }),
    );
    it.effect.each(["verified", "rotated", "saved login"] as const)(
      "only restores streamed Claude usage through a failed first probe for the active login (%s)",
      (ownership) =>
        Effect.gen(function* () {
          const pending: ServerProvider = {
            instanceId: ProviderInstanceId.make("claude-token"),
            driver: ProviderDriverKind.make("claudeAgent"),
            expectedRateWindows: ["five_hour", "seven_day"],
            status: "warning",
            enabled: true,
            installed: false,
            auth: { status: "unknown" },
            checkedAt: "2026-09-04T19:01:00.000Z",
            version: null,
            models: [],
            slashCommands: [],
            skills: [],
          };
          const observedAt = "2026-09-04T18:59:00.000Z";
          const fingerprint = "provisional:" + "a".repeat(64);
          const limits = {
            ...(ownership === "saved login"
              ? { accountKey: "saved-login" }
              : { credentialFingerprint: fingerprint }),
            checkedAt: "2026-09-04T19:00:00.000Z",
            streamOnly: true,
            windows: [
              { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 41, observedAt },
            ],
            overage: { enabled: false, inUse: false, status: "rejected" },
            overageObservedAt: observedAt,
          } as const;
          const cached: ServerProvider = {
            ...pending,
            status: "ready",
            installed: true,
            checkedAt: limits.checkedAt,
            auth: { status: "authenticated", funding: "included", fundingScope: "workspace" },
            models: [
              {
                slug: "opus",
                name: "Opus",
                isCustom: false,
                capabilities: null,
                funding: "included",
              },
            ],
            usageLimits: {
              ...limits,
              usageAllowed: true,
              credits: { unlimited: true },
              creditsObservedAt: observedAt,
              resetCredits: { availableCount: 1 },
            },
          };
          const active = ownership === "rotated" ? "provisional:" + "b".repeat(64) : fingerprint;
          const snapshot = yield* Ref.make(pending);
          const services = yield* buildRegistryOverSnapshot(snapshot, {
            cached,
            confirmCredentialOwner: (fingerprint) => Effect.succeed(fingerprint === active),
          });
          const registry = yield* ProviderRegistry.ProviderRegistry.pipe(Effect.provide(services));
          const [booted] = yield* registry.getProviders;
          assert.isUndefined(booted?.auth.funding);
          assert.isUndefined(booted?.auth.fundingScope);
          assert.isUndefined(booted?.models[0]?.funding);
          assert.deepStrictEqual(
            booted?.usageLimits,
            ownership === "verified" ? limits : undefined,
          );

          const failed = {
            checkedAt: "2026-09-04T19:02:00.000Z",
            windows: [],
            ...(ownership === "saved login"
              ? { accountKey: "saved-login" }
              : { credentialFingerprint: active }),
            unavailable: { reason: "probeFailed" },
          } as const;
          yield* Ref.set(snapshot, {
            ...pending,
            checkedAt: failed.checkedAt,
            status: "ready",
            installed: true,
            auth: { status: "authenticated" },
            usageLimits: failed,
          });
          const [refreshed] = yield* registry.refreshInstance(pending.instanceId);
          assert.deepStrictEqual(refreshed?.usageLimits, ownership === "rotated" ? failed : limits);
          const observed = yield* registry.observeAutoStartAccount!(pending.instanceId);
          assert.deepStrictEqual(observed?.usageLimits, ownership === "rotated" ? failed : limits);
        }),
    );

    it.effect("shares a custom adapter's stale quota refresh across bounded waits", () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("custom-quota");
        const instanceId = ProviderInstanceId.make("custom-quota");
        const old = decodeServerProvider({
          instanceId,
          driver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "1.0.0",
          models: [{ slug: "default", name: "Default", isCustom: false, capabilities: null }],
        });
        const fresh = {
          ...old,
          usageLimits: {
            checkedAt: old.checkedAt,
            windows: [{ id: "quota", kind: "other", label: "Quota", usedPercent: 40 }],
          },
        } as const satisfies ServerProvider;
        const snapshot = yield* Ref.make(old);
        const reads = yield* Ref.make(0);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const instance = {
          instanceId,
          driverKind: driver,
          continuationIdentity: { driverKind: driver, continuationKey: "custom-quota" },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () => Effect.die("usage refresh does not need maintenance"),
            getSnapshot: Ref.get(snapshot),
            refresh: Effect.die("usage refresh should use the dedicated quota reader"),
            refreshUsage: Effect.gen(function* () {
              yield* Ref.update(reads, (count) => count + 1);
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
              yield* Ref.set(snapshot, fresh);
            }),
            streamChanges: Stream.empty,
            bindUsageLimits: Effect.succeed(() => Effect.void),
            refreshAfterRedemption: Effect.die("unused"),
          },
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        } satisfies ProviderInstance;
        const withoutLocalMeter: ServerProvider = {
          ...old,
          instanceId: ProviderInstanceId.make("custom-unmetered"),
          usageLimits: {
            checkedAt: old.checkedAt,
            windows: [],
            unavailable: { reason: "unsupported" },
          },
        };
        const signedOut: ServerProvider = {
          ...old,
          instanceId: ProviderInstanceId.make("custom-signed-out"),
          auth: { status: "unauthenticated" },
        };
        const instances = [
          instance,
          ...[withoutLocalMeter, signedOut].map((provider) => ({
            ...instance,
            instanceId: provider.instanceId,
            snapshot: { ...instance.snapshot, getSnapshot: Effect.succeed(provider) },
          })),
        ];
        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const read = (waitMs: number) =>
            registry.refreshUsageIfStale({
              instanceIds: instances.map((entry) => entry.instanceId),
              staleObservations: (provider) =>
                provider.usageLimits?.windows.length ? [] : ["account"],
              waitMs,
            });
          const first = yield* read(1_000).pipe(Effect.forkChild);
          yield* Deferred.await(started);
          const second = yield* read(2_000).pipe(Effect.forkChild({ startImmediately: true }));
          const readMeter = (id: string, since = old.checkedAt) =>
            registry.refreshUsageIfStale({
              instanceIds: [instanceId],
              staleObservations: ({ usageLimits }) => {
                const fresh = usageLimits?.windows.some(
                  (window) =>
                    window.id === id && (window.observedAt ?? usageLimits.checkedAt) >= since,
                );
                return fresh ? [] : [id];
              },
              waitMs: 2_000,
            });
          const weekly = yield* readMeter("weekly").pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          const quota = yield* readMeter("quota").pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* TestClock.adjust("1 second");
          expect(yield* Fiber.join(first)).toContainEqual(expect.objectContaining(old));

          yield* Deferred.succeed(release, undefined);
          expect(yield* Fiber.join(second)).toContainEqual(expect.objectContaining(fresh));
          yield* Fiber.join(weekly);
          yield* Fiber.join(quota);
          expect(yield* read(1_000)).toContainEqual(expect.objectContaining(fresh));
          yield* readMeter("weekly");
          expect(yield* Ref.get(reads)).toBe(1);
          yield* readMeter("quota", "2026-06-10T01:00:00.000Z");
          expect(yield* Ref.get(reads)).toBe(2);
          yield* readMeter("session");
          yield* readMeter("weekly");
          yield* readMeter("session");
          expect(yield* Ref.get(reads)).toBe(3);
          yield* TestClock.adjust("10 minutes");
          yield* readMeter("weekly");
          expect(yield* Ref.get(reads)).toBe(4);
        }).pipe(
          Effect.provide(
            ProviderRegistry.layer.pipe(
              Layer.provide(layerUnusedMutator),
              Layer.provide(
                Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
                  getInstance: (id) =>
                    Effect.succeed(instances.find((entry) => entry.instanceId === id)),
                  listInstances: Effect.succeed(instances),
                  listUnavailable: Effect.succeed([]),
                  streamChanges: Stream.empty,
                  subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
                }),
              ),
              Layer.provide(
                ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-registry-quota-" }),
              ),
              Layer.provide(NodeServices.layer),
            ),
          ),
        );
      }),
    );

    it.effect("persists the merged snapshot when a live update has empty models", () =>
      Effect.gen(function* () {
        const cursorDriver = ProviderDriverKind.make("cursor");
        const cursorInstanceId = ProviderInstanceId.make("cursor");
        const initialProvider = {
          instanceId: cursorInstanceId,
          driver: cursorDriver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-14T00:00:00.000Z",
          version: "2026.04.09-f2b0fcd",
          models: [
            {
              slug: "claude-opus-4-6",
              name: "Opus 4.6",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [
                  selectDescriptor("reasoning", "Reasoning", [
                    { id: "high", label: "High", isDefault: true },
                  ]),
                ],
              }),
            },
          ],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const refreshedProvider = {
          ...initialProvider,
          status: "warning",
          checkedAt: "2026-04-14T00:01:00.000Z",
          models: [],
        } satisfies ServerProvider;
        const changes = yield* PubSub.unbounded<ServerProvider>();
        const instance = {
          instanceId: cursorInstanceId,
          driverKind: cursorDriver,
          continuationIdentity: {
            driverKind: cursorDriver,
            continuationKey: "cursor:instance:cursor",
          },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: cursorDriver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.succeed(initialProvider),
            refresh: Effect.succeed(refreshedProvider),
            streamChanges: Stream.fromPubSub(changes),
            bindUsageLimits: Effect.succeed(() => Effect.void),
            refreshAfterRedemption: Effect.die("unused"),
          },
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        } satisfies ProviderInstance;
        const layerInstanceRegistry = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (instanceId) =>
              Effect.succeed(instanceId === cursorInstanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
              PubSub.subscribe(pubsub),
            ),
          },
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-merged-persist-",
              }),
            ),
            Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const config = yield* ServerConfig.ServerConfig;
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: cursorInstanceId,
          });

          assert.deepStrictEqual((yield* registry.getProviders)[0]?.models, [
            ...initialProvider.models,
          ]);
          const persisted = yield* awaitPersistedProvider(registry, refreshedProvider.checkedAt);
          yield* PubSub.publish(changes, refreshedProvider);
          yield* Fiber.join(persisted);
          const cachedProvider = yield* readProviderStatusCache(filePath);

          assert.deepStrictEqual(
            cachedProvider,
            withBundledCompatibility({
              ...refreshedProvider,
              models: [...initialProvider.models],
              modelsRetained: true,
            }),
          );
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("streams the terminal update state when it lands during a slow cache write", () =>
      Effect.gen(function* () {
        const claudeDriver = ProviderDriverKind.make("claude");
        const claudeInstanceId = ProviderInstanceId.make("claude");
        const initialProvider = {
          instanceId: claudeInstanceId,
          driver: claudeDriver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-14T00:00:00.000Z",
          version: "2.1.300",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const verifyingProvider = { ...initialProvider, checkedAt: "2026-04-14T00:01:00.000Z" };
        const laterProvider = { ...initialProvider, checkedAt: "2026-04-14T00:02:00.000Z" };
        const changes = yield* PubSub.unbounded<ServerProvider>();
        const instance = {
          instanceId: claudeInstanceId,
          driverKind: claudeDriver,
          continuationIdentity: {
            driverKind: claudeDriver,
            continuationKey: "claude:instance:claude",
          },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: claudeDriver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.succeed(initialProvider),
            refresh: Effect.succeed(initialProvider),
            streamChanges: Stream.fromPubSub(changes),
            bindUsageLimits: Effect.succeed(() => Effect.void),
            refreshAfterRedemption: Effect.die("unused"),
          },
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        } satisfies ProviderInstance;
        const layerInstanceRegistry = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (instanceId) =>
              Effect.succeed(instanceId === claudeInstanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
              PubSub.subscribe(pubsub),
            ),
          },
        );
        const writeStarted = yield* Deferred.make<void>();
        const releaseWrite = yield* Deferred.make<void>();
        const gatedCachePath = yield* Ref.make<string | undefined>(undefined);
        const layerGatedFileSystem = Layer.effect(
          FileSystem.FileSystem,
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            return {
              ...fileSystem,
              rename: (from, to) =>
                Ref.modify(gatedCachePath, (path) =>
                  path === to ? [true, undefined] : [false, path],
                ).pipe(
                  Effect.flatMap((gated) =>
                    gated
                      ? Deferred.succeed(writeStarted, undefined).pipe(
                          Effect.andThen(Deferred.await(releaseWrite)),
                        )
                      : Effect.void,
                  ),
                  Effect.andThen(fileSystem.rename(from, to)),
                ),
            } satisfies FileSystem.FileSystem;
          }),
        ).pipe(Layer.provide(NodeServices.layer));
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-update-state-race-",
              }),
            ),
            Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
            Layer.provideMerge(layerGatedFileSystem),
            Layer.provideMerge(NodeServices.layer),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const config = yield* ServerConfig.ServerConfig;
          const running = {
            status: "running",
            startedAt: "2026-04-14T00:00:30.000Z",
            finishedAt: null,
            message: "Verifying the installed version",
            output: null,
          } as const;
          const unchanged = {
            ...running,
            status: "unchanged",
            finishedAt: "2026-04-14T00:01:30.000Z",
            message:
              "Update command completed, but T3.CodeShip still detects an outdated provider version.",
          } as const;
          yield* registry.setProviderMaintenanceActionState({
            instanceId: claudeInstanceId,
            action: "update",
            state: running,
          });
          const streamed = yield* registry.streamChanges.pipe(
            Stream.takeUntil((providers) =>
              providers.some((provider) => provider.checkedAt === laterProvider.checkedAt),
            ),
            Stream.runCollect,
            Effect.forkScoped({ startImmediately: true }),
          );

          yield* Ref.set(
            gatedCachePath,
            yield* resolveProviderStatusCachePath({
              cacheDir: config.providerStatusCacheDir,
              instanceId: claudeInstanceId,
            }),
          );
          yield* PubSub.publish(changes, verifyingProvider);
          yield* Deferred.await(writeStarted);
          yield* registry.setProviderMaintenanceActionState({
            instanceId: claudeInstanceId,
            action: "update",
            state: unchanged,
          });
          yield* Deferred.succeed(releaseWrite, undefined);
          // The snapshot stream is consumed in order, so this lands after the slow write publishes.
          yield* PubSub.publish(changes, laterProvider);

          const updateStateOf = (providers: ReadonlyArray<ServerProvider> | undefined) =>
            providers?.find((provider) => provider.instanceId === claudeInstanceId)?.updateState;
          const beforeLater = (yield* Fiber.join(streamed)).slice(0, -1);
          assert.deepStrictEqual(updateStateOf(yield* registry.getProviders), unchanged);
          assert.deepStrictEqual(
            updateStateOf(beforeLater.at(-1)),
            unchanged,
            "the last streamed providers before the next snapshot should carry the terminal update state",
          );
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect(
      "persists authoritative OpenCode removals without resurrecting them on a failed live refresh",
      () =>
        Effect.gen(function* () {
          const openCodeDriver = ProviderDriverKind.make("opencode");
          const openCodeInstanceId = ProviderInstanceId.make("opencode");
          const initialProvider = {
            instanceId: openCodeInstanceId,
            driver: openCodeDriver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: "2026-07-17T00:00:00.000Z",
            version: "1.0.0",
            models: [
              {
                slug: "github/gpt-5",
                name: "GPT-5",
                subProvider: "GitHub",
                isCustom: false,
                capabilities: null,
              },
              {
                slug: "removed-plugin/model",
                name: "Removed Plugin Model",
                subProvider: "Removed Plugin",
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const authoritativeProvider = {
            ...initialProvider,
            checkedAt: "2026-07-17T00:01:00.000Z",
            models: [initialProvider.models[0]!],
          } satisfies ServerProvider;
          const failedProvider = {
            ...authoritativeProvider,
            status: "error",
            auth: { status: "unknown" },
            checkedAt: "2026-07-17T00:02:00.000Z",
            models: [],
            message: "Failed to refresh OpenCode models.",
          } satisfies ServerProvider;
          const changes = yield* PubSub.unbounded<ServerProvider>();
          const instance = {
            instanceId: openCodeInstanceId,
            driverKind: openCodeDriver,
            continuationIdentity: {
              driverKind: openCodeDriver,
              continuationKey: "opencode:instance:opencode",
            },
            displayName: undefined,
            enabled: true,
            snapshot: {
              resolveMaintenance: () =>
                Effect.succeed(
                  makeManualOnlyProviderMaintenanceCapabilities({
                    provider: openCodeDriver,
                    packageName: null,
                  }),
                ),
              getSnapshot: Effect.succeed(initialProvider),
              refresh: Effect.succeed(authoritativeProvider),
              streamChanges: Stream.fromPubSub(changes),
              bindUsageLimits: Effect.succeed(() => Effect.void),
              refreshAfterRedemption: Effect.die("unused"),
            },
            orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          } satisfies ProviderInstance;
          const layerInstanceRegistry = Layer.succeed(
            ProviderInstanceRegistry.ProviderInstanceRegistry,
            {
              getInstance: (instanceId) =>
                Effect.succeed(instanceId === openCodeInstanceId ? instance : undefined),
              listInstances: Effect.succeed([instance]),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
                PubSub.subscribe(pubsub),
              ),
            },
          );
          const scope = yield* Scope.make();
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
          const runtimeServices = yield* Layer.build(
            ProviderRegistry.layer.pipe(
              Layer.provide(layerUnusedMutator),
              Layer.provideMerge(layerInstanceRegistry),
              Layer.provideMerge(
                ServerConfig.layerTest(process.cwd(), {
                  prefix: "t3-provider-registry-opencode-authoritative-persist-",
                }),
              ),
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ).pipe(Scope.provide(scope));

          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            const config = yield* ServerConfig.ServerConfig;
            const filePath = yield* resolveProviderStatusCachePath({
              cacheDir: config.providerStatusCacheDir,
              instanceId: openCodeInstanceId,
            });

            const authoritativePersisted = yield* awaitPersistedProvider(
              registry,
              authoritativeProvider.checkedAt,
            );
            yield* PubSub.publish(changes, authoritativeProvider);
            yield* Fiber.join(authoritativePersisted);
            let cachedProvider = yield* readProviderStatusCache(filePath);

            assert.deepStrictEqual(cachedProvider?.models, [authoritativeProvider.models[0]!]);

            const failedPersisted = yield* awaitPersistedProvider(
              registry,
              failedProvider.checkedAt,
            );
            yield* PubSub.publish(changes, failedProvider);
            yield* Fiber.join(failedPersisted);
            cachedProvider = yield* readProviderStatusCache(filePath);

            assert.deepStrictEqual(cachedProvider?.models, [authoritativeProvider.models[0]!]);
            assert.deepStrictEqual((yield* registry.getProviders)[0]?.models, [
              authoritativeProvider.models[0]!,
            ]);
          }).pipe(Effect.provide(runtimeServices));
        }),
    );

    it.effect("allows a fresh Codex account check but never a cached login", () =>
      Effect.gen(function* () {
        const codexDriver = ProviderDriverKind.make("codex");
        const codexInstanceId = ProviderInstanceId.make("codex");
        const cachedProvider = {
          instanceId: codexInstanceId,
          driver: codexDriver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-04-29T10:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        let refresh: Effect.Effect<ServerProvider> = Effect.die(
          new Error("simulated refresh failure"),
        );
        const instance = {
          autoStartAccountTimeoutMs: 60_000,
          instanceId: codexInstanceId,
          driverKind: codexDriver,
          continuationIdentity: {
            driverKind: codexDriver,
            continuationKey: "codex:instance:codex",
          },
          displayName: undefined,
          enabled: true,
          snapshot: {
            resolveMaintenance: () =>
              Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: codexDriver,
                  packageName: null,
                }),
              ),
            getSnapshot: Effect.succeed(cachedProvider),
            refresh: Effect.suspend(() => refresh),
            streamChanges: Stream.empty,
            bindUsageLimits: Effect.succeed(() => Effect.void),
            refreshAfterRedemption: Effect.die("unused"),
          },
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        } satisfies ProviderInstance;
        const layerInstanceRegistry = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (instanceId) =>
              Effect.succeed(instanceId === codexInstanceId ? instance : undefined),
            listInstances: Effect.succeed([instance]),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
              PubSub.subscribe(pubsub),
            ),
          },
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provideMerge(layerInstanceRegistry),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-provider-registry-refresh-failure-",
              }),
            ),
            Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;

          assert.deepStrictEqual(yield* registry.getProviders, [
            withBundledCompatibility(cachedProvider),
          ]);
          assert.deepStrictEqual(yield* registry.refresh(codexDriver), [
            withBundledCompatibility(cachedProvider),
          ]);
          assert.deepStrictEqual(yield* registry.refreshInstance(codexInstanceId), [
            withBundledCompatibility(cachedProvider),
          ]);
          assert.isNull(yield* registry.observeAutoStartAccount!(codexInstanceId));
          const observe = registry.observeAutoStartAccount!(codexInstanceId);
          refresh = Effect.never;
          const stalled = yield* observe.pipe(Effect.forkChild);
          yield* TestClock.adjust("60 seconds");
          assert.isDefined(stalled.pollUnsafe());
          assert.isNull(yield* Fiber.join(stalled));

          refresh = Effect.succeed({ ...cachedProvider, version: "2.0.0" }).pipe(
            Effect.delay("12 seconds"),
          );
          const observation = yield* observe.pipe(Effect.forkChild);
          yield* TestClock.adjust("12 seconds");
          assert.equal((yield* Fiber.join(observation))?.version, "2.0.0");
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    describe("update results across refreshes", () => {
      const instanceId = ProviderInstanceId.make("codex");

      it.effect.each([
        { status: "unchanged", advisory: "current", retired: true },
        { status: "failed", advisory: "current", retired: true },
        { status: "unchanged", advisory: "behind_latest", retired: false },
        { status: "failed", advisory: "behind_latest", retired: false },
        // The probe publishes `unknown` until the latest-version check lands.
        { status: "unchanged", advisory: "unknown", retired: false },
        { status: "queued", advisory: "current", retired: false },
        { status: "running", advisory: "current", retired: false },
        { status: "succeeded", advisory: "current", retired: false },
        { status: "failed", advisory: "unknown", retired: false },
      ] as const)(
        "a $status update result is retired: $retired when a refresh reports the provider $advisory",
        ({ status, advisory, retired }) =>
          Effect.gen(function* () {
            const snapshot = yield* Ref.make<ServerProvider>(codexUpdateSnapshot("behind_latest"));
            const runtimeServices = yield* buildRegistryOverSnapshot(snapshot);

            yield* Effect.gen(function* () {
              const registry = yield* ProviderRegistry.ProviderRegistry;
              const state = makeUpdateState(status);
              yield* registry.setProviderMaintenanceActionState({
                instanceId,
                action: "update",
                state,
              });
              yield* Ref.set(snapshot, codexUpdateSnapshot(advisory));

              const [refreshed] = yield* registry.refresh(ProviderDriverKind.make("codex"));

              expect(refreshed?.updateState).toEqual(retired ? undefined : state);
            }).pipe(Effect.provide(runtimeServices));
          }),
      );

      it.effect.each(["failed", "unchanged"] as const)(
        "keeps a %s recommended-version install after a current refresh",
        (status) =>
          Effect.gen(function* () {
            const snapshot = yield* Ref.make<ServerProvider>(codexUpdateSnapshot("current"));
            const runtimeServices = yield* buildRegistryOverSnapshot(snapshot);
            yield* Effect.gen(function* () {
              const registry = yield* ProviderRegistry.ProviderRegistry;
              const state = makeUpdateState(status);
              const input = {
                instanceId,
                action: "update" as const,
                state,
                targetVersion: "0.9.0",
              };
              yield* registry.setProviderMaintenanceActionState(input);
              const [refreshed] = yield* registry.refresh(ProviderDriverKind.make("codex"));
              expect(refreshed?.updateState).toEqual(state);
            }).pipe(Effect.provide(runtimeServices));
          }),
      );
    });

    it.effect("re-probes when settings change the codex binaryPath", () =>
      Effect.gen(function* () {
        const firstMissing = `t3code_codex_first_`;
        const secondMissing = `t3code_codex_second_`;
        const spawnedCommands: Array<string> = [];
        const secondProbeStarted = yield* Deferred.make<void>();
        const releaseSecondProbe = yield* Deferred.make<void>();
        const allowLazySettingsStream = yield* Deferred.make<void>();
        const mutableServerSettings = yield* makeMutableServerSettingsService(
          decodeServerSettings(
            deepMerge(encodedDefaultServerSettings, {
              providerInstances: {
                ...disabledDefaultSlots("claudeAgent", "cursor", "grok", "opencode"),
                [ProviderInstanceId.make("codex")]: {
                  driver: ProviderDriverKind.make("codex"),
                  enabled: true,
                  config: { binaryPath: firstMissing },
                },
              },
            }),
          ),
        );
        const serverSettings = {
          ...mutableServerSettings,
          streamChanges: Stream.unwrap(
            Deferred.await(allowLazySettingsStream).pipe(
              Effect.as(mutableServerSettings.streamChanges),
            ),
          ),
        } satisfies ServerSettingsModule.ServerSettingsService["Service"];
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const layerProviderRegistry = layerHydratedProviderRegistry(serverSettings).pipe(
          Layer.updateService(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
            ChildProcessSpawner.make((command) => {
              if (command._tag !== "StandardCommand") return spawner.spawn(command);
              spawnedCommands.push(command.command);
              const beforeSpawn =
                command.command === secondMissing
                  ? Deferred.succeed(secondProbeStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseSecondProbe)),
                    )
                  : Effect.void;
              return beforeSpawn.pipe(
                Effect.andThen(
                  Effect.fail(
                    PlatformError.systemError({
                      _tag: "NotFound",
                      module: "ChildProcess",
                      method: "spawn",
                      pathOrDescriptor: command.command,
                    }),
                  ),
                ),
              );
            }),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const runtimeServices = yield* Layer.build(layerProviderRegistry).pipe(
          Scope.provide(scope),
        );

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const codexSnapshots = registry.streamChanges.pipe(
            Stream.map((providers) =>
              providers.find((provider) => provider.instanceId === "codex"),
            ),
            Stream.filter((provider): provider is ServerProvider => provider !== undefined),
          );
          // A pull subscribes only when first pulled, so a snapshot published before then is lost.
          // One collector subscribes before anything below can publish.
          const snapshots = yield* Queue.unbounded<ServerProvider, Cause.Done>();
          yield* Effect.forkScoped(Stream.runIntoQueue(codexSnapshots, snapshots), {
            startImmediately: true,
          });
          yield* Effect.yieldNow;
          const nextCodex = Effect.fnUntraced(function* (
            matches: (provider: ServerProvider) => boolean,
          ) {
            while (true) {
              const provider = yield* Queue.take(snapshots);
              if (matches(provider)) return provider;
            }
          });
          const isError = (provider: ServerProvider) => provider.status === "error";
          const currentCodex = (yield* registry.getProviders).find(
            (provider) => provider.instanceId === "codex",
          );
          const initialCodex =
            currentCodex?.status === "error" ? currentCodex : yield* nextCodex(isError);
          assert.strictEqual(initialCodex.status, "error");
          assert.strictEqual(initialCodex.installed, false);
          assert.deepStrictEqual(spawnedCommands, [firstMissing]);
          // What the first build published belongs to the first binaryPath.
          yield* Queue.clear(snapshots);

          yield* serverSettings.updateSettings({
            providerInstances: {
              ...disabledDefaultSlots("claudeAgent", "cursor", "grok", "opencode"),
              [ProviderInstanceId.make("codex")]: {
                driver: ProviderDriverKind.make("codex"),
                enabled: true,
                config: { binaryPath: secondMissing },
              },
            },
          });
          yield* Deferred.succeed(allowLazySettingsStream, undefined);

          yield* Deferred.await(secondProbeStarted);
          yield* nextCodex((provider) => provider.status === "warning" && !provider.installed);
          yield* Deferred.succeed(releaseSecondProbe, undefined);
          const reprobedCodex = yield* nextCodex(isError);
          assert.deepStrictEqual(spawnedCommands, [firstMissing, secondMissing]);
          assert.strictEqual(reprobedCodex.status, "error");
          assert.strictEqual(reprobedCodex.installed, false);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("includes unavailable instance snapshots in getProviders", () =>
      Effect.gen(function* () {
        const serverSettings = yield* makeMutableServerSettingsService(
          decodeServerSettings(
            deepMerge(encodedDefaultServerSettings, {
              providerInstances: {
                ...disabledDefaultSlots("codex", "claudeAgent", "cursor", "grok", "opencode"),
                ghost_main: {
                  driver: "ghostDriver",
                  displayName: "A fork-only driver we don't ship",
                  enabled: false,
                  config: { arbitrary: "payload" },
                },
              } as unknown as (typeof ServerSettings.Encoded)["providerInstances"],
            }),
          ),
        );
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const layerProviderRegistry = layerHydratedProviderRegistry(serverSettings).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const runtimeServices = yield* Layer.build(layerProviderRegistry).pipe(
          Scope.provide(scope),
        );

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const providers = yield* registry.getProviders;
          const ghost = providers.find((provider) => provider.instanceId === "ghost_main");

          assert.notStrictEqual(ghost, undefined);
          assert.strictEqual(ghost?.driver, "ghostDriver");
          assert.strictEqual(ghost?.availability, "unavailable");
          assert.strictEqual(Object.hasOwn(ghost ?? {}, "setup"), false);
          assert.match(ghost?.unavailableReason ?? "", /ghostDriver/);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("runs a provider instance as soon as the settings write that adds it returns", () =>
      Effect.gen(function* () {
        const mutableServerSettings = yield* makeMutableServerSettingsService({
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: disabledDefaultSlots(
            "codex",
            "claudeAgent",
            "cursor",
            "grok",
            "opencode",
          ),
        });
        // The registry hears of saves in the background. This one hears of none, as when the
        // client acts on a save before the background reconcile reaches it.
        const serverSettings = {
          ...mutableServerSettings,
          subscribeChanges: Effect.succeed(Stream.never),
        } satisfies ServerSettingsModule.ServerSettingsService["Service"];
        const layerSharedSettings = SharedSettings.layer.pipe(
          Layer.provideMerge(layerHydratedProviderRegistry(serverSettings)),
          Layer.provideMerge(
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-here")),
            }),
          ),
          Layer.provideMerge(SqlitePersistence.layerMemory),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );

        yield* Effect.gen(function* () {
          const shared = yield* SharedSettings.SharedSettings;
          const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
          const instanceId = ProviderInstanceId.make("codex_added");
          yield* shared.updateProviderInstance(
            {
              operation: "create",
              instanceId,
              instance: { driver: ProviderDriverKind.make("codex"), enabled: false },
            },
            {},
            undefined,
          );

          assert.notStrictEqual(yield* registry.getInstance(instanceId), undefined);
        }).pipe(Effect.provide(layerSharedSettings));
      }),
    );

    const startupSettings = (instanceId?: string) =>
      decodeServerSettings({
        ...encodedDefaultServerSettings,
        providerInstances: {
          ...disabledDefaultSlots(
            "codex",
            "claudeAgent",
            "cursor",
            "grok",
            "opencode",
            "antigravity",
            "pi",
            "muse",
          ),
          ...(instanceId ? { [instanceId]: { driver: "ghostDriver" } } : {}),
        },
      });

    const hydrateDuringSettingsChange = Effect.fnUntraced(function* (input: {
      seed: ContractServerSettings;
      saved: ContractServerSettings;
      current: ContractServerSettings;
      failCurrentRead?: boolean;
    }) {
      const changes = yield* PubSub.unbounded<ContractServerSettings | undefined>();
      const consume = yield* Deferred.make<void>();
      const drained: Array<Deferred.Deferred<void>> = [];
      let readSeed = true;
      let failCurrentRead = false;
      const settings = yield* makeMutableServerSettingsService(input.current);
      const serverSettings = {
        ...settings,
        getSettings: Effect.suspend(() => {
          if (!readSeed) {
            readSeed = true;
            return PubSub.publish(changes, input.saved).pipe(Effect.as(input.seed));
          }
          return failCurrentRead
            ? Effect.fail(
                new ServerSettingsError({
                  settingsPath: "<memory>",
                  operation: "read-secret",
                  cause: new Error("secret materialization failed"),
                }),
              )
            : settings.getSettings;
        }),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const done = yield* Deferred.make<void>();
          drained.push(done);
          // The terminal marker acknowledges preceding reconciles, including no-op/failed reads.
          return Stream.fromEffectRepeat(
            Deferred.await(consume).pipe(Effect.andThen(PubSub.take(subscription))),
          ).pipe(
            Stream.takeWhile((next): next is ContractServerSettings => next !== undefined),
            Stream.ensuring(Deferred.succeed(done, undefined)),
          );
        }),
      } satisfies ServerSettingsModule.ServerSettingsService["Service"];
      const dependencies = yield* Layer.build(
        Layer.mergeAll(
          AntigravityInstallation.AntigravityInstallation.layer,
          ServerSecretStore.layer,
          OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest)),
        ).pipe(
          Layer.provideMerge(
            Layer.succeed(ServerSettingsModule.ServerSettingsService, serverSettings),
          ),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-registry-" }),
          ),
          Layer.provideMerge(layerTestHttpClient),
          Layer.provideMerge(
            Layer.succeed(
              ProviderEventLoggers.ProviderEventLoggers,
              ProviderEventLoggers.NoOpProviderEventLoggers,
            ),
          ),
          Layer.provideMerge(ProviderLatestVersions.layer),
          Layer.provideMerge(McpProviderSessions.layer),
          Layer.provideMerge(ResetCreditCoordinator.layerTest),
          Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
        ),
      );
      readSeed = false;
      const services = yield* Layer.build(
        ProviderInstanceRegistryHydration.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              PortScanner.layerTest,
              ProviderInstallationGate.layer,
              SqlitePersistence.layerMemory,
            ),
          ),
        ),
      ).pipe(Effect.provide(dependencies));
      failCurrentRead = input.failCurrentRead ?? false;
      yield* PubSub.publish(changes, undefined);
      yield* Deferred.succeed(consume, undefined);
      yield* Effect.forEach(drained, Deferred.await);
      const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry.pipe(
        Effect.provide(services),
      );
      return (yield* registry.listUnavailable).map(
        (provider): string | undefined => provider.instanceId,
      );
    });

    it.effect("applies a settings change saved while the provider registry starts", () =>
      Effect.gen(function* () {
        const saved = startupSettings("ghost_late");
        const unavailable = yield* hydrateDuringSettingsChange({
          seed: startupSettings(),
          saved,
          current: saved,
        });
        assert.include(unavailable, "ghost_late");
      }),
    );

    it.effect("does not apply a queued settings change older than the registry seed", () =>
      Effect.gen(function* () {
        const seed = startupSettings("ghost_current");
        const unavailable = yield* hydrateDuringSettingsChange({
          seed,
          saved: startupSettings("ghost_stale"),
          current: seed,
        });
        assert.include(unavailable, "ghost_current");
        assert.notInclude(unavailable, "ghost_stale");
      }),
    );

    it.effect(
      "retains the newer registry seed when a queued stale change cannot read current settings",
      () =>
        Effect.gen(function* () {
          const seed = startupSettings("ghost_current");
          const unavailable = yield* hydrateDuringSettingsChange({
            seed,
            saved: startupSettings("ghost_stale"),
            current: seed,
            failCurrentRead: true,
          });
          assert.include(unavailable, "ghost_current");
          assert.notInclude(unavailable, "ghost_stale");
        }),
    );
  });

  describe("checkClaudeProviderStatus", () => {
    it.effect.each(
      [
        {
          tokenSource: "unknown-auth-source",
          apiKeySource: "none",
          apiProvider: "firstParty",
          expected: "unsupported",
        },
        {
          tokenSource: "CLAUDE_CODE_OAUTH_TOKEN",
          apiKeySource: "none",
          apiProvider: "firstParty",
          expected: "probeFailed",
        },
        {
          tokenSource: "CLAUDE_CODE_OAUTH_TOKEN",
          apiKeySource: undefined,
          apiProvider: "firstParty",
          expected: "probeFailed",
        },
        {
          tokenSource: "ANTHROPIC_AUTH_TOKEN",
          apiKeySource: "none",
          apiProvider: "firstParty",
          expected: "unsupported",
        },
        {
          tokenSource: "oauth",
          apiKeySource: "none",
          apiProvider: "firstParty",
          expected: "probeFailed",
        },
        {
          tokenSource: "oauth",
          apiKeySource: undefined,
          apiProvider: "firstParty",
          expected: "probeFailed",
        },
        {
          tokenSource: "claude.ai",
          apiKeySource: undefined,
          apiProvider: "firstParty",
          expected: "probeFailed",
        },
        {
          tokenSource: "none",
          apiKeySource: "ANTHROPIC_API_KEY",
          apiProvider: "firstParty",
          expected: "unsupported",
        },
        {
          tokenSource: "oauth",
          apiKeySource: "ANTHROPIC_API_KEY",
          apiProvider: "firstParty",
          expected: "unsupported",
        },
        {
          tokenSource: undefined,
          apiKeySource: undefined,
          apiProvider: undefined,
          expected: "unsupported",
        },
        {
          tokenSource: "oauth",
          apiKeySource: "none",
          apiProvider: "bedrock",
          expected: "unsupported",
        },
      ].flatMap((account) => [false, true].map((usageMissing) => ({ ...account, usageMissing }))),
    )(
      "classifies unavailable usage: $tokenSource/$apiKeySource/$apiProvider (missing: $usageMissing)",
      (account) =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            () =>
              Effect.succeed({
                ...account,
                email: undefined,
                subscriptionType: undefined,
                slashCommands: [],
                ...(account.usageMissing
                  ? {}
                  : { usage: { rate_limits_available: false, rate_limits: null } }),
              }),
            { ANTHROPIC_BASE_URL: "" },
          );
          assert.strictEqual(
            status.usageLimits?.unavailable?.reason,
            account.usageMissing ? "probeFailed" : account.expected,
          );
          assert.notEqual(status.auth.funding, "included");
          if (account.usageMissing) {
            const published = {
              checkedAt: "2026-10-23T12:00:00.000Z",
              windows: [
                { id: "five_hour", kind: "session", label: "Session", usedPercent: 25 } as const,
              ],
            };
            assert.strictEqual(
              resolveUsageLimitsAfterProbe({ published, probed: status.usageLimits }),
              published,
            );
          }
          if (account.expected === "probeFailed") {
            assert.include(
              status.usageLimits?.unavailable?.message,
              "Limits will appear when a turn reports them.",
            );
          }
        }).pipe(
          Effect.provide(layerMockSpawner(() => ({ stdout: "2.1.309\n", stderr: "", code: 0 }))),
        ),
    );

    it.effect(
      "ingests and preserves streamed seven_day windows for CLAUDE_CODE_OAUTH_TOKEN when Claude omits apiKeySource",
      () =>
        Effect.gen(function* () {
          const probeStatus = () =>
            checkClaudeProviderStatus(
              defaultClaudeSettings,
              () =>
                Effect.succeed({
                  tokenSource: "CLAUDE_CODE_OAUTH_TOKEN",
                  apiKeySource: undefined,
                  apiProvider: "firstParty",
                  email: undefined,
                  subscriptionType: undefined,
                  slashCommands: [],
                  usage: { rate_limits_available: false, rate_limits: null },
                }),
              { ANTHROPIC_BASE_URL: "" },
            );
          const initial = yield* probeStatus();
          assert.strictEqual(initial.usageLimits?.unavailable?.reason, "probeFailed");
          const event = {
            status: "rejected" as const,
            rateLimitType: "seven_day" as const,
            resetsAt: 1_797_084_000,
            unifiedWindows: {
              seven_day: { utilization: 1, resetsAt: 1_797_084_000, status: "rejected" },
            },
          };
          const update = claudeRateLimitEventToUpdate(event, { overageIncluded: undefined });
          assert.isDefined(update);
          const streamed = applyUsageLimitsUpdate({
            previous: initial.usageLimits,
            update: update!,
            checkedAt: "2026-12-09T16:00:00.000Z",
          });
          assert.isUndefined(streamed?.unavailable);
          assert.deepStrictEqual(
            streamed?.windows.map((window) => [window.id, window.usedPercent]),
            [["seven_day", 100]],
          );
          const reprobed = yield* probeStatus();
          const preserved = resolveUsageLimitsAfterProbe({
            published: streamed,
            probed: reprobed.usageLimits,
          });
          assert.isUndefined(preserved?.unavailable);
          assert.deepStrictEqual(
            preserved?.windows.map((window) => [window.id, window.usedPercent]),
            [["seven_day", 100]],
          );
        }).pipe(
          Effect.provide(layerMockSpawner(() => ({ stdout: "2.1.340\n", stderr: "", code: 0 }))),
        ),
    );

    it.effect("adds models Claude Code reports that the catalog does not know", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          {
            ...defaultClaudeSettings,
            customModels: [{ slug: "gateway/kimi-3[1m]", name: "Kimi (mine)" }],
          },
          claudeCapabilities({
            models: [
              { value: "default", displayName: "Default", description: "" },
              { value: "sonnet", displayName: "Sonnet", description: "" },
              { value: "claude-haiku-4-5[1m]", displayName: "Haiku", description: "" },
              {
                value: "best",
                resolvedModel: "claude-opus-5[1m]",
                displayName: "Best",
                description: "",
              },
              { value: "gateway/kimi-3[1m]", displayName: "Kimi 3", description: "" },
              { value: "gateway/glm-5[1m]", displayName: "GLM 5", description: "" },
              { value: "gateway/glm-5", displayName: "GLM 5 again", description: "" },
              {
                value: "gateway/claude-relay",
                displayName: "Claude Relay",
                description: "",
                supportsEffort: true,
                supportedEffortLevels: ["low", "high"],
              },
            ],
          }),
        );
        const catalogSlugs = new Set(BUNDLED_CLAUDE_MODEL_CATALOG.models.map((m) => m.model.slug));
        const added = status.models.filter((model) => !catalogSlugs.has(model.slug));

        assert.deepStrictEqual(
          added.map((model) => [model.slug, model.name, model.isCustom]),
          [
            ["gateway/glm-5[1m]", "GLM 5", false],
            ["gateway/claude-relay", "Claude Relay", false],
            ["gateway/kimi-3[1m]", "Kimi (mine)", true],
          ],
        );
        assert.deepStrictEqual(added[0]?.capabilities?.optionDescriptors, []);
        assert.deepStrictEqual(added[1]?.capabilities?.optionDescriptors, [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "default", label: "Default", isDefault: true },
              { id: "low", label: "Low" },
              { id: "high", label: "High" },
            ],
          },
        ]);
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect.skipIf(isWindowsHost)(
      "does not let a lazy mise shim install Claude during a status check (#33415)",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fake-mise-claude-" });
          const installMarker = path.join(directory, "installed");
          const binaryPath = path.join(directory, "claude");
          // A `lazy = true` mise shim downloads and installs the tool unless MISE_OFFLINE is set.
          yield* fs.writeFileString(
            binaryPath,
            [
              `#!/bin/sh`,
              `case "$MISE_OFFLINE" in`,
              `  1|true) cat >&2 <<'EOF'`,
              `mise WARN  Failed to resolve tool version list for claude: [/home/u/.config/mise/config.toml] claude@latest: no versions found for claude`,
              `mise ERROR Failed to install aqua:anthropics/claude-code@latest: no versions found for claude`,
              `mise ERROR Version: 2026.11.5 linux-x64 (2026-11-09)`,
              `mise ERROR Run with --verbose or MISE_VERBOSE=1 for more information`,
              `EOF`,
              `  exit 1 ;;`,
              `esac`,
              `touch "${installMarker}"`,
              `echo "2.1.0 (Claude Code)"`,
            ].join("\n"),
          );
          yield* fs.chmod(binaryPath, 0o755);
          const { MISE_OFFLINE: _, ...environment } = process.env;

          const status = yield* checkClaudeProviderStatus(
            { ...defaultClaudeSettings, binaryPath },
            claudeCapabilities(),
            environment,
          );

          assert.isFalse(
            yield* fs.exists(installMarker),
            "the Claude --version status probe let mise install Claude",
          );
          assert.isNull(status.version, "mise's own version is not Claude's");
        }),
    );

    it.effect("reports a logged-out CLI as unauthenticated", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "none",
            apiProvider: "firstParty",
          }),
          { ANTHROPIC_BASE_URL: "" },
        );
        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.auth.status, "unauthenticated");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("reports an account with unreviewed Consumer Terms as unable to run", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          () => Effect.fail(new ClaudeTermsReviewRequiredError()),
          { ANTHROPIC_BASE_URL: "" },
        );
        assert.strictEqual(status.status, "error");
        assert.include(status.message, "Consumer Terms");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "2.1.319\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect.each([
      {
        scenario: "a saved subscription login",
        capabilities: { tokenSource: "claude.ai", subscriptionType: "max", email: "a@example.com" },
        expected: "2026-12-01T02:46:43.298Z",
      },
      {
        scenario: "a login that lapsed and reads as signed out",
        capabilities: { tokenSource: "none", apiKeySource: "none" },
        expected: "2026-12-01T02:46:43.298Z",
      },
      {
        scenario: "a long-lived token",
        capabilities: { tokenSource: "CLAUDE_CODE_OAUTH_TOKEN", subscriptionType: "max" },
        expected: undefined,
      },
      {
        scenario: "an API key",
        capabilities: { tokenSource: "none", apiKeySource: "ANTHROPIC_API_KEY" },
        expected: undefined,
      },
    ])("reports when $scenario stops renewing", ({ capabilities, expected }) =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({ apiKeySource: "none", apiProvider: "firstParty", ...capabilities }),
          { ANTHROPIC_BASE_URL: "" },
          undefined,
          undefined,
          undefined,
          undefined,
          Effect.succeed("2026-12-01T02:46:43.298Z"),
        );
        assert.strictEqual(status.auth.loginExpiresAt, expected);
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            if (args.join(" ") === "--version") return { stdout: "2.1.319\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${args.join(" ")}`);
          }),
        ),
      ),
    );

    it.effect.each([
      {
        name: "its own home path",
        homePath: "/srv/claude-personal",
        environment: { ANTHROPIC_BASE_URL: "" },
        configDir: "/srv/claude-personal",
      },
      {
        name: "an inherited CLAUDE_CONFIG_DIR",
        homePath: "",
        environment: { ANTHROPIC_BASE_URL: "", CLAUDE_CONFIG_DIR: "/srv/claude-work" },
        configDir: "/srv/claude-work",
      },
      {
        name: "the default config dir",
        homePath: "",
        environment: { ANTHROPIC_BASE_URL: "" },
        configDir: undefined,
      },
    ])(
      "tells a logged-out instance on $name where to sign in",
      ({ homePath, environment, configDir }) =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            { ...defaultClaudeSettings, homePath },
            claudeCapabilities({
              tokenSource: "none",
              apiKeySource: "none",
              apiProvider: "firstParty",
            }),
            environment,
          );
          assert.strictEqual(status.auth.status, "unauthenticated");
          if (configDir === undefined) {
            assert.strictEqual(
              status.message,
              "Claude Code is not authenticated. Run `claude auth login` and try again.",
            );
          } else {
            // A home path is resolved to a native path; an inherited value is kept literal.
            const expected = homePath ? (yield* Path.Path).resolve(configDir) : configDir;
            assert.include(
              status.message ?? "",
              `CLAUDE_CONFIG_DIR set to ${JSON.stringify(expected)}`,
              "a bare `claude auth login` signs in ~/.claude, not this instance's config dir",
            );
          }
        }).pipe(
          Effect.provide(
            layerMockSpawner((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
    );

    it.effect("tells a logged-out CLI which models need a Claude Code update", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "none",
            apiProvider: "firstParty",
          }),
          { ANTHROPIC_BASE_URL: "" },
          undefined,
          {
            models: [
              {
                model: { slug: "claude-next", name: "Next", isCustom: false, capabilities: null },
                runtime: {},
                compatibility: { minVersion: "1.1.0" },
              },
            ],
          },
        );
        assert.strictEqual(status.auth.status, "unauthenticated");
        assert.deepStrictEqual(status.updateRequiredModels, [
          { slug: "claude-next", name: "Next", minVersion: "1.1.0" },
        ]);
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect.each([
      {
        scenario: "goes on with the version it last reported",
        lastKnownVersion: "1.1.0",
        expected: { status: "ready", version: "1.1.0", gatedModelOffered: true },
      },
      {
        scenario: "reports the timeout when no version was ever known",
        lastKnownVersion: null,
        expected: {
          status: "error",
          version: null,
          message: "Claude Agent CLI did not answer `claude --version` within 20s.",
        },
      },
    ] as const)(
      "an account whose --version times out $scenario",
      ({ lastKnownVersion, expected }) =>
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>();
          const fiber = yield* checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities({
              tokenSource: "claude.ai",
              subscriptionType: "max",
              email: "a@example.com",
              apiKeySource: "none",
              apiProvider: "firstParty",
            }),
            { ANTHROPIC_BASE_URL: "" },
            undefined,
            {
              models: [
                {
                  model: { slug: "claude-next", name: "Next", isCustom: false, capabilities: null },
                  runtime: {},
                  compatibility: { minVersion: "1.1.0" },
                },
              ],
            },
            undefined,
            undefined,
            undefined,
            lastKnownVersion,
          ).pipe(
            Effect.provide(
              layerMockSpawner((args) => {
                if (args.join(" ") !== "--version") {
                  throw new Error(`Unexpected args: ${args.join(" ")}`);
                }
                return ChildProcessSpawner.makeHandle({
                  ...mockHandle({ stdout: "", stderr: "", code: 0 }),
                  exitCode: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
                });
              }),
            ),
            Effect.forkChild,
          );
          yield* Deferred.await(started);
          yield* TestClock.adjust("20 seconds");
          const status = yield* Fiber.join(fiber);
          assert.deepInclude(
            {
              status: status.status,
              version: status.version,
              message: status.message,
              gatedModelOffered: status.models.some((model) => model.slug === "claude-next"),
            },
            expected,
          );
          assert.isTrue(status.installed);
        }),
    );

    it.effect.each([
      { source: "inherited HTTPS endpoint", baseUrl: "https://proxy.example/api", overrides: [] },
      {
        source: "instance HTTP endpoint overriding Anthropic",
        baseUrl: "https://api.anthropic.com",
        overrides: [
          { name: "ANTHROPIC_BASE_URL", value: "http://localhost:8080", sensitive: false },
        ],
      },
    ])("keeps Claude ready with an empty first-party account: $source", ({ baseUrl, overrides }) =>
      Effect.gen(function* () {
        const environment = yield* mergeProviderInstanceEnvironment(overrides, {
          ANTHROPIC_BASE_URL: baseUrl,
        });
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "none",
            apiProvider: "firstParty",
          }),
          environment,
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.type, "customEndpoint");
        assert.strictEqual(status.auth.label, "Custom API endpoint");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect.each([
      {
        settings: { env: { ANTHROPIC_BASE_URL: "https://hub.example.ts.net:8317" } },
        baseUrl: "https://api.anthropic.com",
        type: "customEndpoint",
        label: "Custom API endpoint",
      },
      {
        settings: { env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" } },
        baseUrl: "https://proxy.example",
        type: "apiKey",
        label: "Claude API Key",
      },
      {
        settings: {},
        baseUrl: "https://proxy.example",
        type: "customEndpoint",
        label: "Custom API endpoint",
      },
    ])(
      "uses the settings endpoint before the process endpoint: $type / $baseUrl",
      ({ settings, baseUrl, type, label }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const configDir = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-claude-settings-",
          });
          yield* fileSystem.writeFileString(
            path.join(configDir, "settings.json"),
            JSON.stringify(settings),
          );
          const stateDir = yield* fileSystem.makeTempDirectoryScoped();
          yield* fileSystem.makeDirectory(path.join(stateDir, ".claude"));
          yield* fileSystem.writeFileString(
            path.join(stateDir, ".claude", "settings.json"),
            JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://state-dir.example" } }),
          );
          const status = yield* checkClaudeProviderStatus(
            {
              ...defaultClaudeSettings,
              homePath: configDir,
              billingKind: "payPerUse",
              apiKey: "test-api-key",
            },
            claudeCapabilities({
              tokenSource: "ANTHROPIC_AUTH_TOKEN",
              apiKeySource: "none",
              apiProvider: "firstParty",
            }),
            { ANTHROPIC_BASE_URL: baseUrl },
            stateDir,
          );
          assert.strictEqual(status.status, "ready");
          assert.strictEqual(status.auth.type, type);
          assert.strictEqual(status.auth.label, label);
        }).pipe(
          Effect.provide(
            layerMockSpawner((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
    );

    it.effect.each([
      "https://api.anthropic.com",
      "https://api.anthropic.com:443",
      "https://api.anthropic.com:8443",
      "openrouter.ai/api",
      "localhost:8080",
      "ftp://proxy.example",
    ])("keeps Claude logged out when the instance endpoint is %s", (baseUrl) =>
      Effect.gen(function* () {
        const environment = yield* mergeProviderInstanceEnvironment(
          [{ name: "ANTHROPIC_BASE_URL", value: baseUrl, sensitive: false }],
          { ANTHROPIC_BASE_URL: "https://proxy.example/api" },
        );
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "none",
            apiProvider: "firstParty",
          }),
          environment,
        );
        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.auth.status, "unauthenticated");
        assert.strictEqual(status.auth.type, undefined);
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("leaves the login unconfirmed when a policy helper adds to Claude's settings", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-settings-",
        });
        yield* fileSystem.writeFileString(
          path.join(configDir, "remote-settings.json"),
          JSON.stringify({ policyHelper: { path: "/opt/org/policy-helper" } }),
        );
        const status = yield* checkClaudeProviderStatus(
          { ...defaultClaudeSettings, homePath: configDir },
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "none",
            apiProvider: "firstParty",
          }),
          {},
        );
        assert.strictEqual(status.status, "warning");
        assert.strictEqual(status.auth.status, "unknown");
        const signedIn = yield* checkClaudeProviderStatus(
          { ...defaultClaudeSettings, homePath: configDir },
          claudeCapabilities({
            tokenSource: "oauth",
            apiKeySource: "none",
            apiProvider: "firstParty",
          }),
          {},
        );
        assert.strictEqual(signedIn.auth.funding, "unknown");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("keeps an API key install authenticated when it reports no token source", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          { ...defaultClaudeSettings, billingKind: "payPerUse", apiKey: "test-api-key" },
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "ANTHROPIC_API_KEY",
            apiProvider: "firstParty",
          }),
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.label, "Claude API Key");
        assert.strictEqual(status.auth.funding, "metered");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect.each([
      { billingKind: "plan", apiKey: "", apiAuth: true, expected: "unauthenticated" },
      {
        billingKind: "payPerUse",
        apiKey: "test-api-key",
        apiAuth: true,
        expected: "authenticated",
      },
      { billingKind: "payPerUse", apiKey: "", apiAuth: true, expected: "unauthenticated" },
      {
        billingKind: "payPerUse",
        apiKey: "test-api-key",
        apiAuth: false,
        expected: "unauthenticated",
      },
    ] as const)(
      "requires matching Claude billing credentials: $billingKind / $apiAuth / $apiKey",
      (row) =>
        Effect.gen(function* () {
          const status = yield* checkClaudeProviderStatus(
            { ...defaultClaudeSettings, billingKind: row.billingKind, apiKey: row.apiKey },
            claudeCapabilities({
              tokenSource: row.apiAuth ? "none" : "oauth",
              apiKeySource: row.apiAuth ? "ANTHROPIC_API_KEY" : "none",
              apiProvider: "firstParty",
            }),
          );
          assert.strictEqual(status.status, row.expected === "authenticated" ? "ready" : "error");
          assert.strictEqual(status.auth.status, row.expected);
        }).pipe(
          Effect.provide(
            layerMockSpawner((args) => {
              const joined = args.join(" ");
              if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
              throw new Error(`Unexpected args: ${joined}`);
            }),
          ),
        ),
    );

    it.effect("names the login behind each Claude account so one login counts once", () =>
      Effect.gen(function* () {
        const statusFor = (
          account: Partial<TestClaudeCapabilities>,
          environment: NodeJS.ProcessEnv,
        ) =>
          checkClaudeProviderStatus(
            defaultClaudeSettings,
            claudeCapabilities(account),
            environment,
          );
        const firstParty = { apiProvider: "firstParty" } as const;
        const token = { ...firstParty, tokenSource: "CLAUDE_CODE_OAUTH_TOKEN" };

        const saved = yield* statusFor(
          { ...firstParty, email: "ada@example.com" },
          { CLAUDE_CONFIG_DIR: "/home/ada/.claude-work" },
        );
        // The profile id carries the resolved path, which gains a drive letter on Windows.
        assert.strictEqual(
          saved.auth.profileId,
          `claude.ai:${(yield* Path.Path).resolve("/home/ada/.claude-work")}`,
        );

        const tokenA = yield* statusFor(token, { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-ada" });
        const tokenB = yield* statusFor(token, { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-bob" });
        assert.match(tokenA.auth.profileId ?? "", /^oauth-token:[0-9a-f]{16}$/);
        assert.notStrictEqual(tokenA.auth.profileId, tokenB.auth.profileId);
        assert.strictEqual(tokenA.auth.label, "Claude token");
        for (const tokenSource of [undefined, "oauth", "claude.ai"]) {
          const injected = yield* statusFor(
            { ...firstParty, tokenSource },
            { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-ada" },
          );
          assert.strictEqual(injected.auth.profileId, tokenA.auth.profileId);
        }

        for (const [account, environment] of [
          [
            { ...firstParty, tokenSource: "claude.ai", apiKeySource: "ANTHROPIC_API_KEY" },
            { ANTHROPIC_API_KEY: "sk-ant-api03-ada" },
          ],
          [{ ...firstParty, tokenSource: "ANTHROPIC_AUTH_TOKEN" }, { ANTHROPIC_AUTH_TOKEN: "ada" }],
          [{ apiProvider: "bedrock" }, {}],
        ] as const) {
          assert.isUndefined((yield* statusFor(account, environment)).auth.profileId);
        }
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("keeps a CLI that says nothing about its account authenticated", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities(),
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );

    it.effect("advertises Ultracode as a toggle on custom models", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          {
            ...defaultClaudeSettings,
            customModels: [
              {
                slug: "claude-custom-tuned",
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "effort",
                      label: "Reasoning",
                      type: "select",
                      options: [
                        { id: "high", label: "High", isDefault: true },
                        { id: "ultracode", label: "Ultracode" },
                      ],
                    },
                  ],
                },
              },
            ],
          },
          claudeCapabilities(),
        );
        const custom = status.models.find((model) => model.slug === "claude-custom-tuned");
        assert.deepStrictEqual(
          custom?.capabilities?.optionDescriptors?.map((descriptor) =>
            descriptor.type === "select"
              ? `${descriptor.id}:${descriptor.options.map((option) => option.id).join("|")}`
              : `${descriptor.id}:${descriptor.type}`,
          ),
          ["effort:high|xhigh", "ultracode:boolean"],
        );
      }).pipe(
        Effect.provide(
          layerMockSpawner((args) => {
            const joined = args.join(" ");
            if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
            throw new Error(`Unexpected args: ${joined}`);
          }),
        ),
      ),
    );
  });
});
