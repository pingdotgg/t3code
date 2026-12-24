import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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
  scopedSettingsAreMixed,
  type ScopedSettingsPatch,
  scopedSettingsSource,
  type ScopedSettingsTarget,
} from "@t3tools/client-runtime/state/scoped-server-settings";
import {
  type ProjectOverrideEntry,
  type SettingField,
} from "@t3tools/client-runtime/state/setting-inheritance";
import {
  createScopedSettingsWriter,
  type EnvironmentSettingsChange,
  saveEnvironmentSettingsWith,
  scopedSettingsSaveFailure,
} from "@t3tools/client-runtime/state/scoped-settings-writer";
import { useEnvironmentsWithScope } from "../../state/session";
import { readEnvironmentScope } from "../../state/session";
import { type M, useMessages, msg } from "gt-react";

import { persistClientSettingsPatch, useMergedSettings } from "../../hooks/useSettings";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readEnvironment } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { resolveVersionMismatch } from "../../versionSkew";
import { toastManager } from "../ui/toast";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import { targetsLackingModel } from "./useScopedModelAvailability";

const readSettings = (environmentId: EnvironmentId) =>
  readEnvironment(environmentId)?.serverConfig?.settings ?? null;
const saveScopedSettings = createScopedSettingsWriter({
  registry: appAtomRegistry,
  updateSettings: serverEnvironment.updateSettings,
  readSettings,
  hasScope: readEnvironmentScope,
  isServerCurrent: (serverVersion) => resolveVersionMismatch(serverVersion) === null,
});

/** One environment's save, for a row that shows its own error. */
export const saveEnvironmentSettings = (
  environmentId: EnvironmentId,
  change: EnvironmentSettingsChange,
  m: M,
) => saveEnvironmentSettingsWith(saveScopedSettings, readEnvironment(environmentId), change, m);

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

function useRunScopedPlan() {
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
    options?: { readonly onFailed?: () => void; readonly source?: ScopedSettingsTarget },
  ) => {
    const source = options?.source ?? target;
    const lacking = source && targets.length > 1 ? targetsLackingModel(targets, source, patch) : [];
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
      (current) => planScopedSettingsPatch(scope, current, patch, { deviceOnly, refuses }, m),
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
