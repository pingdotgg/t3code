import {
  createScopedSettingsWriter,
  type EnvironmentSettingsChange,
  saveEnvironmentSettingsWith,
} from "@t3tools/client-runtime/state/scoped-settings-writer";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import type { MessageResolver } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { resolveVersionMismatch } from "../versionSkew";
import { readEnvironment } from "./environments";
import { serverEnvironment } from "./server";
import { readEnvironmentScope } from "./session";

/** Every write of a project's settings goes through here: a project's entry is replaced whole. */
export const saveScopedSettings = createScopedSettingsWriter({
  registry: appAtomRegistry,
  updateSettings: serverEnvironment.updateSettings,
  readSettings: (environmentId) => readEnvironment(environmentId)?.serverConfig?.settings ?? null,
  hasScope: readEnvironmentScope,
  isServerCurrent: (serverVersion) => resolveVersionMismatch(serverVersion) === null,
});

/** Saves to one environment, planning from its newest settings; `previous` is what it planned from. */
export const saveEnvironmentSettings = (
  environmentId: EnvironmentId,
  change: EnvironmentSettingsChange,
  m: MessageResolver,
) => saveEnvironmentSettingsWith(saveScopedSettings, readEnvironment(environmentId), change, m);
