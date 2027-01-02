import { msg, useGT, useMessages } from "gt-react-native";
import { environmentWriteFailure } from "@t3tools/client-runtime/environment-matrix";
import {
  createSettingsSaveQueue,
  createSettingsSaveReporter,
  saveScopedWrites,
} from "@t3tools/client-runtime/settings-save-queue";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../state/atom-registry";
import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { SettingsTarget } from "./settings-environment-filter";
import type { ScopedMobileSettingsTarget } from "./settings-scoped-server";

/** Every save that sends a setting whole goes through this, so none is built from older settings. */
export const queueSettingsSave = createSettingsSaveQueue((environmentId) =>
  appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId)),
);

const reportSave = createSettingsSaveReporter(
  (message, m) =>
    new Promise<void>((resolve) => {
      const buttons = [{ text: m(msg("OK")), onPress: () => resolve() }];
      Dialog.alert(m(msg("Could not save settings")), message, buttons, { onDismiss: resolve });
    }),
);

/** Saves one environment's own setting, and says so when it did not take it. */
export function useEnvironmentSettingSave(commandLabel: string) {
  const m = useMessages();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: commandLabel,
    reportFailure: false,
  });
  return async (environment: SettingsTarget, patch: ServerSettingsPatch) => {
    const { environmentId, label, serverConfig } = environment;
    const result = await updateSettings({ environmentId, input: { patch } });
    reportSave({ label, previous: serverConfig.settings, patch }, result, m);
  };
}

type SettingsPlan = (targets: readonly ScopedMobileSettingsTarget[]) => readonly {
  readonly environmentId: EnvironmentId;
  readonly patch: ServerSettingsPatch;
}[];

function useSaveWrites() {
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "environment settings update",
    reportFailure: true,
  });
  return (targets: readonly ScopedMobileSettingsTarget[], plan: SettingsPlan) =>
    saveScopedWrites(
      targets,
      plan,
      queueSettingsSave,
      appAtomRegistry,
      serverEnvironment.settingsValueAtom,
      environmentCatalog.sessionGenerationAtom,
      (environmentId, patch) => updateSettings({ environmentId, input: { patch } }),
    );
}

/** For a form: resolves what to show when a write did not land, or null once all did. */
export function useSettingsSave() {
  const m = useMessages();
  const saveWrites = useSaveWrites();
  return async (targets: readonly ScopedMobileSettingsTarget[], plan: SettingsPlan) =>
    environmentWriteFailure(await saveWrites(targets, plan), m)?.message ?? null;
}

/** Saves to each environment and resolves to whether all of them took it. */
export function useSettingsWriter() {
  const gt = useGT();
  const m = useMessages();
  const saveWrites = useSaveWrites();
  return async (targets: readonly ScopedMobileSettingsTarget[], plan: SettingsPlan) => {
    const { failed } = await saveWrites(targets, plan);
    // An interrupted write has neither; the lost connection already shows.
    const failures = failed.filter(({ error, refused }) => refused || error !== undefined);
    if (failures.length > 0) {
      Dialog.alert(
        gt`Could not save settings`,
        failures
          .map(
            ({ environment, reason }) =>
              gt`${{ environment: environment.label }}: ${{ error: reason(m) }}`,
          )
          .join("\n\n"),
      );
    }
    return failed.length === 0;
  };
}
