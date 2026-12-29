import { type SettingAccess, settingAvailability } from "@t3tools/client-runtime/setting-switch";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useEnvironmentsWithScope } from "../../state/server.ts";
import { showAlert } from "../../ui/uikit.ts";
import { useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import { saveSettingsWrites } from "./saveSettingsWrites.ts";
import {
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
} from "./scopedServerSettings.ts";

/** What the Settings filter selects, how each setting stands on it, and a save to all of it. */
export function useScopedSettingsTargets() {
  const m = useMessages();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsScopeFilter();
  const writable = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const checkouts =
    selectedProjectKey === null
      ? null
      : (projectGroups
          .find((group) => group.key === selectedProjectKey)
          ?.members.map((member) => member.project) ?? []);
  const projectSelected = checkouts !== null;
  const targets = resolveMobileSettingsTargets(selectedTargets, checkouts);
  const access: SettingAccess = {
    checkouts,
    canWrite: (environmentId) => writable.has(environmentId),
  };
  const availability = (keys: ReadonlyArray<string>) =>
    settingAvailability(targets, keys, access, m);
  return {
    targets,
    projectSelected,
    access,
    availability,
    /** Saves `patch` to `among`, or wherever it can change, and resolves whether all of those have it. */
    write: async (patch: ServerSettingsPatch, among?: typeof targets): Promise<boolean> => {
      const to = among ?? availability(Object.keys(patch)).targets;
      const failure = await saveSettingsWrites(to, (current) =>
        planMobileScopedSettingsPatch(current, projectSelected, patch),
      );
      if (failure !== null) void showAlert(mNow(msg("Could not save settings")), failure);
      return failure === null;
    },
  };
}

export type ScopedSettings = ReturnType<typeof useScopedSettingsTargets>;
