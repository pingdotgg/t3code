import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PlacementProfiles } from "@t3tools/contracts/placement";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";

import { addPlacementProfile } from "@t3tools/client-runtime/state/placement-profiles";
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
