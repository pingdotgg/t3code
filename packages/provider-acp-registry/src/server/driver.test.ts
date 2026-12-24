import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AcpRegistryOperationError } from "@t3tools/contracts/acpRegistry";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ACP_EMPTY_OPTION_VALUE } from "@t3tools/provider-acp/server/sessionConfig";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { AcpRegistrySettings } from "../settings.ts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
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
  acpRegistryProbeTtlMs,
  isAcpRegistryCacheValid,
  updateAcpRegistryEnrichmentCache,
} from "./driver.ts";
import { normalizeAcpRegistryLiveConfiguration } from "./probe.ts";
import { ExplicitProviderRefresh } from "@t3tools/provider-core/server/managedProvider";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderSessionAccessChanges from "@t3tools/provider-core/server/ProviderSessionAccessChanges";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Deferred from "effect/Deferred";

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
        supportsAudioInput: true,
        slashCommands: [],
        skills: [],
      },
    });

    expect(provider.models[0]?.supportsAudioInput).toBe(true);
    expect(
      applyAcpRegistryLiveConfiguration(
        provider,
        {
          models: [{ id: "live-model", name: "Live model", description: null }],
          currentModelId: "live-model",
          configOptions: [],
          supportsAudioInput: true,
          modelsFromModelSelect: false,
        },
        [],
      ),
    ).toMatchObject({
      auth: { status: "unknown", canLogout: true },
      nativeSessions: { canList: true, canLoad: true, canResume: true },
      models: [{ slug: "live-model", isDefault: true, supportsAudioInput: true }],
    });

    expect(
      applyAcpRegistryLiveConfiguration(
        provider,
        { models: [], currentModelId: null, configOptions: [], supportsAudioInput: true },
        [],
      ).models,
    ).toEqual(provider.models);

    const withoutAudio = applyAcpRegistryLiveConfiguration(
      provider,
      { models: [], currentModelId: null, configOptions: [], supportsAudioInput: false },
      [],
    );
    expect(withoutAudio.models[0]?.slug).toBe("probe-model");
    expect(withoutAudio.models[0]?.supportsAudioInput).not.toBe(true);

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
          {
            modelId: "unset",
            name: "Unset",
            _meta: { reasoningEfforts: [{ value: "", label: "Off" }] },
          },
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
      // A model that names no current level does not get its empty level selected.
      [
        {
          ...liveOptions[0]!,
          role: "reasoning",
          options: [{ id: ACP_EMPTY_OPTION_VALUE, label: "Off" }],
          currentValue: undefined,
        },
      ],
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
          nativeSessions: { canList: true, canLoad: true, canResume: false },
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
        nativeSessions: { canList: true, canLoad: true, canResume: false },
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

describe("acpRegistryProbeTtlMs", () => {
  const providerWith = (modelCount: number) =>
    ({
      models: Array.from({ length: modelCount }, (_, index) => ({
        slug: `model-${index}`,
        isCustom: false,
      })),
    }) as unknown as ServerProvider;

  it("backs off while an agent reports one model", () => {
    const one = providerWith(1);
    expect(acpRegistryProbeTtlMs(one, 1)).toBe(30_000);
    expect(acpRegistryProbeTtlMs(one, 2)).toBe(60_000);
    expect(acpRegistryProbeTtlMs(one, 4)).toBe(240_000);
    expect(acpRegistryProbeTtlMs(one, 10)).toBe(300_000);
    expect(acpRegistryProbeTtlMs(providerWith(2), 5)).toBe(15 * 60_000);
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
import { readFileSync, appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv[4]) appendFileSync(process.argv[3] + ".probe", (process.env.MISE_OFFLINE ?? "unset") + "\\n");
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    const offersLogin = process.argv[3] && (params.clientInfo?.name !== "t3-code-session-manager" || params.clientCapabilities?.auth?.terminal);
    send({
      id,
      result: { protocolVersion: 1, agentCapabilities: { loadSession: !!process.argv[3], sessionCapabilities:{...(process.argv[4] === "load-only" ? {} : {list:{}}),...(process.argv[4] ? {additionalDirectories:{}} : {}),delete:{}},auth:{logout:{}},providers:{} }, authMethods: offersLogin ? [{id:"login", name:"Sign in", type:"terminal"}] : [], agentInfo: { name: "fake", version: "1.5.9" } },
    });
  } else if (method === "session/load") {
    if (process.argv[4]) appendFileSync(process.argv[3] + ".loads", (process.env.MISE_OFFLINE ?? "unset") + "\\n");
    if (process.argv[4] && JSON.stringify(params.additionalDirectories) !== JSON.stringify(["/shared", "/repos/" + params.sessionId]))
      return send({id,error:{code:-32602,message:"Workspace roots changed"}});
    send(readFileSync(process.argv[3], "utf8") === "valid" && params.sessionId !== "excluded"
      ? { id, result: {} }
      : { id, error: { code: -32000, message: "Authorization required" } });
  } else if (method === "session/list") {
    send({id,result:{sessions:[]}});
  } else if (method === "session/new") {
    if (process.argv[3]) appendFileSync(process.argv[3] + ".created", "session\\n");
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
const [logPath, modelsPath] = process.argv.slice(2);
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
    send({ id, result: { protocolVersion: 1, agentCapabilities: {loadSession:true,sessionCapabilities:{delete:{}}}, authMethods: [] } });
  } else if (method === "session/load") {
    send({id,result:{}});
    send({method:"session/update",params:{sessionId:params.sessionId,update:{sessionUpdate:"available_commands_update",availableCommands:[]}}});
  } else if (method === "session/new") {
    send({ id, result: { sessionId: "probe-session", configOptions: configOptions() } });
    send({
      method: "session/update",
      params: {
        sessionId: "probe-session",
        update: { sessionUpdate: "available_commands_update", availableCommands: [] },
      },
    });
  } else if (method === "session/set_config_option" && params.configId === "model") {
    if(params.sessionId !== "probe-session") throw new Error("switched the imported session");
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
  Layer.provideMerge(ProviderSessionAccessChanges.layer),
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
      yield* instance.snapshot.refresh.pipe(
        Effect.provideService(ExplicitProviderRefresh, "models"),
      );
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
      yield* instance.snapshot.refresh.pipe(
        Effect.provideService(ExplicitProviderRefresh, "models"),
      );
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
      yield* instance.snapshot.refresh.pipe(
        Effect.provideService(ExplicitProviderRefresh, "models"),
      );
      yield* Fiber.join(probed);
      const learned = yield* waitFor("model-a:effort,model-b:effort").pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* coordinator.publishLiveConfiguration(identity.instanceId, session("model-b"));
      yield* coordinator.publishLiveConfiguration(identity.instanceId, session("model-a"));
      yield* Fiber.join(learned);

      yield* instance.snapshot.refresh.pipe(
        Effect.provideService(ExplicitProviderRefresh, "models"),
      );
      expect(effortBySlug(yield* instance.snapshot.getSnapshot)).toBe(
        "model-a:effort,model-b:effort",
      );
    }),
  );

  it.effect("keeps the session's model as default when the probe cache expires", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
      const agentPath = path.join(directory, "agent.mjs");
      const modelsPath = path.join(directory, "models.json");
      yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
      // The probe session, opened in the server's directory, reports the first model as current.
      yield* fileSystem.writeFileString(
        modelsPath,
        JSON.stringify(["probe-default", "project-model"]),
      );
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const realClock = yield* Clock.Clock;
      let offsetMs = 0;
      const clock: Clock.Clock = {
        currentTimeMillisUnsafe: () => realClock.currentTimeMillisUnsafe() + offsetMs,
        currentTimeMillis: Effect.sync(() => realClock.currentTimeMillisUnsafe() + offsetMs),
        currentTimeNanosUnsafe: () => realClock.currentTimeNanosUnsafe(),
        currentTimeNanos: realClock.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => realClock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: realClock.monotonicTimeNanos,
        sleep: (duration) => realClock.sleep(duration),
      };

      yield* Effect.gen(function* () {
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
        const defaultModel = (snapshot: ServerProvider) =>
          snapshot.models.find((model) => model.isDefault)?.slug;
        const waitForDefault = (expected: string) =>
          instance.snapshot.streamChanges.pipe(
            Stream.filter((snapshot) => defaultModel(snapshot) === expected),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );

        const probed = yield* waitForDefault("probe-default");
        yield* instance.snapshot.refresh;
        yield* Fiber.join(probed);

        // A project thread's live session runs on another model.
        const live = yield* waitForDefault("project-model");
        yield* coordinator.publishLiveConfiguration(
          identity.instanceId,
          normalizeAcpRegistryLiveConfiguration([], undefined, {
            currentModelId: "project-model",
            availableModels: [
              { modelId: "probe-default", name: "probe-default" },
              { modelId: "project-model", name: "project-model" },
            ],
          }),
        );
        yield* Fiber.join(live);

        // The probe cache expires and the next refresh probes again.
        offsetMs = 16 * 60 * 1_000;
        const probedAgain = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.checkedAt !== undefined),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* instance.snapshot.refresh;
        yield* Fiber.join(probedAgain);

        expect(defaultModel(yield* instance.snapshot.getSnapshot)).toBe("project-model");

        // The session switches back, then an explicit rediscovery must not revive the older model.
        const switched = yield* waitForDefault("probe-default");
        yield* coordinator.publishLiveConfiguration(
          identity.instanceId,
          normalizeAcpRegistryLiveConfiguration([], undefined, {
            currentModelId: "probe-default",
            availableModels: [
              { modelId: "probe-default", name: "probe-default" },
              { modelId: "project-model", name: "project-model" },
            ],
          }),
        );
        yield* Fiber.join(switched);
        yield* instance.invalidateCaches ?? Effect.void;
        const rediscovered = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.checkedAt !== undefined),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* instance.snapshot.refresh;
        yield* Fiber.join(rediscovered);

        expect(defaultModel(yield* instance.snapshot.getSnapshot)).toBe("probe-default");

        // Remember project-model through another expiry, then switch and reconfigure a provider.
        const liveAgain = yield* waitForDefault("project-model");
        yield* coordinator.publishLiveConfiguration(
          identity.instanceId,
          normalizeAcpRegistryLiveConfiguration([], undefined, {
            currentModelId: "project-model",
            availableModels: [
              { modelId: "probe-default", name: "probe-default" },
              { modelId: "project-model", name: "project-model" },
            ],
          }),
        );
        yield* Fiber.join(liveAgain);
        offsetMs = 32 * 60 * 1_000;
        const expiredAgain = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.checkedAt !== undefined),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* instance.snapshot.refresh;
        yield* Fiber.join(expiredAgain);
        expect(defaultModel(yield* instance.snapshot.getSnapshot)).toBe("project-model");

        const switchedAgain = yield* waitForDefault("probe-default");
        yield* coordinator.publishLiveConfiguration(
          identity.instanceId,
          normalizeAcpRegistryLiveConfiguration([], undefined, {
            currentModelId: "probe-default",
            availableModels: [
              { modelId: "probe-default", name: "probe-default" },
              { modelId: "project-model", name: "project-model" },
            ],
          }),
        );
        yield* Fiber.join(switchedAgain);
        yield* instance.acpSessionManagement!.setProvider({
          cwd: directory,
          providerId: "main",
          apiType: "openai",
          baseUrl: "https://example.test/v1",
        });
        const reconfigured = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.checkedAt !== undefined),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* instance.snapshot.refresh;
        yield* Fiber.join(reconfigured);

        expect(defaultModel(yield* instance.snapshot.getSnapshot)).toBe("probe-default");
      }).pipe(
        Effect.provideService(Clock.Clock, clock),
        Effect.provideService(ExplicitProviderRefresh, "models"),
      );
    }),
  );

  const makePerModelEffortAgent = Effect.fn("makePerModelEffortAgent")(function* (
    levels: Readonly<Record<string, ReadonlyArray<string> | null>>,
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
    const agentPath = path.join(directory, "agent.mjs");
    const logPath = path.join(directory, "switches.log");
    const modelsPath = path.join(directory, "models.json");
    yield* fileSystem.writeFileString(agentPath, perModelEffortAgentSource);
    yield* fileSystem.writeFileString(logPath, "");
    yield* fileSystem.writeFileString(modelsPath, JSON.stringify(levels));
    return {
      spawn: { command: process.execPath, args: [agentPath, logPath, modelsPath] },
      modelSwitches: fileSystem
        .readFileString(logPath)
        .pipe(Effect.map((log) => log.split("\n").filter((line) => line.length > 0))),
    };
  });
  const createRegistryInstance = (
    instanceId: ProviderInstanceId,
    spawn: { readonly command: string; readonly args: ReadonlyArray<string> },
    version: string,
    token?: string,
    local = false,
  ) =>
    AcpRegistryDriver.create({
      instanceId,
      displayName: identity.displayName,
      enabled: true,
      environment: token === undefined ? [] : [{ name: "TOKEN", value: token, sensitive: true }],
      config: decodeSettings({
        ...(local ? { source: "local", commandPath: spawn.command } : {}),
        agentId: "test-agent",
        authMethodId: token === undefined ? "" : "login",
      }),
    }).pipe(
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, {
        ...catalogWithInspection({
          status: "ready",
          agentId: "test-agent",
          version,
          distribution: "npx",
        }),
        resolve: (_settings, _cwd, env) =>
          Effect.succeed({ distribution: "npx" as const, spawn: { ...spawn, env: env ?? {} } }),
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
  it.effect.each(["credentials", "failed lookup"] as const)(
    "keeps %s refresh passive until a viewed import can be verified",
    (mode) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped();
        const agent = path.join(cwd, "agent.mjs");
        const credential = path.join(cwd, "credential");
        yield* fs.writeFileString(agent, fakeAgentSource);
        yield* fs.writeFileString(credential, "valid");
        const host = yield* ProviderHost.ProviderHost;
        const changes = yield* (yield* ProviderSessionAccessChanges.ProviderSessionAccessChanges)
          .subscribe;
        let viewed: ReadonlyArray<{ nativeId: string; cwd: string }> | null =
          mode === "credentials" ? [] : null;
        const primaryStarted = yield* Deferred.make<void>();
        const instance = yield* createRegistryInstance(
          ProviderInstanceId.make(mode === "credentials" ? "credentials" : "lookup"),
          {
            command: process.execPath,
            args: [
              agent,
              path.join(cwd, "models"),
              credential,
              mode === "credentials" ? "load-only" : "list",
            ],
          },
          "1.0.0",
          undefined,
          true,
        ).pipe(
          Effect.provideService(ProviderHost.ProviderHost, {
            ...host,
            viewedNativeSessions: () => Effect.succeed(viewed),
            nativeSessionExtraRoots: (_instance, id) =>
              (id === "excluded"
                ? Deferred.succeed(primaryStarted, undefined)
                : Deferred.await(primaryStarted)
              ).pipe(Effect.as(["/shared", "/repos/" + id])),
          }),
        );
        const initialized = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.nativeSessions?.canLoad === true),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* instance.snapshot.refresh.pipe(
          Effect.provideService(
            ExplicitProviderRefresh,
            mode === "credentials" ? "credentials" : "models",
          ),
        );
        const snapshot = yield* Fiber.join(initialized);
        expect(Option.getOrThrow(snapshot).message).toBeUndefined();
        expect(Option.getOrThrow(snapshot).version).toBe("1.5.9");
        expect((yield* fs.readFileString(credential + ".probe")).trim().split("\n")).toContain("1");
        expect(yield* fs.exists(credential + ".created")).toBe(false);
        viewed = [
          { nativeId: "excluded", cwd },
          ...(mode === "credentials" ? [{ nativeId: "secondary", cwd }] : []),
        ];
        const denied = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter(
            (snapshot) => snapshot.message === "The ACP agent could not reopen the conversation.",
          ),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* instance.snapshot.refresh.pipe(
          Effect.provideService(ExplicitProviderRefresh, "models"),
        );
        const reads = yield* changes.pipe(Stream.take(viewed.length), Stream.runCollect);
        expect(reads.map((read) => read.nativeId).sort()).toEqual(
          viewed.map((session) => session.nativeId),
        );
        expect(reads[0]?.isSessionAccessDenied("excluded")).toBe(true);
        const restricted = Option.getOrThrow(yield* Fiber.join(denied));
        const loads = yield* fs.readFileString(credential + ".loads");
        expect(loads.trim().split("\n")).toEqual(viewed.map(() => "1"));
        expect(restricted.auth.status).not.toBe("unauthenticated");
        expect(restricted).toMatchObject({
          version: "1.5.9",
          auth: { canLogout: true },
          nativeSessions: { canDelete: true },
          configurableProviders: true,
        });
        viewed = [{ nativeId: "another", cwd }];
        const passive = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter(
            (snapshot) => snapshot.nativeSessions?.canLoad === true && !snapshot.message,
          ),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* instance.invalidateCaches ?? Effect.void;
        yield* instance.snapshot.refresh;
        yield* Fiber.join(passive);
        expect(yield* fs.readFileString(credential + ".loads")).toBe(loads);
        expect(yield* fs.exists(credential + ".created")).toBe(false);
      }),
  );
  it.effect(
    "keeps denied imports blocked across model refresh until credentials are replaced",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "acp-driver-" });
        const agentPath = path.join(directory, "agent.mjs");
        const credential = path.join(directory, "credential");
        yield* fs.writeFileString(agentPath, fakeAgentSource);
        yield* fs.writeFileString(credential, "revoked");
        const create = (token: string) =>
          createRegistryInstance(
            identity.instanceId,
            {
              command: process.execPath,
              args: [agentPath, path.join(directory, "models"), credential],
            },
            "1.0.0",
            token,
          );
        const instance = yield* create("old");
        const open = (provider: typeof instance) =>
          provider
            .orchestrationAdapter!.openSession({
              threadId: ThreadId.make("import"),
              providerSessionId: ProviderSessionId.make("session"),
              initialNativeThreadId: "original",
              preserveImportedSession: true,
              modelSelection: { instanceId: identity.instanceId, model: "default" },
              runtimePolicy: {
                cwd: directory,
                interactionMode: "default",
                runtimeMode: "full-access",
              },
            })
            .pipe(Effect.scoped, Effect.isSuccess);
        expect(yield* open(instance)).toBe(false);
        yield* fs.writeFileString(credential, "valid");
        expect(
          yield* Effect.isSuccess(
            instance.orchestrationAdapter!.verifySessionRead!("original", directory),
          ),
        ).toBe(false);
        yield* instance.invalidateCaches ?? Effect.void;
        expect(yield* open(instance)).toBe(false);
        expect(yield* open(yield* create("old"))).toBe(false);
        const host = yield* ProviderHost.ProviderHost;
        const reads = yield* (yield* ProviderSessionAccessChanges.ProviderSessionAccessChanges)
          .subscribe;
        const restored = yield* create("new").pipe(
          Effect.provideService(ProviderHost.ProviderHost, {
            ...host,
            nativeSessionExtraRoots: () => Effect.succeed([]),
            viewedNativeSessions: () => Effect.succeed([{ nativeId: "original", cwd: directory }]),
          }),
          Effect.provideService(PtyAdapter.PtyAdapter, {
            spawn: () => Effect.die("unexpected terminal"),
          }),
        );
        const refreshed = yield* restored.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.nativeSessions?.canLoad === true),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* restored.snapshot.refresh.pipe(
          Effect.provideService(ExplicitProviderRefresh, "credentials"),
        );
        const read = Option.getOrThrow(yield* reads.pipe(Stream.runHead));
        expect(read.nativeId).toBe("original");
        expect(read.isSessionAccessDenied("original")).toBe(false);
        const snapshot = yield* Fiber.join(refreshed);
        expect(Option.getOrThrow(snapshot).setup?.canAuthenticate).toBe(true);
        expect(yield* open(restored)).toBe(true);
        expect(yield* fs.exists(credential + ".created")).toBe(false);
      }),
  );
  const refreshUntilEffortLevels = (
    instance: Effect.Success<ReturnType<typeof createRegistryInstance>>,
    expected: string,
  ) =>
    Effect.gen(function* () {
      const reached = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => effortLevels(snapshot) === expected),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.snapshot.refresh.pipe(
        Effect.provideService(ExplicitProviderRefresh, "models"),
      );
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

  it.effect.each([false, true])(
    "discovers visible models' reasoning levels after import (still viewed: %s)",
    (stillViewed) =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make(
          `acpRegistry_discovery_${stillViewed ? "viewed" : "closed"}`,
        );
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
        const host = yield* ProviderHost.ProviderHost;
        let viewed = true;
        const instance = yield* createRegistryInstance(instanceId, agent.spawn, "1.0.0").pipe(
          Effect.provideService(ProviderHost.ProviderHost, {
            ...host,
            nativeSessionExtraRoots: () => Effect.succeed([]),
            viewedNativeSessions: () =>
              Effect.succeed(viewed ? [{ nativeId: "import", cwd: host.paths.cwd }] : []),
          }),
        );
        const changes = yield* (yield* ProviderSessionAccessChanges.ProviderSessionAccessChanges)
          .subscribe;
        yield* instance.snapshot.refresh.pipe(
          Effect.provideService(ExplicitProviderRefresh, "credentials"),
        );
        yield* changes.pipe(Stream.runHead);
        viewed = stillViewed;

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
        yield* instance.snapshot.refresh.pipe(
          Effect.provideService(ExplicitProviderRefresh, "models"),
        );
        expect(Option.isSome(yield* Fiber.join(recovered))).toBe(true);
        expect(refreshes).toBeGreaterThanOrEqual(1);

        yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["model-v2", "other-model"]));
        const upgraded = yield* waitForVersion("2.0.0");
        yield* instance.invalidateCaches ?? Effect.void;
        expect(invalidations).toBe(1);
        yield* instance.snapshot.refresh.pipe(
          Effect.provideService(ExplicitProviderRefresh, "models"),
        );
        expect(Option.isSome(yield* Fiber.join(upgraded))).toBe(true);
      }),
  );
});
