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
import { useSettingsSave } from "./useSettingsWriter";

/** What the Settings filter selects, as the environments or checkouts a server setting is saved to. */
export function useScopedSettingsTargets() {
  const gt = useGT();
  const m = useMessages();
  const save = useSettingsSave();
  const filter = useSettingsEnvironmentFilter();
  const { selectedTargets, projectGroups, selectedProjectKey } = filter;
  const writableEnvironments = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const projectSelected = selectedProjectKey !== null;
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const checkouts = projectSelected
    ? (selectedProject?.members.map((member) => member.project) ?? [])
    : null;
  const targets = resolveMobileSettingsTargets(selectedTargets, checkouts);
  const access: SettingAccess = {
    checkouts,
    canWrite: (environmentId) => writableEnvironments.has(environmentId),
  };
  const availability = (keys: ReadonlyArray<string>) =>
    settingAvailability(targets, keys, access, m);
  return {
    ...filter,
    selectedProject,
    projectSelected,
    targets,
    writableEnvironments,
    canWriteSettings:
      targets.length > 0 &&
      targets.every((target) => writableEnvironments.has(target.environment.environmentId)),
    access,
    availability,
    /** Saves `patch` to `among`, or wherever it can change, and resolves whether all of those have it. */
    write: async (patch: ServerSettingsPatch, among?: typeof targets): Promise<boolean> => {
      const to = among ?? availability(Object.keys(patch)).targets;
      const failure =
        to.length === 0
          ? gt`The environment is not connected. Reconnect it and try again.`
          : await save(to, (current) =>
              planMobileScopedSettingsPatch(current, projectSelected, patch),
            );
      if (failure !== null) Dialog.alert(gt`Could not save settings`, failure);
      return failure === null;
    },
  };
}

export type ScopedSettings = ReturnType<typeof useScopedSettingsTargets>;
