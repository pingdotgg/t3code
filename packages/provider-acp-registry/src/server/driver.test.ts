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
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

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
    send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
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
    appendFileSync(logPath, params.value + "\\n");
    current = params.value;
    send({ id, result: { configOptions: configOptions() } });
  } else {
    send({ id, result: {} });
  }
});
`;

const makeDriverLayer = (runBackgroundWork: boolean) =>
  TestProviderHost.layer({ runBackgroundWork }).pipe(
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

it.layer(makeDriverLayer(true))("ACP health checks", (it) => {
  it.effect("backs off a signed-out agent and still finds a sign-in made elsewhere", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
      const agentPath = path.join(directory, "agent.mjs");
      const modelsPath = path.join(directory, "models.json");
      yield* fileSystem.writeFileString(agentPath, fakeAgentSource);
      yield* fileSystem.writeFileString(modelsPath, JSON.stringify(["model-a", "model-b"]));
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      let signedIn = false;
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
            signedIn
              ? Effect.succeed({
                  distribution: "npx" as const,
                  spawn: { command: process.execPath, args: [agentPath, modelsPath] },
                })
              : Effect.fail(
                  new AcpRegistrySupport.AcpRegistryError({
                    reason: "authentication_failed",
                    detail: "Probe failed",
                  }),
                ),
        }),
      );
      const { getSnapshot, streamChanges } = instance.snapshot;
      const next = (matches: (snapshot: ServerProvider) => boolean) =>
        streamChanges.pipe(
          Stream.filter(matches),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
      const isSignedOut = (snapshot: ServerProvider) => snapshot.auth.status === "unauthenticated";
      const recheckAfter = Effect.fnUntraced(function* (duration: Duration.Input) {
        const rechecked = yield* next(isSignedOut);
        yield* TestClock.adjust(duration);
        yield* Fiber.join(rechecked);
      });
      const expectNoCheckFor = Effect.fnUntraced(function* (duration: Duration.Input) {
        const { checkedAt } = yield* getSnapshot;
        yield* TestClock.adjust(duration);
        expect((yield* getSnapshot).checkedAt).toBe(checkedAt);
      });

      const signedOut = yield* next(isSignedOut);
      // The startup probe may have finished before this subscription.
      if (!isSignedOut(yield* getSnapshot)) yield* Fiber.join(signedOut);
      yield* recheckAfter("5 minutes");
      yield* recheckAfter("5 minutes");
      yield* expectNoCheckFor("5 minutes");

      // Session activity ends the wait but does not clear the failed sign-in.
      const sessionUpdated = yield* next((snapshot) => snapshot.status === "ready");
      yield* coordinator.publishLiveConfiguration(
        identity.instanceId,
        normalizeAcpRegistryLiveConfiguration([], undefined, undefined),
      );
      expect(Option.getOrThrow(yield* Fiber.join(sessionUpdated)).auth.status).toBe(
        "unauthenticated",
      );
      yield* recheckAfter("5 minutes");

      yield* expectNoCheckFor("25 minutes");
      // A manual check five minutes before the next tick must not postpone it.
      const refreshed = yield* next(isSignedOut);
      yield* instance.snapshot.refresh;
      const { checkedAt } = Option.getOrThrow(yield* Fiber.join(refreshed));

      signedIn = true;
      const discovered = yield* next((snapshot) =>
        snapshot.models.some((model) => model.slug === "model-b"),
      );
      yield* TestClock.adjust("5 minutes");
      expect((yield* getSnapshot).checkedAt).not.toBe(checkedAt);
      expect(Option.getOrThrow(yield* Fiber.join(discovered)).auth.status).toBe("unknown");
    }),
  );
});

it.layer(makeDriverLayer(false), { excludeTestServices: true })("AcpRegistryDriver", (it) => {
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

  it.effect("keeps the session's model as default when the probe cache expires", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "acp-driver-" });
      const agentPath = path.join(directory, "agent.mjs");
      const modelsPath = path.join(directory, "models.json");
      yield* fileSystem.writeFileString(
        agentPath,
        fakeAgentSource.replace("agentCapabilities: {}", "agentCapabilities: { providers: {} }"),
      );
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
      }).pipe(Effect.provideService(Clock.Clock, clock));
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
        }),
        resolve: () => Effect.succeed({ distribution: "npx" as const, spawn }),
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
  const effortValue = (snapshot: ServerProvider, slug: string) =>
    snapshot.models
      .find((model) => model.slug === slug)
      ?.capabilities?.optionDescriptors?.find(({ id }) => id === "effort")?.currentValue;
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

  it.effect("still reads a model's default effort after a session ran it first", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acpRegistry_live_first");
      const agent = yield* makePerModelEffortAgent({
        default: ["medium", "high"],
        other: ["low", "high"],
      });
      const instance = yield* createRegistryInstance(instanceId, agent.spawn, "1.0.0");
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const reported = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => effortLevels(snapshot).includes("other:high+low")),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* coordinator.publishLiveConfiguration(
        instanceId,
        liveSession(["default", "other"], "other", ["high", "low"]),
      );
      yield* Fiber.join(reported);
      expect(yield* agent.modelSwitches).toEqual([]);
      const known = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => effortValue(snapshot, "other") === "low"),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* instance.snapshot.refresh;
      yield* Fiber.join(known);
      expect(yield* agent.modelSwitches).toEqual(["other", "default"]);
    }),
  );

  it.effect("keeps the agent's default effort when a session runs another one", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acpRegistry_defaults");
      yield* (yield* TestProviderHost.TestProviderHostSettings).set({
        ...DEFAULT_SERVER_SETTINGS,
        providerModelPreferences: { [instanceId]: { hiddenModels: ["hidden"], modelOrder: [] } },
      });
      const agent = yield* makePerModelEffortAgent({
        default: ["medium", "high"],
        other: ["low", "high"],
        hidden: ["low", "high"],
      });
      const instance = yield* createRegistryInstance(instanceId, agent.spawn, "1.0.0");
      yield* refreshUntilEffortLevels(instance, "default:medium+high,other:low+high,hidden:");
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      const models = ["default", "other", "hidden"];
      const live = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter(
          (snapshot) =>
            effortLevels(snapshot) === "default:high+medium,other:high+low,hidden:high+low",
        ),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      // Each session runs at the first level it lists.
      for (const [model, levels] of [
        ["hidden", ["high", "low"]],
        ["other", ["high", "low"]],
        ["default", ["high", "medium"]],
      ] as const) {
        yield* coordinator.publishLiveConfiguration(instanceId, liveSession(models, model, levels));
      }
      const snapshot = Option.getOrThrow(yield* Fiber.join(live));
      expect(
        models.map((slug) => effortValue(snapshot, slug)),
        // Nothing has read the hidden model's default, so it names none.
      ).toEqual(["medium", "low", undefined]);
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
