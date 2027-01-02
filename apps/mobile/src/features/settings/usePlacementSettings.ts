import { unifiedPlacementProfiles } from "@t3tools/client-runtime/state/placement-profiles";
import type { PlacementProfiles } from "@t3tools/contracts/placement";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { useState } from "react";

import { useScopedSettingsTargets } from "./useScopedSettingsTargets";
import { useSettingsWriter } from "./useSettingsWriter";

/** One of the placement settings on every selected environment that can change it. */
export function usePlacementSettings(key: "placementProfiles" | "placementRules") {
  const scoped = useScopedSettingsTargets();
  const writeSettings = useSettingsWriter();
  const [saving, setSaving] = useState(false);
  const { targets, disabled, note } = scoped.availability([key]);
  /** Plans from the newest settings of the environments, and saves the same patch to each. */
  const save = async (plan: (current: readonly ServerSettings[]) => ServerSettingsPatch) => {
    setSaving(true);
    const saved = await writeSettings(targets, (current) => {
      const patch = plan(current.map(({ environment }) => environment.serverConfig.settings));
      return current.map(({ environment }) => ({
        environmentId: environment.environmentId,
        patch,
      }));
    });
    setSaving(false);
    return saved;
  };
  return {
    targets,
    disabled: disabled || saving,
    note,
    save,
    saveProfiles: (update: (profiles: PlacementProfiles) => PlacementProfiles) =>
      save((current) => ({ placementProfiles: update(unifiedPlacementProfiles(current)) })),
  };
}
