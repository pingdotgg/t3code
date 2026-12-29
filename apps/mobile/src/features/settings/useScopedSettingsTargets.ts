import { type SettingAccess, settingAvailability } from "@t3tools/client-runtime/setting-switch";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { useEnvironmentsWithScope } from "../../state/session";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import {
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
} from "./settings-scoped-server";
import { useSettingsWriter } from "./useSettingsWriter";

/** What the Settings filter selects, how each setting stands on it, and a save to all of it. */
export function useScopedSettingsTargets() {
  const gt = useGT();
  const m = useMessages();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const writeSettings = useSettingsWriter();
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
      if (to.length === 0) {
        Dialog.alert(
          gt`Could not save settings`,
          gt`The environment is not connected. Reconnect it and try again.`,
        );
        return false;
      }
      const outcome = await writeSettings(to, (current) =>
        planMobileScopedSettingsPatch(current, projectSelected, patch),
      );
      if (outcome === "interrupted") {
        Dialog.alert(gt`Could not save settings`, gt`The connection dropped before this finished.`);
      }
      return outcome === "saved";
    },
  };
}

export type ScopedSettings = ReturnType<typeof useScopedSettingsTargets>;
