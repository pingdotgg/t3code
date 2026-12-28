import {
  compactProviderModelCapabilities,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  diffServerSettingsWire,
  encodeSparseServerSettings,
} from "@t3tools/contracts/settings";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingsConfig,
} from "@t3tools/shared/keybindings";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import {
  applyServerConfigProjection,
  expandServerConfigStreamEvent,
  filterEnabledUsageLimitSources,
  reuseUnchanged,
  withoutEnvironmentThemes,
} from "./serverConfigProjection.ts";

describe("reuseUnchanged", () => {
  const provider = (checkedAt: string, skills: ReadonlyArray<string>) => ({
    instanceId: "claude",
    checkedAt,
    models: [{ slug: "opus", name: "Opus" }],
    skills: skills.map((name) => ({ name })),
  });

  it("takes the new value when keys or lengths change", () => {
    const previous = [provider("a", ["x"])];
    const next = reuseUnchanged(previous, [provider("a", ["x", "z"])]);
    expect(next[0]!.skills).toHaveLength(2);
    expect(next[0]!.models).toBe(previous[0]!.models);
    const dropped = reuseUnchanged({ a: 1, b: 2 }, { a: 1 });
    expect(dropped).toEqual({ a: 1 });

    const beforeModel = {
      slug: "opus",
      aliases: ["claude-opus"],
      capabilities: { reasoning: true },
      badge: "new",
    };
    const afterModel = {
      slug: "opus",
      aliases: ["claude-opus"],
      capabilities: { reasoning: true },
    };
    const pruned = reuseUnchanged(beforeModel, afterModel);
    expect(pruned).toEqual(afterModel);
    expect(pruned).not.toBe(beforeModel);
    expect(pruned).not.toBe(afterModel);
    expect(pruned.aliases).toBe(beforeModel.aliases);
    expect(pruned.capabilities).toBe(beforeModel.capabilities);
  });
});

describe("applyServerConfigProjection provider catalogs", () => {
  const provider = (fields: Record<string, unknown>) =>
    ({
      instanceId: "claude",
      checkedAt: "a",
      models: [],
      ...fields,
    }) as unknown as ServerConfig["providers"][number];
  const projection = (providers: ServerConfig["providers"]) =>
    Option.some({
      config: { providers } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "cache" as const,
    });
  const apply = (current: ReturnType<typeof projection>, event: unknown) =>
    Option.getOrThrow(applyServerConfigProjection(current, event as ServerConfigStreamEvent)).config
      .providers[0]!;

  it("keeps held slash commands and skills when the server sends a digest in their place", () => {
    const slashCommands = [{ name: "compact" }];
    const skills = [{ name: "review", path: "/skills/review", enabled: true }];
    const held = provider({
      slashCommands,
      skills,
      catalogDigest: "d1",
      loadedCatalogDigest: "d1",
    });
    const sent = (fields: Record<string, unknown>) =>
      provider({ slashCommands: [], skills: [], catalogDigest: "d1", ...fields });

    const reconnected = apply(projection([held]), {
      type: "snapshot",
      config: { providers: [sent({ checkedAt: "b" })] },
    });
    expect(reconnected).toMatchObject({ checkedAt: "b", loadedCatalogDigest: "d1" });
    expect(reconnected.slashCommands).toBe(slashCommands);
    expect(reconnected.skills).toBe(skills);

    // A changed catalog keeps the stale lists; the old marker says they need a reload.
    const { slashCommands: _c, skills: _s, ...delta } = sent({ catalogDigest: "d2" });
    const changed = apply(projection([held]), {
      type: "providerStatusDeltas",
      payload: { providers: [delta] },
    });
    expect(changed).toMatchObject({ catalogDigest: "d2", loadedCatalogDigest: "d1" });
    expect(changed.skills).toBe(skills);

    // Lists cached before digests existed carry over without a marker.
    const legacy = apply(projection([provider({ slashCommands, skills })]), {
      type: "providerStatuses",
      payload: { providers: [sent({})] },
    });
    expect(legacy.slashCommands).toBe(slashCommands);
    expect(legacy.loadedCatalogDigest).toBeUndefined();
  });
});

describe("expandServerConfigStreamEvent", () => {
  it("puts profiled option descriptors back on a compact snapshot and a provider delta", () => {
    const effort = [{ id: "effort", label: "Effort", type: "boolean" }];
    const providers = [
      {
        instanceId: "claude",
        models: ["opus", "sonnet"].map((slug) => ({
          slug,
          capabilities: { optionProfileId: "p0" },
        })),
      },
    ];
    const modelCapabilityProfiles = { p0: effort };
    const expected = [
      {
        instanceId: "claude",
        models: ["opus", "sonnet"].map((slug) => ({
          slug,
          capabilities: { optionDescriptors: effort },
        })),
      },
    ];

    const snapshot = expandServerConfigStreamEvent({
      version: 1,
      type: "compactSnapshot",
      config: { providers, modelCapabilityProfiles, settings: DEFAULT_SERVER_SETTINGS },
    } as unknown as ServerConfigStreamEvent);
    expect(snapshot).toEqual({
      version: 1,
      type: "snapshot",
      config: { providers: expected, settings: DEFAULT_SERVER_SETTINGS },
    });

    const delta = expandServerConfigStreamEvent({
      version: 1,
      type: "providerStatusDeltas",
      payload: { providers, modelCapabilityProfiles },
    } as unknown as ServerConfigStreamEvent);
    expect(delta).toEqual({
      version: 1,
      type: "providerStatusDeltas",
      payload: { providers: expected },
    });
  });
});

describe("applyServerConfigProjection compact wire events", () => {
  it("expands compactSnapshot, settingsPatched, modelCapabilityProfiles, and keybinding overrides", () => {
    const sharedDescriptors = [
      {
        id: "effort",
        label: "Effort",
        type: "select" as const,
        currentValue: "high",
        options: [
          { id: "low", label: "Low" },
          { id: "high", label: "High", isDefault: true },
        ],
      },
    ];
    const fullProviders = [
      {
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-04-10T00:00:00.000Z",
        models: [
          {
            slug: "claude-a",
            name: "Claude A",
            isCustom: false,
            capabilities: { optionDescriptors: sharedDescriptors },
          },
          {
            slug: "claude-b",
            name: "Claude B",
            isCustom: false,
            capabilities: { optionDescriptors: sharedDescriptors },
          },
        ],
        slashCommands: [],
        skills: [],
      },
    ] as unknown as ServerConfig["providers"];
    const compacted = compactProviderModelCapabilities(fullProviders);
    const initialSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      idleCompaction: "onReturn" as const,
      worktreesDirectory: "/worktrees",
    };

    const initial = applyServerConfigProjection(Option.none(), {
      version: 1,
      type: "compactSnapshot",
      config: {
        environment: { capabilities: {} },
        keybindings: [],
        keybindingsOverridesOnly: true,
        issues: [],
        providers: compacted.providers,
        modelCapabilityProfiles: compacted.modelCapabilityProfiles,
        sparseSettings: encodeSparseServerSettings(initialSettings),
      },
    } as unknown as ServerConfigStreamEvent);

    const projected = Option.getOrThrow(initial);
    expect(projected.latestEvent.type).toBe("snapshot");
    expect(projected.config.keybindings).toEqual(DEFAULT_RESOLVED_KEYBINDINGS);
    expect(projected.config.providers).toEqual(fullProviders);
    expect(projected.config.settings).toEqual(initialSettings);

    const nextSettings = {
      ...initialSettings,
      defaultAutoPull: true,
      worktreesDirectory: "",
    };
    const patched = applyServerConfigProjection(initial, {
      version: 1,
      type: "settingsPatched",
      payload: diffServerSettingsWire(initialSettings, nextSettings),
    });
    const afterPatch = Option.getOrThrow(patched);
    expect(afterPatch.latestEvent.type).toBe("settingsUpdated");
    expect(afterPatch.config.settings).toEqual(nextSettings);

    const overrideRule = compileResolvedKeybindingsConfig([
      { key: "mod+alt+y", command: "terminal.toggle" },
    ]);
    const afterKeybindings = applyServerConfigProjection(patched, {
      version: 1,
      type: "keybindingsUpdated",
      payload: {
        keybindings: overrideRule,
        issues: [{ kind: "keybindings.invalid-entry", index: 0, message: "Bad rule" }],
        overridesOnly: true,
      },
    });
    const projectedKeybindings = Option.getOrThrow(afterKeybindings).config;
    expect(projectedKeybindings.keybindings.length).toBe(DEFAULT_RESOLVED_KEYBINDINGS.length);
    expect(
      projectedKeybindings.keybindings.filter((rule) => rule.command === "terminal.toggle"),
    ).toEqual(overrideRule);
    expect(projectedKeybindings.issues).toEqual([
      { kind: "keybindings.invalid-entry", index: 0, message: "Bad rule" },
    ]);

    const updatedProviders = [
      {
        ...fullProviders[0]!,
        checkedAt: "2026-04-10T00:05:00.000Z",
      },
    ];
    const compactedDelta = compactProviderModelCapabilities(updatedProviders);
    const afterDelta = applyServerConfigProjection(afterKeybindings, {
      version: 1,
      type: "providerStatusDeltas",
      payload: {
        providers: compactedDelta.providers,
        ...(compactedDelta.modelCapabilityProfiles === undefined
          ? {}
          : { modelCapabilityProfiles: compactedDelta.modelCapabilityProfiles }),
      },
    });
    expect(Option.getOrThrow(afterDelta).config.providers).toEqual(updatedProviders);
  });

  it("does not merge client default keybindings when server omits overridesOnly markers", () => {
    const serverFullRules = compileResolvedKeybindingsConfig([
      { key: "mod+shift+b", command: "sidebar.toggle" },
    ]);
    const initial = applyServerConfigProjection(Option.none(), {
      version: 1,
      type: "compactSnapshot",
      config: {
        environment: { capabilities: {} },
        keybindings: serverFullRules,
        issues: [],
        providers: [],
        settings: DEFAULT_SERVER_SETTINGS,
      },
    } as unknown as ServerConfigStreamEvent);
    expect(Option.getOrThrow(initial).config.keybindings).toEqual(serverFullRules);

    const updatedServerFullRules = compileResolvedKeybindingsConfig([
      { key: "mod+alt+b", command: "sidebar.toggle" },
    ]);
    const updated = applyServerConfigProjection(initial, {
      version: 1,
      type: "keybindingsUpdated",
      payload: {
        keybindings: updatedServerFullRules,
        issues: [],
      },
    });
    expect(Option.getOrThrow(updated).config.keybindings).toEqual(updatedServerFullRules);
  });
});

describe("applyServerConfigProjection discoveryUpdated", () => {
  it("merges discovery fields without disturbing unrelated config sections and clears stale reveal fields", () => {
    const providers = [{ instanceId: "claude" }] as unknown as ServerConfig["providers"];
    const settings = DEFAULT_SERVER_SETTINGS;
    const initial = Option.some({
      config: {
        providers,
        settings,
        availableEditors: [],
        remoteOpenTargets: [],
        directEndpoints: [{ kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" }],
      } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "live" as const,
    });

    const withEditors = applyServerConfigProjection(initial, {
      version: 1,
      type: "discoveryUpdated",
      payload: {
        availableEditors: ["file-manager", "zed"],
        shellRevealInFileManager: true,
        shellRevealInFileManagerKind: "file-explorer",
      },
    });
    const afterEditors = Option.getOrThrow(withEditors).config;
    expect(afterEditors.availableEditors).toEqual(["file-manager", "zed"]);
    expect(afterEditors.shellRevealInFileManager).toBe(true);
    expect(afterEditors.shellRevealInFileManagerKind).toBe("file-explorer");
    expect(afterEditors.providers).toBe(providers);
    expect(afterEditors.settings).toBe(settings);

    const withEndpoints = applyServerConfigProjection(withEditors, {
      version: 1,
      type: "discoveryUpdated",
      payload: {
        remoteOpenTargets: [{ kind: "mdns", host: "box.local" }],
        directEndpoints: [{ kind: "tailnet", httpBaseUrl: "https://box.ts.net/" }],
      },
    });
    const afterEndpoints = Option.getOrThrow(withEndpoints).config;
    expect(afterEndpoints.availableEditors).toBe(afterEditors.availableEditors);
    expect(afterEndpoints.shellRevealInFileManagerKind).toBe("file-explorer");
    expect(afterEndpoints.remoteOpenTargets).toEqual([{ kind: "mdns", host: "box.local" }]);
    expect(afterEndpoints.directEndpoints).toEqual([
      { kind: "tailnet", httpBaseUrl: "https://box.ts.net/" },
    ]);

    const repeated = applyServerConfigProjection(withEndpoints, {
      version: 1,
      type: "discoveryUpdated",
      payload: {
        directEndpoints: [{ kind: "tailnet", httpBaseUrl: "https://box.ts.net/" }],
      },
    });
    expect(Option.getOrThrow(repeated).config).toBe(afterEndpoints);

    const withoutFileManager = applyServerConfigProjection(withEndpoints, {
      version: 1,
      type: "discoveryUpdated",
      payload: { availableEditors: ["zed"] },
    });
    const afterClear = Option.getOrThrow(withoutFileManager).config;
    expect(afterClear.availableEditors).toEqual(["zed"]);
    expect(afterClear.shellRevealInFileManager).toBeUndefined();
    expect(afterClear.shellRevealInFileManagerKind).toBeUndefined();
    expect(afterClear.directEndpoints).toBe(afterEndpoints.directEndpoints);

    const refusedUpdates = [{ targetVersion: "1.1.0", reason: "old launcher" }];
    const withRefusal = applyServerConfigProjection(withEndpoints, {
      version: 1,
      type: "discoveryUpdated",
      payload: { refusedUpdates },
    });
    expect(Option.getOrThrow(withRefusal).config).toEqual({ ...afterEndpoints, refusedUpdates });
  });
});

describe("applyServerConfigProjection checkStampsUpdated", () => {
  it("advances provider and usage-limit checkedAt stamps while keeping catalogs and unchanged entries by reference", () => {
    const models = [{ slug: "gpt-5", name: "GPT-5", isCustom: false, capabilities: null }];
    const slashCommands = [{ name: "compact" }];
    const skills = [{ name: "review", path: "/skills/review", enabled: true }];
    const codex = {
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-10-25T00:00:00.000Z",
      models,
      slashCommands,
      skills,
      usageLimits: {
        checkedAt: "2026-10-25T00:00:00.000Z",
        windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 20 }],
      },
      versionAdvisory: {
        latestVersion: "1.0.0",
        status: "current",
        checkedAt: "2026-10-25T00:00:00.000Z",
      },
    } as unknown as ServerConfig["providers"][number];
    const claude = {
      ...codex,
      instanceId: "claudeAgent",
      driver: "claudeAgent",
    } as unknown as ServerConfig["providers"][number];
    const hubAccounts = [
      {
        id: "acc-1",
        driver: "codex",
        models: ["gpt-5"],
        usageLimits: {
          checkedAt: "2026-10-25T00:00:00.000Z",
          windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 35 }],
        },
      },
      {
        id: "acc-2",
        driver: "claudeAgent",
        usageLimits: {
          checkedAt: "2026-10-25T00:00:00.000Z",
          windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 50 }],
        },
      },
    ];
    const initial = Option.some({
      config: {
        providers: [codex, claude],
        usageLimitSources: [
          {
            id: "hub",
            kind: "cliproxy",
            label: "Hub",
            checkedAt: "2026-10-25T00:00:00.000Z",
            accounts: hubAccounts,
          },
        ],
        settings: DEFAULT_SERVER_SETTINGS,
      } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "live" as const,
    });

    const updated = applyServerConfigProjection(initial, {
      version: 1,
      type: "checkStampsUpdated",
      payload: {
        providers: [
          {
            instanceId: "codex" as ServerConfig["providers"][number]["instanceId"],
            checkedAt: "2026-10-25T00:05:00.000Z",
            usageLimitsCheckedAt: "2026-10-25T00:05:00.000Z",
            versionAdvisoryCheckedAt: "2026-10-25T00:05:00.000Z",
          },
        ],
        usageLimitSources: [
          {
            id: "hub" as NonNullable<ServerConfig["usageLimitSources"]>[number]["id"],
            checkedAt: "2026-10-25T00:05:00.000Z",
            accounts: [{ index: 0, id: "acc-1", checkedAt: "2026-10-25T00:05:00.000Z" }],
          },
        ],
      },
    });
    const config = Option.getOrThrow(updated).config;
    expect(config.providers[0]?.checkedAt).toBe("2026-10-25T00:05:00.000Z");
    expect(config.providers[0]?.usageLimits?.checkedAt).toBe("2026-10-25T00:05:00.000Z");
    expect(config.providers[0]?.versionAdvisory?.checkedAt).toBe("2026-10-25T00:05:00.000Z");
    expect(config.providers[0]?.models).toBe(models);
    expect(config.providers[0]?.slashCommands).toBe(slashCommands);
    expect(config.providers[0]?.skills).toBe(skills);
    expect(config.providers[1]).toBe(claude);
    expect(config.usageLimitSources?.[0]?.checkedAt).toBe("2026-10-25T00:05:00.000Z");
    expect(config.usageLimitSources?.[0]?.accounts[0]?.usageLimits.checkedAt).toBe(
      "2026-10-25T00:05:00.000Z",
    );
    expect(config.usageLimitSources?.[0]?.accounts[0]?.models).toBe(hubAccounts[0]?.models);
    expect(config.usageLimitSources?.[0]?.accounts[1]).toBe(hubAccounts[1]);

    // A no-op stamp preserves the exact config reference.
    const unchanged = applyServerConfigProjection(updated, {
      version: 1,
      type: "checkStampsUpdated",
      payload: {
        providers: [
          {
            instanceId: "codex" as ServerConfig["providers"][number]["instanceId"],
            checkedAt: "2026-10-25T00:05:00.000Z",
          },
        ],
      },
    });
    expect(Option.getOrThrow(unchanged).config).toBe(config);
  });
});

describe("applyServerConfigProjection usageLimitSourcesUpdated", () => {
  type Source = NonNullable<ServerConfig["usageLimitSources"]>[number];
  const source = (usedPercent: number) =>
    ({
      id: "hub",
      kind: "cliproxy",
      label: "Hub",
      checkedAt: "2026-10-25T00:00:00.000Z",
      accounts: [
        {
          id: "acc-1",
          driver: "codex",
          usageLimits: {
            checkedAt: "2026-10-25T00:00:00.000Z",
            windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent }],
          },
        },
      ],
    }) as unknown as Source;
  const update = (sources: ReadonlyArray<Source>) =>
    ({ version: 1, type: "usageLimitSourcesUpdated", payload: { sources } }) as const;

  it("keeps the projection on unchanged sources and omits the key when they clear", () => {
    const snap = {
      version: 1,
      type: "snapshot",
      config: {
        environment: { capabilities: {} },
        providers: [],
        settings: DEFAULT_SERVER_SETTINGS,
      } as unknown as ServerConfig,
    } as const;
    const initial = applyServerConfigProjection(Option.none(), snap);
    expect(applyServerConfigProjection(initial, update([]))).toBe(initial);

    const populated = applyServerConfigProjection(initial, update([source(20)]));
    expect(applyServerConfigProjection(populated, update([source(20)]))).toBe(populated);

    const changed = applyServerConfigProjection(populated, update([source(35)]));
    expect(changed).not.toBe(populated);

    const cleared = applyServerConfigProjection(changed, update([]));
    const clearedConfig = Option.getOrThrow(cleared).config;
    expect(Object.hasOwn(clearedConfig, "usageLimitSources")).toBe(false);
    // A reconnect snapshot must reuse the cleared config, which an `undefined` key would defeat.
    const resnapped = applyServerConfigProjection(cleared, snap);
    expect(Option.getOrThrow(resnapped).config).toBe(clearedConfig);
  });

  it("keeps enabled usageLimitSources with original checkedAt on cache sanitization and drops disabled or removed ones", () => {
    const enabledSource = {
      ...source(20),
      id: "hub-enabled",
      checkedAt: "2026-10-25T00:00:00.000Z",
    } as unknown as Source;
    const disabledSource = {
      ...source(40),
      id: "hub-disabled",
      checkedAt: "2026-10-25T00:01:00.000Z",
    } as unknown as Source;
    const removedSource = {
      ...source(60),
      id: "hub-removed",
      checkedAt: "2026-10-25T00:02:00.000Z",
    } as unknown as Source;
    const cached = {
      environment: { capabilities: {} },
      providers: [],
      environmentThemes: [{ id: "t1", name: "T1", appearance: "dark" }],
      hostPressure: { cpu: "warn" },
      usageLimitSources: [enabledSource, disabledSource, removedSource],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        usageLimitSources: {
          "hub-enabled": {
            kind: "cliproxy",
            url: "https://enabled.example.test",
            managementKey: "",
            enabled: true,
          },
          "hub-disabled": {
            kind: "cliproxy",
            url: "https://disabled.example.test",
            managementKey: "",
            enabled: false,
          },
        },
      },
    } as unknown as ServerConfig;

    const sanitized = withoutEnvironmentThemes(cached);
    expect(sanitized.environmentThemes).toBeUndefined();
    expect(sanitized.hostPressure).toBeUndefined();
    expect(sanitized.usageLimitSources).toEqual([enabledSource]);
    expect(sanitized.usageLimitSources?.[0]?.checkedAt).toBe("2026-10-25T00:00:00.000Z");

    const noneEnabled = withoutEnvironmentThemes({
      ...cached,
      usageLimitSources: [disabledSource, removedSource],
    });
    expect(Object.hasOwn(noneEnabled, "usageLimitSources")).toBe(false);
    expect(filterEnabledUsageLimitSources(sanitized)).toBe(sanitized.usageLimitSources);
  });

  it("applies usageLimitsUpdated deltas in place while preserving unchanged references", () => {
    const models = [{ slug: "gpt-5", name: "GPT-5", isCustom: false, capabilities: null }];
    const codex = {
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-10-25T00:00:00.000Z",
      models,
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: "2026-10-25T00:00:00.000Z",
        windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 10 }],
      },
    } as unknown as ServerConfig["providers"][number];
    const hubAccountModels = ["gpt-5"];
    const initial = Option.some({
      config: {
        providers: [codex],
        usageLimitSources: [
          {
            ...source(20),
            accounts: [
              {
                ...source(20).accounts[0]!,
                models: hubAccountModels,
              },
            ],
          },
        ],
        settings: DEFAULT_SERVER_SETTINGS,
      } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "live" as const,
    });

    const updated = applyServerConfigProjection(initial, {
      version: 1,
      type: "usageLimitsUpdated",
      payload: {
        providers: [
          {
            instanceId: codex.instanceId,
            checkedAt: "2026-10-25T00:05:00.000Z",
            usageLimits: {
              checkedAt: "2026-10-25T00:05:00.000Z",
              windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 42 }],
            },
          },
        ],
        usageLimitSources: [
          {
            id: "hub" as NonNullable<ServerConfig["usageLimitSources"]>[number]["id"],
            kind: "cliproxy",
            label: "Hub",
            checkedAt: "2026-10-25T00:05:00.000Z",
            accounts: [
              {
                id: "acc-1",
                driver: "codex" as ServerConfig["providers"][number]["driver"],
                usageLimits: {
                  checkedAt: "2026-10-25T00:05:00.000Z",
                  windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 55 }],
                },
              },
            ],
          },
        ],
      },
    });
    const nextConfig = Option.getOrThrow(updated).config;
    expect(nextConfig.providers[0]?.usageLimits?.windows[0]?.usedPercent).toBe(42);
    expect(nextConfig.providers[0]?.models).toBe(models);
    expect(
      nextConfig.usageLimitSources?.[0]?.accounts[0]?.usageLimits.windows[0]?.usedPercent,
    ).toBe(55);
    expect(nextConfig.usageLimitSources?.[0]?.accounts[0]?.models).toBe(hubAccountModels);
  });
});
