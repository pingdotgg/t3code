import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, ProjectId } from "./baseSchemas.ts";
import { canonicalJsonDigest } from "./canonicalDigest.ts";
import { ExecutionEnvironmentDescriptor } from "./environment.ts";
import type { ProviderOptionDescriptor } from "./model.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import {
  applyServerProviderDeltas,
  compactProviderModelCapabilities,
  expandCompactServerConfig,
  expandProviderModelCapabilities,
  OtlpEndpointCheckInput,
  resolveEnvironmentMachineKind,
  ServerConfigProviderStatusDeltasPayload,
  ServerConfigStreamEvent,
  ServerObservability,
  ServerProvider,
  serverProviderDeltas,
  ServerProviders,
} from "./server.ts";
import {
  DEFAULT_SERVER_SETTINGS,
  SERVER_SETTINGS_DEFAULTS_DIGEST,
  ServerSettings,
  ServerSettingsUpdateResult,
  applyServerSettingsWirePatch,
  decodeSparseServerSettings,
  diffServerSettingsWire,
  encodeSparseServerSettings,
} from "./settings.ts";

const decodeServerProvider = Schema.decodeUnknownSync(ServerProvider);
const decodeServerProviders = Schema.decodeUnknownSync(ServerProviders);
const serverConfigStreamEventJson = Schema.toCodecJson(ServerConfigStreamEvent);
const encodeServerConfigStreamEvent = Schema.encodeSync(serverConfigStreamEventJson);
const decodeServerConfigStreamEvent = Schema.decodeUnknownSync(serverConfigStreamEventJson);
const serverSettingsJson = Schema.toCodecJson(ServerSettings);
const encodeServerSettingsJson = Schema.encodeSync(serverSettingsJson);
const serverSettingsUpdateResultJson = Schema.toCodecJson(ServerSettingsUpdateResult);
const encodeServerSettingsUpdateResult = Schema.encodeSync(serverSettingsUpdateResultJson);
const decodeServerSettingsUpdateResult = Schema.decodeUnknownSync(serverSettingsUpdateResultJson);
const textEncoder = new TextEncoder();
const utf8Bytes = (value: string) => textEncoder.encode(value).byteLength;

const baseProviderSnapshot = {
  instanceId: "codex",
  driver: "codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  models: [],
};

describe("ServerProvider", () => {
  it("preserves installed-version presence through the provider wire codec", () => {
    const encode = Schema.encodeSync(ServerProvider);
    for (const installation of [{}, { installedVersion: null }, { installedVersion: "1.2.3" }]) {
      const decoded = decodeServerProvider({ ...baseProviderSnapshot, ...installation });
      const wire = JSON.parse(JSON.stringify(encode(decoded)));
      expect(wire).toMatchObject({ version: "1.0.0", ...installation });
      expect(Object.hasOwn(wire, "installedVersion")).toBe(
        Object.hasOwn(installation, "installedVersion"),
      );
      expect(decodeServerProvider(wire)).toEqual(decoded);
    }
  });
});

describe("provider status deltas", () => {
  it("send a provider's lists only when they change and rebuild the full list", () => {
    const codex = decodeServerProvider({
      ...baseProviderSnapshot,
      models: [{ slug: "gpt", name: "GPT", isCustom: false, capabilities: null }],
      slashCommands: [{ name: "compact" }],
      skills: [{ name: "review", path: "/skills/review", enabled: true }],
    });
    const claude = decodeServerProvider({ ...baseProviderSnapshot, instanceId: "claudeAgent" });
    const previous = [codex];
    const next = [
      claude,
      { ...codex, checkedAt: "2026-04-10T00:05:00.000Z", skills: [], message: "Checked" },
    ];

    const deltas = serverProviderDeltas(previous, next);
    // Unchanged lists stay home; a provider the reader never saw travels whole.
    expect(deltas[0]).toEqual(claude);
    expect(deltas[1]).not.toHaveProperty("models");
    expect(deltas[1]).not.toHaveProperty("slashCommands");
    expect(deltas[1]).toMatchObject({ skills: [], message: "Checked" });

    const codec = Schema.toCodecJson(ServerConfigProviderStatusDeltasPayload);
    const wire = JSON.parse(JSON.stringify(Schema.encodeSync(codec)({ providers: deltas })));
    const received = Schema.decodeUnknownSync(codec)(wire).providers;
    // A decoding default would turn the absent slash commands into an empty list.
    expect(received[1]).not.toHaveProperty("slashCommands");
    expect(applyServerProviderDeltas(previous, received)).toEqual(next);
    // Without the provider the delta builds on, its lists are unknown.
    expect(applyServerProviderDeltas([], received)).toEqual([claude]);
  });
});

describe("server config forward compatibility", () => {
  it("drops providers this build cannot decode instead of failing the whole array", () => {
    const decodedBase = decodeServerProvider(baseProviderSnapshot);

    const parsed = decodeServerProviders([
      baseProviderSnapshot,
      { ...baseProviderSnapshot, instanceId: "future", status: "some-future-status" },
    ]);

    expect(parsed).toEqual([decodedBase]);
  });

  it("drops usage windows this build cannot decode instead of failing the provider", () => {
    const parsed = decodeServerProvider({
      ...baseProviderSnapshot,
      usageLimits: {
        checkedAt: "2026-04-10T00:00:00.000Z",
        windows: [
          { id: "primary", kind: "session", label: "Session", usedPercent: 12 },
          { id: "future", kind: "some-future-kind", label: "Future", usedPercent: 1 },
          { id: "bad", kind: "weekly", label: "Weekly", usedPercent: 120 },
        ],
      },
    });

    expect(parsed.usageLimits?.windows).toEqual([
      { id: "primary", kind: "session", label: "Session", usedPercent: 12 },
    ]);
  });
});

describe("ServerObservability", () => {
  const decodeServerObservability = Schema.decodeUnknownSync(ServerObservability);

  it("rejects an unknown endpoint source", () => {
    expect(() =>
      decodeServerObservability({
        logsDirectoryPath: "/tmp/t3/logs",
        localTracingEnabled: true,
        otlpTracesUrl: "https://collector.example.com/v1/traces",
        otlpTracesSource: "cli",
        otlpTracesEnabled: true,
        otlpMetricsEnabled: false,
      }),
    ).toThrow();
  });
});

describe("resolveEnvironmentMachineKind", () => {
  const decodeDescriptor = Schema.decodeUnknownSync(ExecutionEnvironmentDescriptor);
  const decodeSettings = Schema.decodeUnknownSync(ServerSettings);
  const descriptor = (platform: Record<string, unknown>) =>
    decodeDescriptor({
      environmentId: "env-1",
      label: "Box",
      platform: { os: "linux", arch: "x64", ...platform },
      serverVersion: "1.0.0",
      capabilities: {},
    });

  it("prefers the user's pick over what the server detected", () => {
    expect(
      resolveEnvironmentMachineKind({
        environment: descriptor({ machine: "mac-mini" }),
        settings: decodeSettings({ environmentIcon: "laptop" }),
      }),
    ).toBe("laptop");
  });

  it("drops a machine kind this build does not know instead of failing the descriptor", () => {
    const parsed = descriptor({ machine: "toaster" });

    expect(parsed.platform.machine).toBeUndefined();
    expect(
      resolveEnvironmentMachineKind({ environment: parsed, settings: decodeSettings({}) }),
    ).toBe("server");
  });
});

describe("OtlpEndpointCheckInput", () => {
  const decode = Schema.decodeUnknownSync(OtlpEndpointCheckInput);

  it("accepts HTTP receivers only", () => {
    expect(decode({ signal: "traces", url: "https://collector.example.com/v1/traces" }).url).toBe(
      "https://collector.example.com/v1/traces",
    );
    for (const url of ["data:text/plain,ok", "file:///etc/hosts", "collector:4318/v1/traces"]) {
      expect(() => decode({ signal: "traces", url })).toThrow();
    }
  });
});

describe("modelCapabilityProfiles", () => {
  const sharedClaudeOptions: ReadonlyArray<ProviderOptionDescriptor> = [
    {
      id: "effort",
      label: "Effort",
      type: "select",
      currentValue: "high",
      options: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High", isDefault: true },
        { id: "max", label: "Max" },
      ],
    },
    {
      id: "fastMode",
      label: "Fast mode",
      type: "boolean",
      currentValue: false,
      description: "Prioritize lower latency for interactive runs.",
    },
    {
      id: "contextWindow",
      label: "Context window",
      type: "select",
      currentValue: "200k",
      options: [
        { id: "200k", label: "200K", isDefault: true },
        { id: "1m", label: "1M" },
      ],
    },
  ];
  const uniqueCodexOptions: ReadonlyArray<ProviderOptionDescriptor> = [
    {
      id: "reasoningEffort",
      label: "Reasoning effort",
      type: "select",
      currentValue: "medium",
      options: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium", isDefault: true },
        { id: "high", label: "High" },
      ],
    },
  ];

  it("hoists repeated optionDescriptors across providers and workspace snapshots and round-trips cleanly", () => {
    const claudeModels = Array.from({ length: 12 }, (_, index) => ({
      slug: `claude-model-${index}`,
      name: `Claude Model ${index}`,
      isCustom: false,
      capabilities: { optionDescriptors: sharedClaudeOptions },
    }));
    const providers = [
      decodeServerProvider({
        ...baseProviderSnapshot,
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        models: claudeModels,
        workspaceSnapshots: [
          {
            cwd: "/workspace/a",
            checkedAt: "2026-04-10T00:00:00.000Z",
            slashCommands: [],
            skills: [],
            models: claudeModels.slice(0, 3),
          },
        ],
      }),
      decodeServerProvider({
        ...baseProviderSnapshot,
        instanceId: "claude-work",
        driver: "claudeAgent",
        models: claudeModels,
      }),
      decodeServerProvider({
        ...baseProviderSnapshot,
        instanceId: "codex",
        driver: "codex",
        models: [
          {
            slug: "gpt-unique",
            name: "GPT Unique",
            isCustom: false,
            capabilities: { optionDescriptors: uniqueCodexOptions },
          },
          { slug: "gpt-plain", name: "GPT Plain", isCustom: false, capabilities: null },
        ],
      }),
    ];

    const compacted = compactProviderModelCapabilities(providers);
    expect(Object.keys(compacted.modelCapabilityProfiles ?? {})).toEqual(["p0"]);
    expect(compacted.providers[0]?.models[0]?.capabilities).toEqual({ optionProfileId: "p0" });
    expect(compacted.providers[0]?.workspaceSnapshots?.[0]?.models?.[0]?.capabilities).toEqual({
      optionProfileId: "p0",
    });
    expect(compacted.providers[1]?.models[0]?.capabilities).toEqual({ optionProfileId: "p0" });
    // Single-use descriptors remain inline instead of adding a one-entry profile table.
    expect(compacted.providers[2]?.models[0]?.capabilities).toEqual({
      optionDescriptors: uniqueCodexOptions,
    });

    const wire = JSON.parse(
      JSON.stringify(
        encodeServerConfigStreamEvent({
          version: 1,
          type: "providerStatuses",
          payload: {
            providers: compacted.providers,
            ...(compacted.modelCapabilityProfiles === undefined
              ? {}
              : { modelCapabilityProfiles: compacted.modelCapabilityProfiles }),
          },
        }),
      ),
    );
    const decoded = decodeServerConfigStreamEvent(wire);
    expect(decoded.type).toBe("providerStatuses");
    if (decoded.type !== "providerStatuses") throw new Error("expected providerStatuses");
    expect(
      expandProviderModelCapabilities(
        decoded.payload.providers,
        decoded.payload.modelCapabilityProfiles,
      ),
    ).toEqual(providers);

    const legacyBytes = utf8Bytes(
      JSON.stringify(
        encodeServerConfigStreamEvent({
          version: 1,
          type: "providerStatuses",
          payload: { providers },
        }),
      ),
    );
    const compactBytes = utf8Bytes(JSON.stringify(wire));
    expect(compactBytes).toBeLessThan(legacyBytes * 0.4);
  });

  it("leaves providers untouched when no optionDescriptors repeat", () => {
    const providers = [
      decodeServerProvider({
        ...baseProviderSnapshot,
        models: [
          {
            slug: "single",
            name: "Single",
            isCustom: false,
            capabilities: { optionDescriptors: uniqueCodexOptions },
          },
        ],
      }),
    ];
    const compacted = compactProviderModelCapabilities(providers);
    expect(compacted.modelCapabilityProfiles).toBeUndefined();
    expect(compacted.providers).toBe(providers);
  });

  it("skips unknown future option descriptor kinds in hoisted profiles without rejecting stream events", () => {
    const rawProfiles = {
      p0: [
        sharedClaudeOptions[0],
        {
          id: "futureRange",
          label: "Temperature",
          type: "range",
          min: 0,
          max: 2,
          currentValue: 0.7,
        },
      ],
      p1: [
        {
          id: "futureOnly",
          label: "Unknown control",
          type: "matrix",
        },
      ],
      p2: [sharedClaudeOptions[1]],
    };
    const rawProvider = {
      ...baseProviderSnapshot,
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      models: [
        {
          slug: "claude-a",
          name: "Claude A",
          isCustom: false,
          capabilities: { optionProfileId: "p0" },
        },
        {
          slug: "claude-b",
          name: "Claude B",
          isCustom: false,
          capabilities: { optionProfileId: "p1" },
        },
        {
          slug: "claude-c",
          name: "Claude C",
          isCustom: false,
          capabilities: { optionProfileId: "p2" },
        },
      ],
    };

    const events = [
      {
        version: 1,
        type: "compactSnapshot",
        config: {
          environment: {
            environmentId: "env-1",
            label: "Env",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "1.0.0",
            capabilities: { repositoryIdentity: true },
          },
          auth: {
            policy: "loopback-browser",
            bootstrapMethods: [],
            sessionMethods: ["browser-session-cookie"],
            sessionCookieName: "t3_session",
          },
          cwd: "/tmp",
          keybindingsConfigPath: "/tmp/keybindings.json",
          keybindings: [],
          issues: [],
          providers: [rawProvider],
          availableEditors: [],
          observability: {
            logsDirectoryPath: "/tmp/logs",
            localTracingEnabled: false,
            otlpTracesEnabled: false,
            otlpMetricsEnabled: false,
            otlpLogsEnabled: false,
          },
          sparseSettings: {},
          modelCapabilityProfiles: rawProfiles,
        },
      },
      {
        version: 1,
        type: "providerStatuses",
        payload: {
          providers: [rawProvider],
          modelCapabilityProfiles: rawProfiles,
        },
      },
      {
        version: 1,
        type: "providerStatusDeltas",
        payload: {
          providers: [rawProvider],
          modelCapabilityProfiles: rawProfiles,
        },
      },
    ] as const;

    for (const rawEvent of events) {
      const decoded = decodeServerConfigStreamEvent(rawEvent);
      const profiles =
        decoded.type === "compactSnapshot"
          ? decoded.config.modelCapabilityProfiles
          : decoded.type === "providerStatuses" || decoded.type === "providerStatusDeltas"
            ? decoded.payload.modelCapabilityProfiles
            : undefined;
      expect(profiles).toEqual({
        p0: [sharedClaudeOptions[0]],
        p1: [],
        p2: [sharedClaudeOptions[1]],
      });
      const providers =
        decoded.type === "compactSnapshot"
          ? expandCompactServerConfig(decoded.config).providers
          : decoded.type === "providerStatuses" || decoded.type === "providerStatusDeltas"
            ? expandProviderModelCapabilities(decoded.payload.providers, profiles)
            : [];
      expect(providers[0]?.models?.[0]?.capabilities).toEqual({
        optionDescriptors: [sharedClaudeOptions[0]],
      });
      expect(providers[0]?.models?.[1]?.capabilities).toEqual({
        optionDescriptors: [],
      });
      expect(providers[0]?.models?.[2]?.capabilities).toEqual({
        optionDescriptors: [sharedClaudeOptions[1]],
      });
    }
  });
});

describe("SERVER_SETTINGS_DEFAULTS_DIGEST", () => {
  it("computes a key-order-independent hex digest that changes when defaults change", () => {
    expect(SERVER_SETTINGS_DEFAULTS_DIGEST).toMatch(/^[0-9a-f]{16}$/);
    expect(canonicalJsonDigest({ a: 1, b: { y: true, x: "hi" } })).toBe(
      canonicalJsonDigest({ b: { x: "hi", y: true }, a: 1 }),
    );
    const alteredDefaults = {
      ...(encodeServerSettingsJson(DEFAULT_SERVER_SETTINGS) as Record<string, unknown>),
      defaultAutoPull: true,
    };
    expect(canonicalJsonDigest(alteredDefaults)).not.toBe(
      canonicalJsonDigest(encodeServerSettingsJson(DEFAULT_SERVER_SETTINGS)),
    );
  });
});

describe("sparse ServerSettings wire encoding", () => {
  it("strips default fields and restores defaults and derived legacy maps identically", () => {
    const serverNormalizedDefault = {
      ...DEFAULT_SERVER_SETTINGS,
      idleCompaction: "onReturn" as const,
    };
    const sparseDefault = encodeSparseServerSettings(serverNormalizedDefault);
    expect(sparseDefault).toEqual({ idleCompaction: "onReturn" });
    expect(decodeSparseServerSettings(sparseDefault)).toEqual(serverNormalizedDefault);

    const fullBytes = utf8Bytes(JSON.stringify(encodeServerSettingsJson(serverNormalizedDefault)));
    const sparseBytes = utf8Bytes(JSON.stringify(sparseDefault));
    expect(sparseBytes).toBeLessThan(fullBytes * 0.05);

    const projectId = ProjectId.make("project-1");
    const customSettings = {
      ...serverNormalizedDefault,
      defaultAutoPull: true,
      enableProviderUpdateChecks: false,
      defaultThreadEnvMode: "worktree" as const,
      idleCompaction: "beforeCacheExpires" as const,
      compactIdleThreads: true,
      storageCleanup: {
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeOnMerge: true,
        logsAfterDays: 14,
      },
      observability: {
        ...DEFAULT_SERVER_SETTINGS.observability,
        otlpTracesUrl: "https://collector.example.test/v1/traces",
      },
      cloudSpeechCredentials: {
        ...DEFAULT_SERVER_SETTINGS.cloudSpeechCredentials,
        openai: "configured",
      },
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        mode: "conventional_commits" as const,
      },
      backgroundActivity: {
        schemaVersion: 1 as const,
        profile: "performance" as const,
        overrides: {},
      },
      automaticGitFetchInterval: Duration.seconds(15),
      providerHealthRefreshInterval: Duration.minutes(1),
      backgroundActivityProfile: "performance" as const,
      projectSettingsOverrides: {
        [projectId]: {
          defaultAutoPull: true,
          enableAgentBrowserAccess: false,
          defaultProjectScripts: [
            {
              id: "build",
              name: "Build",
              command: "vp build",
              icon: "build" as const,
              runOnWorktreeCreate: false,
            },
          ],
        },
      },
      projectAutoPullOverrides: { [projectId]: true },
      projectAgentBrowserAccessOverrides: { [projectId]: false },
      projectScriptOverrides: {
        [projectId]: [
          {
            id: "build",
            name: "Build",
            command: "vp build",
            icon: "build" as const,
            runOnWorktreeCreate: false,
          },
        ],
      },
      providerInstances: {
        [ProviderInstanceId.make("codex")]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: false,
          config: {},
        },
      },
    };

    const sparseCustom = encodeSparseServerSettings(customSettings);
    // Legacy project override maps mirror `projectSettingsOverrides` and are omitted on the wire.
    expect(sparseCustom).not.toHaveProperty("projectAutoPullOverrides");
    expect(sparseCustom).not.toHaveProperty("projectAgentBrowserAccessOverrides");
    expect(sparseCustom).not.toHaveProperty("projectScriptOverrides");
    expect(sparseCustom.storageCleanup).toEqual({ worktreeOnMerge: true, logsAfterDays: 14 });
    expect(sparseCustom.observability).toEqual({
      otlpTracesUrl: "https://collector.example.test/v1/traces",
    });

    const roundTripped = decodeSparseServerSettings(JSON.parse(JSON.stringify(sparseCustom)));
    expect(roundTripped).toEqual(customSettings);
    expect(Duration.toMillis(roundTripped.automaticGitFetchInterval)).toBe(15_000);
    expect(Duration.toMillis(roundTripped.providerHealthRefreshInterval)).toBe(60_000);
    expect(roundTripped.projectAutoPullOverrides).toEqual({ [projectId]: true });
    expect(roundTripped.projectAgentBrowserAccessOverrides).toEqual({ [projectId]: false });
    expect(roundTripped.projectScriptOverrides).toEqual(customSettings.projectScriptOverrides);

    // Non-derived legacy maps are preserved explicitly instead of being overwritten by derivation.
    const divergentLegacy = { ...customSettings, projectAutoPullOverrides: {} };
    const sparseDivergent = encodeSparseServerSettings(divergentLegacy);
    expect(sparseDivergent.projectAutoPullOverrides).toEqual({});
    expect(decodeSparseServerSettings(sparseDivergent)).toEqual(divergentLegacy);
  });

  it("diffs and applies single-field updates and resets back to defaults", () => {
    const initial = {
      ...DEFAULT_SERVER_SETTINGS,
      idleCompaction: "onReturn" as const,
      worktreesDirectory: "/custom/worktrees",
      storageCleanup: {
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeOnMerge: true,
        logsAfterDays: 7,
      },
    };
    const edited = { ...initial, defaultAutoPull: true };
    const editPatch = diffServerSettingsWire(initial, edited);
    expect(editPatch).toEqual({ set: { defaultAutoPull: true } });
    expect(applyServerSettingsWirePatch(initial, editPatch)).toEqual(edited);

    const resetBack = {
      ...edited,
      defaultAutoPull: false,
      worktreesDirectory: "",
      storageCleanup: { ...DEFAULT_SERVER_SETTINGS.storageCleanup },
    };
    const resetPatch = diffServerSettingsWire(edited, resetBack);
    expect(resetPatch.set).toEqual({});
    expect(new Set(resetPatch.reset)).toEqual(
      new Set(["defaultAutoPull", "worktreesDirectory", "storageCleanup"]),
    );
    expect(applyServerSettingsWirePatch(edited, resetPatch)).toEqual(resetBack);
  });

  it("encodes ServerSettingsUpdateResult sparsely only when opted in and decodes both forms", () => {
    const updated = {
      ...DEFAULT_SERVER_SETTINGS,
      idleCompaction: "onReturn" as const,
      defaultAutoPull: true,
    };
    const legacyWire = JSON.parse(JSON.stringify(encodeServerSettingsUpdateResult(updated)));
    expect(legacyWire).not.toHaveProperty("_tag");
    expect(decodeServerSettingsUpdateResult(legacyWire)).toEqual(updated);

    const sparseWire = JSON.parse(
      JSON.stringify(encodeServerSettingsUpdateResult({ ...updated, sparseWire: true as const })),
    );
    expect(sparseWire).toEqual({
      _tag: "SparseServerSettings",
      settings: { idleCompaction: "onReturn", defaultAutoPull: true },
    });
    const decodedSparse = decodeServerSettingsUpdateResult(sparseWire);
    expect(decodedSparse).not.toHaveProperty("sparseWire");
    expect(decodedSparse).toEqual(updated);

    const legacyBytes = utf8Bytes(JSON.stringify(legacyWire));
    const sparseBytes = utf8Bytes(JSON.stringify(sparseWire));
    expect(sparseBytes).toBeLessThan(legacyBytes * 0.1);
  });

  it("expands CompactServerConfig with sparseSettings and modelCapabilityProfiles", () => {
    const compact = expandCompactServerConfig({
      environment: {
        environmentId: EnvironmentId.make("env-1"),
        label: "Env",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "1.0.0",
        capabilities: { repositoryIdentity: true },
      },
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: [],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "t3_session",
      },
      cwd: "/tmp",
      keybindingsConfigPath: "/tmp/keybindings.json",
      keybindings: [],
      issues: [],
      providers: [],
      availableEditors: [],
      observability: {
        logsDirectoryPath: "/tmp/logs",
        localTracingEnabled: false,
        otlpTracesEnabled: false,
        otlpMetricsEnabled: false,
        otlpLogsEnabled: false,
      },
      sparseSettings: { defaultAutoPull: true },
    });
    expect(compact.settings.defaultAutoPull).toBe(true);
    expect(compact.settings.enableProviderUpdateChecks).toBe(true);
    expect(compact).not.toHaveProperty("sparseSettings");
  });
});
