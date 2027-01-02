import { environmentWriteFailure } from "@t3tools/client-runtime/environment-matrix";
import {
  createSettingsSaveQueue,
  createSettingsSaveReporter,
  saveScopedWrites,
} from "@t3tools/client-runtime/settings-save-queue";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";

import { environmentCatalog } from "../../state/environmentCatalog.ts";
import { m } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { showAlert } from "../../ui/uikit.ts";
import type { ScopedMobileSettingsTarget } from "./scopedServerSettings.ts";

/** Every save that sends a setting whole goes through this, so none is built from older settings. */
export const queueSettingsSave = createSettingsSaveQueue((environmentId) =>
  appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId)),
);

const reportSave = createSettingsSaveReporter((message) =>
  showAlert(m(msg("Could not save settings")), message),
);

/** Saves one environment's own setting, and says so when it did not take it. */
export async function saveEnvironmentSetting(
  environment: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly settings: ServerSettings;
  },
  patch: ServerSettingsPatch,
): Promise<void> {
  const { environmentId, label, settings: previous } = environment;
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    { environmentId, input: { patch } },
    { reportFailure: false },
  );
  reportSave({ label, previous, patch }, result, m);
}

/** Resolves what to show when a write did not land, or null once all did. */
export async function saveSettingsWrites<Target extends ScopedMobileSettingsTarget>(
  targets: ReadonlyArray<Target>,
  plan: (targets: ReadonlyArray<Target>) => ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly patch: ServerSettingsPatch;
  }>,
) {
  const outcome = await saveScopedWrites(
    targets,
    plan,
    queueSettingsSave,
    appAtomRegistry,
    serverEnvironment.settingsValueAtom,
    environmentCatalog.sessionGenerationAtom,
    (environmentId, patch) =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        { environmentId, input: { patch } },
        { reportFailure: false },
      ),
  );
  const failure = environmentWriteFailure(outcome, m);
  // A write to one of several selected environments, such as revoking an approval, names it.
  const [only] = [...outcome.saved, ...outcome.failed.map(({ environment }) => environment)];
  return failure !== null &&
    only !== undefined &&
    outcome.saved.length + outcome.failed.length === 1 &&
    targets.some(({ environment }) => environment.environmentId !== only.environmentId)
    ? { ...failure, message: `${only.label}: ${failure.message}` }
    : failure;
}
