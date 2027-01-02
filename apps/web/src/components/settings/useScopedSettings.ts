import { targetsLackingModel } from "@t3tools/client-runtime/scoped-model-selection";
import { scopedSettingsAreMixed } from "@t3tools/client-runtime/scoped-settings";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  DEFAULT_SERVER_SETTINGS,
  type ProjectScopedServerSettingKey,
  type ServerSettings,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import {
  planProjectOverridesClear,
  planScopedSettingsClear,
  planScopedSettingsPatch,
  scopedSettingsSource,
  type ProjectOverrideEntry,
  type ScopedSettingsPatch,
  type ScopedSettingsTarget,
  type SettingField,
} from "@t3tools/client-runtime/state/scoped-server-settings";
import { scopedSettingsSaveFailure } from "@t3tools/client-runtime/state/scoped-settings-writer";
import { useEnvironmentsWithScope } from "../../state/session";
import { useMessages, msg } from "gt-react";

import { persistClientSettingsPatch, useMergedSettings } from "../../hooks/useSettings";

import { saveScopedSettings } from "../../state/settingsWriter";
import { toastManager } from "../ui/toast";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import { readScopedModelSource } from "./useScopedModelAvailability";

export function useScopedSettings<T = UnifiedSettings>(
  selector?: (settings: UnifiedSettings) => T,
): T {
  const { target } = useSettingsScope();
  return useMergedSettings(target?.settings ?? DEFAULT_SERVER_SETTINGS, selector);
}

export function useScopedSettingsMixed(keys: readonly (keyof ServerSettings)[]): boolean {
  const { targets } = useSettingsScope();
  return scopedSettingsAreMixed(targets, keys);
}

export function useScopedSettingSource(keys: readonly (keyof ServerSettings)[]) {
  const { targets } = useSettingsScope();
  return scopedSettingsSource(targets, keys);
}

/** Saves planned changes, and says which environments did not save. */
export function useRunScopedPlan() {
  const m = useMessages();
  return (
    environments: Parameters<typeof saveScopedSettings>[0],
    planner: Parameters<typeof saveScopedSettings>[1],
    onFailed?: () => void,
  ) => {
    const plan = planner(environments);
    if (plan.hasClientWrite) persistClientSettingsPatch(plan.clientPatch);
    void saveScopedSettings(environments, planner, m).then((result) => {
      const failure = scopedSettingsSaveFailure(result, m);
      if (failure === null) return;
      onFailed?.();
      toastManager.add(failure);
    });
  };
}

export function useUpdateScopedSettings() {
  const m = useMessages();
  const { scope, environments, deviceOnly, targets, target } = useSettingsScope();
  const run = useRunScopedPlan();
  /**
   * `onFailed` runs when any target rejects or drops the patch, so a draft can fall back. `source`
   * is the target the values come from, when that is not the one shown.
   */
  return (
    patch: ScopedSettingsPatch,
    options?: {
      readonly onFailed?: () => void;
      readonly source?: ScopedSettingsTarget;
      readonly resetTextGenerationModel?: boolean;
    },
  ) => {
    const source = options?.source ?? target;
    // Reset restores each server's stock selection, independent of the displayed account.
    const modelSource =
      source && targets.length > 1 && !options?.resetTextGenerationModel
        ? readScopedModelSource(source)
        : undefined;
    const lacking = modelSource ? targetsLackingModel(targets, modelSource, patch) : [];
    const lacks =
      lacking.length === 0
        ? null
        : m(
            msg`Model unavailable on ${{ environments: [...new Set(lacking.map(({ label }) => label))].join(", ") }}. Kept the existing selection there.`,
          );
    if (lacks !== null) {
      toastManager.add({ type: "warning", title: lacks });
      if (lacking.length === targets.length) {
        options?.onFailed?.();
        return;
      }
    }
    const refuses = ({
      environmentId,
      projectId,
    }: Pick<ScopedSettingsTarget, "environmentId" | "projectId">) =>
      lacking.some(
        (entry) => entry.environmentId === environmentId && entry.projectId === projectId,
      )
        ? lacks
        : null;
    run(
      environments,
      (current) =>
        planScopedSettingsPatch(
          scope,
          current,
          patch,
          { deviceOnly, refuses, ...(modelSource ? { modelSource } : {}) },
          m,
        ),
      options?.onFailed,
    );
  };
}

export function useClearScopedSettings() {
  const m = useMessages();
  const context = useOptionalSettingsScope();
  const run = useRunScopedPlan();
  return (keys: readonly ProjectScopedServerSettingKey[], field?: SettingField) => {
    if (context === null) return;
    run(context.environments, (current) =>
      planScopedSettingsClear(context.scope, current, keys, { field }, m),
    );
  };
}

export function useClearProjectOverrides() {
  const m = useMessages();
  const context = useOptionalSettingsScope();
  const run = useRunScopedPlan();
  return (
    entries: readonly ProjectOverrideEntry[],
    keys: readonly ProjectScopedServerSettingKey[],
    field?: SettingField,
  ) => {
    if (context === null) return;
    run(context.environments, (current) =>
      planProjectOverridesClear(current, entries, keys, field, m),
    );
  };
}

export function useScopedSettingsWriteAllowed() {
  const { connectedEnvironments } = useSettingsScope();
  const writable = useEnvironmentsWithScope(connectedEnvironments, AuthSettingsWriteScope);
  return (
    connectedEnvironments.length > 0 &&
    connectedEnvironments.every((target) => writable.has(target.environmentId))
  );
}
