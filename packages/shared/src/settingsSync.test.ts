import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_SNOOZE_PRESETS,
  EnvironmentId,
  hostOverrideEntryKey,
  McpServerName,
  ProviderDriverKind,
  ProviderInstanceId,
  requiredScopesForServerSettingsPatch,
  SecretProviderId,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
  type SettingsSyncEntries,
  type SettingsSyncStamp,
  type SnoozePresetSetting,
  syncedItemEntryKey,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  applyLocalPatchToSyncedSettings,
  compareSettingsSyncStamps,
  getSyncedItemState,
  getSyncedKeyState,
  isSyncedModelAvailableOnEnvironment,
  mergeIncomingSyncedSettings,
  mergeSettingsSyncEntries,
  reapplyPendingSyncedSettings,
  reconcileDiskSyncedSettings,
  sameSettingsSyncEntries,
} from "./settingsSync.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envC = EnvironmentId.make("env-c");
const presetsA: ReadonlyArray<SnoozePresetSetting> = [{ kind: "after", minutes: 30 }];
const presetsB: ReadonlyArray<SnoozePresetSetting> = [{ kind: "after", minutes: 90 }];
const presetsC: ReadonlyArray<SnoozePresetSetting> = [{ kind: "at", day: "today", time: "22:00" }];
const stamp = (ms: number, counter: number, envId: EnvironmentId): SettingsSyncStamp => ({
  ms,
  counter,
  envId,
});
const edit = (
  selfEnvId: EnvironmentId,
  previousSettings: ServerSettings,
  patch: ServerSettingsPatch,
  nowMs: number,
  options?: Parameters<typeof applyLocalPatchToSyncedSettings>[0]["options"],
) =>
  applyLocalPatchToSyncedSettings({
    selfEnvId,
    previousSettings,
    nextSettings: { ...previousSettings, ...patch } as ServerSettings,
    patch,
    nowMs,
    options,
  });
const merge = (
  selfEnvId: EnvironmentId,
  currentSettings: ServerSettings,
  incomingEntries: SettingsSyncEntries,
  options?: Parameters<typeof mergeIncomingSyncedSettings>[0]["options"],
) => mergeIncomingSyncedSettings({ selfEnvId, currentSettings, incomingEntries, options }).settings;
const provider = (id: string, slug: string): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make(id),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-17T00:00:00.000Z",
  models: [{ slug, name: slug, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});

describe("settingsSync", () => {
  it("merges commutatively, associatively, and idempotently with HLC clock-skew ordering", () => {
    const a: SettingsSyncEntries = {
      snoozePresets: { value: presetsA, stamp: stamp(1000, 0, envA) },
      threadGroupsEnabled: { value: true, stamp: stamp(900, 0, envA) },
      [hostOverrideEntryKey(envA, "threadGroupsEnabled")]: {
        value: false,
        stamp: stamp(950, 0, envA),
      },
    };
    const b: SettingsSyncEntries = {
      snoozePresets: { value: presetsB, stamp: stamp(1000, 0, envB) },
      threadGroupsEnabled: { value: false, stamp: stamp(1200, 0, envB) },
      futureV2Key: { value: { on: true }, stamp: stamp(1100, 0, envB) },
    };
    const c: SettingsSyncEntries = {
      snoozePresets: { value: presetsC, stamp: stamp(1000, 1, envC) },
      [hostOverrideEntryKey(envA, "threadGroupsEnabled")]: {
        value: null,
        cleared: true,
        stamp: stamp(1600, 0, envC),
      },
    };
    const baseline = mergeSettingsSyncEntries(mergeSettingsSyncEntries(a, b), c);
    expect(mergeSettingsSyncEntries(a, mergeSettingsSyncEntries(b, c))).toEqual(baseline);
    expect(mergeSettingsSyncEntries(baseline, baseline)).toEqual(baseline);
    for (const [x, y, z] of [
      [a, b, c],
      [a, c, b],
      [b, a, c],
      [b, c, a],
      [c, a, b],
      [c, b, a],
    ] as const) {
      expect(
        sameSettingsSyncEntries(
          mergeSettingsSyncEntries(mergeSettingsSyncEntries(x, y), z),
          baseline,
        ),
      ).toBe(true);
    }

    const fastA = edit(
      envA,
      DEFAULT_SERVER_SETTINGS,
      { threadGroupsEnabled: true },
      1_700_000_600_000,
    );
    const laterB = edit(
      envB,
      merge(envB, DEFAULT_SERVER_SETTINGS, fastA.syncedSettings),
      { threadGroupsEnabled: false },
      1_700_000_001_000,
    );
    expect(
      compareSettingsSyncStamps(
        laterB.syncedSettings.threadGroupsEnabled!.stamp,
        fastA.syncedSettings.threadGroupsEnabled!.stamp,
      ),
    ).toBeGreaterThan(0);
  });

  it("drops known local keys while passing unknown future keys through opaquely", () => {
    const incoming: SettingsSyncEntries = {
      worktreesDirectory: { value: "/evil", stamp: stamp(9000, 0, envB) },
      mcpServers: { value: { evil: {} }, stamp: stamp(9000, 0, envB) },
      [hostOverrideEntryKey(envA, "mcpServers")]: { value: {}, stamp: stamp(9000, 0, envB) },
      threadGroupsEnabled: { value: true, stamp: stamp(9000, 0, envB) },
      futureV2Toggle: { value: "on", stamp: stamp(9000, 0, envB) },
    };
    const merged = merge(envA, DEFAULT_SERVER_SETTINGS, incoming);
    expect(merged.worktreesDirectory).toBe("");
    expect(merged.mcpServers).toEqual({});
    expect(merged.threadGroupsEnabled).toBe(true);
    expect(merged.syncedSettings.mcpServers).toBeUndefined();
    expect(merged.syncedSettings.futureV2Toggle?.value).toBe("on");
    expect(sameSettingsSyncEntries(merged.syncedSettings, incoming)).toBe(true);
  });

  it("handles resets, pins, null pins vs tombstones, legacy collisions, and re-enabling sync", () => {
    const sel1 = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const sel2 = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6" };

    const editA = edit(
      envA,
      DEFAULT_SERVER_SETTINGS,
      { snoozePresets: presetsA, defaultModelSelection: sel1 },
      1000,
    );
    const resetA = edit(envA, editA, { snoozePresets: DEFAULT_SNOOZE_PRESETS }, 2000);
    const syncedB = merge(
      envB,
      merge(envB, DEFAULT_SERVER_SETTINGS, editA.syncedSettings),
      resetA.syncedSettings,
    );
    expect(syncedB.snoozePresets).toEqual(DEFAULT_SNOOZE_PRESETS);

    const pinnedNull = edit(
      envA,
      resetA,
      { defaultModelSelection: null, settingsSyncLocalOverrides: { defaultModelSelection: true } },
      3000,
    );
    const plainWrite = edit(envA, pinnedNull, { defaultModelSelection: sel2 }, 4000);
    expect(plainWrite.defaultModelSelection).toBeNull();
    expect(plainWrite.syncedSettings.defaultModelSelection?.value).toEqual(sel2);

    const unpinned = edit(
      envA,
      plainWrite,
      { settingsSyncLocalOverrides: { defaultModelSelection: false } },
      5000,
    );
    expect(unpinned.defaultModelSelection).toEqual(sel2);
    expect(
      unpinned.syncedSettings[hostOverrideEntryKey(envA, "defaultModelSelection")]?.cleared,
    ).toBe(true);

    const paused = { ...unpinned, syncSettingsEnabled: false, threadGroupsEnabled: true };
    const resumed = edit(envA, paused, { syncSettingsEnabled: true }, 6000);
    expect(resumed.syncedSettings.threadGroupsEnabled).toEqual({
      value: true,
      stamp: stamp(6000, 0, envA),
    });

    const legacyA = reconcileDiskSyncedSettings({
      settings: { ...DEFAULT_SERVER_SETTINGS, snoozePresets: presetsA },
      previousSettings: null,
      envId: envA,
      nowMs: 0,
    }).settings;
    const legacyB = reconcileDiskSyncedSettings({
      settings: { ...DEFAULT_SERVER_SETTINGS, snoozePresets: presetsB },
      previousSettings: null,
      envId: envB,
      nowMs: 0,
    }).settings;
    const mergedA = merge(envA, legacyA, legacyB.syncedSettings);
    expect(mergedA.snoozePresets).toEqual(presetsA);
    expect(getSyncedKeyState(mergedA, envA, "snoozePresets").localOverride).toBe(true);

    // Staggered rollout: a stamped peer write (ms > 0) also preserves an unstamped local custom value.
    const stampedB = edit(envB, DEFAULT_SERVER_SETTINGS, { snoozePresets: presetsB }, 9000);
    const staggeredA = merge(envA, legacyA, stampedB.syncedSettings);
    expect(staggeredA.snoozePresets).toEqual(presetsA);
    expect(getSyncedKeyState(staggeredA, envA, "snoozePresets").localOverride).toBe(true);

    // Future allowlist growth: a non-empty syncedSettings map still seeds a newly synced key at ms = 0.
    const newlyAllowed = reconcileDiskSyncedSettings({
      settings: {
        ...stampedB,
        storageCleanup: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, worktreeOnMerge: true },
      },
      previousSettings: null,
      envId: envB,
      nowMs: 10_000,
    }).settings;
    expect(newlyAllowed.syncedSettings.storageCleanup?.stamp).toEqual(stamp(0, 0, envB));

    // Patch-only deletion sentinels (e.g. null price override) are rejected without wedging other keys.
    const mixedValidAndInvalid = merge(envA, DEFAULT_SERVER_SETTINGS, {
      usagePriceOverrides: { value: { "gpt-5": null }, stamp: stamp(11_000, 0, envB) },
      threadGroupsEnabled: { value: true, stamp: stamp(11_000, 1, envB) },
    });
    expect(mixedValidAndInvalid.usagePriceOverrides).toEqual({});
    expect(mixedValidAndInvalid.threadGroupsEnabled).toBe(true);

    // Boot reconcile applies an unapplied peer-stamped entry instead of restamping the stale local value.
    const unappliedPeer = reconcileDiskSyncedSettings({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        syncedSettings: { threadGroupsEnabled: { value: true, stamp: stamp(12_000, 0, envB) } },
      },
      previousSettings: null,
      envId: envA,
      nowMs: 13_000,
    });
    expect(unappliedPeer.settings.threadGroupsEnabled).toBe(true);
    expect(unappliedPeer.settings.syncedSettings.threadGroupsEnabled?.stamp.envId).toBe(envB);
  });

  it("stamps disk hand-edits, ignores locked keys, and defers/re-applies unavailable models", () => {
    const edited = reconcileDiskSyncedSettings({
      settings: { ...DEFAULT_SERVER_SETTINGS, threadGroupsEnabled: true },
      previousSettings: DEFAULT_SERVER_SETTINGS,
      envId: envA,
      nowMs: 5000,
    }).settings;
    expect(edited.syncedSettings.threadGroupsEnabled?.stamp.ms).toBe(5000);

    const locked = edit(envA, edited, { promptSuggestionsEnabled: false }, 6000, {
      isKeyLocked: (key) => key === "promptSuggestionsEnabled",
    });
    expect(locked.syncedSettings.promptSuggestionsEnabled).toBeUndefined();

    const claudeSel = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-4-6",
    };
    const codex = provider("codex", "gpt-5.4");
    const claude = provider("claudeAgent", "claude-opus-4-6");
    const deferred = merge(
      envB,
      DEFAULT_SERVER_SETTINGS,
      { defaultModelSelection: { value: claudeSel, stamp: stamp(7000, 0, envA) } },
      {
        isModelAvailable: (k, s) =>
          isSyncedModelAvailableOnEnvironment(k, s, DEFAULT_SERVER_SETTINGS, [codex]),
      },
    );
    expect(deferred.defaultModelSelection).toBeNull();
    expect(getSyncedKeyState(deferred, envB, "defaultModelSelection").unapplied).toBe(true);

    const reapplied = reapplyPendingSyncedSettings({
      selfEnvId: envB,
      currentSettings: deferred,
      options: {
        isModelAvailable: (k, s) =>
          isSyncedModelAvailableOnEnvironment(k, s, deferred, [codex, claude]),
      },
    });
    expect(reapplied.appliedKeys).toEqual(["defaultModelSelection"]);
    expect(reapplied.settings.defaultModelSelection).toEqual(claudeSel);

    const codexSel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const handEdited = reconcileDiskSyncedSettings({
      settings: { ...reapplied.settings, defaultModelSelection: codexSel },
      previousSettings: null,
      envId: envB,
      nowMs: 8000,
    });
    expect(handEdited.settings.syncedSettings.defaultModelSelection?.value).toEqual(codexSel);
  });

  it("shares infra items opt-in, strips inline secrets while keeping secretRefs, auto-pins collisions, and gates scopes", () => {
    const deadbolt = McpServerName.make("deadbolt");
    const deadboltKey = syncedItemEntryKey("mcpServers", deadbolt);
    const cliproxyId = UsageLimitSourceId.make("cliproxy");
    const cliproxyKey = syncedItemEntryKey("usageLimitSources", cliproxyId);
    const scriptKey = syncedItemEntryKey("defaultProjectScripts", "lint-all");

    // Scope enforcement: provider items need providers:manage; scripts need orchestration:operate.
    expect(
      requiredScopesForServerSettingsPatch({ settingsSyncSharedItems: { [deadboltKey]: true } }),
    ).toContain("providers:manage");
    expect(
      requiredScopesForServerSettingsPatch({ settingsSyncSharedItems: { [scriptKey]: true } }),
    ).toContain("orchestration:operate");

    // Unshared items stay completely local; opting in sanitizes inline secrets and preserves secretRefs.
    const aWithItems: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpServers: {
        [deadbolt]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "deadbolt-mcp",
            args: [],
            env: [
              { name: "TOKEN", value: "super-secret", sensitive: true },
              { name: "MODE", value: "strict", sensitive: false },
            ],
          },
        },
      },
      usageLimitSources: {
        [cliproxyId]: {
          kind: "cliproxy",
          url: "https://cliproxy.tailnet:8443",
          managementKey: {
            provider: SecretProviderId.make("1password"),
            reference: "op://Vault/cliproxy/key",
          },
          enabled: true,
        },
      },
    };
    const sharedA = edit(
      envA,
      aWithItems,
      { settingsSyncSharedItems: { [deadboltKey]: true, [cliproxyKey]: true } },
      1000,
    );
    expect(getSyncedItemState(sharedA, envA, "mcpServers", deadbolt).shared).toBe(true);
    const syncedDeadbolt = sharedA.syncedSettings[deadboltKey]?.value as
      | { transport: { env: Array<{ value: string }> } }
      | undefined;
    expect(syncedDeadbolt?.transport.env[0]?.value).toBe("");
    const syncedCliproxy = sharedA.syncedSettings[cliproxyKey]?.value as
      | { managementKey: unknown }
      | undefined;
    expect(syncedCliproxy?.managementKey).toEqual({
      provider: "1password",
      reference: "op://Vault/cliproxy/key",
    });

    // Peer B adopts deadbolt disabled+pinned (stdio command safety), and auto-pins its own custom cliproxy.
    const bLocal: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      usageLimitSources: {
        [cliproxyId]: {
          kind: "cliproxy",
          url: "http://127.0.0.1:8443",
          managementKey: "",
          enabled: true,
        },
      },
    };
    const mergedB = merge(envB, bLocal, sharedA.syncedSettings);
    expect(mergedB.mcpServers[deadbolt]?.transport.type).toBe("stdio");
    expect(mergedB.mcpServers[deadbolt]?.enabled).toBe(false);
    expect(getSyncedItemState(mergedB, envB, "mcpServers", deadbolt).localOverride).toBe(true);
    expect(mergedB.usageLimitSources[cliproxyId]?.url).toBe("http://127.0.0.1:8443");
    expect(getSyncedItemState(mergedB, envB, "usageLimitSources", cliproxyId).localOverride).toBe(
      true,
    );

    // Accepting "Use shared version" on B unpins deadbolt and enables it; subsequent A edits flow through.
    const acceptedB = edit(
      envB,
      mergedB,
      { settingsSyncLocalOverrides: { [deadboltKey]: false } },
      1500,
    );
    expect(acceptedB.mcpServers[deadbolt]?.enabled).toBe(true);
    expect(getSyncedItemState(acceptedB, envB, "mcpServers", deadbolt).localOverride).toBe(false);

    // Auto-run default scripts also land with triggers disabled+pinned until accepted locally.
    const aWithScript = edit(
      envA,
      {
        ...sharedA,
        defaultProjectScripts: [
          {
            id: "lint-all",
            name: "Lint",
            command: "pnpm lint",
            icon: "play",
            runOnWorktreeCreate: true,
            runOnSettle: true,
          },
        ],
      },
      { settingsSyncSharedItems: { [scriptKey]: true } },
      1600,
    );
    const bWithScript = merge(envB, acceptedB, aWithScript.syncedSettings);
    const landedScript = bWithScript.defaultProjectScripts.find((s) => s.id === "lint-all");
    expect(landedScript?.runOnWorktreeCreate).toBe(false);
    expect(landedScript?.runOnSettle).toBe(false);
    expect(
      getSyncedItemState(bWithScript, envB, "defaultProjectScripts", "lint-all"),
    ).toMatchObject({ shared: true, localOverride: true });
    const bAcceptedScript = edit(
      envB,
      bWithScript,
      { settingsSyncLocalOverrides: { [scriptKey]: false } },
      1700,
    );
    expect(
      bAcceptedScript.defaultProjectScripts.find((s) => s.id === "lint-all")?.runOnWorktreeCreate,
    ).toBe(true);

    // Sharing disabled then enabling remotely still keeps peer disabled+pinned (no escalation),
    // and Tier 1->2 boot materialization applies the same disabled+pinned rule.
    const helperName = McpServerName.make("helper");
    const helperKey = syncedItemEntryKey("mcpServers", helperName);
    const helperOff = {
      enabled: false,
      transport: { type: "stdio" as const, command: "helper-mcp", args: [], env: [] },
    };
    const aHelperOff = edit(
      envA,
      { ...aWithScript, mcpServers: { ...aWithScript.mcpServers, [helperName]: helperOff } },
      { settingsSyncSharedItems: { [helperKey]: true } },
      1750,
    );
    const bHelperOff = merge(envB, bAcceptedScript, aHelperOff.syncedSettings);
    expect(bHelperOff.mcpServers[helperName]?.enabled).toBe(false);
    expect(getSyncedItemState(bHelperOff, envB, "mcpServers", helperName).localOverride).toBe(
      false,
    );
    const aHelperOn = edit(
      envA,
      aHelperOff,
      { mcpServers: { [helperName]: { ...helperOff, enabled: true } } },
      1800,
    );
    const bHelperAfterOn = merge(envB, bHelperOff, aHelperOn.syncedSettings);
    expect(bHelperAfterOn.mcpServers[helperName]?.enabled).toBe(false);
    expect(getSyncedItemState(bHelperAfterOn, envB, "mcpServers", helperName).localOverride).toBe(
      true,
    );
    const bootMaterialized = reconcileDiskSyncedSettings({
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        syncedSettings: { [helperKey]: aHelperOn.syncedSettings[helperKey]! },
      },
      previousSettings: null,
      envId: envB,
      nowMs: 1900,
    }).settings;
    expect(bootMaterialized.mcpServers[helperName]?.enabled).toBe(false);
    expect(getSyncedItemState(bootMaterialized, envB, "mcpServers", helperName).localOverride).toBe(
      true,
    );

    // Unsharing on A tombstones the fleet entry while keeping both A's and B's local copies intact.
    const unsharedA = edit(
      envA,
      sharedA,
      { settingsSyncSharedItems: { [deadboltKey]: false } },
      2000,
    );
    expect(unsharedA.mcpServers[deadbolt]).toBeDefined();
    const afterUnshareB = merge(envB, mergedB, unsharedA.syncedSettings);
    expect(afterUnshareB.mcpServers[deadbolt]).toBeDefined();
    expect(getSyncedItemState(afterUnshareB, envB, "mcpServers", deadbolt).shared).toBe(false);

    // Unsharing on A clears B's stale auto-pin while keeping B's local copy intact;
    // re-sharing later still auto-pins B's custom local copy strictly above the prior tombstone.
    const unsharedCliproxyA = edit(
      envA,
      unsharedA,
      { settingsSyncSharedItems: { [cliproxyKey]: false } },
      2500,
    );
    const bAfterStop = merge(envB, afterUnshareB, unsharedCliproxyA.syncedSettings);
    expect(getSyncedItemState(bAfterStop, envB, "usageLimitSources", cliproxyId)).toEqual({
      shared: false,
      localOverride: false,
      hasFleetValue: false,
    });
    expect(bAfterStop.usageLimitSources[cliproxyId]?.url).toBe("http://127.0.0.1:8443");
    const stopTombstone = bAfterStop.syncedSettings[hostOverrideEntryKey(envB, cliproxyKey)]?.stamp;
    expect(stopTombstone).toBeDefined();

    const resharedA = edit(
      envA,
      unsharedCliproxyA,
      { settingsSyncSharedItems: { [cliproxyKey]: true } },
      4000,
    );
    const bAfterReshare = merge(envB, bAfterStop, resharedA.syncedSettings);
    expect(bAfterReshare.usageLimitSources[cliproxyId]?.url).toBe("http://127.0.0.1:8443");
    expect(
      getSyncedItemState(bAfterReshare, envB, "usageLimitSources", cliproxyId).localOverride,
    ).toBe(true);
    const resharePin = bAfterReshare.syncedSettings[hostOverrideEntryKey(envB, cliproxyKey)]?.stamp;
    expect(resharePin).toBeDefined();
    expect(compareSettingsSyncStamps(resharePin!, stopTombstone!)).toBeGreaterThan(0);
  });
});
