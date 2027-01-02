import { useGT, useMessages } from "gt-react-native";
import { environmentWriteFailure } from "@t3tools/client-runtime/environment-matrix";
import {
  createSettingsSaveQueue,
  saveScopedWrites,
  saveUnifiedSettings,
} from "@t3tools/client-runtime/settings-save-queue";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";

import { appAtomRegistry } from "../../state/atom-registry";
import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { ScopedMobileSettingsTarget } from "./settings-scoped-server";

/** Every save that sends a setting whole goes through this, so none is built from older settings. */
export const queueSettingsSave = createSettingsSaveQueue((environmentId) =>
  appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId)),
);

type SettingsPlan = (targets: readonly ScopedMobileSettingsTarget[]) => readonly {
  readonly environmentId: EnvironmentId;
  readonly patch: ServerSettingsPatch;
}[];

function useSaveWrites() {
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "environment settings update",
    reportFailure: true,
  });
  const persist = (environmentId: EnvironmentId, patch: ServerSettingsPatch) =>
    updateSettings({ environmentId, input: { patch } });
  return {
    scoped: (targets: readonly ScopedMobileSettingsTarget[], plan: SettingsPlan) =>
      saveScopedWrites(targets, plan, queueSettingsSave, persist),
    unified: (
      targets: readonly ScopedMobileSettingsTarget[],
      plan: (settings: readonly ServerSettings[]) => ServerSettingsPatch,
    ) => saveUnifiedSettings(targets, plan, queueSettingsSave, persist),
  };
}

/** For a form: resolves what to show when a write did not land, or null once all did. */
export function useSettingsSave() {
  const m = useMessages();
  const { scoped } = useSaveWrites();
  return async (targets: readonly ScopedMobileSettingsTarget[], plan: SettingsPlan) =>
    environmentWriteFailure(await scoped(targets, plan), m)?.message ?? null;
}

function useReportFailures() {
  const gt = useGT();
  const m = useMessages();
  return async (saving: ReturnType<typeof saveScopedWrites>) => {
    const { failed } = await saving;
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

/** Saves to each environment and resolves to whether all of them took it. */
export function useSettingsWriter() {
  const { scoped } = useSaveWrites();
  const report = useReportFailures();
  return (targets: readonly ScopedMobileSettingsTarget[], plan: SettingsPlan) =>
    report(scoped(targets, plan));
}

/** Saves one patch, made from the settings of all the environments, to each of them. */
export function useUnifiedSettingsWriter() {
  const { unified } = useSaveWrites();
  const report = useReportFailures();
  return (...args: Parameters<typeof unified>) => report(unified(...args));
}
