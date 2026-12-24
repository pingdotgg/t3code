import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";

import { m as mNow } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import type { ScopedMobileSettingsTarget } from "./scopedServerSettings.ts";

/** Saves to each environment. Resolves to why the first one that failed did, or null. */
export async function saveSettingsWrites(
  targets: ReadonlyArray<ScopedMobileSettingsTarget>,
  writes: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly patch: ServerSettingsPatch;
  }>,
): Promise<string | null> {
  const results = await Promise.all(
    writes.map(async ({ environmentId, patch }) => ({
      environmentId,
      result: await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        { environmentId, input: { patch } },
        { reportFailure: false },
      ),
    })),
  );
  for (const { environmentId, result } of results) {
    if (result._tag !== "Failure") continue;
    const cause = squashAtomCommandFailure(result);
    const error = isAtomCommandInterrupted(result)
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
