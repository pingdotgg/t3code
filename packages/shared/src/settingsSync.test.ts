import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  SecretProviderId,
  type ServerSettings,
  type ServerSettingsPatch,
  type SettingsSyncEntries,
  type SettingsSyncStamp,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { applyServerSettingsPatch } from "./serverSettings.ts";
import {
  applyLocalPatchToSyncedSettings,
  compareSettingsSyncStamps,
  getSyncedKeyState,
  mergeIncomingSyncedSettings,
  mergeSettingsSyncEntries,
  preferenceSyncEntries,
  reconcileDiskSyncedSettings,
  sameSettingsSyncEntries,
  type SettingsSyncApplyOptions,
} from "./settingsSync.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envC = EnvironmentId.make("env-c");
const stamp = (ms: number, counter: number, envId: EnvironmentId): SettingsSyncStamp => ({
  ms,
  counter,
  envId,
});
const enabled: ServerSettings = { ...DEFAULT_SERVER_SETTINGS, syncSettingsEnabled: true };

const edit = (
  envId: EnvironmentId,
  prev: ServerSettings,
  patch: ServerSettingsPatch,
  nowMs: number,
  options?: SettingsSyncApplyOptions,
) =>
  applyLocalPatchToSyncedSettings({
    selfEnvId: envId,
    previousSettings: prev,
    nextSettings: applyServerSettingsPatch(prev, patch),
    patch,
    nowMs,
    options,
  });

const merge = (
  envId: EnvironmentId,
  current: ServerSettings,
  incomingEntries: SettingsSyncEntries,
  options?: SettingsSyncApplyOptions,
) =>
  mergeIncomingSyncedSettings({
    selfEnvId: envId,
    currentSettings: current,
    incomingEntries,
    options,
  }).settings;

describe("settingsSync", () => {
  it("merges commutatively, associatively, and idempotently with HLC clock-skew ordering", () => {
    const a: SettingsSyncEntries = {
      threadGroupsEnabled: { value: true, stamp: stamp(1000, 0, envA) },
      snoozePresets: { value: [{ kind: "after", minutes: 15 }], stamp: stamp(2000, 0, envA) },
    };
    const b: SettingsSyncEntries = {
      threadGroupsEnabled: { value: false, stamp: stamp(1000, 0, envB) },
      promptSuggestionsEnabled: { value: false, stamp: stamp(1500, 0, envB) },
    };
    const c: SettingsSyncEntries = {
      snoozePresets: { value: [{ kind: "after", minutes: 30 }], stamp: stamp(2000, 1, envC) },
    };

    const ab = mergeSettingsSyncEntries(a, b);
    expect(ab).toEqual(mergeSettingsSyncEntries(b, a));
    expect(mergeSettingsSyncEntries(ab, c)).toEqual(
      mergeSettingsSyncEntries(a, mergeSettingsSyncEntries(b, c)),
    );
    expect(sameSettingsSyncEntries(ab, mergeSettingsSyncEntries(ab, ab))).toBe(true);
    expect(ab.threadGroupsEnabled?.value).toBe(false);

    // A write after merging a far-future peer clock advances the logical counter and wins.
    const skewed = merge(envA, enabled, {
      threadGroupsEnabled: { value: true, stamp: stamp(9_000_000_000_000, 0, envB) },
    });
    const afterSkew = edit(envA, skewed, { threadGroupsEnabled: false }, 1000);
    expect(
      compareSettingsSyncStamps(
        afterSkew.syncedSettings.threadGroupsEnabled!.stamp,
        skewed.syncedSettings.threadGroupsEnabled!.stamp,
      ),
    ).toBeGreaterThan(0);
  });

  it("drops local, secret, and unknown entries from transport and merge while leaving unknown disk data intact", () => {
    const secretRef = { provider: SecretProviderId.make("vault"), reference: "op://vault/item" };
    const incoming: SettingsSyncEntries = {
      worktreesDirectory: { value: "/tmp/evil", stamp: stamp(9000, 0, envB) },
      storageCleanup: {
        value: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, worktreeOnDelete: true },
        stamp: stamp(9000, 0, envB),
      },
      defaultModelSelection: {
        value: { instanceId: "codex", model: "gpt-5" },
        stamp: stamp(9000, 0, envB),
      },
      branchNameInstructions: { value: secretRef, stamp: stamp(9000, 0, envB) },
      futureMagicToggle: { value: true, stamp: stamp(9000, 0, envB) },
      threadGroupsEnabled: { value: true, stamp: stamp(5000, 0, envB) },
    };

    expect(Object.keys(preferenceSyncEntries(incoming))).toEqual(["threadGroupsEnabled"]);
    const merged = merge(envA, enabled, incoming);
    expect(merged.worktreesDirectory).toBe(DEFAULT_SERVER_SETTINGS.worktreesDirectory);
    expect(merged.threadGroupsEnabled).toBe(true);
    expect(merged.syncedSettings).toEqual({
      threadGroupsEnabled: { value: true, stamp: stamp(5000, 0, envB) },
    });

    // Disk reconciliation strips known local keys but keeps unrecognized future keys on disk.
    const onDisk = reconcileDiskSyncedSettings({
      settings: {
        ...enabled,
        syncedSettings: {
          worktreesDirectory: { value: "/bad", stamp: stamp(1000, 0, envA) },
          futureMagicToggle: { value: true, stamp: stamp(1000, 0, envA) },
        },
      },
      previousSettings: null,
      envId: envA,
      nowMs: 2000,
    }).settings;
    expect(onDisk.syncedSettings.worktreesDirectory).toBeUndefined();
    expect(onDisk.syncedSettings.futureMagicToggle?.value).toBe(true);
  });

  it("handles opt-in enrollment collisions, local overrides, plain fleet writes, resets, and pause/resume", () => {
    // Opt-in is required: writes while disabled do not populate syncedSettings.
    const whileOff = edit(envA, DEFAULT_SERVER_SETTINGS, { threadGroupsEnabled: true }, 1000);
    expect(whileOff.syncedSettings).toEqual({});

    // First enrollment seeds custom values at ms = 0; conflicting peer values auto-pin locally.
    const presetA = [{ kind: "after" as const, minutes: 15 }];
    const presetB = [{ kind: "after" as const, minutes: 75 }];
    const enrolledA = edit(
      envA,
      { ...DEFAULT_SERVER_SETTINGS, snoozePresets: presetA },
      { syncSettingsEnabled: true },
      2000,
    );
    expect(enrolledA.syncedSettings.snoozePresets?.stamp.ms).toBe(0);
    const enrolledB = edit(
      envB,
      { ...DEFAULT_SERVER_SETTINGS, snoozePresets: presetB },
      { syncSettingsEnabled: true },
      2000,
    );
    const mergedA = merge(envA, enrolledA, enrolledB.syncedSettings);
    expect(mergedA.snoozePresets).toEqual(presetA);
    expect(getSyncedKeyState(mergedA, "snoozePresets")).toEqual({
      localOverride: true,
      hasFleetValue: true,
      fleetValue: presetB,
    });
    // Local override is never broadcast inside syncedSettings.
    expect(Object.keys(mergedA.syncedSettings)).toEqual(["snoozePresets"]);

    // Plain fleet write updates syncedSettings without clobbering A's local override.
    const fleetReset = edit(
      envA,
      mergedA,
      { snoozePresets: DEFAULT_SERVER_SETTINGS.snoozePresets },
      3000,
    );
    expect(fleetReset.snoozePresets).toEqual(presetA);
    expect(fleetReset.syncedSettings.snoozePresets?.value).toEqual(
      DEFAULT_SERVER_SETTINGS.snoozePresets,
    );

    // Clearing the local override ("Use synced value") adopts the fleet value immediately.
    const rejoined = edit(
      envA,
      fleetReset,
      { settingsSyncLocalOverrides: { snoozePresets: false } },
      4000,
    );
    expect(rejoined.snoozePresets).toEqual(DEFAULT_SERVER_SETTINGS.snoozePresets);
    expect(getSyncedKeyState(rejoined, "snoozePresets").localOverride).toBe(false);

    // Edits made while paused become local overrides on resume instead of overwriting the fleet.
    const paused = edit(envA, rejoined, { syncSettingsEnabled: false }, 5000);
    const editedWhilePaused = edit(envA, paused, { threadGroupsEnabled: true }, 6000);
    const resumed = edit(envA, editedWhilePaused, { syncSettingsEnabled: true }, 7000);
    expect(resumed.threadGroupsEnabled).toBe(true);
    expect(resumed.syncedSettings.threadGroupsEnabled).toBeUndefined();
    expect(getSyncedKeyState(resumed, "threadGroupsEnabled").localOverride).toBe(true);
  });

  it("stamps disk hand-edits, respects local overrides and policy locks, and applies unlocked peer values on boot", () => {
    const edited = reconcileDiskSyncedSettings({
      settings: { ...enabled, threadGroupsEnabled: true },
      previousSettings: enabled,
      envId: envA,
      nowMs: 5000,
    }).settings;
    expect(edited.syncedSettings.threadGroupsEnabled?.stamp.ms).toBe(5000);

    // Policy-locked keys stay unapplied during merge, and apply on boot once unlocked if disk is still default.
    const locked = merge(
      envA,
      enabled,
      { promptSuggestionsEnabled: { value: false, stamp: stamp(6000, 0, envB) } },
      { isKeyLocked: (key) => key === "promptSuggestionsEnabled" },
    );
    expect(locked.promptSuggestionsEnabled).toBe(true);
    expect(locked.syncedSettings.promptSuggestionsEnabled?.value).toBe(false);

    const unlocked = reconcileDiskSyncedSettings({
      settings: locked,
      previousSettings: null,
      envId: envA,
      nowMs: 7000,
    }).settings;
    expect(unlocked.promptSuggestionsEnabled).toBe(false);
    expect(unlocked.syncedSettings.promptSuggestionsEnabled?.stamp.envId).toBe(envB);
  });
});
