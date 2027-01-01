import { createSettingsSaveQueue } from "@t3tools/client-runtime/settings-save-queue";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";

import { readEnvironment } from "../../state/environments";

export const readSavedSettings = (environmentId: EnvironmentId) =>
  readEnvironment(environmentId)?.serverConfig?.settings ?? null;

/** Every save that changes a project's override entry goes through this, so none is built from older settings. */
export const queueSettingsSave = createSettingsSaveQueue(readSavedSettings);

/** The newest settings once the saves queued so far have finished, or null when none are loaded. */
export async function readQueuedSettings(environmentId: EnvironmentId) {
  let newest: ServerSettings | null = null;
  await queueSettingsSave(
    environmentId,
    (settings) => {
      newest = settings;
      return {};
    },
    async () => ({ _tag: "Read" }),
  );
  return newest as ServerSettings | null;
}
