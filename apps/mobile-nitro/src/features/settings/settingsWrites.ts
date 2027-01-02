import { environmentWriteFailure } from "@t3tools/client-runtime/environment-matrix";
import {
  createSettingsSaveQueue,
  saveScopedWrites,
  saveUnifiedSettings,
} from "@t3tools/client-runtime/settings-save-queue";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";

import { m } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import type { ScopedMobileSettingsTarget } from "./scopedServerSettings.ts";

/** Every save that sends a setting whole goes through this, so none is built from older settings. */
export const queueSettingsSave = createSettingsSaveQueue((environmentId) =>
  appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId)),
);

const persist = (environmentId: EnvironmentId, patch: ServerSettingsPatch) =>
  runAtomCommand(
    appAtomRegistry,
    serverEnvironment.updateSettings,
    { environmentId, input: { patch } },
    { reportFailure: false },
  );

/** Saves one patch, made from the settings of all the targets, to each; resolves like `saveSettingsWrites`. */
export async function saveUnifiedSettingsWrites(
  targets: ReadonlyArray<ScopedMobileSettingsTarget>,
  plan: (settings: ReadonlyArray<ServerSettings>) => ServerSettingsPatch,
) {
  return environmentWriteFailure(
    await saveUnifiedSettings(targets, plan, queueSettingsSave, persist),
    m,
  );
}

/** Resolves what to show when a write did not land, or null once all did. */
export async function saveSettingsWrites<Target extends ScopedMobileSettingsTarget>(
  targets: ReadonlyArray<Target>,
  plan: (targets: ReadonlyArray<Target>) => ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly patch: ServerSettingsPatch;
  }>,
) {
  const outcome = await saveScopedWrites(targets, plan, queueSettingsSave, persist);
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
