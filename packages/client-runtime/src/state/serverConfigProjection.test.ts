import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  compactProviderModelCapabilities,
  diffServerSettingsWire,
  encodeSparseServerSettings,
  type ServerConfig,
  type ServerConfigStreamEvent,
  CALM_HOST_PRESSURE,
} from "@t3tools/contracts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingsConfig,
} from "@t3tools/shared/keybindings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { applyServerConfigProjection, reuseUnchanged } from "./serverConfigProjection.ts";

const encodeSettings = Schema.encodeSync(ServerSettings);
const decodeSettings = Schema.decodeSync(ServerSettings);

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
  });
});

describe("applyServerConfigProjection settingsUpdated", () => {
  it("keeps unchanged settings sections when one field changes", () => {
    const settings = {
      favorites: [{ provider: "claude", model: "opus" }],
      providerInstances: {
        claude: { driver: "claudeAgent", config: { launchArgs: "" } },
        codex: { driver: "codex" },
      },
    };
    const current = Option.some({
      config: { settings } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "live" as const,
    });
    const next = applyServerConfigProjection(current, {
      type: "settingsUpdated",
      payload: {
        settings: {
          favorites: [{ provider: "claude", model: "opus" }],
          providerInstances: {
            claude: { driver: "claudeAgent", config: { launchArgs: "--verbose" } },
            codex: { driver: "codex" },
          },
        },
      },
    } as unknown as ServerConfigStreamEvent);
    const nextSettings = Option.getOrThrow(next).config.settings as unknown as typeof settings;
    expect(nextSettings.favorites).toBe(settings.favorites);
    expect(nextSettings.providerInstances.codex).toBe(settings.providerInstances.codex);
    expect(nextSettings.providerInstances.claude.config.launchArgs).toBe("--verbose");
  });

  it("keeps the settings object when an update repeats the current settings", () => {
    const wire = encodeSettings(DEFAULT_SERVER_SETTINGS);
    const decode = () => decodeSettings(structuredClone(wire));
    const settings = decode();
    const current = Option.some({
      config: { settings } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "live" as const,
    });
    const next = applyServerConfigProjection(current, {
      type: "settingsUpdated",
      payload: { settings: decode() },
    } as ServerConfigStreamEvent);
    expect(Option.getOrThrow(next).config).toBe(Option.getOrThrow(current).config);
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

describe("applyServerConfigProjection hostPressureUpdated", () => {
  it("keeps pressure across a reconnect snapshot from a server that sends it, and drops it once pressure ends", () => {
    const pressure = (level: "none" | "severe") =>
      ({
        type: "hostPressureUpdated",
        version: 1,
        payload: { ...CALM_HOST_PRESSURE, memory: level },
      }) as ServerConfigStreamEvent;
    const snapshotFrom = (hostPressure: boolean) =>
      ({
        type: "snapshot",
        version: 1,
        config: { environment: { capabilities: { hostPressure } } },
      }) as ServerConfigStreamEvent;
    const snapshot = snapshotFrom(true);
    // Kept, not dropped: a session that drops it cannot replay the calm to a client still holding severe.
    const fresh = applyServerConfigProjection(Option.none(), snapshot);
    expect(Option.getOrThrow(applyServerConfigProjection(fresh, pressure("none")))).toBe(
      Option.getOrThrow(fresh),
    );
    const severe = applyServerConfigProjection(
      applyServerConfigProjection(Option.none(), snapshot),
      pressure("severe"),
    );
    const reconnected = applyServerConfigProjection(severe, snapshot);
    expect(Option.getOrThrow(reconnected).config.hostPressure?.memory).toBe("severe");
    const olderServer = applyServerConfigProjection(severe, snapshotFrom(false));
    expect(Option.getOrThrow(olderServer).config.hostPressure).toBeUndefined();
    const ended = applyServerConfigProjection(reconnected, pressure("none"));
    expect(Option.getOrThrow(ended).config.hostPressure).toBeUndefined();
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
