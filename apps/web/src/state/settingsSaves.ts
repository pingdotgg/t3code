import { createSettingsSaveQueue } from "@t3tools/client-runtime/settings-save-queue";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { readEnvironment } from "./environments";

export const readServerSettings = (environmentId: EnvironmentId) =>
  readEnvironment(environmentId)?.serverConfig?.settings ?? null;

/** Every save that sends a project's overrides whole goes through this, so none is built from older settings. */
export const queueSettingsSave = createSettingsSaveQueue(readServerSettings);
