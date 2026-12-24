import { replanScopedWrite } from "@t3tools/client-runtime/scoped-settings";
import {
  createSettingsSaveQueue,
  droppedSettingKeys,
} from "@t3tools/client-runtime/settings-save-queue";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";

import { m as mNow } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import type { ScopedMobileSettingsTarget } from "./scopedServerSettings.ts";

/** Every save that sends a setting whole goes through this, so none is built from older settings. */
export const queueSettingsSave = createSettingsSaveQueue((environmentId) =>
  appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId)),
);

/**
 * Saves what `plan` makes of the targets, planned again from the newest settings when its turn
 * comes, so it never undoes a save made just before. Resolves to why the first one that failed did,
 * or null.
 */
export async function saveSettingsWrites<Target extends ScopedMobileSettingsTarget>(
  targets: ReadonlyArray<Target>,
  plan: (targets: ReadonlyArray<Target>) => ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly patch: ServerSettingsPatch;
  }>,
): Promise<string | null> {
  const writes = plan(targets);
  const results = await Promise.all(
    writes.map(async (write) => {
      const { environmentId } = write;
      let sent: { patch: ServerSettingsPatch; previous: ServerSettings } | null = null;
      const result = await queueSettingsSave(
        environmentId,
        (settings) => {
          const patch = replanScopedWrite(targets, plan, write, settings);
          sent = settings && { patch, previous: settings };
          return patch;
        },
        (patch) =>
          runAtomCommand(
            appAtomRegistry,
            serverEnvironment.updateSettings,
            { environmentId, input: { patch } },
            { reportFailure: false },
          ),
      );
      const dropped =
        result._tag !== "Failure" &&
        sent !== null &&
        droppedSettingKeys(sent, result.value).length > 0;
      return { environmentId, result, dropped };
    }),
  );
  for (const { environmentId, result, dropped } of results) {
    if (result._tag !== "Failure" && !dropped) continue;
    const cause = result._tag === "Failure" ? squashAtomCommandFailure(result) : null;
    const error = dropped
      ? mNow(msg("This environment does not support this setting. Update T3 Code on it."))
      : result._tag === "Failure" && isAtomCommandInterrupted(result)
        ? mNow(msg("The connection dropped before this finished."))
        : cause instanceof Error
          ? cause.message
          : mNow(msg("Could not save settings"));
    const environment = targets.find((target) => target.environment.environmentId === environmentId)
      ?.environment.label;
    return writes.length === 1 || environment === undefined
      ? error
      : mNow(msg`${{ environment }}: ${{ error }}`);
  }
  return null;
}
