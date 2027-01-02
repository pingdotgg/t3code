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
import { useGT, useMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { useSettingsWriter } from "./useSettingsWriter";

export const canWriteSettingsNow = (environmentId: EnvironmentId) =>
  readEnvironmentScope(environmentId, AuthSettingsWriteScope);

/** What the Settings filter selects, as the environments or checkouts a server setting is saved to. */
export function useScopedSettingsTargets() {
  const gt = useGT();
  const m = useMessages();
  const save = useSettingsWriter();
  const filter = useSettingsEnvironmentFilter();
  const { selectedTargets, projectGroups, selectedProjectKey } = filter;
  const writableEnvironments = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const projectSelected = selectedProjectKey !== null;
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const checkouts = projectSelected
    ? (selectedProject?.members.map((member) => member.project) ?? [])
    : null;
  const scope = settingsFilterScope(selectedTargets, checkouts);
  const targets = resolveScopedSettingsTargets(scope, selectedTargets);
  const access: SettingAccess = {
    checkouts,
    canWrite: (environmentId) => writableEnvironments.has(environmentId),
  };
  return {
    ...filter,
    selectedProject,
    projectSelected,
    targets,
    writableEnvironments,
    access,
    /** Where `change` can go. Its `note` is the one line under a row that leaves some out. */
    availability: (change: SettingChange) => settingAvailability(targets, change, access, m),
    /** Why one environment's own setting can't change there, whatever project is selected. */
    environmentBlock: (environment: SettingTarget["environment"], change: SettingChange) =>
      settingBlock(environment, change, access.canWrite, m),
    /** Saves `patch` to `among`, or wherever it can change, and resolves whether all of those have it. */
    write: async (patch: ServerSettingsPatch, among = targets): Promise<boolean> => {
      if (among.length === 0) {
        Dialog.alert(
          gt`Could not save settings`,
          gt`The environment is not connected. Reconnect it and try again.`,
        );
        return false;
      }
      return save(selectedTargets, (current) =>
        planScopedSettingsPatch(
          settingsTargetsScope(among, projectSelected),
          current,
          patch,
          { canWrite: canWriteSettingsNow },
          m,
        ),
      );
    },
    /** Drops the project's own values of `keys` wherever they can change. */
    clear: (keys: ReadonlyArray<ProjectScopedServerSettingKey>) =>
      save(selectedTargets, (current) =>
        planScopedSettingsClear(scope, current, keys, { canWrite: canWriteSettingsNow }, m),
      ),
  };
}

export type ScopedSettings = ReturnType<typeof useScopedSettingsTargets>;
