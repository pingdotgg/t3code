import type { ScopedSettingsEnvironment } from "@t3tools/client-runtime/state/scoped-server-settings";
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
import { planEnvironmentPatches } from "@t3tools/client-runtime/state/scoped-server-settings";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { getMessages, msg, useMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScopeDenied } from "../../state/session";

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

const alertFailure = createSaveAlerts(async (title, message) => {
  const m = await getMessages();
  await new Promise<void>((resolve) => {
    const buttons = [{ text: m(msg("OK")), onPress: () => resolve() }];
    Dialog.alert(title, message, buttons, { onDismiss: resolve });
  });
});

/** For a form: resolves what to show when a save did not land, or null once all did. */
export function useSettingsSave() {
  const m = useMessages();
  return async (
    environments: Parameters<ScopedSettingsWriter>[0],
    plan: Parameters<ScopedSettingsWriter>[1],
    named?: boolean,
  ) =>
    settingsWriteFailure(
      await saveScopedSettings(environments, plan, m),
      named ?? environments.length > 1,
      m,
    );
}

/** Saves to each environment, and says what did not save. Resolves whether all of it did. */
export function useSettingsWriter() {
  const m = useMessages();
  const save = useSettingsSave();
  return async (...change: Parameters<typeof save>): Promise<boolean> => {
    const failure = await save(...change);
    if (failure !== null) {
      alertFailure({ title: m(msg("Could not save settings")), message: failure.message });
    }
    return failure === null;
  };
}

/** Saves one environment's own setting, and says so when it did not take it. */
export function useEnvironmentSettingSave() {
  const m = useMessages();
  const save = useSettingsWriter();
  return (environment: ScopedSettingsEnvironment, patch: ServerSettingsPatch) =>
    save([environment], (current) => planEnvironmentPatches(current, () => patch, m), true);
}

/** The environments with every settings page's unfinished saves already in them. */
export function useWithPendingSettings<T extends ScopedSettingsEnvironment>(
  environments: readonly T[],
): readonly T[] {
  return applyPendingScopedWrites(environments, useAtomValue(pendingScopedWritesAtom));
}
