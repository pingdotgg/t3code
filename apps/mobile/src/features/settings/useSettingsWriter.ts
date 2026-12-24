import { useAtomValue } from "@effect/atom-react";
import type { ScopedSettingsEnvironment } from "@t3tools/client-runtime/state/scoped-server-settings";
import {
  applyPendingScopedWrites,
  createScopedSettingsWriter,
  type EnvironmentSettingsChange,
  pendingScopedWritesAtom,
  saveEnvironmentSettingsWith,
  scopedSettingsSaveFailure,
  type ScopedSettingsWriter,
} from "@t3tools/client-runtime/state/scoped-settings-writer";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { getMessages, useMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";

const saveScopedSettings = createScopedSettingsWriter({
  registry: appAtomRegistry,
  updateSettings: serverEnvironment.updateSettings,
  readSettings: (environmentId) =>
    appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environmentId)?.serverConfig
      ?.settings ?? null,
  hasScope: readEnvironmentScope,
});

const readEnvironment = (environmentId: EnvironmentId): ScopedSettingsEnvironment | null => {
  const found = appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environmentId);
  return found === undefined
    ? null
    : {
        environmentId,
        label: found.entry.target.label,
        connection: found.connection,
        serverConfig: found.serverConfig,
      };
};

/** One environment's save, for a row or form that shows its own error. */
export const saveEnvironmentSettings = async (
  environmentId: EnvironmentId,
  change: EnvironmentSettingsChange,
) =>
  saveEnvironmentSettingsWith(
    saveScopedSettings,
    readEnvironment(environmentId),
    change,
    await getMessages(),
  );

/** For a form: resolves to what to show when the save failed somewhere, or null. */
export function useSettingsSave() {
  const m = useMessages();
  return async (
    environments: Parameters<ScopedSettingsWriter>[0],
    plan: Parameters<ScopedSettingsWriter>[1],
  ) => scopedSettingsSaveFailure(await saveScopedSettings(environments, plan, m), m);
}

/** Saves to each environment, and says which ones failed. Resolves whether all of them saved. */
export function useSettingsWriter() {
  const save = useSettingsSave();
  return async (...change: Parameters<typeof save>) => {
    const failure = await save(...change);
    if (failure !== null) Dialog.alert(failure.title, failure.description);
    return failure === null;
  };
}

/** The environments with every settings page's unfinished saves already in them. */
export function useWithPendingSettings<T extends ScopedSettingsEnvironment>(
  environments: readonly T[],
): readonly T[] {
  return applyPendingScopedWrites(environments, useAtomValue(pendingScopedWritesAtom));
}
