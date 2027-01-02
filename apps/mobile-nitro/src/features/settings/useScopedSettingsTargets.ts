import {
  type SettingAccess,
  settingAvailability,
  settingBlock,
  type SettingChange,
  type SettingTarget,
} from "@t3tools/client-runtime/setting-switch";
import {
  planScopedSettingsClear,
  planScopedSettingsPatch,
  resolveScopedSettingsTargets,
  settingsFilterScope,
  settingsTargetsScope,
} from "@t3tools/client-runtime/state/scoped-server-settings";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectScopedServerSettingKey,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";

import { useMessages } from "../../i18n/messages.ts";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/server.ts";
import { useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import { saveSettings } from "./settingsWrites.ts";

export const canWriteSettingsNow = (environmentId: EnvironmentId) =>
  readEnvironmentScope(environmentId, AuthSettingsWriteScope);

/** What the Settings filter selects, how each setting stands on it, and a save to all of it. */
export function useScopedSettingsTargets() {
  const m = useMessages();
  const filter = useSettingsScopeFilter();
  const { selectedTargets, projectGroups, selectedProjectKey } = filter;
  const writable = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const projectSelected = selectedProjectKey !== null;
  const checkouts = projectSelected
    ? (selectedProject?.members.map((member) => member.project) ?? [])
    : null;
  const scope = settingsFilterScope(selectedTargets, checkouts);
  const targets = resolveScopedSettingsTargets(scope, selectedTargets);
  const access: SettingAccess = {
    checkouts,
    canWrite: (environmentId) => writable.has(environmentId),
  };
  return {
    ...filter,
    selectedProject,
    targets,
    projectSelected,
    access,
    /** Where `change` can go. Its `note` is the one line under a row that leaves some out. */
    availability: (change: SettingChange) => settingAvailability(targets, change, access, m),
    /** Why one environment's own setting can't change there, whatever project is selected. */
    environmentBlock: (environment: SettingTarget["environment"], change: SettingChange) =>
      settingBlock(environment, change, access.canWrite, m),
    /** Saves `patch` to `among`, or wherever it can change, and resolves whether all of those have it. */
    write: (patch: ServerSettingsPatch, among = targets): Promise<boolean> =>
      saveSettings(selectedTargets, (current) =>
        planScopedSettingsPatch(
          settingsTargetsScope(among, projectSelected),
          current,
          patch,
          { canWrite: canWriteSettingsNow },
          m,
        ),
      ),
    /** Drops the project's own values of `keys` wherever they can change. */
    clear: (keys: ReadonlyArray<ProjectScopedServerSettingKey>) =>
      saveSettings(selectedTargets, (current) =>
        planScopedSettingsClear(scope, current, keys, { canWrite: canWriteSettingsNow }, m),
      ),
  };
}

export type ScopedSettings = ReturnType<typeof useScopedSettingsTargets>;
