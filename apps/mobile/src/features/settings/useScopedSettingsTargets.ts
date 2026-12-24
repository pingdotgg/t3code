import {
  planScopedSettingsClear,
  planScopedSettingsPatch,
  resolveScopedSettingsTargets,
  settingAvailability,
  settingsFilterScope,
} from "@t3tools/client-runtime/state/scoped-server-settings";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProjectScopedServerSettingKey,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { useMessages } from "gt-react-native";

import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { useSettingsWriter, useWithPendingSettings } from "./useSettingsWriter";

type PatchLimits = NonNullable<Parameters<typeof planScopedSettingsPatch>[3]>;

export const canWriteSettingsNow = (environmentId: EnvironmentId) =>
  readEnvironmentScope(environmentId, AuthSettingsWriteScope);

/** What the Settings filter selects: the values with unfinished saves in them, and the saves. */
export function useScopedSettingsTargets() {
  const m = useMessages();
  const filter = useSettingsEnvironmentFilter();
  const { selectedTargets, projectGroups, selectedProjectKey } = filter;
  const writableEnvironments = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const save = useSettingsWriter();
  const projectSelected = selectedProjectKey !== null;
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  /** The selected project's, or null for All projects. */
  const checkouts = projectSelected
    ? (selectedProject?.members.map((member) => member.project) ?? [])
    : null;
  const scope = settingsFilterScope(selectedTargets, checkouts);
  const targets = resolveScopedSettingsTargets(scope, useWithPendingSettings(selectedTargets));
  const canWrite = (environmentId: EnvironmentId) => writableEnvironments.has(environmentId);
  return {
    ...filter,
    selectedProject,
    projectSelected,
    checkouts,
    scope,
    targets,
    /** `targets` as the environments report them, without unfinished saves. */
    savedTargets: resolveScopedSettingsTargets(scope, selectedTargets),
    writableEnvironments,
    canWrite,
    availability: (change: Parameters<typeof settingAvailability>[1]) =>
      settingAvailability(targets, change, canWrite, m),
    /** Saves `patch` wherever it can change, and resolves whether all of those have it. */
    write: (patch: ServerSettingsPatch, refuses?: PatchLimits["refuses"]) =>
      save(selectedTargets, (current) =>
        planScopedSettingsPatch(
          scope,
          current,
          patch,
          { canWrite: canWriteSettingsNow, ...(refuses === undefined ? {} : { refuses }) },
          m,
        ),
      ),
    /** Drops the selected project's own values. */
    clear: (keys: readonly ProjectScopedServerSettingKey[]) =>
      save(selectedTargets, (current) =>
        planScopedSettingsClear(scope, current, keys, { canWrite: canWriteSettingsNow }, m),
      ),
  };
}

export type ScopedSettings = ReturnType<typeof useScopedSettingsTargets>;
