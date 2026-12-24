import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PlacementProfiles } from "@t3tools/contracts/placement";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";

import {
  addPlacementEntry,
  addPlacementProfile,
  addPlacementProfileEntry,
  listablePlacementProfiles,
  movePlacementEntry,
  placementProfileIdFor,
  removePlacementEntry,
  removePlacementProfile,
  replacePlacementEntrySelection,
  setPlacementEntryEnabled,
} from "./PlacementProfilesSettings.logic";
import { planScopedSettingsPatch } from "./scopedSettings";
import { resolveSettingsScope } from "./settingsScope";

const claude = (model: string) => ({ instanceId: ProviderInstanceId.make("claudeAgent"), model });
const a = claude("claude-a/opus");
const b = claude("claude-b/opus");

const coding: PlacementProfiles = {
  coding: {
    label: "Coding",
    entries: [
      { selection: a, enabled: true },
      { selection: b, enabled: true },
    ],
  },
};

const models = (profiles: PlacementProfiles, id: string) =>
  profiles[id]!.entries.map((entry) =>
    "profile" in entry ? entry.profile : entry.selection.model,
  );

describe("placement profile editing", () => {
  it("names a new profile with the next free number and derives its id", () => {
    expect(placementProfileIdFor("Deep Review!", [])).toBe("deep-review");
    expect(placementProfileIdFor("Coding", ["coding", "coding-2"])).toBe("coding-3");
    expect(placementProfileIdFor("✨", [])).toBe("profile");
    const added = addPlacementProfile(coding, "Profile");
    expect(added.id).toBe("profile-2");
    expect(added.profiles["profile-2"]).toEqual({ label: "Profile 2", entries: [] });
    const next = addPlacementProfile(added.profiles, "Profile");
    expect(next.profiles[next.id]!.label).toBe("Profile 3");
  });

  it("orders, toggles, swaps and removes accounts without duplicates", () => {
    expect(
      addPlacementEntry(coding, "coding", claude("claude-a/opus")).coding!.entries,
    ).toHaveLength(2);
    expect(models(movePlacementEntry(coding, "coding", 1, -1), "coding")).toEqual([
      "claude-b/opus",
      "claude-a/opus",
    ]);
    expect(movePlacementEntry(coding, "coding", 0, -1)).toEqual(coding);
    expect(setPlacementEntryEnabled(coding, "coding", 0, false).coding!.entries[0]!.enabled).toBe(
      false,
    );
    expect(replacePlacementEntrySelection(coding, "coding", 0, b)).toEqual(coding);
    const withEffort = { ...a, options: [{ id: "effort", value: "high" }] };
    expect(
      replacePlacementEntrySelection(coding, "coding", 0, withEffort).coding!.entries[0],
    ).toEqual({ selection: withEffort, enabled: true });
    expect(removePlacementEntry(coding, "coding", 0).coding!.entries).toEqual([
      { selection: b, enabled: true },
    ]);
  });

  it("lists other profiles among the accounts, never in a loop, and drops a removed one", () => {
    let profiles: PlacementProfiles = {
      ...coding,
      all: { label: "All", entries: [] },
      review: { label: "Review", entries: [] },
    };
    profiles = addPlacementProfileEntry(profiles, "all", "review");
    profiles = addPlacementEntry(profiles, "all", a);
    profiles = addPlacementProfileEntry(profiles, "all", "coding");
    profiles = addPlacementProfileEntry(profiles, "coding", "review");
    expect(models(profiles, "all")).toEqual(["review", "claude-a/opus", "coding"]);
    expect(models(movePlacementEntry(profiles, "all", 2, -1), "all")).toEqual([
      "review",
      "coding",
      "claude-a/opus",
    ]);
    // review is under all and coding, so it may list neither; coding may not list all.
    expect(listablePlacementProfiles(profiles, "review")).toEqual([]);
    expect(listablePlacementProfiles(profiles, "coding")).toEqual([]);
    expect(listablePlacementProfiles(profiles, "all")).toEqual([]);

    const removed = removePlacementProfile(profiles, "review");
    expect(Object.keys(removed)).toEqual(["coding", "all"]);
    expect(models(removed, "all")).toEqual(["claude-a/opus", "coding"]);
    expect(removed.coding).toEqual(coding.coding);
  });
});

describe("placement profiles in the All environments scope", () => {
  const machine = (id: string, connected = true) => ({
    environmentId: EnvironmentId.make(id),
    label: id,
    connection: { phase: connected ? ("connected" as const) : ("offline" as const) },
    serverConfig: { settings: { ...DEFAULT_SERVER_SETTINGS, placementProfiles: coding } },
  });
  const environments = [machine("Laptop"), machine("Server"), machine("Asleep", false)];

  it("writes the whole inventory to every connected environment", () => {
    const placementProfiles = addPlacementProfile(coding, "Profile").profiles;
    const plan = planScopedSettingsPatch(resolveSettingsScope({}, [], environments), environments, {
      placementProfiles,
    });
    expect(plan.unavailableReason).toBeNull();
    expect(plan.serverWrites.map((write) => write.environmentId)).toEqual(["Laptop", "Server"]);
    for (const write of plan.serverWrites) {
      const saved = applyServerSettingsPatch(write.previous, write.patch);
      expect(Object.keys(saved.placementProfiles)).toEqual(["coding", "profile-2"]);
    }
  });

  it("refuses a project scope, where profiles cannot be overridden", () => {
    const plan = planScopedSettingsPatch(
      {
        kind: "unavailable",
        reason: "project-missing",
        label: "Unavailable selection",
        message: "This project is no longer available.",
        members: [],
        environmentIds: [],
      },
      environments,
      { placementProfiles: coding },
    );
    expect(plan.serverWrites).toEqual([]);
    expect(plan.unavailableReason).toBe("This project is no longer available.");
  });
});
