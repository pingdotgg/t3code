import { createSettingsSaveQueue } from "@t3tools/client-runtime/settings-save-queue";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "./server";

export const readServerSettings = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(serverEnvironment.latestSettingsAtom(environmentId));

/** Every save that sends a project's overrides whole goes through this, so none is built from older settings. */
export const queueSettingsSave = createSettingsSaveQueue(
  readServerSettings,
  (environmentId, onPush) =>
    appAtomRegistry.subscribe(serverEnvironment.latestSettingsAtom(environmentId), onPush),
);
