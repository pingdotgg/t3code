import {
  DEFAULT_PLACEMENT_POLICY,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type PlacementProfiles,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";

import {
  addPlacementEntry,
  addPlacementProfile,
  movePlacementEntry,
  placementProfileIdFor,
  removePlacementEntry,
  removePlacementProfile,
  replacePlacementEntrySelection,
  setPlacementEntryEnabled,
  setRoleProfile,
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

describe("placement profile editing", () => {
  it("derives a unique id from the label", () => {
    expect(placementProfileIdFor("Deep Review!", [])).toBe("deep-review");
    expect(placementProfileIdFor("Coding", ["coding", "coding-2"])).toBe("coding-3");
    expect(placementProfileIdFor("✨", [])).toBe("profile");
    const added = addPlacementProfile(coding, " Research ");
    expect(added.id).toBe("research");
    expect(added.profiles.research).toEqual({ label: "Research", entries: [] });
  });

  it("orders, toggles, swaps and removes accounts without duplicates", () => {
    expect(
      addPlacementEntry(coding, "coding", claude("claude-a/opus")).coding!.entries,
    ).toHaveLength(2);
    const moved = movePlacementEntry(coding, "coding", 1, -1);
    expect(moved.coding!.entries.map((entry) => entry.selection.model)).toEqual([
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
      replacePlacementEntrySelection(coding, "coding", 0, withEffort).coding!.entries[0]!.selection,
    ).toEqual(withEffort);
    expect(removePlacementEntry(coding, "coding", 0).coding!.entries).toEqual([
      { selection: b, enabled: true },
    ]);
  });

  it("drops role defaults that named a removed profile", () => {
    const policy = setRoleProfile(
      setRoleProfile(DEFAULT_PLACEMENT_POLICY, "review", "coding"),
      "research",
      "other",
    );
    const removed = removePlacementProfile(coding, policy, "coding");
    expect(removed.placementProfiles).toEqual({});
    expect(removed.placementPolicy.roleProfiles).toEqual({ research: "other" });
    expect(setRoleProfile(policy, "research", null).roleProfiles).toEqual({ review: "coding" });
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

  it("writes the whole inventory and policy to every connected environment", () => {
    const placementProfiles = addPlacementProfile(coding, "Research").profiles;
    const placementPolicy = setRoleProfile(DEFAULT_PLACEMENT_POLICY, "research", "research");
    const plan = planScopedSettingsPatch(resolveSettingsScope({}, [], environments), environments, {
      placementProfiles,
      placementPolicy,
    });
    expect(plan.unavailableReason).toBeNull();
    expect(plan.serverWrites.map((write) => write.environmentId)).toEqual(["Laptop", "Server"]);
    for (const write of plan.serverWrites) {
      const saved = applyServerSettingsPatch(write.previous, write.patch);
      expect(Object.keys(saved.placementProfiles)).toEqual(["coding", "research"]);
      expect(saved.placementPolicy.roleProfiles).toEqual({ research: "research" });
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
