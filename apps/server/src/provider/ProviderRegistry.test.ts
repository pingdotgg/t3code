import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { describe, it, assert, expect } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId, type SecretReference } from "@t3tools/contracts/secretReference";
import {
  ServerProvider,
  type ServerProviderSlashCommand,
  type ServerProviderUpdateState,
} from "@t3tools/contracts/server";
import {
  ClaudeSettings,
  CodexSettings,
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  type ServerSettings as ContractServerSettings,
} from "@t3tools/contracts/settings";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { WindowsShellEnvironment } from "@t3tools/shared/shell";
import { deepMerge } from "@t3tools/shared/Struct";
import { createModelCapabilities } from "@t3tools/shared/model";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";

import {
  checkCodexProviderStatus,
  makePendingCodexProvider,
  type CodexAppServerProviderSnapshot,
} from "./CodexProvider.ts";
import { BUNDLED_CLAUDE_MODEL_CATALOG } from "./ClaudeModelCatalog.ts";
import { checkClaudeProviderStatus, probeClaudeWorkspaceSnapshot } from "./ClaudeProvider.ts";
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
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as ProviderHostPathWatcher from "./ProviderHostPathWatcher.ts";
import { runUnlessUpdating } from "./providerMaintenanceCommandCoordinator.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import { providerHostEnvironment } from "../policy/managedProviders.ts";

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

const layerUnusedMutator = Layer.effect(
  ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
  ProviderInstanceRegistry.makeProviderInstanceRegistry<never>({
    drivers: [],
    configMap: {},
  }).pipe(Effect.map(({ mutator }) => mutator)),
).pipe(Layer.provide(SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) })));

const layerTestHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
  ),
).pipe(Layer.provideMerge(ModelManifest.layerTest));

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
        applyUsageLimits: () => Effect.void,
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
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(result.code) }),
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
  handler: (args: ReadonlyArray<string>) => {
    stdout: string;
    stderr: string;
    code: number;
  },
) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const args =
        command._tag === "StandardCommand"
          ? command.args.map((arg) => (typeof arg === "string" ? arg : Redacted.value(arg)))
          : [];
      return Effect.succeed(mockHandle(handler(args)));
    }),
  );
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
          const next = ServerSettingsModule.applyProviderInstanceMutation(
            applyServerSettingsPatch(current, patch),
            mutation,
          );
          encodeServerSettings(next);
          yield* Ref.set(settingsRef, next);
          yield* PubSub.publish(changes, next);
          return next;
        }),
      updateProjectMcpServer: () => Effect.die("Unexpected MCP server update"),
      updateProjectSettingsOverrides: () => Effect.die("Unexpected project settings update"),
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

const codexUpdateSnapshot = (advisory: "current" | "behind_latest") =>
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
      latestVersion: advisory === "current" ? "1.0.0" : "2.0.0",
      updateCommand: null,
      canUpdate: true,
      checkedAt: "2026-06-10T00:00:00.000Z",
      message: null,
    },
  }) as const satisfies ServerProvider;

const makeUpdateState = (status: "unchanged" | "running") =>
  ({
    status,
    startedAt: "2026-06-10T00:00:00.000Z",
    finishedAt: status === "running" ? null : "2026-06-10T00:01:00.000Z",
    message: `update ${status}`,
    output: null,
  }) satisfies ServerProviderUpdateState;

// One Codex instance whose probe returns whatever `snapshot` currently holds.
const buildRegistryOverSnapshot = Effect.fn("buildRegistryOverSnapshot")(function* (
  snapshot: Ref.Ref<ServerProvider>,
) {
  const driver = ProviderDriverKind.make("codex");
  const instance = {
    instanceId: ProviderInstanceId.make("codex"),
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: "codex:instance:codex" },
    displayName: undefined,
    enabled: true,
    snapshot: {
      resolveMaintenance: () =>
        Effect.succeed(
          makeManualOnlyProviderMaintenanceCapabilities({ provider: driver, packageName: null }),
        ),
      getSnapshot: Ref.get(snapshot),
      refresh: Ref.get(snapshot),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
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
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-registry-update-state-" }),
      ),
      Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ).pipe(Scope.provide(scope));
});

const layerDefaultCodexAndSecrets = Layer.mergeAll(
  ServerSecretStore.layer,
  CodexInstallation.CodexInstallation.layer.pipe(
    Layer.provide(Layer.succeed(HostProcess.Environment, {})),
  ),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-provider-registry-defaults-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
      layerTestHttpClient,
      NodeServices.layer,
      NodeCrypto.layer,
    ),
  ),
);

const layerTestNodeServices = Layer.mergeAll(
  ProviderLatestVersions.layer,
  NodeServices.layer,
  NodeCrypto.layer,
  Layer.succeed(
    CodexManagedTokenBroker.CodexManagedTokenBroker,
    CodexManagedTokenBroker.CodexManagedTokenBroker.of({
      endpoint: Effect.succeed("unused-private-pipe"),
      awaitIdle: Effect.void,
    }),
  ),
  layerDefaultCodexAndSecrets,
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

it.layer(
  Layer.mergeAll(layerTestNodeServices, ServerSettingsModule.layerTest(), layerTestHttpClient),
)("ProviderRegistry", (it) => {
  describe("checkCodexProviderStatus", () => {
    it.effect.each([
      { reasoningEffort: "low", expected: "low" },
      { reasoningEffort: "none", expected: "high" },
    ])(
      "uses a configured Codex effort of $reasoningEffort only on models that advertise it",
      ({ reasoningEffort, expected }) =>
        Effect.gen(function* () {
          const status = yield* checkCodexProviderStatus(
            decodeCodexSettings({ customModels: ["private-model"] }),
            () => Effect.succeed(makeCodexProbeSnapshot({ reasoningEffort })),
          );
          const defaults = status.models.map((model) => {
            const effort = model.capabilities?.optionDescriptors?.find(
              (descriptor) => descriptor.id === "reasoningEffort",
            );
            assert.ok(effort?.type === "select");
            return [
              model.slug,
              effort.currentValue,
              effort.options.filter((option) => option.isDefault).map((option) => option.id),
            ];
          });
          assert.deepEqual(defaults, [
            ["gpt-live-codex", expected, [expected]],
            ["private-model", "high", ["high"]],
          ]);
        }),
    );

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
          "Codex CLI is not signed in. Sign in from Codex's provider settings, or run `codex login`.",
        );
        assert.deepStrictEqual(status.usageLimits?.unavailable, {
          reason: "probeFailed",
          message:
            "Codex CLI is not signed in. Sign in from Codex's provider settings, or run `codex login`.",
        });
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

    it.effect("reads the version of a Codex CLI too old to run app-server (#20351)", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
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

    it.effect("keeps Codex's built-in slash commands when the app-server probe fails", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const { binaryPath } = yield* writeFakeCodexCli(
          [`if [ "$1" = "--version" ]; then echo 0.174.0; exit 0; fi`, `exit 1`].join("\n"),
        );
        const settings = decodeCodexSettings({ binaryPath });

        const status = yield* checkCodexProviderStatus(settings);

        assert.strictEqual(status.status, "error");
        assert.deepStrictEqual(
          status.slashCommands.map((command) => command.name),
          ["compact", "goal", "feedback"],
        );
      }),
    );

    it.effect("does not adopt a version from a non-Codex binary's --version output (#40696)", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const { binaryPath } = yield* writeFakeCodexCli(
          [
            `if [ "$1" = "--version" ]; then printf 'noop tool 4.0.0\\n1.2.3\\n'; exit 0; fi`,
            `echo "noop: a wrapper, not Codex"; exit 1`,
          ].join("\n"),
        );

        const status = yield* checkCodexProviderStatus(decodeCodexSettings({ binaryPath }));

        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.version, null);
      }),
    );

    it.effect("keeps Codex's built-in slash commands before the first probe finishes", () =>
      Effect.gen(function* () {
        const status = yield* makePendingCodexProvider(defaultCodexSettings);

        assert.deepStrictEqual(
          status.slashCommands.map((command) => command.name),
          ["compact", "goal", "feedback"],
        );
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

    it("keeps a cached select default when a model reports the same choices without one", () => {
      const thoughtLevel = (currentValue?: string) => ({
        id: "thought_level",
        label: "Thinking Level",
        type: "select" as const,
        options: [
          { id: "low", label: "low" },
          { id: "high", label: "high" },
        ],
        ...(currentValue ? { currentValue } : {}),
      });
      const provider = (currentValue?: string) =>
        ({
          instanceId: ProviderInstanceId.make("antigravity"),
          driver: ProviderDriverKind.make("antigravity"),
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-12-08T00:00:00.000Z",
          version: "1.0.0",
          models: [
            {
              slug: "gemini-b",
              name: "Gemini B",
              isCustom: false,
              capabilities: createModelCapabilities({
                optionDescriptors: [thoughtLevel(currentValue)],
              }),
            },
          ],
          slashCommands: [],
          skills: [],
        }) satisfies ServerProvider;

      const merged = ProviderRegistry.mergeProviderSnapshot(provider("high"), provider());

      assert.deepStrictEqual(merged.models[0]?.capabilities?.optionDescriptors, [
        thoughtLevel("high"),
      ]);
    });

    it("drops cursor models a completed listing no longer returns", () => {
      const previousProvider = {
        instanceId: ProviderInstanceId.make("cursor"),
        driver: ProviderDriverKind.make("cursor"),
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
        status: "error",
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
          ...(driver === "claudeAgent" ? { modelsIncomplete: true } : {}),
        } satisfies ServerProvider;

        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(previousProvider, partialProvider).models,
          [...previousProvider.models],
        );
      },
    );

    it("drops a Claude gateway model the same gateway no longer lists (#43603)", () => {
      const auth = {
        status: "authenticated",
        type: "customEndpoint",
        label: "Custom API endpoint",
        endpoint: "http://127.0.0.1:15721",
      } as const;
      const previousProvider = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver: ProviderDriverKind.make("claudeAgent"),
        status: "ready",
        enabled: true,
        installed: true,
        auth,
        checkedAt: "2026-11-25T00:00:00.000Z",
        version: "2.1.332",
        models: [
          { slug: "claude-sonnet-5-5", name: "Sonnet 5.5", isCustom: false, capabilities: null },
          {
            slug: "gw--model:free[1m]",
            name: "gw--model:free",
            isCustom: false,
            capabilities: null,
          },
          { slug: "gw--model:free", name: "gw--model:free", isCustom: false, capabilities: null },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const refreshedProvider = {
        ...previousProvider,
        checkedAt: "2026-11-26T00:00:00.000Z",
        models: [previousProvider.models[0], previousProvider.models[1]],
      } satisfies ServerProvider;

      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previousProvider, refreshedProvider).models.map(
          (model) => model.slug,
        ),
        ["claude-sonnet-5-5", "gw--model:free[1m]"],
      );
    });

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
        message: "Pi is available, but T3 Code could not refresh its models and commands.",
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
                  applyUsageLimits: () => Effect.void,
                },
                orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
                textGeneration: {} as ProviderInstance["textGeneration"],
              } satisfies ProviderInstance;
            }),
        };
        const built = yield* ProviderInstanceRegistry.makeProviderInstanceRegistry({
          drivers: [driver],
          configMap: { [instanceId]: { driver: driverKind, enabled: true } },
        }).pipe(
          Effect.provide(
            SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) }),
          ),
        );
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
              applyUsageLimits: () => Effect.void,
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
              applyUsageLimits: () => Effect.void,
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

    describe("deferred secret and vault-recovered cache hydration", () => {
      const antigravityDriverKind = ProviderDriverKind.make("antigravity");
      const antigravityInstanceId = ProviderInstanceId.make("antigravity");
      const secretRef: SecretReference = {
        provider: SecretProviderId.make("op-personal"),
        reference: "op://Private/Antigravity/token",
      };
      const cachedCodexSeed = {
        instanceId: ProviderInstanceId.make("codex-vault"),
        driver: ProviderDriverKind.make("codex"),
        status: "ready",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        checkedAt: "2026-09-04T19:00:00.000Z",
        version: "1.0.0",
        models: [
          {
            slug: "gpt-5.4",
            name: "GPT-5.4",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      } as const satisfies ServerProvider;
      const cachedAntigravity = {
        instanceId: antigravityInstanceId,
        driver: antigravityDriverKind,
        status: "ready",
        enabled: true,
        installed: true,
        auth: {
          status: "authenticated",
          type: "oauth-personal",
          email: "victor@example.com",
        },
        checkedAt: "2026-09-04T19:00:00.000Z",
        version: "1.6.0",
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
      const preCheckAntigravity = {
        ...cachedAntigravity,
        status: "warning",
        installed: false,
        auth: { status: "unknown", type: "oauth-personal" },
        checkedAt: "2026-09-04T19:05:00.000Z",
        models: [],
        message: "Checking Antigravity availability.",
      } satisfies ServerProvider;
      const checkedAntigravity = {
        ...cachedAntigravity,
        status: "warning",
        installed: true,
        auth: { status: "unknown", type: "oauth-personal" },
        checkedAt: "2026-09-04T19:05:01.000Z",
        models: [],
        message: "Antigravity is installed. Google account access is not checked yet.",
      } satisfies ServerProvider;

      it("drops unavailable placeholder fields in mergeProviderSnapshot", () => {
        const unavailablePlaceholder = {
          ...preCheckAntigravity,
          enabled: false,
          status: "error" as const,
          auth: { status: "unknown" as const },
          availability: "unavailable" as const,
          unavailableReason: "Reading secrets…",
          message: "Reading secrets…",
        };
        assert.strictEqual(
          ProviderRegistry.mergeProviderSnapshot(unavailablePlaceholder, checkedAntigravity),
          checkedAntigravity,
        );
      });

      it.effect(
        "hydrates on-disk Antigravity cache when deferred startup secrets resolve while awaiting first check",
        () =>
          Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            const filePath = yield* resolveProviderStatusCachePath({
              cacheDir: config.providerStatusCacheDir,
              instanceId: antigravityInstanceId,
            });
            yield* writeProviderStatusCache({ filePath, provider: cachedAntigravity });

            const releaseSecrets = yield* Deferred.make<void>();
            const currentSnapshot = yield* Ref.make<ServerProvider>(preCheckAntigravity);
            const awaitingFirstCheck = yield* Ref.make(true);
            const snapshotChanges = yield* PubSub.unbounded<ServerProvider>();
            const driver: AnyProviderDriver<never> = {
              driverKind: antigravityDriverKind,
              metadata: {
                displayName: "Antigravity",
                hasDefaultInstance: true,
              },
              configSchema: Schema.Struct({}),
              defaultConfig: () => ({}),
              create: ({ instanceId }) =>
                Effect.succeed({
                  instanceId,
                  driverKind: antigravityDriverKind,
                  continuationIdentity: {
                    driverKind: antigravityDriverKind,
                    continuationKey: `antigravity:instance:${instanceId}`,
                  },
                  displayName: undefined,
                  enabled: true,
                  snapshot: {
                    resolveMaintenance: () =>
                      Effect.succeed(
                        makeManualOnlyProviderMaintenanceCapabilities({
                          provider: antigravityDriverKind,
                          packageName: null,
                        }),
                      ),
                    getSnapshot: Ref.get(currentSnapshot),
                    isAwaitingFirstCheck: Ref.get(awaitingFirstCheck),
                    refresh: Ref.get(currentSnapshot),
                    streamChanges: Stream.fromPubSub(snapshotChanges),
                    applyUsageLimits: () => Effect.void,
                  },
                  orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
                  textGeneration: {} as ProviderInstance["textGeneration"],
                }),
            };

            const resolverLayer = Layer.succeed(SecretResolver.SecretResolver, {
              read: (refs) =>
                Deferred.await(releaseSecrets).pipe(
                  Effect.as(refs.map(() => "sk-antigravity-secret")),
                ),
              invalidate: () => Effect.void,
              label: () => Effect.succeed("Personal 1Password"),
            });

            const { registry: instanceRegistry, mutator } =
              yield* ProviderInstanceRegistry.makeProviderInstanceRegistry({
                drivers: [driver],
                configMap: {
                  [antigravityInstanceId]: {
                    driver: antigravityDriverKind,
                    enabled: true,
                    environment: [{ name: "EXTRA_TOKEN", value: secretRef, sensitive: true }],
                    config: {},
                  },
                },
              }).pipe(Effect.provide(resolverLayer));

            yield* Effect.gen(function* () {
              const registry = yield* ProviderRegistry.ProviderRegistry;
              const [initial] = yield* registry.getProviders;
              assert.strictEqual(initial?.availability, "unavailable");
              assert.strictEqual(initial?.unavailableReason, "Reading secrets…");
              assert.deepStrictEqual(
                (yield* readProviderStatusCache(filePath))?.auth,
                cachedAntigravity.auth,
              );

              const hydratedPull = yield* Stream.toPull(
                registry.streamChanges.pipe(
                  Stream.map((providers) =>
                    providers.find((provider) => provider.instanceId === antigravityInstanceId),
                  ),
                  Stream.filter(
                    (provider): provider is ServerProvider =>
                      provider !== undefined && provider.availability !== "unavailable",
                  ),
                ),
              );
              yield* Deferred.succeed(releaseSecrets, undefined);
              const [hydrated] = yield* hydratedPull;

              // While awaiting first check, clients see the hydrated cache and disk is untouched.
              assert.strictEqual(hydrated?.status, "ready");
              assert.strictEqual(hydrated?.installed, true);
              assert.deepStrictEqual(hydrated?.auth, cachedAntigravity.auth);
              assert.deepStrictEqual(hydrated?.models, cachedAntigravity.models);
              assert.deepStrictEqual(
                (yield* readProviderStatusCache(filePath))?.checkedAt,
                cachedAntigravity.checkedAt,
              );

              const checkedPull = yield* Stream.toPull(
                registry.streamChanges.pipe(
                  Stream.map((providers) =>
                    providers.find((provider) => provider.instanceId === antigravityInstanceId),
                  ),
                  Stream.filter(
                    (provider): provider is ServerProvider =>
                      provider?.checkedAt === checkedAntigravity.checkedAt,
                  ),
                ),
              );
              yield* Ref.set(awaitingFirstCheck, false);
              yield* Ref.set(currentSnapshot, checkedAntigravity);
              yield* PubSub.publish(snapshotChanges, checkedAntigravity);
              const [afterCheck] = yield* checkedPull;

              assert.strictEqual(afterCheck?.status, "ready");
              assert.strictEqual(afterCheck?.installed, true);
              assert.strictEqual(afterCheck?.message, undefined);
              assert.deepStrictEqual(afterCheck?.auth, cachedAntigravity.auth);
              assert.deepStrictEqual(afterCheck?.models, cachedAntigravity.models);

              const persisted = yield* readProviderStatusCache(filePath);
              assert.strictEqual(persisted?.status, "ready");
              assert.deepStrictEqual(persisted?.auth, cachedAntigravity.auth);
              assert.deepStrictEqual(persisted?.models, cachedAntigravity.models);
              assert.strictEqual(persisted?.checkedAt, checkedAntigravity.checkedAt);
            }).pipe(
              Effect.provide(
                ProviderRegistry.layer.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      Layer.succeed(
                        ProviderInstanceRegistry.ProviderInstanceRegistry,
                        instanceRegistry,
                      ),
                      Layer.succeed(
                        ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
                        mutator,
                      ),
                    ),
                  ),
                ),
              ),
              Effect.scoped,
            );
          }).pipe(
            Effect.provide(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-deferred-secret-antigravity-",
              }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
            ),
          ),
      );

      it.effect(
        "hydrates on-disk cache across locked-vault reloadSecretsAndRefresh and applySecretAndRefresh",
        () =>
          Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            const codexDriverKind = ProviderDriverKind.make("codex");
            const codexInstanceId = ProviderInstanceId.make("codex-vault");
            const codexSecretRef: SecretReference = {
              provider: SecretProviderId.make("op-personal"),
              reference: "op://Private/Codex/key",
            };
            const cachedCodex = cachedCodexSeed;
            const failedCodexCheck = {
              ...cachedCodex,
              checkedAt: "2026-09-04T19:06:00.000Z",
              status: "error",
              installed: true,
              auth: { status: "unknown" },
              models: [],
              message: "Transient probe failure",
            } satisfies ServerProvider;

            const agyCachePath = yield* resolveProviderStatusCachePath({
              cacheDir: config.providerStatusCacheDir,
              instanceId: antigravityInstanceId,
            });
            const codexCachePath = yield* resolveProviderStatusCachePath({
              cacheDir: config.providerStatusCacheDir,
              instanceId: codexInstanceId,
            });
            yield* writeProviderStatusCache({
              filePath: agyCachePath,
              provider: cachedAntigravity,
            });
            yield* writeProviderStatusCache({ filePath: codexCachePath, provider: cachedCodex });

            const vault = new Map<string, string | undefined>();
            const resolverLayer = Layer.succeed(SecretResolver.SecretResolver, {
              read: (refs) => Effect.sync(() => refs.map((ref) => vault.get(ref.reference))),
              invalidate: () => Effect.void,
              label: () => Effect.succeed("Personal 1Password"),
            });

            const agyDriver: AnyProviderDriver<never> = {
              driverKind: antigravityDriverKind,
              metadata: { displayName: "Antigravity", hasDefaultInstance: true },
              configSchema: Schema.Struct({}),
              defaultConfig: () => ({}),
              create: ({ instanceId }) =>
                Effect.succeed({
                  instanceId,
                  driverKind: antigravityDriverKind,
                  continuationIdentity: {
                    driverKind: antigravityDriverKind,
                    continuationKey: `antigravity:instance:${instanceId}`,
                  },
                  displayName: undefined,
                  enabled: true,
                  snapshot: {
                    resolveMaintenance: () =>
                      Effect.succeed(
                        makeManualOnlyProviderMaintenanceCapabilities({
                          provider: antigravityDriverKind,
                          packageName: null,
                        }),
                      ),
                    // First check already completed before syncLiveSources attaches.
                    getSnapshot: Effect.succeed(checkedAntigravity),
                    isAwaitingFirstCheck: Effect.succeed(false),
                    refresh: Effect.succeed(checkedAntigravity),
                    streamChanges: Stream.empty,
                    applyUsageLimits: () => Effect.void,
                  },
                  orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
                  textGeneration: {} as ProviderInstance["textGeneration"],
                }),
            };
            const codexDriver: AnyProviderDriver<never> = {
              driverKind: codexDriverKind,
              metadata: { displayName: "Codex", hasDefaultInstance: false },
              configSchema: Schema.Struct({}),
              defaultConfig: () => ({}),
              create: ({ instanceId }) =>
                Effect.succeed({
                  instanceId,
                  driverKind: codexDriverKind,
                  continuationIdentity: {
                    driverKind: codexDriverKind,
                    continuationKey: `codex:instance:${instanceId}`,
                  },
                  displayName: undefined,
                  enabled: true,
                  snapshot: {
                    resolveMaintenance: () =>
                      Effect.succeed(
                        makeManualOnlyProviderMaintenanceCapabilities({
                          provider: codexDriverKind,
                          packageName: null,
                        }),
                      ),
                    getSnapshot: Effect.succeed(failedCodexCheck),
                    isAwaitingFirstCheck: Effect.succeed(false),
                    refresh: Effect.succeed(failedCodexCheck),
                    streamChanges: Stream.empty,
                    applyUsageLimits: () => Effect.void,
                  },
                  orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
                  textGeneration: {} as ProviderInstance["textGeneration"],
                }),
            };

            const { registry: instanceRegistry, mutator } =
              yield* ProviderInstanceRegistry.makeProviderInstanceRegistry({
                drivers: [agyDriver, codexDriver],
                configMap: {
                  [antigravityInstanceId]: {
                    driver: antigravityDriverKind,
                    enabled: true,
                    environment: [{ name: "EXTRA_TOKEN", value: secretRef, sensitive: true }],
                    config: {},
                  },
                  [codexInstanceId]: {
                    driver: codexDriverKind,
                    enabled: true,
                    environment: [
                      { name: "OPENAI_API_KEY", value: codexSecretRef, sensitive: true },
                    ],
                    config: {},
                  },
                },
              }).pipe(Effect.provide(resolverLayer));

            // Wait for the deferred startup read to finish and park both instances as unreadable.
            const instanceChanges = yield* instanceRegistry.subscribeChanges;
            const initialUnavailable = yield* instanceRegistry.listUnavailable;
            if (initialUnavailable.some((p) => p.unavailableReason === "Reading secrets…")) {
              yield* PubSub.take(instanceChanges);
            }

            yield* Effect.gen(function* () {
              const registry = yield* ProviderRegistry.ProviderRegistry;
              const lockedProviders = yield* registry.getProviders;
              assert.strictEqual(
                lockedProviders.find((p) => p.instanceId === antigravityInstanceId)?.availability,
                "unavailable",
              );
              assert.strictEqual(
                lockedProviders.find((p) => p.instanceId === codexInstanceId)?.availability,
                "unavailable",
              );

              // Unlock Antigravity's secret and recover via reloadSecretsAndRefresh.
              vault.set(secretRef.reference, "sk-unlocked-agy");
              const afterReload = yield* registry.reloadSecretsAndRefresh(antigravityInstanceId);
              const agy = afterReload.find((p) => p.instanceId === antigravityInstanceId);
              assert.strictEqual(agy?.availability, undefined);
              assert.strictEqual(agy?.status, "ready");
              assert.strictEqual(agy?.message, undefined);
              assert.deepStrictEqual(agy?.auth, cachedAntigravity.auth);
              assert.deepStrictEqual(agy?.models, cachedAntigravity.models);

              const persistedAgy = yield* readProviderStatusCache(agyCachePath);
              assert.strictEqual(persistedAgy?.status, "ready");
              assert.deepStrictEqual(persistedAgy?.auth, cachedAntigravity.auth);
              assert.deepStrictEqual(persistedAgy?.models, cachedAntigravity.models);

              // Recover Codex via applySecretAndRefresh while its first probe errors.
              const afterApply = yield* registry.applySecretAndRefresh(
                codexSecretRef,
                "sk-unlocked-codex",
              );
              const codex = afterApply.find((p) => p.instanceId === codexInstanceId);
              assert.strictEqual(codex?.availability, undefined);
              assert.strictEqual(codex?.status, "error");
              assert.strictEqual(codex?.modelsRetained, true);
              assert.deepStrictEqual(codex?.models, cachedCodex.models);

              const persistedCodex = yield* readProviderStatusCache(codexCachePath);
              assert.strictEqual(persistedCodex?.modelsRetained, true);
              assert.deepStrictEqual(persistedCodex?.models, cachedCodex.models);
            }).pipe(
              Effect.provide(
                ProviderRegistry.layer.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      Layer.succeed(
                        ProviderInstanceRegistry.ProviderInstanceRegistry,
                        instanceRegistry,
                      ),
                      Layer.succeed(
                        ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
                        mutator,
                      ),
                    ),
                  ),
                ),
              ),
              Effect.scoped,
            );
          }).pipe(
            Effect.provide(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-vault-recovered-cache-hydration-",
              }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
            ),
          ),
      );

      it.effect(
        "still hydrates on-disk cache when the first live instance is superseded mid-sync",
        () =>
          Effect.gen(function* () {
            const config = yield* ServerConfig.ServerConfig;
            const filePath = yield* resolveProviderStatusCachePath({
              cacheDir: config.providerStatusCacheDir,
              instanceId: antigravityInstanceId,
            });
            yield* writeProviderStatusCache({ filePath, provider: cachedAntigravity });

            const releaseSecrets = yield* Deferred.make<void>();
            const x1ReadingSnapshot = yield* Deferred.make<void>();
            const releaseX1Snapshot = yield* Deferred.make<void>();
            const x2AfterSeedPublished = yield* Deferred.make<void>();
            const releaseX2AfterSeed = yield* Deferred.make<void>();
            let x2AwaitingChecks = 0;
            const x3Subscribed = yield* Deferred.make<void>();
            const x3Snapshot = yield* Ref.make<ServerProvider>(preCheckAntigravity);
            const x3AwaitingFirstCheck = yield* Ref.make(true);
            const x3SnapshotChanges = yield* PubSub.unbounded<ServerProvider>();
            const x4Subscribed = yield* Deferred.make<void>();
            const rebuiltAntigravity = {
              ...checkedAntigravity,
              checkedAt: "2026-09-04T19:05:02.000Z",
              version: "1.7.0",
            } satisfies ServerProvider;
            let generation = 0;

            const driver: AnyProviderDriver<never> = {
              driverKind: antigravityDriverKind,
              metadata: {
                displayName: "Antigravity",
                hasDefaultInstance: true,
              },
              configSchema: Schema.Struct({}),
              defaultConfig: () => ({}),
              create: ({ instanceId }) =>
                Effect.sync(() => {
                  const instanceGeneration = ++generation;
                  return {
                    instanceId,
                    driverKind: antigravityDriverKind,
                    continuationIdentity: {
                      driverKind: antigravityDriverKind,
                      continuationKey: `antigravity:instance:${instanceId}`,
                    },
                    displayName: undefined,
                    enabled: true,
                    snapshot: {
                      resolveMaintenance: () =>
                        Effect.succeed(
                          makeManualOnlyProviderMaintenanceCapabilities({
                            provider: antigravityDriverKind,
                            packageName: null,
                          }),
                        ),
                      getSnapshot:
                        instanceGeneration === 1
                          ? Deferred.succeed(x1ReadingSnapshot, undefined).pipe(
                              Effect.andThen(Deferred.await(releaseX1Snapshot)),
                              Effect.as(preCheckAntigravity),
                            )
                          : instanceGeneration === 2
                            ? Effect.succeed(preCheckAntigravity)
                            : instanceGeneration === 3
                              ? Ref.get(x3Snapshot)
                              : Effect.succeed(rebuiltAntigravity),
                      isAwaitingFirstCheck:
                        instanceGeneration === 1
                          ? Effect.succeed(true)
                          : instanceGeneration === 2
                            ? Effect.suspend(() => {
                                x2AwaitingChecks += 1;
                                if (x2AwaitingChecks === 1) {
                                  return Effect.succeed(true);
                                }
                                // Second check runs after seed publication and before nextSubs records X2.
                                return Deferred.succeed(x2AfterSeedPublished, undefined).pipe(
                                  Effect.andThen(Deferred.await(releaseX2AfterSeed)),
                                  Effect.as(true),
                                );
                              })
                            : instanceGeneration === 3
                              ? Ref.get(x3AwaitingFirstCheck)
                              : Effect.succeed(true),
                      refresh:
                        instanceGeneration === 4
                          ? Effect.succeed(rebuiltAntigravity)
                          : Ref.get(x3Snapshot),
                      streamChanges:
                        instanceGeneration === 3
                          ? Stream.fromEffect(Deferred.succeed(x3Subscribed, undefined)).pipe(
                              Stream.drain,
                              Stream.concat(Stream.fromPubSub(x3SnapshotChanges)),
                            )
                          : instanceGeneration === 4
                            ? Stream.fromEffect(Deferred.succeed(x4Subscribed, undefined)).pipe(
                                Stream.drain,
                              )
                            : Stream.empty,
                      applyUsageLimits: () => Effect.void,
                    },
                    orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
                    textGeneration: {} as ProviderInstance["textGeneration"],
                  } satisfies ProviderInstance;
                }),
            };

            const resolverLayer = Layer.succeed(SecretResolver.SecretResolver, {
              read: (refs) =>
                Deferred.await(releaseSecrets).pipe(
                  Effect.as(refs.map(() => "sk-antigravity-secret")),
                ),
              invalidate: () => Effect.void,
              label: () => Effect.succeed("Personal 1Password"),
            });

            const { registry: instanceRegistry, mutator } =
              yield* ProviderInstanceRegistry.makeProviderInstanceRegistry({
                drivers: [driver],
                configMap: {
                  [antigravityInstanceId]: {
                    driver: antigravityDriverKind,
                    enabled: true,
                    environment: [{ name: "EXTRA_TOKEN", value: secretRef, sensitive: true }],
                    config: {},
                  },
                },
              }).pipe(Effect.provide(resolverLayer));

            yield* Effect.gen(function* () {
              const registry = yield* ProviderRegistry.ProviderRegistry;
              const [initial] = yield* registry.getProviders;
              assert.strictEqual(initial?.availability, "unavailable");

              const hydratedPull = yield* Stream.toPull(
                registry.streamChanges.pipe(
                  Stream.map((providers) =>
                    providers.find((provider) => provider.instanceId === antigravityInstanceId),
                  ),
                  Stream.filter(
                    (provider): provider is ServerProvider =>
                      provider !== undefined && provider.availability !== "unavailable",
                  ),
                ),
              );

              // Release deferred startup secret so X1 becomes live and enters syncLiveSources #1.
              yield* Deferred.succeed(releaseSecrets, undefined);
              yield* Deferred.await(x1ReadingSnapshot);

              // Supersede X1 with X2 while syncLiveSources #1 is suspended before seed publication.
              yield* mutator.rebuild([antigravityInstanceId]);
              assert.strictEqual(generation, 2);

              yield* Deferred.succeed(releaseX1Snapshot, undefined);
              const [hydrated] = yield* hydratedPull;

              // X2 hydrates from disk and publishes its awaiting seed.
              assert.strictEqual(hydrated?.status, "ready");
              assert.strictEqual(hydrated?.installed, true);
              assert.deepStrictEqual(hydrated?.auth, cachedAntigravity.auth);
              assert.deepStrictEqual(hydrated?.models, cachedAntigravity.models);

              // Wait until X2 has published its hydrated seed but has not yet been recorded in liveSubsRef,
              // then supersede X2 with X3.
              yield* Deferred.await(x2AfterSeedPublished);
              yield* mutator.rebuild([antigravityInstanceId]);
              assert.strictEqual(generation, 3);
              yield* Deferred.succeed(releaseX2AfterSeed, undefined);

              // Wait for syncLiveSources to subscribe and finish processing X3.
              yield* Deferred.await(x3Subscribed);
              const afterX3Sync = (yield* registry.refreshInstance(
                ProviderInstanceId.make("sync-barrier"),
              )).find((provider) => provider.instanceId === antigravityInstanceId);

              // X3 must inherit first-check protection from X2's awaiting hydrated seed and neither
              // publish nor persist its pre-check placeholder.
              assert.strictEqual(afterX3Sync?.status, "ready");
              assert.strictEqual(afterX3Sync?.installed, true);
              assert.strictEqual(afterX3Sync?.checkedAt, cachedAntigravity.checkedAt);
              assert.deepStrictEqual(afterX3Sync?.auth, cachedAntigravity.auth);
              assert.deepStrictEqual(afterX3Sync?.models, cachedAntigravity.models);
              const cacheBeforeX3Check = yield* readProviderStatusCache(filePath);
              assert.strictEqual(cacheBeforeX3Check?.status, "ready");
              assert.strictEqual(cacheBeforeX3Check?.installed, true);
              assert.strictEqual(cacheBeforeX3Check?.checkedAt, cachedAntigravity.checkedAt);

              const checkedPull = yield* Stream.toPull(
                registry.streamChanges.pipe(
                  Stream.map((providers) =>
                    providers.find((provider) => provider.instanceId === antigravityInstanceId),
                  ),
                  Stream.filter(
                    (provider): provider is ServerProvider =>
                      provider?.checkedAt === checkedAntigravity.checkedAt,
                  ),
                ),
              );
              yield* Ref.set(x3AwaitingFirstCheck, false);
              yield* Ref.set(x3Snapshot, checkedAntigravity);
              yield* PubSub.publish(x3SnapshotChanges, checkedAntigravity);
              const [afterCheck] = yield* checkedPull;

              assert.strictEqual(afterCheck?.status, "ready");
              assert.strictEqual(afterCheck?.installed, true);
              assert.strictEqual(afterCheck?.message, undefined);
              assert.deepStrictEqual(afterCheck?.auth, cachedAntigravity.auth);
              assert.deepStrictEqual(afterCheck?.models, cachedAntigravity.models);

              const persisted = yield* readProviderStatusCache(filePath);
              assert.strictEqual(persisted?.status, "ready");
              assert.deepStrictEqual(persisted?.auth, cachedAntigravity.auth);
              assert.deepStrictEqual(persisted?.models, cachedAntigravity.models);
              assert.strictEqual(persisted?.checkedAt, checkedAntigravity.checkedAt);

              // Once X3 has completed its first check, rebuilding into X4 preserves existing rebuild
              // behavior instead of suppressing X4's snapshot behind awaiting-seed protection.
              yield* mutator.rebuild([antigravityInstanceId]);
              assert.strictEqual(generation, 4);
              yield* Deferred.await(x4Subscribed);
              const afterX4Rebuild = (yield* registry.refreshInstance(
                ProviderInstanceId.make("sync-barrier"),
              )).find((provider) => provider.instanceId === antigravityInstanceId);
              assert.strictEqual(afterX4Rebuild?.checkedAt, rebuiltAntigravity.checkedAt);
              assert.strictEqual(afterX4Rebuild?.version, rebuiltAntigravity.version);
            }).pipe(
              Effect.provide(
                ProviderRegistry.layer.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      Layer.succeed(
                        ProviderInstanceRegistry.ProviderInstanceRegistry,
                        instanceRegistry,
                      ),
                      Layer.succeed(
                        ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
                        mutator,
                      ),
                    ),
                  ),
                ),
              ),
              Effect.scoped,
            );
          }).pipe(
            Effect.provide(
              ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-superseded-mid-sync-cache-hydration-",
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

      it("clears models after sign-out, disable, uninstall, or an empty successful refresh", () => {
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
          emptyProvider,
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
    });

    it.effect("invalidates model caches only for an explicit model refresh", () =>
      Effect.gen(function* () {
        const forceRefreshCalls = yield* Ref.make(0);
        const manifest = yield* Ref.make(ModelManifest.BUNDLED_MODEL_MANIFEST);
        const updateEvents = yield* Ref.make<ReadonlyArray<string>>([]);
        const hookFails = yield* Ref.make(false);
        const installerRefreshes = yield* Ref.make(0);
        // The lock is machine-wide, so another run of this test must not share it.
        const installerLockKey = `shared-installer-${process.pid}`;
        const settings = yield* ServerSettingsModule.ServerSettingsService;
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
            const snapshotRef = yield* Ref.make<ServerProvider>(provider);
            const invalidations = yield* Ref.make(0);
            const probes = yield* Ref.make(0);
            const maintenanceReads = yield* Ref.make<ReadonlyArray<boolean | "afterUpdate">>([]);
            const usageReads = yield* Ref.make<ReadonlyArray<boolean>>([]);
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
                    Effect.as({
                      ...makeManualOnlyProviderMaintenanceCapabilities({
                        provider: driver,
                        packageName: `${name}-package`,
                      }),
                      // Both instances sit on one installation.
                      refreshLatestVersionSource: {
                        key: "shared-installer",
                        lockKey: installerLockKey,
                        // Counts twice if the refresh does not hold the lock, so an updater could start.
                        run: Ref.update(installerRefreshes, (count) => count + 1).pipe(
                          Effect.andThen(
                            runUnlessUpdating(
                              installerLockKey,
                              Ref.update(installerRefreshes, (count) => count + 1),
                            ),
                          ),
                          Effect.asVoid,
                        ),
                      },
                    }),
                  ),
                getSnapshot: Ref.get(snapshotRef),
                refresh: Ref.update(probes, (count) => count + 1).pipe(
                  Effect.andThen(Ref.get(snapshotRef)),
                ),
                refreshUsage: (options) =>
                  Ref.update(usageReads, (reads) => [...reads, options?.fresh === true]).pipe(
                    Effect.andThen(
                      Ref.update(snapshotRef, (current) => ({
                        ...current,
                        usageLimits: { checkedAt: "2026-06-10T00:05:00.000Z", windows: [] },
                      })),
                    ),
                  ),
                streamChanges: Stream.empty,
                applyUsageLimits: () => Effect.void,
              },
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
            const takeUsageReads = Ref.getAndSet(usageReads, []);
            return { instance, invalidations, probes, takeMaintenanceReads, takeUsageReads };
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
          assert.strictEqual(yield* Ref.get(forceRefreshCalls), 0);
          assert.strictEqual(yield* Ref.get(first.invalidations), 0);
          assert.strictEqual(yield* readCachedVersion("codex_first-package"), "1.0.0");
          yield* first.takeMaintenanceReads;

          // With update checks off, an explicit refresh still drops caches but fetches nothing.
          yield* settings.updateSettings({ enableProviderUpdateChecks: false });
          yield* registry.invalidateModelCaches({ instanceId: first.instance.instanceId });
          assert.strictEqual(yield* Ref.get(installerRefreshes), 0);
          yield* settings.updateSettings({ enableProviderUpdateChecks: true });
          // The instance refresh that follows resolves installer metadata fresh itself.
          assert.deepStrictEqual(yield* first.takeMaintenanceReads, [false]);
          assert.strictEqual(yield* Ref.get(forceRefreshCalls), 1);
          assert.strictEqual(yield* Ref.get(first.invalidations), 1);
          assert.strictEqual(yield* Ref.get(second.invalidations), 0);
          assert.strictEqual(yield* readCachedVersion("codex_first-package"), "2.0.0");
          assert.strictEqual(yield* readCachedVersion("codex_second-package"), "1.0.0");

          yield* registry.invalidateModelCaches({});
          // Only an explicit refresh fetches installer metadata, once per shared installation.
          assert.strictEqual(yield* Ref.get(installerRefreshes), 1);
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

          // A limits refresh updates limits directly and skips full probes and maintenance checks.
          const probesBeforeLimits = yield* Ref.get(first.probes);
          yield* first.takeMaintenanceReads;
          yield* registry.refreshUsageLimits();
          assert.strictEqual(yield* Ref.get(first.probes), probesBeforeLimits);
          assert.deepStrictEqual(yield* first.takeMaintenanceReads, []);
          const refreshedFirst = (yield* registry.getProviders).find(
            (entry) => entry.instanceId === first.instance.instanceId,
          );
          assert.strictEqual(refreshedFirst?.usageLimits?.checkedAt, "2026-06-10T00:05:00.000Z");
          // Only a user's refresh lets providers skip their read interval.
          assert.deepStrictEqual(yield* first.takeUsageReads, [false]);
          yield* registry.refreshUsageLimits(undefined, { fresh: true });
          yield* registry.refreshUsageLimits(second.instance.instanceId, { fresh: true });
          assert.deepStrictEqual(yield* first.takeUsageReads, [true]);
          assert.deepStrictEqual(yield* second.takeUsageReads, [false, true, true]);

          yield* first.takeMaintenanceReads;
          yield* Ref.set(updateEvents, []);
          yield* registry.refreshAfterUpdate(first.instance.driverKind, first.instance.instanceId);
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

          // A check during an update leaves the installer alone; the next one refreshes it.
          yield* ProviderLatestVersions.ProviderLatestVersions.use((versions) =>
            versions.invalidate("shared-installer"),
          );
          const refreshesBefore = yield* Ref.get(installerRefreshes);
          yield* runUnlessUpdating(installerLockKey, registry.invalidateModelCaches({}));
          assert.strictEqual(yield* Ref.get(installerRefreshes), refreshesBefore);
          yield* registry.invalidateModelCaches({});
          assert.strictEqual(yield* Ref.get(installerRefreshes), refreshesBefore + 1);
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
            models: [],
            slashCommands: [],
            skills: [],
          } as const satisfies ServerProvider;
          const scanStarted = yield* Deferred.make<void>();
          const releaseScan = yield* Deferred.make<void>();
          const scans = yield* Ref.make(0);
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
              applyUsageLimits: () => Effect.void,
            },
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

    it.effect.each([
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
    ])("rebuilds only instances missing their CLI when a refresh finds a new $name", (host) =>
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
                applyUsageLimits: () => Effect.void,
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
                  Layer.succeed(
                    ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
                    ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator.of({
                      reconcile: () => Effect.void,
                      reloadSecrets: () => Effect.void,
                      rebuild: (ids) => Effect.sync(() => void rebuilt.push(ids)),
                      applySecret: () => Effect.succeed([]),
                    }),
                  ),
                ),
                Layer.provideMerge(
                  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
                    getInstance: (id) => Effect.succeed(instances.find((i) => i.instanceId === id)),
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

    it.effect("scans a cwd whose folder came back while its fallback scan was running", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        const instanceId = h.first.instance.instanceId;
        const fallback = yield* h.registry
          .refreshWorkspaceSnapshot({ instanceId, cwd: "/workspace", scanCwd: "/project" })
          .pipe(Effect.forkChild);
        const completeFallback = yield* h.nextScan("/project");
        const direct = yield* h
          .refresh("/workspace")
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* completeFallback("project");
        yield* Fiber.join(fallback);
        // A request that settles for the fallback returns here without scanning.
        const completeDirect = yield* Effect.raceFirst(
          h.nextScan("/workspace"),
          Fiber.join(direct).pipe(Effect.andThen(Effect.die("answered from the project scan"))),
        );
        yield* completeDirect("worktree");
        assert.deepEqual(
          (yield* Fiber.join(direct))[0]?.workspaceSnapshots
            ?.find((snapshot) => snapshot.cwd === "/workspace")
            ?.skills.map((skill) => skill.name),
          ["worktree"],
        );
      }),
    );

    it.effect(
      "skips the scan of a provider without workspace models for a models-only lookup",
      () =>
        Effect.gen(function* () {
          const h = yield* makeWorkspaceRescanHarness;
          const instanceId = h.first.instance.instanceId;
          yield* h.registry.refreshWorkspaceSnapshot({
            instanceId,
            cwd: "/workspace",
            modelsOnly: true,
          });
          assert.equal(yield* Queue.size(h.scans), 0);
          assert.isUndefined(yield* h.skillsOf("/workspace"));
        }),
    );

    it.effect("publishes a usage access answer for an instance the registry kept live", () =>
      Effect.gen(function* () {
        const driverKind = ProviderDriverKind.make("pi");
        const instanceId = ProviderInstanceId.make("usage-access");
        // Like a driver that already asked for access, it has nothing new to publish.
        const snapshot = {
          instanceId,
          driver: driverKind,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-10-03T00:00:00.000Z",
          version: "1.0.0",
          models: [],
          slashCommands: [],
          skills: [],
          usageLimits: {
            checkedAt: "2026-10-03T00:00:00.000Z",
            windows: [],
            needsUsageAccess: true,
          },
        } as const satisfies ServerProvider;
        const driver: AnyProviderDriver = {
          driverKind,
          metadata: { displayName: "Usage access fixture" },
          configSchema: Schema.Unknown,
          defaultConfig: () => ({}),
          create: () =>
            Effect.succeed({
              instanceId,
              driverKind,
              enabled: true,
              displayName: undefined,
              continuationIdentity: { driverKind, continuationKey: `${driverKind}:usage-access` },
              snapshot: {
                resolveMaintenance: () =>
                  Effect.succeed(
                    makeManualOnlyProviderMaintenanceCapabilities({
                      provider: driverKind,
                      packageName: null,
                    }),
                  ),
                getSnapshot: Effect.succeed(snapshot),
                refresh: Effect.succeed(snapshot),
                streamChanges: Stream.empty,
                applyUsageLimits: () => Effect.void,
              },
              orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
              textGeneration: {} as ProviderInstance["textGeneration"],
            } satisfies ProviderInstance),
        };
        const entry = { driver: driverKind, enabled: true };
        const built = yield* ProviderInstanceRegistry.makeProviderInstanceRegistry({
          drivers: [driver],
          configMap: { [instanceId]: entry },
        }).pipe(
          Effect.provide(
            SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) }),
          ),
        );
        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const [unanswered] = yield* registry.getProviders;
          expect(unanswered?.usageLimits).toEqual(snapshot.usageLimits);
          const answer = Effect.fnUntraced(function* (
            usageAccess: "allowed" | "denied",
            denied: true | undefined,
          ) {
            const published = yield* registry.streamChanges.pipe(
              Stream.filter(([row]) => row?.usageLimits?.usageAccessDenied === denied),
              Stream.runHead,
              Effect.forkChild({ startImmediately: true }),
            );
            yield* built.mutator.reconcile({ [instanceId]: { ...entry, usageAccess } });
            yield* Fiber.join(published);
          });
          yield* answer("denied", true);
          yield* answer("allowed", undefined);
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
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-usage-access-" }).pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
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

    it.effect("rescans a current cwd when T3 changed its workspace", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        yield* h.seed("/workspace");
        yield* h.registry.rescanWorkspace("/workspace");
        const complete = yield* h.nextScan("/workspace");
        yield* complete("linked");
        yield* h.drainRescans;
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["linked"]);
        assert.isString(yield* h.rescannedAtOf);
      }),
    );

    it.effect("scans scanCwd for a missing cwd, then the cwd once its folder is back", () =>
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
            applyUsageLimits: () => Effect.void,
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

          // Still missing: the cached fallback answers.
          yield* registry.refreshWorkspaceSnapshot({
            instanceId,
            cwd: "/worktree",
            scanCwd: "/project",
          });
          assert.deepStrictEqual(yield* Ref.get(scannedDirectories), ["/project"]);

          const restored = (yield* registry.refreshWorkspaceSnapshot({
            instanceId,
            cwd: "/worktree",
            scanCwd: "/worktree",
          }))[0]?.workspaceSnapshots?.find((snapshot) => snapshot.cwd === "/worktree");
          assert.deepStrictEqual(yield* Ref.get(scannedDirectories), ["/project", "/worktree"]);
          assert.deepStrictEqual(
            restored?.skills.map((skill) => skill.path),
            ["/worktree/finalize"],
          );
          assert.isUndefined(restored?.fallbackCwd);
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
        const latestSnapshot = yield* Ref.make<ServerProvider>(provider);
        const probeStarted = yield* Deferred.make<void>();
        const releaseProbe = yield* Deferred.make<void>();
        const stalePassStarted = yield* Deferred.make<void>();
        const releaseStalePass = yield* Deferred.make<void>();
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
              getSnapshot: Ref.get(latestSnapshot),
              refresh: Effect.gen(function* () {
                const call = yield* Ref.updateAndGet(refreshCalls, (count) => count + 1);
                if (call === 1) {
                  yield* Deferred.succeed(probeStarted, undefined);
                  yield* Deferred.await(releaseProbe);
                } else if (call === 3) {
                  yield* Deferred.succeed(stalePassStarted, undefined);
                  yield* Deferred.await(releaseStalePass);
                }
                const next = { ...provider, version: `1.0.${call}` };
                yield* Ref.set(latestSnapshot, next);
                return next;
              }),
              streamChanges: Stream.empty,
              applyUsageLimits: () => Effect.void,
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
        const layerModelManifest = Layer.succeed(ModelManifest.ModelManifest, {
          current: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
          refresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
          forceRefresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
          refreshOnDemand: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
          refreshInBackground: Effect.void,
        });
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(layerUnusedMutator),
            Layer.provide(layerModelManifest),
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
          expect(yield* Fiber.join(first)).toEqual([
            expect.objectContaining({ ...provider, version: "1.0.1" }),
          ]);
          expect(yield* Fiber.join(second)).toEqual([
            expect.objectContaining({ ...provider, version: "1.0.1" }),
          ]);
          assert.strictEqual(yield* Ref.get(refreshCalls), 1);

          yield* registry.refresh();
          assert.strictEqual(yield* Ref.get(refreshCalls), 2);

          // A refresh requested after `invalidateModelCaches` must not return a pass started before invalidation.
          const preInvalidation = yield* registry.refresh().pipe(Effect.forkChild);
          yield* Deferred.await(stalePassStarted);
          yield* registry.invalidateModelCaches({});
          const postInvalidation = yield* registry.refresh().pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(refreshCalls), 3);

          yield* Deferred.succeed(releaseStalePass, undefined);
          expect(yield* Fiber.join(preInvalidation)).toEqual([
            expect.objectContaining({ ...provider, version: "1.0.3" }),
          ]);
          expect(yield* Fiber.join(postInvalidation)).toEqual([
            expect.objectContaining({ ...provider, version: "1.0.4" }),
          ]);
          assert.strictEqual(yield* Ref.get(refreshCalls), 4);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect(
      "keeps a post-update refresh snapshot when an older streamed snapshot is queued behind a slow cache write",
      () =>
        Effect.gen(function* () {
          const driver = ProviderDriverKind.make("antigravity");
          const instanceId = ProviderInstanceId.make("antigravity");
          const make = (version: string, second: number): ServerProvider => ({
            instanceId,
            driver,
            status: "ready",
            enabled: true,
            installed: true,
            auth: { status: "authenticated" },
            checkedAt: `2026-06-10T00:00:0${second}.000Z`,
            version,
            models: [],
            slashCommands: [],
            skills: [],
          });
          const snapshotRef = yield* Ref.make<ServerProvider>(make("1.6.2", 0));
          const changes = yield* PubSub.unbounded<ServerProvider>();
          const publish = (provider: ServerProvider) =>
            Ref.set(snapshotRef, provider).pipe(Effect.andThen(PubSub.publish(changes, provider)));
          const instance = {
            instanceId,
            driverKind: driver,
            continuationIdentity: { driverKind: driver, continuationKey: "antigravity" },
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
              refresh: Effect.suspend(() => {
                const fresh = make("1.6.3", 3);
                return publish(fresh).pipe(Effect.as(fresh));
              }),
              streamChanges: Stream.fromPubSub(changes),
              applyUsageLimits: () => Effect.void,
            },
            orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
            textGeneration: {} as ProviderInstance["textGeneration"],
          } satisfies ProviderInstance;

          const gated = yield* Ref.make(false);
          const writes = yield* Queue.unbounded<Deferred.Deferred<void>>();
          const layerSlowDisk = Layer.effect(
            FileSystem.FileSystem,
            Effect.map(FileSystem.FileSystem, (fs) => ({
              ...fs,
              makeTempDirectory: (
                ...args: Parameters<FileSystem.FileSystem["makeTempDirectory"]>
              ) =>
                Effect.gen(function* () {
                  if (yield* Ref.get(gated)) {
                    const release = yield* Deferred.make<void>();
                    yield* Queue.offer(writes, release);
                    yield* Deferred.await(release);
                  }
                  return yield* fs.makeTempDirectory(...args);
                }),
            })),
          ).pipe(Layer.provide(NodeServices.layer));

          const lookupsUntilHold = yield* Ref.make(Infinity);
          const staleDrained = yield* Deferred.make<void>();
          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            assert.strictEqual((yield* registry.getProviders)[0]?.version, "1.6.2");
            yield* Ref.set(gated, true);
            yield* publish(make("1.6.2", 1));
            const streamWrite = yield* Queue.take(writes);
            yield* publish({
              ...make("1.6.2", 2),
              versionAdvisory: {
                status: "current",
                currentVersion: "1.6.2",
                latestVersion: "1.6.2",
                updateCommand: null,
                canUpdate: true,
                checkedAt: "2026-06-10T00:00:02.000Z",
                message: null,
              },
            });

            const update = yield* registry
              .refreshAfterUpdate(driver, instanceId)
              .pipe(Effect.forkChild);
            const probeWrite = yield* Queue.take(writes);
            assert.strictEqual((yield* registry.getProviders)[0]?.version, "1.6.3");
            const failedUpdate = {
              status: "failed",
              startedAt: "2026-06-10T00:00:03.000Z",
              finishedAt: "2026-06-10T00:00:04.000Z",
              message: "update failed",
              output: null,
            } satisfies ServerProviderUpdateState;
            yield* registry.setProviderMaintenanceActionState({
              instanceIds: [instanceId],
              action: "update",
              state: failedUpdate,
            });

            // The older cache write finishes last, then the queued stale snapshot is handled.
            yield* Ref.set(gated, false);
            yield* Deferred.succeed(probeWrite, undefined);
            assert.strictEqual((yield* Fiber.join(update))[0]?.version, "1.6.3");
            // Only the stream looks the instance up from here: the stale entry, then the probe's.
            yield* Ref.set(lookupsUntilHold, 2);
            yield* Deferred.succeed(streamWrite, undefined);
            yield* Deferred.await(staleDrained);
            const finalProvider = (yield* registry.getProviders)[0];
            assert.strictEqual(finalProvider?.version, "1.6.3");
            // The dropped snapshot says "current", which would otherwise clear the failure.
            assert.deepStrictEqual(finalProvider?.updateState, failedUpdate);
            const { providerStatusCacheDir } = yield* ServerConfig.ServerConfig;
            const cached = yield* readProviderStatusCache(
              yield* resolveProviderStatusCachePath({
                cacheDir: providerStatusCacheDir,
                instanceId,
              }),
            );
            assert.strictEqual(cached?.version, "1.6.3");
          }).pipe(
            Effect.provide(
              ProviderRegistry.layer.pipe(
                Layer.provide(layerUnusedMutator),
                Layer.provideMerge(
                  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
                    getInstance: (id) =>
                      Effect.gen(function* () {
                        if (id !== instanceId) return undefined;
                        // Hold the streamed probe, or it would repair an overwritten version.
                        if ((yield* Ref.updateAndGet(lookupsUntilHold, (n) => n - 1)) === 0) {
                          yield* Deferred.succeed(staleDrained, undefined);
                          return yield* Effect.never;
                        }
                        return instance;
                      }),
                    listInstances: Effect.succeed([instance]),
                    listUnavailable: Effect.succeed([]),
                    streamChanges: Stream.empty,
                    subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
                  }),
                ),
                Layer.provideMerge(
                  ServerConfig.layerTest(process.cwd(), { prefix: "t3-stale-snapshot-" }),
                ),
                Layer.provideMerge(layerSlowDisk),
                Layer.provideMerge(NodeServices.layer),
              ),
            ),
          );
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
            applyUsageLimits: () => Effect.void,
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
              applyUsageLimits: () => Effect.void,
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

    it.effect("returns the cached provider list when a manual refresh fails", () =>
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
        const instance = {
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
            refresh: Effect.die(new Error("simulated refresh failure")),
            streamChanges: Stream.empty,
            applyUsageLimits: () => Effect.void,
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
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    describe("update results across refreshes", () => {
      const instanceId = ProviderInstanceId.make("codex");

      it.effect.each([
        { status: "unchanged", advisory: "current", retired: true },
        { status: "unchanged", advisory: "behind_latest", retired: false },
        { status: "running", advisory: "current", retired: false },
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
                instanceIds: [instanceId],
                action: "update",
                state,
              });
              yield* Ref.set(snapshot, codexUpdateSnapshot(advisory));

              const [refreshed] = yield* registry.refresh(ProviderDriverKind.make("codex"));

              expect(refreshed?.updateState).toEqual(retired ? undefined : state);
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
        const layerProviderRegistry = ProviderRegistry.layer.pipe(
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
          Layer.provideMerge(
            Layer.succeed(ServerSettingsModule.ServerSettingsService, serverSettings),
          ),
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
          Layer.provideMerge(
            OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest)),
          ),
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
              return beforeSpawn.pipe(Effect.andThen(spawner.spawn(command)));
            }),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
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
          const firstError = yield* Stream.toPull(
            codexSnapshots.pipe(Stream.filter((provider) => provider.status === "error")),
          );
          const currentCodex = (yield* registry.getProviders).find(
            (provider) => provider.instanceId === "codex",
          );
          const initialCodex =
            currentCodex?.status === "error" ? currentCodex : (yield* firstError)[0];
          assert.strictEqual(initialCodex?.status, "error");
          assert.strictEqual(initialCodex?.installed, false);
          assert.deepStrictEqual(spawnedCommands, [firstMissing]);

          const pendingRebuild = yield* Stream.toPull(
            codexSnapshots.pipe(
              Stream.filter((provider) => provider.status === "warning" && !provider.installed),
            ),
          );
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
          yield* pendingRebuild;
          const rebuiltError = yield* Stream.toPull(
            codexSnapshots.pipe(Stream.filter((provider) => provider.status === "error")),
          );
          yield* Deferred.succeed(releaseSecondProbe, undefined);
          const [reprobedCodex] = yield* rebuiltError;
          assert.deepStrictEqual(spawnedCommands, [firstMissing, secondMissing]);
          assert.strictEqual(reprobedCodex?.status, "error");
          assert.strictEqual(reprobedCodex?.installed, false);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );

    it.effect("ignores streamChanges from a replaced instance draining an active session", () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const builtInModel = {
          slug: "claude-sonnet-5-5",
          name: "Sonnet 5.5",
          isCustom: false,
          capabilities: null,
        } as const;
        const customModel = {
          slug: "custom-model",
          name: "Custom Model",
          isCustom: true,
          capabilities: null,
        } as const;
        const firstSnapshot = {
          instanceId,
          driver,
          status: "ready",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          checkedAt: "2026-06-10T00:00:00.000Z",
          version: "2.1.332",
          models: [builtInModel],
          slashCommands: [],
          skills: [],
        } as const satisfies ServerProvider;
        const secondSnapshot = {
          ...firstSnapshot,
          checkedAt: "2026-06-10T00:01:00.000Z",
          models: [builtInModel, customModel],
        } satisfies ServerProvider;
        const staleUsageSnapshot = {
          ...firstSnapshot,
          usageLimits: {
            checkedAt: "2026-06-10T00:02:00.000Z",
            windows: [
              {
                id: "five_hour",
                kind: "session",
                label: "5h",
                usedPercent: 42,
              },
            ],
          },
        } satisfies ServerProvider;
        const staleSnapshotReady = yield* Deferred.make<void>();
        const staleSnapshotHandled = yield* Deferred.make<void>();
        // The consumer pulls again only after handling the stale snapshot, which ends this stream.
        const firstChanges = Stream.fromEffect(
          Deferred.await(staleSnapshotReady).pipe(Effect.as(staleUsageSnapshot)),
        ).pipe(Stream.onEnd(Deferred.succeed(staleSnapshotHandled, undefined)));
        const makeInstance = (
          snapshot: ServerProvider,
          changes: Stream.Stream<ServerProvider>,
        ): ProviderInstance => ({
          instanceId,
          driverKind: driver,
          continuationIdentity: { driverKind: driver, continuationKey: "claude:draining-test" },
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
            refresh: Effect.succeed(snapshot),
            streamChanges: changes,
            applyUsageLimits: () => Effect.void,
          },
          orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
          textGeneration: {} as ProviderInstance["textGeneration"],
        });
        const first = makeInstance(firstSnapshot, firstChanges);
        const second = makeInstance(secondSnapshot, Stream.never);
        const currentInstance = yield* Ref.make<ProviderInstance>(first);
        const instanceChanges = yield* PubSub.unbounded<void>();
        const layerInstanceRegistry = Layer.succeed(
          ProviderInstanceRegistry.ProviderInstanceRegistry,
          {
            getInstance: (requestedId) =>
              requestedId === instanceId ? Ref.get(currentInstance) : Effect.undefined,
            listInstances: Ref.get(currentInstance).pipe(Effect.map((instance) => [instance])),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.fromPubSub(instanceChanges),
            subscribeChanges: PubSub.subscribe(instanceChanges),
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
                prefix: "t3-provider-registry-stale-stream-",
              }),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const secondPersisted = yield* awaitPersistedProvider(registry, secondSnapshot.checkedAt);
          yield* Ref.set(currentInstance, second);
          yield* PubSub.publish(instanceChanges, undefined);
          yield* Fiber.join(secondPersisted);
          expect((yield* registry.getProviders)[0]?.models.map((m) => m.slug)).toEqual([
            builtInModel.slug,
            customModel.slug,
          ]);

          yield* Deferred.succeed(staleSnapshotReady, undefined);
          yield* Deferred.await(staleSnapshotHandled);

          expect((yield* registry.getProviders)[0]?.models.map((m) => m.slug)).toEqual([
            builtInModel.slug,
            customModel.slug,
          ]);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );
  });

  describe("checkClaudeProviderStatus", () => {
    it.effect("explains a missing Claude binary without exposing wrapper output", () =>
      Effect.gen(function* () {
        for (const [stderr, missing] of [
          ["Error: claude native binary not installed.\nprivate-token", true],
          ["private-token", false],
        ] as const) {
          const status = yield* checkClaudeProviderStatus(defaultClaudeSettings).pipe(
            Effect.provide(layerMockSpawner(() => ({ stdout: "", stderr, code: 1 }))),
          );
          assert.strictEqual(status.status, "error");
          assert.strictEqual(
            status.message?.startsWith("Error: claude native binary not installed."),
            missing,
          );
          assert.ok(!status.message?.includes("private-token"));
        }
      }),
    );

    it.effect("reports an unexecutable Claude launcher without disclosing its path", () =>
      Effect.gen(function* () {
        const spawner = ChildProcessSpawner.make(() =>
          Effect.die(Object.assign(new Error("spawn /private/path"), { code: "ENOEXEC" })),
        );
        const status = yield* checkClaudeProviderStatus(defaultClaudeSettings).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.installed, true);
        assert.ok(status.message?.includes("ENOEXEC"));
        assert.ok(!status.message?.includes("/private/path"));
      }),
    );

    it.effect("runs the Claude version and capabilities checks concurrently (#40141)", () =>
      Effect.gen(function* () {
        const versionStarted = yield* Deferred.make<void>();
        const probeStarted = yield* Deferred.make<void>();
        const spawner = ChildProcessSpawner.make(() =>
          Deferred.succeed(versionStarted, undefined).pipe(
            Effect.andThen(Deferred.await(probeStarted)),
            Effect.as(mockHandle({ stdout: "2.1.0\n", stderr: "", code: 0 })),
          ),
        );
        const check = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          () =>
            Deferred.succeed(probeStarted, undefined).pipe(
              Effect.andThen(Deferred.await(versionStarted)),
              Effect.andThen(claudeCapabilities({ subscriptionType: "max" })()),
            ),
          { ANTHROPIC_BASE_URL: "" },
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.forkChild,
        );
        yield* TestClock.adjust("1 minute");
        const status = yield* Fiber.join(check);
        assert.strictEqual(status.version, "2.1.0");
        assert.strictEqual(status.status, "ready");
      }),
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
        assert.strictEqual(status.modelsIncomplete, undefined);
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

    it.effect("leaves skills unscanned until a project's composer asks for them", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homePath = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-home-" });
        yield* fs.makeDirectory(path.join(homePath, "skills", "review"), { recursive: true });
        yield* fs.writeFileString(
          path.join(homePath, "skills", "review", "SKILL.md"),
          "---\nname: review\ndescription: Review a change\n---\n",
        );
        const settings = { ...defaultClaudeSettings, homePath };

        const status = yield* checkClaudeProviderStatus(settings, claudeCapabilities(), {
          ANTHROPIC_BASE_URL: "",
        });
        assert.deepStrictEqual(status.skills, []);

        const workspace = yield* probeClaudeWorkspaceSnapshot(
          settings,
          status as ServerProvider,
          path.join(homePath, "missing-project"),
          { ANTHROPIC_BASE_URL: "" },
        );
        assert.deepStrictEqual(
          workspace.skills.map((skill) => skill.name),
          ["review"],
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
        assert.strictEqual(status.modelsIncomplete, true);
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

    it.effect.each(["firstParty", "gateway"])("uses the settings endpoint: %s", (apiProvider) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-claude-settings-",
        });
        yield* fileSystem.writeFileString(
          path.join(configDir, "settings.json"),
          JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://hub.example.ts.net:8317" } }),
        );
        const stateDir = yield* fileSystem.makeTempDirectoryScoped();
        yield* fileSystem.makeDirectory(path.join(stateDir, ".claude"));
        yield* fileSystem.writeFileString(
          path.join(stateDir, ".claude", "settings.json"),
          JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://state-dir.example" } }),
        );
        const status = yield* checkClaudeProviderStatus(
          { ...defaultClaudeSettings, homePath: configDir },
          claudeCapabilities({
            tokenSource: "ANTHROPIC_AUTH_TOKEN",
            apiKeySource: "none",
            apiProvider,
          }),
          { ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
          stateDir,
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.type, "customEndpoint");
        assert.strictEqual(status.auth.label, "Custom API endpoint");
        assert.strictEqual(status.auth.endpoint, "https://hub.example.ts.net:8317");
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

    it.effect(
      "keeps Claude logged out when the instance endpoint is https://api.anthropic.com",
      () =>
        Effect.gen(function* () {
          const environment = yield* mergeProviderInstanceEnvironment(
            [{ name: "ANTHROPIC_BASE_URL", value: "https://api.anthropic.com", sensitive: false }],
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

    it.effect("keeps an API key install authenticated when it reports no token source", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "ANTHROPIC_API_KEY",
            apiProvider: "firstParty",
          }),
          { ANTHROPIC_BASE_URL: "" },
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.label, "Claude API Key");
        assert.strictEqual(status.modelsIncomplete, undefined);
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
  });
});
