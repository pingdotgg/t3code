import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_SNOOZE_PRESETS,
  EnvironmentId,
  hostOverrideEntryKey,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
  type SettingsSyncEntries,
  type SettingsSyncStamp,
  type SnoozePresetSetting,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  applyLocalPatchToSyncedSettings,
  compareSettingsSyncStamps,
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
});
