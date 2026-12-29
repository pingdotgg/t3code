import {
  environmentWriteFailure,
  writeToEnvironments,
} from "@t3tools/client-runtime/environment-matrix";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";

import { m } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import type { ScopedMobileSettingsTarget } from "./scopedServerSettings.ts";

/** Resolves what to show when a write did not land, or null once all did. */
export async function saveSettingsWrites(
  targets: ReadonlyArray<ScopedMobileSettingsTarget>,
  writes: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly patch: ServerSettingsPatch;
  }>,
) {
  const environments = writes.map(({ environmentId, patch }) => ({
    environmentId,
    label:
      targets.find(({ environment }) => environment.environmentId === environmentId)?.environment
        .label ?? environmentId,
    patch,
  }));
  const outcome = await writeToEnvironments(environments, ({ environmentId, patch }) =>
    runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch } },
      { reportFailure: false },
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
