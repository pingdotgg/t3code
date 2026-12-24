import {
  environmentWriteFailure,
  writeToEnvironments,
} from "@t3tools/client-runtime/environment-matrix";
import { replanScopedWrite } from "@t3tools/client-runtime/scoped-settings";
import { createSettingsSaveQueue } from "@t3tools/client-runtime/settings-save-queue";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";

import { m } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import type { ScopedMobileSettingsTarget } from "./scopedServerSettings.ts";

interface SettingsWrite {
  readonly environmentId: EnvironmentId;
  readonly patch: ServerSettingsPatch;
}

/** Every save that sends a setting whole goes through this, so none is built from older settings. */
export const queueSettingsSave = createSettingsSaveQueue((environmentId) =>
  appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId)),
);

/**
 * Resolves what to show when a write did not land, or null once all did. Writes given as a function
 * are planned again when the save's turn comes, on the newest settings.
 */
export async function saveSettingsWrites<Target extends ScopedMobileSettingsTarget>(
  targets: ReadonlyArray<Target>,
  writes:
    | ReadonlyArray<SettingsWrite>
    | ((targets: ReadonlyArray<Target>) => ReadonlyArray<SettingsWrite>),
) {
  const plan = typeof writes === "function" ? writes : () => writes;
  const environments = plan(targets).map((write) => ({
    ...write,
    label:
      targets.find(({ environment }) => environment.environmentId === write.environmentId)
        ?.environment.label ?? write.environmentId,
  }));
  const outcome = await writeToEnvironments(environments, (write) =>
    queueSettingsSave(
      write.environmentId,
      (settings) => replanScopedWrite(targets, plan, write, settings),
      (patch) =>
        runAtomCommand(
          appAtomRegistry,
          serverEnvironment.updateSettings,
          { environmentId: write.environmentId, input: { patch } },
          { reportFailure: false },
        ),
    ),
  );
  const failure = environmentWriteFailure(outcome, m);
  // A write to one of several selected environments, such as revoking an approval, names it.
  const [only] = environments;
  return failure !== null &&
    only !== undefined &&
    environments.length === 1 &&
    targets.some(({ environment }) => environment.environmentId !== only.environmentId)
    ? { ...failure, message: `${only.label}: ${failure.message}` }
    : failure;
}
