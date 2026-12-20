import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_SNOOZE_PRESETS,
  EnvironmentId,
  hostOverrideEntryKey,
  McpServerName,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  requiredScopesForServerSettingsPatch,
  resolveProjectProviderInstanceEnabled,
  SecretProviderId,
  type ServerProvider,
  ServerSettings,
  type ServerSettingsPatch,
  type SettingsSyncEntries,
  type SettingsSyncStamp,
  type SnoozePresetSetting,
  syncedItemEntryKey,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "./serverSettings.ts";
import * as Schema from "effect/Schema";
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
    nextSettings: applyServerSettingsPatch(previousSettings, patch),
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

const enabled = { ...DEFAULT_SERVER_SETTINGS, syncSettingsEnabled: true };

describe("settingsSync", () => {
  it("requires opt-in and keeps provider instance preferences on their own machine", () => {
    expect(DEFAULT_SERVER_SETTINGS.syncSettingsEnabled).toBe(false);
    const local = edit(envA, enabled, { providerModelPreferences: {} }, 100);
    expect(local.syncedSettings).toEqual({});
  });

  it("keeps an original customization through equal legacy values, restart and a later conflict", () => {
    const seed = (envId: EnvironmentId, snoozePresets: typeof presetsA) =>
      reconcileDiskSyncedSettings({
        settings: { ...enabled, snoozePresets },
        previousSettings: null,
        envId,
        nowMs: 1,
      }).settings;
    const first = seed(envA, presetsA);
    const same = merge(envA, first, seed(envB, presetsA).syncedSettings);
    expect(getSyncedKeyState(same, envA, "snoozePresets").localOverride).toBe(false);
    const restart = reconcileDiskSyncedSettings({
      settings: same,
      previousSettings: null,
      envId: envA,
      nowMs: 2,
    }).settings;
    const third = seed(envC, presetsB);
    const final = merge(envA, restart, third.syncedSettings);
    expect(final.snoozePresets).toEqual(presetsA);
    expect(final.syncedSettings.snoozePresets).toEqual(third.syncedSettings.snoozePresets);
    expect(getSyncedKeyState(final, envA, "snoozePresets").localOverride).toBe(true);
    const fresh = merge(envA, enabled, seed(envB, presetsA).syncedSettings);
    expect(merge(envA, fresh, third.syncedSettings).snoozePresets).toEqual(presetsB);
  });

  it("converges when a restored host reuses its legacy stamp with a different value", () => {
    const a = { snoozePresets: { value: presetsA, stamp: stamp(0, 0, envA) } };
    const b = { snoozePresets: { value: presetsB, stamp: stamp(0, 0, envA) } };
    const winner = mergeSettingsSyncEntries(a, b);
    expect(sameSettingsSyncEntries(a, b)).toBe(false);
    expect(mergeSettingsSyncEntries(b, a)).toEqual(winner);
    for (const current of [a, b]) {
      const host = merge(envC, enabled, current);
      expect(merge(envC, host, winner).syncedSettings).toEqual(winner);
    }
  });

  it("distinguishes an offline model edit from a still-deferred fallback", () => {
    const wanted = { instanceId: ProviderInstanceId.make("codex"), model: "remote" };
    const pending = merge(
      envA,
      enabled,
      { defaultModelSelection: { value: wanted, stamp: stamp(9, 0, envB) } },
      { isModelAvailable: () => false },
    );
    const chosen = { ...wanted, model: "local" };
    const restart = (settings: ServerSettings) =>
      reconcileDiskSyncedSettings({ settings, previousSettings: null, envId: envA, nowMs: 12 })
        .settings;
    expect(restart(pending).deferredSyncedKeys).toEqual(["defaultModelSelection"]);
    const changed = restart({ ...pending, defaultModelSelection: chosen });
    expect(changed.deferredSyncedKeys).toEqual([]);
    expect(changed.syncedSettings.defaultModelSelection?.value).toEqual(chosen);

    const pinned = edit(
      envA,
      enabled,
      {
        textGenerationModelSelection: chosen,
        settingsSyncLocalOverrides: { textGenerationModelSelection: true },
      },
      10,
    );
    const cleared = edit(
      envA,
      pinned,
      {
        settingsSyncLocalOverrides: { textGenerationModelSelection: false },
      },
      11,
      { isModelAvailable: () => false },
    );
    const waiting = restart(cleared);
    expect(waiting.deferredSyncedKeys).toEqual(["textGenerationModelSelection"]);
    expect(waiting.syncedSettings.textGenerationModelSelection).toBeUndefined();
    const ready = reapplyPendingSyncedSettings({
      selfEnvId: envA,
      currentSettings: waiting,
      options: { isModelAvailable: () => true },
    });
    expect(ready.settings.textGenerationModelSelection).toEqual(
      enabled.textGenerationModelSelection,
    );
    expect(ready.settings.deferredSyncedKeys).toEqual([]);
  });

  it("distinguishes first opt-in from resuming an empty map after restart", () => {
    const first = edit(
      envA,
      { ...DEFAULT_SERVER_SETTINGS, threadGroupsEnabled: true },
      { syncSettingsEnabled: true },
      1,
    );
    expect(first.syncedSettings.threadGroupsEnabled?.stamp).toEqual(stamp(0, 0, envA));
    const enrolled = edit(envA, DEFAULT_SERVER_SETTINGS, { syncSettingsEnabled: true }, 1);
    expect(enrolled.syncedSettings).toEqual({});
    const paused = edit(envA, enrolled, { syncSettingsEnabled: false }, 2);
    const local = edit(envA, paused, { threadGroupsEnabled: true }, 3);
    const json = Schema.fromJsonString(ServerSettings);
    const restored = Schema.decodeSync(json)(Schema.encodeSync(json)(local));
    const resumed = edit(envA, restored, { syncSettingsEnabled: true }, 4);
    expect(resumed.syncedSettings.threadGroupsEnabled).toBeUndefined();
    expect(getSyncedKeyState(resumed, envA, "threadGroupsEnabled").localOverride).toBe(true);
    expect(merge(envB, enabled, resumed.syncedSettings).threadGroupsEnabled).toBe(false);
  });

  it("does not publish a paused local edit over a shared preference on rejoin", () => {
    const synced = edit(envA, enabled, { snoozePresets: presetsA }, 1);
    const off = edit(envA, synced, { syncSettingsEnabled: false }, 2);
    const local = edit(envA, off, { snoozePresets: presetsB }, 3);
    const back = edit(envA, local, { syncSettingsEnabled: true }, 4);
    expect(back.syncedSettings.snoozePresets).toEqual(synced.syncedSettings.snoozePresets);
    expect(back.snoozePresets).toEqual(presetsB);
    expect(getSyncedKeyState(back, envA, "snoozePresets").localOverride).toBe(true);
  });

  it("keeps a cleared legacy pin cleared when another machine joins", () => {
    const seeded = reconcileDiskSyncedSettings({
      settings: { ...enabled, snoozePresets: presetsA },
      previousSettings: null,
      envId: envA,
      nowMs: 1,
    }).settings;
    const pin = edit(
      envA,
      seeded,
      {
        snoozePresets: DEFAULT_SNOOZE_PRESETS,
        settingsSyncLocalOverrides: { snoozePresets: true },
      },
      2,
    );
    const clear = edit(envA, pin, { settingsSyncLocalOverrides: { snoozePresets: false } }, 3);
    const joined = merge(envA, clear, {
      snoozePresets: { value: presetsB, stamp: stamp(4, 0, envB) },
    });
    expect(joined.snoozePresets).toEqual(presetsB);
    expect(getSyncedKeyState(joined, envA, "snoozePresets").localOverride).toBe(false);
  });

  it("does not copy a pinned sibling field into a partial fleet edit", () => {
    const pin = edit(
      envA,
      enabled,
      {
        sourceControlWritingStyle: { customInstructions: "Local" },
        settingsSyncLocalOverrides: { sourceControlWritingStyle: true },
      },
      1,
    );
    const edited = edit(
      envA,
      pin,
      { sourceControlWritingStyle: { followChangeRequestTemplates: false } },
      2,
    );
    expect(edited.sourceControlWritingStyle.customInstructions).toBe("Local");
    expect(merge(envB, enabled, edited.syncedSettings).sourceControlWritingStyle).toEqual({
      ...enabled.sourceControlWritingStyle,
      followChangeRequestTemplates: false,
    });
  });

  it("keeps a replacement chosen while sync is off when a deferred model returns", () => {
    const model = { instanceId: ProviderInstanceId.make("codex"), model: "remote" };
    const received = merge(
      envA,
      enabled,
      { defaultModelSelection: { value: model, stamp: stamp(1, 0, envB) } },
      { isModelAvailable: () => false },
    );
    const off = edit(envA, received, { syncSettingsEnabled: false }, 2);
    const chosen = { ...model, model: "local" };
    const local = edit(envA, off, { defaultModelSelection: chosen }, 3);
    const resumed = edit(envA, local, { syncSettingsEnabled: true }, 4);
    expect(resumed.deferredSyncedKeys).toEqual([]);
    expect(resumed.defaultModelSelection).toEqual(chosen);
    expect(resumed.syncedSettings.defaultModelSelection?.value).toEqual(model);
    expect(getSyncedKeyState(resumed, envA, "defaultModelSelection").localOverride).toBe(true);
  });

  it("keeps the winning remote stamp when policy stops locking a custom local value", () => {
    const setting = { value: presetsB, stamp: stamp(10, 0, envB) };
    const locked = merge(
      envA,
      { ...enabled, snoozePresets: presetsA },
      { snoozePresets: setting },
      { isKeyLocked: (key) => key === "snoozePresets" },
    );
    expect(locked.snoozePresets).toEqual(presetsA);
    const unlocked = reconcileDiskSyncedSettings({
      settings: locked,
      previousSettings: null,
      envId: envA,
      nowMs: 20,
    }).settings;
    expect(unlocked.syncedSettings.snoozePresets).toEqual(setting);
    expect(unlocked.snoozePresets).toEqual(presetsB);
  });

  it("does not overwrite an explicit offline reset to the built-in default", () => {
    const settings = merge(envA, enabled, {
      threadGroupsEnabled: { value: true, stamp: stamp(10, 0, envB) },
    });
    const reset = reconcileDiskSyncedSettings({
      settings: { ...settings, threadGroupsEnabled: false },
      previousSettings: null,
      envId: envA,
      nowMs: 20,
    }).settings;
    expect(reset.threadGroupsEnabled).toBe(false);
    expect(reset.syncedSettings.threadGroupsEnabled?.value).toBe(false);
  });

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

    const fastA = edit(envA, enabled, { threadGroupsEnabled: true }, 1_700_000_600_000);
    const laterB = edit(
      envB,
      merge(envB, enabled, fastA.syncedSettings),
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
    const merged = merge(envA, enabled, incoming);
    expect(merged.worktreesDirectory).toBe("");
    expect(merged.mcpServers).toEqual({});
    expect(merged.threadGroupsEnabled).toBe(true);
    expect(merged.syncedSettings.mcpServers).toBeUndefined();
    expect(merged.syncedSettings.futureV2Toggle?.value).toBe("on");
    expect(sameSettingsSyncEntries(merged.syncedSettings, incoming)).toBe(true);
  });

  it("ignores old cleanup entries on disk, on merge and after rejoining sync", () => {
    const cleanup = { ...enabled.storageCleanup, logsAfterDays: 30 };
    const entry = {
      value: { ...cleanup, logsAfterDays: 1, worktreeOnMerge: true },
      stamp: stamp(500, 0, envB),
    };
    const stale = {
      storageCleanup: entry,
      [hostOverrideEntryKey(envA, "storageCleanup")]: entry,
      [hostOverrideEntryKey(envB, "storageCleanup")]: {
        value: null,
        cleared: true,
        stamp: stamp(501, 0, envB),
      },
    };
    const boot = reconcileDiskSyncedSettings({
      settings: {
        ...enabled,
        storageCleanup: cleanup,
        syncedSettings: stale,
        settingsSyncLocal: { legacyKeys: ["storageCleanup"], deferredModels: {} },
        deferredSyncedKeys: ["storageCleanup"],
      },
      previousSettings: null,
      envId: envA,
      nowMs: 600,
    }).settings;
    expect(boot.storageCleanup).toEqual(cleanup);
    expect(boot.syncedSettings).toEqual({});
    expect(boot.settingsSyncLocal.legacyKeys).toEqual([]);
    expect(boot.deferredSyncedKeys).toEqual([]);
    const incoming = merge(envA, boot, {
      ...stale,
      threadGroupsEnabled: { value: true, stamp: stamp(700, 0, envB) },
    });
    expect(incoming.storageCleanup).toEqual(cleanup);
    expect(incoming.threadGroupsEnabled).toBe(true);
    const local = edit(envA, incoming, { storageCleanup: { logsAfterDays: 60 } }, 800);
    const paused = edit(envA, local, { syncSettingsEnabled: false }, 900);
    const resumed = edit(envA, paused, { syncSettingsEnabled: true }, 1000);
    expect(resumed.storageCleanup.logsAfterDays).toBe(60);
    expect(Object.keys(resumed.syncedSettings)).toEqual(["threadGroupsEnabled"]);
  });

  it("handles resets, pins, null pins vs tombstones, legacy collisions, and re-enabling sync", () => {
    const sel1 = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const sel2 = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6" };

    const editA = edit(
      envA,
      enabled,
      { snoozePresets: presetsA, defaultModelSelection: sel1 },
      1000,
    );
    const resetA = edit(envA, editA, { snoozePresets: DEFAULT_SNOOZE_PRESETS }, 2000);
    const syncedB = merge(envB, merge(envB, enabled, editA.syncedSettings), resetA.syncedSettings);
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
    expect(resumed.syncedSettings[hostOverrideEntryKey(envA, "threadGroupsEnabled")]).toEqual({
      value: true,
      stamp: stamp(6000, 0, envA),
    });

    const legacyA = reconcileDiskSyncedSettings({
      settings: { ...enabled, snoozePresets: presetsA },
      previousSettings: null,
      envId: envA,
      nowMs: 0,
    }).settings;
    const legacyB = reconcileDiskSyncedSettings({
      settings: { ...enabled, snoozePresets: presetsB },
      previousSettings: null,
      envId: envB,
      nowMs: 0,
    }).settings;
    const mergedA = merge(envA, legacyA, legacyB.syncedSettings);
    expect(mergedA.snoozePresets).toEqual(presetsA);
    expect(getSyncedKeyState(mergedA, envA, "snoozePresets").localOverride).toBe(true);

    // Staggered rollout: a stamped peer write (ms > 0) also preserves an unstamped local custom value.
    const stampedB = edit(envB, enabled, { snoozePresets: presetsB }, 9000);
    const staggeredA = merge(envA, legacyA, stampedB.syncedSettings);
    expect(staggeredA.snoozePresets).toEqual(presetsA);
    expect(getSyncedKeyState(staggeredA, envA, "snoozePresets").localOverride).toBe(true);

    // Future allowlist growth: a non-empty syncedSettings map still seeds a newly synced key at ms = 0.
    const newlyAllowed = reconcileDiskSyncedSettings({
      settings: {
        ...stampedB,
        threadGroupsEnabled: true,
      },
      previousSettings: null,
      envId: envB,
      nowMs: 10_000,
    }).settings;
    expect(newlyAllowed.syncedSettings.threadGroupsEnabled?.stamp).toEqual(stamp(0, 0, envB));

    // Patch-only deletion sentinels (e.g. null price override) are rejected without wedging other keys.
    const mixedValidAndInvalid = merge(envA, enabled, {
      usagePriceOverrides: { value: { "gpt-5": null }, stamp: stamp(11_000, 0, envB) },
      threadGroupsEnabled: { value: true, stamp: stamp(11_000, 1, envB) },
    });
    expect(mixedValidAndInvalid.usagePriceOverrides).toEqual({});
    expect(mixedValidAndInvalid.threadGroupsEnabled).toBe(true);

    // Boot reconcile applies an unapplied peer-stamped entry instead of restamping the stale local value.
    const unappliedPeer = reconcileDiskSyncedSettings({
      settings: {
        ...enabled,
        deferredSyncedKeys: ["threadGroupsEnabled"],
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
      settings: { ...enabled, threadGroupsEnabled: true },
      previousSettings: enabled,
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
      enabled,
      { defaultModelSelection: { value: claudeSel, stamp: stamp(7000, 0, envA) } },
      {
        isModelAvailable: (k, s) => isSyncedModelAvailableOnEnvironment(k, s, enabled, [codex]),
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

  it("keeps an implicit provider enabled across receipt and rejoin in either merge order", () => {
    const id = ProviderInstanceId.make("codex");
    const key = syncedItemEntryKey("providerInstances", id);
    const selection = { instanceId: id, model: "example" };
    const model = { defaultModelSelection: { value: selection, stamp: stamp(1, 0, envA) } };
    const entry = {
      [key]: {
        value: { driver: "codex", displayName: "Shared name", enabled: false },
        stamp: stamp(2, 0, envA),
      },
    };
    const catalog = [provider("codex", "example")];
    for (const entries of [
      { ...model, ...entry },
      { ...entry, ...model },
    ]) {
      const received = merge(envB, enabled, entries, {
        isModelAvailable: (k, s, settings) =>
          isSyncedModelAvailableOnEnvironment(k, s, settings, catalog),
      });
      expect(received.providerInstances[id]).toBeUndefined();
      expect(resolveProjectProviderInstanceEnabled(received, null, id)).toBe(true);
      expect(received.defaultModelSelection).toEqual(selection);
      expect(received.deferredSyncedKeys).toEqual([]);
      expect(getSyncedItemState(received, envB, "providerInstances", id).localOverride).toBe(true);
      const accept = { settingsSyncLocalOverrides: { [key]: false } };
      const joined = edit(envB, received, accept, 3);
      expect(joined.providerInstances[id]).toMatchObject({
        driver: "codex",
        displayName: "Shared name",
      });
      expect(resolveProjectProviderInstanceEnabled(joined, null, id)).toBe(true);
      expect(getSyncedItemState(joined, envB, "providerInstances", id).localOverride).toBe(false);
    }
    const different = merge(envB, enabled, {
      [key]: { value: { driver: "opencode", enabled: true }, stamp: stamp(4, 0, envA) },
    });
    const refused = edit(envB, different, { settingsSyncLocalOverrides: { [key]: false } }, 5);
    expect(refused.providerInstances[id]).toBeUndefined();
    expect(getSyncedItemState(refused, envB, "providerInstances", id).localOverride).toBe(true);
    const staleCatalog = [{ ...catalog[0]!, driver: ProviderDriverKind.make("opencode") }];
    const configured = {
      ...enabled,
      providerInstances: { [id]: { driver: ProviderDriverKind.make("codex"), enabled: true } },
    };
    const waiting = merge(envB, configured, model, {
      isModelAvailable: (k, s, settings) =>
        isSyncedModelAvailableOnEnvironment(k, s, settings, staleCatalog),
    });
    expect(waiting.defaultModelSelection).toBeNull();
    expect(waiting.deferredSyncedKeys).toEqual(["defaultModelSelection"]);
  });

  it("shares only opted-in templates and keeps activation and private fields on each host", () => {
    const name = McpServerName.make("helper");
    const mcp = syncedItemEntryKey("mcpServers", name);
    const script = syncedItemEntryKey("defaultProjectScripts", "lint");
    const providerId = ProviderInstanceId.make("work");
    const providerKey = syncedItemEntryKey("providerInstances", providerId);
    const sourceId = UsageLimitSourceId.make("quota");
    const sourceKey = syncedItemEntryKey("usageLimitSources", sourceId);
    const reference = { provider: SecretProviderId.make("example"), reference: "local-only" };
    const local: ServerSettings = {
      ...enabled,
      mcpServers: {
        [name]: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "helper",
            args: [],
            env: [{ name: "TOKEN", value: "local-only", sensitive: true }],
          },
        },
      },
      providerInstances: {
        [providerId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          usageAccess: "allowed",
          config: { binaryPath: "/local-only", launchArgs: ["local-only"] },
          environment: [{ name: "TOKEN", value: reference, sensitive: true }],
        },
      },
      usageLimitSources: {
        [sourceId]: {
          kind: "http",
          url: "https://example.invalid",
          managementKey: reference,
          enabled: true,
        },
      },
      defaultProjectScripts: [
        {
          id: "lint",
          name: "Lint",
          command: "pnpm lint",
          icon: "play",
          runOnWorktreeCreate: true,
          runOnSettle: true,
          previewUrl: "https://local-only.invalid",
          autoOpenPreview: true,
        },
      ],
    };
    const patch = {
      settingsSyncSharedItems: {
        [mcp]: true,
        [script]: true,
        [providerKey]: true,
        [sourceKey]: true,
      },
    };
    expect(requiredScopesForServerSettingsPatch(patch)).toEqual(
      expect.arrayContaining(["providers:manage", "orchestration:operate"]),
    );
    expect(
      reconcileDiskSyncedSettings({
        settings: local,
        previousSettings: null,
        envId: envA,
        nowMs: 1,
      }).settings.syncedSettings,
    ).toEqual({});
    const shared = edit(envA, local, patch, 100);
    expect(shared.providerInstances).toEqual(local.providerInstances);
    expect(JSON.stringify(shared.syncedSettings)).not.toContain("local-only");
    expect(shared.syncedSettings[providerKey]?.value).toEqual({ driver: "codex", enabled: false });
    const landed = merge(envB, enabled, shared.syncedSettings);
    expect(landed.usageLimitSources[sourceId]).toMatchObject({ managementKey: "", enabled: false });
    expect(landed.providerInstances[providerId]?.enabled).toBe(false);
    expect(landed.mcpServers[name]?.enabled).toBe(false);
    expect(landed.defaultProjectScripts[0]).toMatchObject({
      runOnWorktreeCreate: false,
      runOnSettle: false,
    });
    expect(getSyncedItemState(landed, envB, "mcpServers", name).localOverride).toBe(true);
    const project = ProjectId.make("project");
    const withOverrides = merge(
      envB,
      {
        ...enabled,
        projectSettingsOverrides: {
          [project]: {
            providerInstances: { [providerId]: { enabled: true } },
            mcpServers: { [name]: { enabled: true } },
          },
        },
      },
      shared.syncedSettings,
    );
    expect(withOverrides.mcpServers[name]).toBeUndefined();
    expect(withOverrides.providerInstances[providerId]).toBeUndefined();
    const accepted = edit(
      envB,
      landed,
      { settingsSyncLocalOverrides: { [mcp]: false, [script]: false, [providerKey]: false } },
      200,
    );
    expect(accepted.mcpServers[name]?.enabled).toBe(false);
    expect(accepted.providerInstances[providerId]?.enabled).toBe(false);
    expect(accepted.defaultProjectScripts[0]?.runOnSettle).toBe(false);
    expect(getSyncedItemState(accepted, envB, "mcpServers", name).localOverride).toBe(false);
    const activated = edit(envB, accepted, { mcpServers: local.mcpServers }, 300);
    expect(activated.syncedSettings[mcp]).toEqual(shared.syncedSettings[mcp]);
    const changed = merge(envB, activated, {
      [mcp]: {
        value: {
          enabled: true,
          transport: { type: "stdio", command: "helper", args: ["--other"], env: [] },
        },
        stamp: stamp(400, 0, envA),
      },
    });
    expect(changed.mcpServers).toEqual(local.mcpServers);
    expect(getSyncedItemState(changed, envB, "mcpServers", name).localOverride).toBe(true);
  });

  it("pins upgrade collisions and keeps deleted or unshared items local across restart", () => {
    const id = UsageLimitSourceId.make("quota");
    const key = syncedItemEntryKey("usageLimitSources", id);
    const source = {
      kind: "http",
      url: "https://shared.invalid",
      enabled: false,
      managementKey: "",
    } as const;
    const local = { ...source, url: "https://local.invalid" };
    const entries = { [key]: { value: source, stamp: stamp(100, 0, envA) } };
    const boot = (settings: ServerSettings) =>
      reconcileDiskSyncedSettings({ settings, previousSettings: null, envId: envB, nowMs: 200 })
        .settings;
    const legacy = boot({
      ...enabled,
      syncedSettings: {
        [key]: {
          value: { ...source, enabled: true, managementKey: "local-only" },
          stamp: stamp(100, 0, envA),
        },
        [hostOverrideEntryKey(envA, key)]: { value: local, stamp: stamp(100, 1, envA) },
      },
    });
    expect(legacy.usageLimitSources[id]).toEqual(source);
    expect(legacy.syncedSettings[key]?.value).toEqual(source);
    expect(legacy.syncedSettings[hostOverrideEntryKey(envA, key)]?.value).toBeNull();
    const upgraded = boot({
      ...enabled,
      usageLimitSources: { [id]: local },
      syncedSettings: entries,
    });
    expect(getSyncedItemState(upgraded, envB, "usageLimitSources", id).localOverride).toBe(true);
    const edited = merge(envB, upgraded, {
      [key]: { value: { ...source, label: "Renamed" }, stamp: stamp(300, 0, envA) },
    });
    expect(edited.usageLimitSources[id]).toEqual(local);
    const rejected = edit(envB, edited, { settingsSyncLocalOverrides: { [key]: false } }, 400, {
      isItemAllowed: () => false,
    });
    expect(getSyncedItemState(rejected, envB, "usageLimitSources", id).localOverride).toBe(true);
    const deleted = edit(envB, edited, { usageLimitSources: { [id]: null } }, 450);
    expect(boot(deleted).usageLimitSources[id]).toBeUndefined();
    const accepted = edit(envB, edited, { settingsSyncLocalOverrides: { [key]: false } }, 460);
    expect(accepted.usageLimitSources[id]?.url).toBe(source.url);
    const off = edit(envB, accepted, { syncSettingsEnabled: false }, 461);
    const changed = edit(
      envB,
      off,
      { usageLimitSources: { [id]: { ...source, label: "Private" } } },
      462,
    );
    const resumed = edit(envB, changed, { syncSettingsEnabled: true }, 463);
    expect(resumed.syncedSettings[key]).toEqual(accepted.syncedSettings[key]);
    expect(getSyncedItemState(resumed, envB, "usageLimitSources", id).localOverride).toBe(true);
    const peerEdit = {
      [key]: { value: { ...source, label: "Remote" }, stamp: stamp(470, 0, envA) },
    };
    expect(merge(envB, resumed, peerEdit).usageLimitSources[id]?.label).toBe("Private");
    const removedWhileOff = edit(envB, off, { usageLimitSources: { [id]: null } }, 464);
    const reconnected = edit(envB, removedWhileOff, { syncSettingsEnabled: true }, 465);
    expect(merge(envB, reconnected, peerEdit).usageLimitSources[id]).toBeUndefined();
    const removed = boot({ ...accepted, usageLimitSources: {} });
    expect(removed.usageLimitSources[id]).toBeUndefined();
    expect(removed.syncedSettings[key]?.cleared).toBe(true);
    const stopped = merge(envB, edited, {
      [key]: { value: null, cleared: true, stamp: stamp(500, 0, envA) },
    });
    expect(stopped.usageLimitSources[id]).toEqual(local);
    expect(getSyncedItemState(stopped, envB, "usageLimitSources", id).shared).toBe(false);
    const reshared = merge(envB, stopped, { [key]: { value: source, stamp: stamp(600, 0, envA) } });
    expect(getSyncedItemState(reshared, envB, "usageLimitSources", id).localOverride).toBe(true);
    expect(reshared.usageLimitSources[id]).toEqual(local);
    const paused = boot({
      ...enabled,
      syncedSettings: entries,
      syncSettingsEnabled: false,
    });
    expect(paused.usageLimitSources[id]).toBeUndefined();
  });
});
