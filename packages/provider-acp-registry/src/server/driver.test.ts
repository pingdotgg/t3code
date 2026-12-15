import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AcpRegistryOperationError,
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { AcpRegistrySettings } from "../settings.ts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import type * as Scope from "effect/Scope";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import {
  AcpRegistryDriver,
  applyAcpRegistryLiveConfiguration,
  buildCheckedAcpRegistrySnapshot,
  isAcpRegistryCacheValid,
  updateAcpRegistryEnrichmentCache,
} from "./driver.ts";
import { acpRegistryProbeResult, normalizeAcpRegistryLiveConfiguration } from "./probe.ts";

const decodeSettings = Schema.decodeSync(AcpRegistrySettings);
const identity = {
  instanceId: ProviderInstanceId.make("acpRegistry_test"),
  displayName: "Test ACP",
  accentColor: undefined,
  continuationKey: "acpRegistry:instance:acpRegistry_test",
};
const noSessionManagement = {
  canList: false,
  canLoad: false,
  canResume: false,
  canLogout: false,
  canDelete: false,
  canConfigureProviders: false,
} as const;

function catalogWithInspection(
  inspection: AcpRegistrySupport.AcpRegistryInspection,
): AcpRegistrySupport.AcpRegistryCatalog["Service"] {
  return {
    search: () => Effect.die("unused search"),
    prepare: () => Effect.die("unused prepare"),
    refreshIndex: () => Effect.succeed(false),
    invalidateIndex: () => Effect.void,
    inspect: () => Effect.succeed(inspection),
    resolve: () => Effect.die("unused resolve"),
    uninstallManagedBinary: () => Effect.die("unused uninstall"),
  };
}

function providerWithModels(
  models: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly description: string | null;
  }>,
  currentModelId: string | null,
): ReturnType<typeof buildCheckedAcpRegistrySnapshot> {
  return buildCheckedAcpRegistrySnapshot({
    ...identity,
    settings: decodeSettings({ agentId: "test-agent" }),
    checkedAt: "2026-08-13T10:00:00.000Z",
    inspection: {
      status: "ready",
      agentId: "test-agent",
      version: "1.0.0",
      distribution: "npx",
    },
    probe: {
      probe: {
        instanceId: identity.instanceId,
        ready: true,
        icon: null,
        authMethods: [],
        models,
        currentModelId,
        configOptions: [],
        sessionManagement: noSessionManagement,
      },
      slashCommands: [],
      skills: [],
    },
  });
}

describe("acpRegistrySnapshotReadiness", () => {
  it("shows the version reported by a local or host-backed ACP agent", () => {
    const probe = acpRegistryProbeResult(identity.instanceId, {
      sessionId: "test-session",
      initializeResult: {
        protocolVersion: 1,
        agentInfo: { name: "Example agent", version: "1.5.9" },
      },
      sessionSetupResult: {},
      modelConfigId: undefined,
    });
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ source: "local", commandPath: "example" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: { status: "ready", agentId: "example", version: null, distribution: "local" },
      probe: { probe, slashCommands: [], skills: [] },
    });
    expect(snapshot.version).toBe("1.5.9");
    expect(
      buildCheckedAcpRegistrySnapshot({
        ...identity,
        settings: decodeSettings({ agentId: "github-copilot-cli" }),
        checkedAt: "2026-08-13T10:00:00.000Z",
        inspection: {
          status: "ready",
          agentId: "github-copilot-cli",
          version: null,
          distribution: "npx",
        },
        probe: { probe, slashCommands: [], skills: [] },
      }).version,
    ).toBe("1.5.9");
    expect(
      buildCheckedAcpRegistrySnapshot({
        ...identity,
        settings: decodeSettings({ agentId: "github-copilot-cli" }),
        checkedAt: "2026-08-13T10:00:00.000Z",
        inspection: {
          status: "ready",
          agentId: "github-copilot-cli",
          version: "1.0.0",
          distribution: "npx",
        },
        probe: { probe, slashCommands: [], skills: [] },
      }).version,
    ).toBe("1.0.0");
    const withoutVersion = acpRegistryProbeResult(identity.instanceId, {
      sessionId: "test-session",
      initializeResult: { protocolVersion: 1 },
      sessionSetupResult: {},
      modelConfigId: undefined,
    });
    expect(
      buildCheckedAcpRegistrySnapshot({
        ...identity,
        settings: decodeSettings({ source: "local", commandPath: "example" }),
        checkedAt: "2026-08-13T10:00:00.000Z",
        inspection: { status: "ready", agentId: "example", version: null, distribution: "local" },
        probe: { probe: withoutVersion, slashCommands: [], skills: [] },
      }).version,
    ).toBeNull();
  });

  it("keeps authentication unknown when an agent permits a discovery session before sign-in", () => {
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "binary",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [{ id: "browser", name: "Browser", description: null, type: "agent" }],
          models: [],
          currentModelId: null,
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [],
        skills: [],
      },
    });
    expect(snapshot.auth.status).toBe("unknown");
    expect(snapshot.setup?.canAuthenticate).toBe(true);
    expect(
      applyAcpRegistryLiveConfiguration(
        snapshot,
        { models: [], currentModelId: null, configOptions: [], modelsFromModelSelect: false },
        [],
      ).auth.status,
    ).toBe("unknown");
  });

  it("overlays live configuration without dropping probe-owned session capabilities", () => {
    const provider = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "npx",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [{ id: "probe-model", name: "Probe model", description: null }],
          currentModelId: "probe-model",
          configOptions: [],
          sessionManagement: {
            canList: true,
            canLoad: true,
            canResume: true,
            canLogout: true,
            canDelete: true,
            canConfigureProviders: true,
          },
        },
        slashCommands: [],
        skills: [],
      },
    });

    expect(
      applyAcpRegistryLiveConfiguration(
        provider,
        {
          models: [{ id: "live-model", name: "Live model", description: null }],
          currentModelId: "live-model",
          configOptions: [],
          modelsFromModelSelect: false,
        },
        [],
      ),
    ).toMatchObject({
      auth: { status: "unknown", canLogout: true },
      nativeSessions: { canList: true, canLoad: true, canResume: true },
      models: [{ slug: "live-model", isDefault: true }],
    });

    expect(
      applyAcpRegistryLiveConfiguration(
        provider,
        { models: [], currentModelId: null, configOptions: [], modelsFromModelSelect: false },
        [],
      ).models,
    ).toEqual(provider.models);

    const liveOptions = [
      {
        id: "effort",
        label: "Effort",
        type: "select" as const,
        options: [{ id: "high", label: "High" }],
        currentValue: "high",
      },
    ];
    expect(
      applyAcpRegistryLiveConfiguration(
        provider,
        {
          models: [],
          currentModelId: null,
          configOptions: liveOptions,
          modelsFromModelSelect: false,
        },
        [],
      ).models,
    ).toMatchObject([
      {
        slug: "probe-model",
        isDefault: true,
        capabilities: { optionDescriptors: [{ id: "effort", currentValue: "high" }] },
      },
    ]);

    // Session configOptions describe the current model only.
    const sharedMode = {
      id: "mode",
      label: "Mode",
      type: "select" as const,
      options: [{ id: "ask", label: "Ask" }],
      currentValue: "ask",
    };
    const twoModelList = [
      { id: "glm", name: "GLM", description: null },
      { id: "opus", name: "Opus", description: null },
    ];
    const afterGlm = applyAcpRegistryLiveConfiguration(
      provider,
      {
        models: twoModelList,
        currentModelId: "glm",
        configOptions: [...liveOptions, sharedMode],
        modelOptionIds: ["effort"],
      },
      [],
    );
    const twoModels = afterGlm.models;
    expect(twoModels.find((model) => model.slug === "glm")).toMatchObject({
      capabilities: { optionDescriptors: [{ id: "effort" }, { id: "mode" }] },
    });
    expect(
      twoModels.find((model) => model.slug === "opus")?.capabilities?.optionDescriptors ?? [],
    ).toEqual([sharedMode]);
    // A later session on another model keeps the options learned for this one.
    const afterOpus = applyAcpRegistryLiveConfiguration(
      afterGlm,
      {
        models: twoModelList,
        currentModelId: "opus",
        configOptions: [{ ...liveOptions[0]!, id: "thinking" }, sharedMode],
        modelOptionIds: ["thinking"],
      },
      [],
    ).models;
    expect(afterOpus.find((model) => model.slug === "glm")).toMatchObject({
      capabilities: { optionDescriptors: [{ id: "mode" }, { id: "effort" }] },
    });
    expect(afterOpus.find((model) => model.slug === "opus")).toMatchObject({
      capabilities: { optionDescriptors: [{ id: "thinking" }, { id: "mode" }] },
    });

    // Other models take the levels they advertise in `_meta`.
    const effort = {
      id: "effort",
      name: "Effort",
      category: "thought_level",
      type: "select" as const,
      currentValue: "high",
      options: [{ value: "high", name: "High" }],
    };
    const advertised = applyAcpRegistryLiveConfiguration(
      provider,
      normalizeAcpRegistryLiveConfiguration([effort], undefined, {
        currentModelId: "opus",
        availableModels: [
          { modelId: "opus", name: "Opus" },
          {
            modelId: "haiku",
            name: "Haiku",
            _meta: { reasoningEfforts: [{ value: "low", label: "Low" }], reasoningEffort: "low" },
          },
          { modelId: "glm", name: "GLM", _meta: { supportsReasoningEffort: false } },
        ],
      }),
      [],
    ).models.map((model) => model.capabilities?.optionDescriptors ?? []);
    expect(advertised).toEqual([
      [{ ...liveOptions[0]!, role: "reasoning" }],
      [
        {
          ...liveOptions[0]!,
          role: "reasoning",
          options: [{ id: "low", label: "Low" }],
          currentValue: "low",
        },
      ],
      [],
    ]);
  });

  it("projects discovery without claiming authentication when no login methods are advertised", () => {
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({
        agentId: "test-agent",
        customModels: [" custom-model ", "gpt-discovered"],
      }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "npx",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [{ id: "gpt-discovered", name: "GPT Discovered", description: null }],
          currentModelId: "gpt-discovered",
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [{ name: "plan", description: "Create a plan", input: { hint: "topic" } }],
        skills: [{ name: "workspace-skill", path: "acp://skill/workspace-skill", enabled: true }],
      },
    });

    expect(snapshot.auth).toEqual({ status: "unknown", canLogout: false });
    expect(snapshot.supportsTextGeneration).toBeUndefined();
    expect(
      snapshot.models.map(({ slug, name, isCustom, isDefault }) => ({
        slug,
        name,
        isCustom,
        isDefault,
      })),
    ).toEqual([
      {
        slug: "gpt-discovered",
        name: "GPT Discovered",
        isCustom: false,
        isDefault: true,
      },
      {
        slug: "custom-model",
        name: "custom-model",
        isCustom: true,
        isDefault: undefined,
      },
    ]);
    expect(snapshot.slashCommands).toEqual([
      { name: "plan", description: "Create a plan", input: { hint: "topic" } },
    ]);
    expect(snapshot.skills).toEqual([
      { name: "workspace-skill", path: "acp://skill/workspace-skill", enabled: true },
    ]);
  });

  it("keeps a default model only when the agent advertises none", () => {
    const snapshot = buildCheckedAcpRegistrySnapshot({
      ...identity,
      settings: decodeSettings({ agentId: "test-agent" }),
      checkedAt: "2026-08-13T10:00:00.000Z",
      inspection: {
        status: "ready",
        agentId: "test-agent",
        version: "1.0.0",
        distribution: "uvx",
      },
      probe: {
        probe: {
          instanceId: identity.instanceId,
          ready: true,
          icon: null,
          authMethods: [],
          models: [],
          currentModelId: null,
          configOptions: [],
          sessionManagement: noSessionManagement,
        },
        slashCommands: [],
        skills: [],
      },
    });

    expect(snapshot.models.map((model) => model.slug)).toEqual(["default"]);
    expect(snapshot.models[0]?.isDefault).toBe(true);
  });

  it.each(["registry", "local"] as const)(
    "reports failed authentication after successful %s inspection",
    (source) => {
      const snapshot = buildCheckedAcpRegistrySnapshot({
        ...identity,
        settings: decodeSettings({
          source,
          ...(source === "local" ? { commandPath: "test-agent" } : { agentId: "test-agent" }),
          authMethodId: "grok-login",
        }),
        checkedAt: "2026-08-13T10:00:00.000Z",
        inspection: {
          status: "ready",
          agentId: "test-agent",
          version: source === "local" ? null : "1.0.0",
          distribution: source === "local" ? "local" : "binary",
        },
        probeError: new AcpRegistryOperationError({
          reason: "authentication_failed",
          message: "Login required.",
          authMethods: [
            {
              id: "api-key",
              name: "API key",
              description: null,
              type: "env_var",
            },
            {
              id: "grok-login",
              name: "Log in with Grok",
              description: null,
              type: "agent",
            },
          ],
        }),
      });

      expect(snapshot).toMatchObject({
        installed: true,
        version: source === "local" ? null : "1.0.0",
        status: "warning",
        setup: { canAuthenticate: true },
        auth: {
          status: "unauthenticated",
          type: "agent",
          label: "Log in with Grok",
        },
        message: 'Sign in in provider settings using "Log in with Grok".',
      });
    },
  );

  it("keeps a richer probed catalog when a live session reports one provisional model", () => {
    const provider = providerWithModels(
      [
        { id: "auto", name: "Auto", description: null },
        { id: "qmodel", name: "Qwen", description: null },
        { id: "kmodel", name: "Kimi", description: null },
      ],
      "auto",
    );

    const fallbackSelected = applyAcpRegistryLiveConfiguration(
      provider,
      {
        models: [{ id: "smodel", name: "Default", description: null }],
        currentModelId: "smodel",
        configOptions: [],
        modelsFromModelSelect: false,
      },
      [],
    );
    expect(fallbackSelected.models.map((m) => m.slug)).toEqual(["auto", "qmodel", "kmodel"]);
    expect(fallbackSelected.models.find((m) => m.slug === "auto")?.isDefault).toBe(true);

    const liveSelected = applyAcpRegistryLiveConfiguration(
      provider,
      {
        models: [{ id: "auto", name: "Auto", description: null }],
        currentModelId: "qmodel",
        configOptions: [],
        modelsFromModelSelect: false,
      },
      [],
    );
    expect(liveSelected.models.map((m) => m.slug)).toEqual(["auto", "qmodel", "kmodel"]);
    expect(liveSelected.models.find((m) => m.slug === "qmodel")?.isDefault).toBe(true);
    expect(liveSelected.models.find((m) => m.slug === "auto")?.isDefault).not.toBe(true);
  });
});

describe("acpRegistryEnrichmentCache", () => {
  it("reuses a local probe until expiry even when inspection has no version", () => {
    const entry = { provider: providerWithModels([], null), expiresAt: 1_000 };
    expect(isAcpRegistryCacheValid(entry, null, true, 999)).toBe(true);
    expect(isAcpRegistryCacheValid(entry, null, true, 1_000)).toBe(false);
    expect(isAcpRegistryCacheValid(entry, "2.0.0", false, 999)).toBe(false);
    expect(isAcpRegistryCacheValid(entry, "1.0.0", false, 999)).toBe(true);
  });
  const settledConfiguration = {
    models: [
      { id: "auto", name: "Auto", description: null },
      { id: "qmodel", name: "Qwen", description: null },
      { id: "kmodel", name: "Kimi", description: null },
    ],
    currentModelId: "auto",
    configOptions: [],
    modelsFromModelSelect: true,
  };

  it("updates the cache and promotes the expiry when live configuration discovers a catalog", () => {
    const provider = providerWithModels(
      [{ id: "smodel", name: "Default", description: null }],
      "smodel",
    );
    const cache = { generation: 1, entry: { provider, expiresAt: 1_000 } };

    const updated = updateAcpRegistryEnrichmentCache({
      cache,
      configuration: settledConfiguration,
      customModels: [],
      now: 5_000,
    });

    expect(updated.entry?.provider.models.map((m) => m.slug)).toEqual(["auto", "qmodel", "kmodel"]);
    expect((updated.entry?.expiresAt ?? 0) - 5_000).toBe(15 * 60 * 1_000);
    expect(updated.generation).toBe(2);
  });
});

const fakeAgentSource = `
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({
      id,
      result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [], agentInfo: { name: "fake", version: "1.5.9" } },
    });
  } else if (method === "session/new") {
    const modelIds = JSON.parse(readFileSync(process.argv[2], "utf8"));
    send({
      id,
      result: {
        sessionId: "probe-session",
        models: {
          currentModelId: modelIds[0],
          availableModels: modelIds.map((modelId) => ({ modelId, name: modelId })),
        },
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId: "probe-session",
        update: { sessionUpdate: "available_commands_update", availableCommands: [] },
      },
    });
  } else {
    send({ id, result: {} });
  }
});
`;

// Reports `effort` levels for its current model only and logs each model switch.
const perModelEffortAgentSource = `
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [logPath, modelsPath, versionPath, probesPath] = process.argv.slice(2);
const levels = JSON.parse(readFileSync(modelsPath, "utf8"));
const modelIds = Object.keys(levels);
let current = modelIds[0];
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const configOptions = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: current,
    options: modelIds.map((value) => ({ value, name: value })),
  },
  ...(levels[current] === null
    ? []
    : [
        {
          id: "effort",
          name: "Effort",
          category: "thought_level",
          type: "select",
          currentValue: levels[current][0],
          options: levels[current].map((value) => ({ value, name: value })),
        },
      ]),
];
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    const version = versionPath ? readFileSync(versionPath, "utf8").trim() : "";
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {},
        authMethods: [],
        ...(version ? { agentInfo: { name: "fake", version } } : {}),
      },
    });
  } else if (method === "session/new") {
    if (probesPath) appendFileSync(probesPath, "probe\\n");
    send({ id, result: { sessionId: "probe-session", configOptions: configOptions() } });
    send({
      method: "session/update",
      params: {
        sessionId: "probe-session",
        update: { sessionUpdate: "available_commands_update", availableCommands: [] },
      },
    });
  } else if (method === "session/set_config_option" && params.configId === "model") {
    appendFileSync(logPath, params.value + "\\n");
    current = params.value;
    send({ id, result: { configOptions: configOptions() } });
  } else {
    send({ id, result: {} });
  }
});
`;

const driverLayer = TestProviderHost.layer({ runBackgroundWork: false }).pipe(
  Layer.provideMerge(AcpRegistryRuntimeCoordinator.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.layer(driverLayer, { excludeTestServices: true })("AcpRegistryDriver", (it) => {
  it.effect("creates without inspecting the agent, which may fetch the registry", () =>
    Effect.gen(function* () {
      const instance = yield* AcpRegistryDriver.create({
        instanceId: identity.instanceId,
        displayName: identity.displayName,
        enabled: true,
        environment: [],
        config: decodeSettings({ agentId: "test-agent" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({ status: "unconfigured" }),
          inspect: () => Effect.die("inspected during creation"),
        }),
      );
      expect(yield* instance.snapshot.getSnapshot).toMatchObject({
        installed: false,
        message: "Checking ACP Registry agent readiness...",
      });
    }),
  );

  it.effect("drops cached and session-reported models when its caches are invalidated", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
      const agentPath = path.join(directory, "agent.mjs");
      const modelsPath = path.join(directory, "models.json");
      yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["old-model", "other-model"]));
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;

      const instance = yield* AcpRegistryDriver.create({
        instanceId: identity.instanceId,
        displayName: identity.displayName,
        enabled: true,
        environment: [],
        config: decodeSettings({ agentId: "test-agent" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({
            status: "ready",
            agentId: "test-agent",
            version: "1.0.0",
            distribution: "npx",
          }),
          resolve: () =>
            Effect.succeed({
              distribution: "npx" as const,
              spawn: { command: process.execPath, args: [agentPath, modelsPath] },
            }),
        }),
      );
      const modelSlugs = instance.snapshot.streamChanges.pipe(
        Stream.map((snapshot) => snapshot.models.map((model) => model.slug)),
      );
      const waitForModels = (expected: ReadonlyArray<string>) =>
        modelSlugs.pipe(
          Stream.filter((slugs) => slugs.join() === expected.join()),
          Stream.runHead,
        );

      const probed = yield* waitForModels(["old-model", "other-model"]).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.snapshot.refresh;
      yield* Fiber.join(probed);
      yield* coordinator.publishLiveConfiguration(
        identity.instanceId,
        normalizeAcpRegistryLiveConfiguration([], undefined, {
          currentModelId: "old-model",
          availableModels: [
            { modelId: "old-model", name: "old-model" },
            { modelId: "session-model", name: "session-model" },
          ],
        }),
      );
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["old-model", "new-model"]));

      const refreshed = yield* waitForModels(["old-model", "new-model"]).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.invalidateCaches ?? Effect.void;
      yield* instance.snapshot.refresh;
      expect(Option.isSome(yield* Fiber.join(refreshed))).toBe(true);
    }),
  );

  it.effect("keeps options learned for each model across a refresh", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
      const agentPath = path.join(directory, "agent.mjs");
      const modelsPath = path.join(directory, "models.json");
      yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["model-a", "model-b"]));
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;

      const instance = yield* AcpRegistryDriver.create({
        instanceId: identity.instanceId,
        displayName: identity.displayName,
        enabled: true,
        environment: [],
        config: decodeSettings({ agentId: "test-agent" }),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
          ...catalogWithInspection({
            status: "ready",
            agentId: "test-agent",
            version: "1.0.0",
            distribution: "npx",
          }),
          resolve: () =>
            Effect.succeed({
              distribution: "npx" as const,
              spawn: { command: process.execPath, args: [agentPath, modelsPath] },
            }),
        }),
      );
      const effortBySlug = (snapshot: ServerProvider) =>
        snapshot.models
          .map(
            (model) =>
              `${model.slug}:${(model.capabilities?.optionDescriptors ?? []).map((option) => option.id).join("+")}`,
          )
          .join();
      const waitFor = (expected: string) =>
        instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => effortBySlug(snapshot) === expected),
          Stream.runHead,
        );
      const session = (currentModelId: string) =>
        normalizeAcpRegistryLiveConfiguration(
          [
            {
              id: "effort",
              name: "Effort",
              category: "thought_level",
              type: "select",
              currentValue: "high",
              options: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
              ],
            },
          ],
          undefined,
          {
            currentModelId,
            availableModels: [
              { modelId: "model-a", name: "model-a" },
              { modelId: "model-b", name: "model-b" },
            ],
          },
        );

      const probed = yield* waitFor("model-a:,model-b:").pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.snapshot.refresh;
      yield* Fiber.join(probed);
      const learned = yield* waitFor("model-a:effort,model-b:effort").pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* coordinator.publishLiveConfiguration(identity.instanceId, session("model-b"));
      yield* coordinator.publishLiveConfiguration(identity.instanceId, session("model-a"));
      yield* Fiber.join(learned);

      yield* instance.snapshot.refresh;
      expect(effortBySlug(yield* instance.snapshot.getSnapshot)).toBe(
        "model-a:effort,model-b:effort",
      );
    }),
  );

  const makePerModelEffortAgent = Effect.fn("makePerModelEffortAgent")(function* (
    levels: Readonly<Record<string, ReadonlyArray<string> | null>>,
    reportedVersion = "",
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
    const agentPath = path.join(directory, "agent.mjs");
    const logPath = path.join(directory, "switches.log");
    const modelsPath = path.join(directory, "models.json");
    const versionPath = path.join(directory, "version.txt");
    const probesPath = path.join(directory, "probes.log");
    yield* fileSystem.writeFileString(agentPath, perModelEffortAgentSource);
    yield* fileSystem.writeFileString(logPath, "");
    yield* fileSystem.writeFileString(modelsPath, JSON.stringify(levels));
    yield* fileSystem.writeFileString(versionPath, reportedVersion);
    yield* fileSystem.writeFileString(probesPath, "");
    return {
      spawn: {
        command: process.execPath,
        args: [agentPath, logPath, modelsPath, versionPath, probesPath],
      },
      setReportedVersion: (version: string) =>
        fileSystem.writeFileString(versionPath, version).pipe(Effect.orDie),
      probeCount: fileSystem.readFileString(probesPath).pipe(
        Effect.orDie,
        Effect.map((log) => log.split("\n").filter((line) => line.length > 0).length),
      ),
      modelSwitches: fileSystem.readFileString(logPath).pipe(
        Effect.orDie,
        Effect.map((log) => log.split("\n").filter((line) => line.length > 0)),
      ),
    };
  });
  const createRegistryInstance = (
    instanceId: ProviderInstanceId,
    spawn: { readonly command: string; readonly args: ReadonlyArray<string> },
    version: string | null,
    options?: {
      readonly launchIdentity?: string;
      readonly onResolve?: () => Effect.Effect<void>;
    },
  ) =>
    AcpRegistryDriver.create({
      instanceId,
      displayName: identity.displayName,
      enabled: true,
      environment: [],
      config: decodeSettings({ agentId: "test-agent" }),
    }).pipe(
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
        ...catalogWithInspection({
          status: "ready",
          agentId: "test-agent",
          version,
          distribution: "npx",
          launchIdentity: options?.launchIdentity ?? "host-launch-id",
        }),
        resolve: () =>
          (options?.onResolve ? options.onResolve() : Effect.void).pipe(
            Effect.as({ distribution: "npx" as const, spawn }),
          ),
      }),
    );
  const effortLevels = (snapshot: ServerProvider) =>
    snapshot.models
      .map((model) => {
        const effort = model.capabilities?.optionDescriptors?.find(
          (option) => option.id === "effort",
        );
        const levels = effort?.type === "select" ? effort.options.map((option) => option.id) : [];
        return `${model.slug}:${levels.join("+")}`;
      })
      .join();
  const refreshUntilEffortLevels = (
    instance: Effect.Success<ReturnType<typeof createRegistryInstance>>,
    expected: string,
  ) =>
    Effect.gen(function* () {
      const reached = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter(
          (snapshot) => snapshot.message === undefined && effortLevels(snapshot) === expected,
        ),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.snapshot.refresh;
      yield* Fiber.join(reached);
    });

  // A session's report: the model select plus the current model's own effort levels.
  const liveSession = (
    models: ReadonlyArray<string>,
    model: string,
    levels: ReadonlyArray<string>,
  ) =>
    normalizeAcpRegistryLiveConfiguration([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: model,
        options: models.map((value) => ({ value, name: value })),
      },
      {
        id: "effort",
        name: "Effort",
        category: "thought_level",
        type: "select",
        currentValue: levels[0]!,
        options: levels.map((value) => ({ value, name: value })),
      },
    ]);

  it.effect("reads each visible model's own reasoning levels before its first session", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acpRegistry_discovery");
      yield* (yield* TestProviderHost.TestProviderHostSettings).set({
        ...DEFAULT_SERVER_SETTINGS,
        favorites: [{ provider: instanceId, model: "fav" }],
        providerModelPreferences: { [instanceId]: { hiddenModels: ["hidden"], modelOrder: [] } },
      });
      const agent = yield* makePerModelEffortAgent({
        default: ["medium", "high"],
        plain: null,
        other: ["low", "high"],
        hidden: ["low"],
        fav: ["none", "max"],
      });
      const instance = yield* createRegistryInstance(instanceId, agent.spawn, "1.0.0");

      yield* refreshUntilEffortLevels(
        instance,
        "default:medium+high,plain:,other:low+high,hidden:,fav:none+max",
      );
      // Favorites first, hidden models skipped, then the agent's own model restored.
      expect(yield* agent.modelSwitches).toEqual(["fav", "plain", "other", "default"]);

      // What a live session reports for a model outranks what discovery read for it.
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const models = ["default", "plain", "other", "hidden", "fav"];
      const live = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter(
          (snapshot) =>
            effortLevels(snapshot) === "default:high,plain:,other:xhigh,hidden:,fav:none+max",
        ),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* coordinator.publishLiveConfiguration(
        instanceId,
        liveSession(models, "other", ["xhigh"]),
      );
      yield* coordinator.publishLiveConfiguration(
        instanceId,
        liveSession(models, "default", ["high"]),
      );
      expect(Option.isSome(yield* Fiber.join(live))).toBe(true);
    }),
  );

  it.effect("keeps discovered reasoning levels across restarts until the agent updates", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acpRegistry_persisted");
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const agent = yield* makePerModelEffortAgent({
        default: ["medium", "high"],
        other: ["low", "high"],
      });
      const runInstance = (
        version: string,
        expected: string,
        then: (
          instance: Effect.Success<ReturnType<typeof createRegistryInstance>>,
        ) => Effect.Effect<void, never, Scope.Scope> = () => Effect.void,
      ) =>
        Effect.scoped(
          createRegistryInstance(instanceId, agent.spawn, version).pipe(
            Effect.tap((instance) => refreshUntilEffortLevels(instance, expected)),
            Effect.flatMap(then),
          ),
        );

      yield* runInstance("1.0.0", "default:medium+high,other:low+high");
      expect(yield* agent.modelSwitches).toEqual(["other", "default"]);

      // Reused after a restart; a live session then replaces the stored levels.
      yield* runInstance("1.0.0", "default:medium+high,other:low+high", (instance) =>
        Effect.gen(function* () {
          const replaced = yield* instance.snapshot.streamChanges.pipe(
            Stream.filter((snapshot) => effortLevels(snapshot) === "default:high,other:xhigh"),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          const models = ["default", "other"];
          yield* coordinator.publishLiveConfiguration(
            instanceId,
            liveSession(models, "other", ["xhigh"]),
          );
          yield* coordinator.publishLiveConfiguration(
            instanceId,
            liveSession(models, "default", ["high"]),
          );
          yield* Fiber.join(replaced);
          // The session ends with this instance; only the stored levels remain.
          yield* coordinator.clearLiveConfiguration(instanceId);
        }),
      );
      expect(yield* agent.modelSwitches).toEqual(["other", "default"]);

      yield* runInstance("1.0.0", "default:medium+high,other:xhigh");
      expect(yield* agent.modelSwitches).toEqual(["other", "default"]);

      // An agent update makes every stored level stale.
      yield* runInstance("2.0.0", "default:medium+high,other:low+high");
      expect(yield* agent.modelSwitches).toEqual(["other", "default", "other", "default"]);

      const clock = yield* Clock.Clock;
      let nowOffsetMs = 0;
      const hostInstanceId = ProviderInstanceId.make("acpRegistry_host_persisted");
      const hostAgent = yield* makePerModelEffortAgent(
        {
          default: ["medium", "high"],
          other: ["low", "high"],
        },
        "1.0.0",
      );
      const runHostInstance = (
        expected: string,
        expectedVersion: string,
        then: (
          instance: Effect.Success<ReturnType<typeof createRegistryInstance>>,
        ) => Effect.Effect<void, never, Scope.Scope> = () => Effect.void,
        launchIdentity?: string,
      ) =>
        Effect.scoped(
          createRegistryInstance(
            hostInstanceId,
            hostAgent.spawn,
            null,
            launchIdentity === undefined ? undefined : { launchIdentity },
          ).pipe(
            Effect.tap((instance) => refreshUntilEffortLevels(instance, expected)),
            Effect.tap((instance) =>
              instance.snapshot.getSnapshot.pipe(
                Effect.tap((snapshot) =>
                  Effect.sync(() => expect(snapshot.version).toBe(expectedVersion)),
                ),
              ),
            ),
            Effect.flatMap(then),
            Effect.provideService(
              Clock.Clock,
              Object.assign(Object.create(clock), {
                currentTimeMillis: clock.currentTimeMillis.pipe(
                  Effect.map((now) => now + nowOffsetMs),
                ),
              }),
            ),
          ),
        );

      yield* runHostInstance("default:medium+high,other:low+high", "1.0.0");
      expect(yield* hostAgent.modelSwitches).toEqual(["other", "default"]);

      yield* runHostInstance("default:medium+high,other:low+high", "1.0.0", (instance) =>
        Effect.gen(function* () {
          const probesBeforeWarm = yield* hostAgent.probeCount;
          yield* hostAgent.setReportedVersion("1.5.0");
          const warmEnriched = yield* instance.snapshot.streamChanges.pipe(
            Stream.filter(
              (snapshot) =>
                snapshot.message === undefined &&
                effortLevels(snapshot) === "default:medium+high,other:low+high",
            ),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* instance.snapshot.refresh;
          yield* Fiber.join(warmEnriched);
          expect(yield* hostAgent.probeCount).toBe(probesBeforeWarm);
          expect((yield* instance.snapshot.getSnapshot).version).toBe("1.0.0");
          expect(yield* hostAgent.modelSwitches).toEqual(["other", "default"]);

          const liveUpdated = yield* instance.snapshot.streamChanges.pipe(
            Stream.filter(
              (snapshot) => effortLevels(snapshot) === "default:medium+high,other:xhigh",
            ),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* coordinator.publishLiveConfiguration(
            hostInstanceId,
            liveSession(["default", "other"], "other", ["xhigh"]),
          );
          yield* Fiber.join(liveUpdated);

          yield* hostAgent.setReportedVersion("2.0.0");
          nowOffsetMs += 16 * 60_000;
          yield* refreshUntilEffortLevels(instance, "default:medium+high,other:low+high");
          expect(yield* hostAgent.probeCount).toBe(probesBeforeWarm + 1);
          expect((yield* instance.snapshot.getSnapshot).version).toBe("2.0.0");

          yield* hostAgent.setReportedVersion("");
          nowOffsetMs += 16 * 60_000;
          const clearedVersion = yield* instance.snapshot.streamChanges.pipe(
            Stream.filter(
              (snapshot) =>
                snapshot.version === null &&
                effortLevels(snapshot) === "default:medium+high,other:low+high",
            ),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* instance.snapshot.refresh;
          yield* Fiber.join(clearedVersion);
          expect(yield* hostAgent.probeCount).toBe(probesBeforeWarm + 2);

          yield* hostAgent.setReportedVersion("3.0.0");
          nowOffsetMs += 16 * 60_000;
          const versionedAgain = yield* instance.snapshot.streamChanges.pipe(
            Stream.filter(
              (snapshot) =>
                snapshot.version === "3.0.0" &&
                effortLevels(snapshot) === "default:medium+high,other:low+high",
            ),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* instance.snapshot.refresh;
          yield* Fiber.join(versionedAgain);
          expect(yield* hostAgent.probeCount).toBe(probesBeforeWarm + 3);
        }),
      );
      expect(yield* hostAgent.modelSwitches).toEqual([
        "other",
        "default",
        "other",
        "default",
        "other",
        "default",
        "other",
        "default",
      ]);

      // A cold restart that resolves a different host binary at the same version re-discovers options.
      yield* runHostInstance(
        "default:medium+high,other:low+high",
        "3.0.0",
        () => Effect.void,
        "host-launch-id-alternate",
      );
      expect(yield* hostAgent.modelSwitches).toEqual([
        "other",
        "default",
        "other",
        "default",
        "other",
        "default",
        "other",
        "default",
        "other",
        "default",
      ]);
    }),
  );

  it.effect(
    "preserves multi-model live options learned while a runtime-changing probe is in flight",
    () =>
      Effect.gen(function* () {
        const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
        const clock = yield* Clock.Clock;
        let nowOffsetMs = 0;
        let resolveGate:
          | {
              pendingEntrants: number;
              readonly entered: Deferred.Deferred<void>;
              readonly release: Deferred.Deferred<void>;
            }
          | undefined;
        const instanceId = ProviderInstanceId.make("acpRegistry_mid_probe_live");
        const agent = yield* makePerModelEffortAgent(
          {
            default: ["medium", "high"],
            other: ["low", "high"],
            third: ["low", "high"],
            fourth: ["low", "high"],
          },
          "1.0.0",
        );

        yield* Effect.scoped(
          createRegistryInstance(instanceId, agent.spawn, null, {
            onResolve: () =>
              Effect.gen(function* () {
                if (resolveGate === undefined) return;
                const gate = resolveGate;
                gate.pendingEntrants -= 1;
                if (gate.pendingEntrants <= 0) {
                  yield* Deferred.succeed(gate.entered, undefined);
                }
                yield* Deferred.await(gate.release);
              }),
          }).pipe(
            Effect.flatMap((instance) =>
              Effect.gen(function* () {
                const initialLevels =
                  "default:medium+high,other:low+high,third:low+high,fourth:low+high";
                yield* refreshUntilEffortLevels(instance, initialLevels);
                expect((yield* instance.snapshot.getSnapshot).version).toBe("1.0.0");

                yield* agent.setReportedVersion("2.0.0");
                nowOffsetMs += 16 * 60_000;
                // Both background enrichment and auth method refresh resolve the host binary.
                resolveGate = {
                  pendingEntrants: 2,
                  entered: yield* Deferred.make<void>(),
                  release: yield* Deferred.make<void>(),
                };
                const refreshing = yield* Effect.forkScoped(instance.snapshot.refresh);
                yield* Deferred.await(resolveGate.entered);

                const allModels = ["default", "other", "third", "fourth"];
                const otherLive = yield* instance.snapshot.streamChanges.pipe(
                  Stream.filter(
                    (snapshot) =>
                      effortLevels(snapshot) ===
                      "default:medium+high,other:xhigh,third:low+high,fourth:low+high",
                  ),
                  Stream.runHead,
                  Effect.forkScoped({ startImmediately: true }),
                );
                yield* coordinator.publishLiveConfiguration(
                  instanceId,
                  liveSession(allModels, "other", ["xhigh"]),
                );
                yield* Fiber.join(otherLive);

                const thirdLive = yield* instance.snapshot.streamChanges.pipe(
                  Stream.filter(
                    (snapshot) =>
                      effortLevels(snapshot) ===
                      "default:medium+high,other:xhigh,third:max,fourth:low+high",
                  ),
                  Stream.runHead,
                  Effect.forkScoped({ startImmediately: true }),
                );
                yield* coordinator.publishLiveConfiguration(
                  instanceId,
                  liveSession(allModels, "third", ["max"]),
                );
                yield* Fiber.join(thirdLive);

                const upgraded = yield* instance.snapshot.streamChanges.pipe(
                  Stream.filter(
                    (snapshot) =>
                      snapshot.version === "2.0.0" &&
                      effortLevels(snapshot) ===
                        "default:medium+high,other:xhigh,third:max,fourth:low+high",
                  ),
                  Stream.runHead,
                  Effect.forkScoped({ startImmediately: true }),
                );
                yield* Deferred.succeed(resolveGate.release, undefined);
                yield* Fiber.join(refreshing);
                yield* Fiber.join(upgraded);
                expect(effortLevels(yield* instance.snapshot.getSnapshot)).toBe(
                  "default:medium+high,other:xhigh,third:max,fourth:low+high",
                );
                // Discovery ran for untouched `fourth` without re-probing live-updated `other` or `third`.
                expect(yield* agent.modelSwitches).toEqual([
                  "other",
                  "third",
                  "fourth",
                  "default",
                  "fourth",
                  "default",
                ]);
              }),
            ),
            Effect.provideService(
              Clock.Clock,
              Object.assign(Object.create(clock), {
                currentTimeMillis: clock.currentTimeMillis.pipe(
                  Effect.map((now) => now + nowOffsetMs),
                ),
              }),
            ),
          ),
        );
      }),
  );

  it.effect(
    "refreshes stale registry indexes in the background for installed and uninstalled agents",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-upd-" });
        const agentPath = path.join(directory, "agent.mjs");
        const modelsPath = path.join(directory, "models.json");
        yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
        yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["model-v1", "other-model"]));

        let inspection: AcpRegistrySupport.AcpRegistryInspection = {
          status: "unsupported",
          agentId: "test-agent",
          version: "1.0.0",
        };
        let invalidations = 0;
        let refreshes = 0;

        const instance = yield* AcpRegistryDriver.create({
          instanceId: ProviderInstanceId.make("acpRegistry_refresh_index"),
          displayName: identity.displayName,
          enabled: true,
          environment: [],
          config: decodeSettings({ agentId: "test-agent" }),
        }).pipe(
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
            ...catalogWithInspection(inspection),
            inspect: () => Effect.sync(() => inspection),
            invalidateIndex: () =>
              Effect.sync(() => {
                invalidations += 1;
              }),
            refreshIndex: () =>
              Effect.sync(() => {
                refreshes += 1;
                if (inspection.status === "unsupported") {
                  inspection = {
                    status: "ready",
                    agentId: "test-agent",
                    version: "1.0.0",
                    distribution: "npx",
                    launchIdentity: "v1",
                  };
                  return true;
                }
                if (
                  invalidations > 0 &&
                  inspection.status === "ready" &&
                  inspection.version === "1.0.0"
                ) {
                  inspection = {
                    status: "ready",
                    agentId: "test-agent",
                    version: "2.0.0",
                    distribution: "npx",
                    launchIdentity: "v2",
                  };
                  return true;
                }
                return false;
              }),
            resolve: () =>
              Effect.succeed({
                distribution: "npx" as const,
                spawn: { command: process.execPath, args: [agentPath, modelsPath] },
              }),
          }),
        );

        const waitForVersion = (version: string) =>
          instance.snapshot.streamChanges.pipe(
            Stream.filter(
              (snapshot) =>
                snapshot.installed &&
                snapshot.version === version &&
                snapshot.models.some((model) => model.slug === `model-v${version[0]}`),
            ),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );

        const recovered = yield* waitForVersion("1.0.0");
        yield* instance.snapshot.refresh;
        expect(Option.isSome(yield* Fiber.join(recovered))).toBe(true);
        expect(refreshes).toBeGreaterThanOrEqual(1);

        yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["model-v2", "other-model"]));
        const upgraded = yield* waitForVersion("2.0.0");
        yield* instance.invalidateCaches ?? Effect.void;
        expect(invalidations).toBe(1);
        yield* instance.snapshot.refresh;
        expect(Option.isSome(yield* Fiber.join(upgraded))).toBe(true);
      }),
  );
});
