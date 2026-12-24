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
  const outcome = await writeToEnvironments(
    writes.map(({ environmentId, patch }) => ({
      environmentId,
      label:
        targets.find(({ environment }) => environment.environmentId === environmentId)?.environment
          .label ?? environmentId,
      patch,
    })),
    ({ environmentId, patch }) =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        { environmentId, input: { patch } },
        { reportFailure: false },
      ),
  );
  return environmentWriteFailure(outcome, m);
}
