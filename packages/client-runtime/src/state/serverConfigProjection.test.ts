import {
  DEFAULT_SERVER_SETTINGS,
  compactProviderModelCapabilities,
  diffServerSettingsWire,
  encodeSparseServerSettings,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@t3tools/contracts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingsConfig,
} from "@t3tools/shared/keybindings";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import {
  applyServerConfigProjection,
  expandServerConfigStreamEvent,
  reuseUnchanged,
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
