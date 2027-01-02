import { useAtomValue } from "@effect/atom-react";
import {
  planEnvironmentPatches,
  type ScopedSettingsEnvironment,
} from "@t3tools/client-runtime/state/scoped-server-settings";
import {
  applyPendingScopedWrites,
  createSaveAlerts,
  createScopedSettingsWriter,
  type EnvironmentSettingsChange,
  pendingScopedWritesAtom,
  saveEnvironmentSettingsWith,
  type ScopedSettingsWriter,
  settingsWriteFailure,
} from "@t3tools/client-runtime/state/scoped-settings-writer";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";

import { m } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScopeDenied, serverEnvironment } from "../../state/server.ts";
import { showAlert } from "../../ui/uikit.ts";

const readPresentation = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environmentId);

const readEnvironment = (environmentId: EnvironmentId): ScopedSettingsEnvironment | null => {
  const found = readPresentation(environmentId);
  return found === undefined
    ? null
    : {
        environmentId,
        label: found.entry.target.label,
        connection: found.connection,
        serverConfig: found.serverConfig,
      };
};

/** Every settings write goes through this one queue, so none is built from older settings. */
const saveScopedSettings = createScopedSettingsWriter({
  registry: appAtomRegistry,
  updateSettings: serverEnvironment.updateSettings,
  readSettings: (environmentId) => readPresentation(environmentId)?.serverConfig?.settings ?? null,
  deniesScope: readEnvironmentScopeDenied,
});

/** One environment's save, for a row or form that shows its own error. */
export const saveEnvironmentSettings = (
  environmentId: EnvironmentId,
  change: EnvironmentSettingsChange,
) => saveEnvironmentSettingsWith(saveScopedSettings, readEnvironment(environmentId), change, m);

const alertFailure = createSaveAlerts((title, message) => showAlert(title, message));

/** For a form: resolves what to show when a save did not land, or null once all did. */
export const trySaveSettings = async (
  environments: Parameters<ScopedSettingsWriter>[0],
  plan: Parameters<ScopedSettingsWriter>[1],
  named?: boolean,
) =>
  settingsWriteFailure(
    await saveScopedSettings(environments, plan, m),
    named ?? environments.length > 1,
    m,
  );

/** Saves to each environment, and says what did not save. Resolves whether all of it did. */
export async function saveSettings(
  ...change: Parameters<typeof trySaveSettings>
): Promise<boolean> {
  const failure = await trySaveSettings(...change);
  if (failure !== null) alertFailure(failure);
  return failure === null;
}

/** Saves one environment's own setting, and says so when it did not take it. */
export const saveEnvironmentSetting = (
  environment: ScopedSettingsEnvironment,
  patch: ServerSettingsPatch,
) =>
  saveSettings([environment], (current) => planEnvironmentPatches(current, () => patch, m), true);

/** The environments with every settings page's unfinished saves already in them. */
export function useWithPendingSettings<T extends ScopedSettingsEnvironment>(
  environments: readonly T[],
): readonly T[] {
  return applyPendingScopedWrites(environments, useAtomValue(pendingScopedWritesAtom));
}
