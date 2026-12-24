import { planEnvironmentPatches } from "@t3tools/client-runtime/state/scoped-server-settings";
import { createScopedSettingsWriter } from "@t3tools/client-runtime/state/scoped-settings-writer";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings, ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";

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
export async function saveEnvironmentSettings(
  environmentId: EnvironmentId,
  patchFor: (settings: ServerSettings) => ServerSettingsPatch,
  m: MessageResolver,
): Promise<
  AtomCommandResult<
    { readonly settings: ServerSettings; readonly previous: ServerSettings },
    unknown
  >
> {
  const environment = readEnvironment(environmentId);
  const { unavailableReason, savedEnvironments, failedEnvironments } = await saveScopedSettings(
    environment === null ? [] : [environment],
    (current) => planEnvironmentPatches(current, (_id, settings) => patchFor(settings), m),
    m,
  );
  const saved = savedEnvironments[0];
  if (saved?.result._tag === "Success") {
    return AsyncResult.success({ settings: saved.result.value, previous: saved.previous });
  }
  const failed = failedEnvironments[0];
  return failed?.result._tag === "Failure"
    ? AsyncResult.failure(failed.result.cause)
    : AsyncResult.failure(Cause.fail(new Error(failed?.message ?? unavailableReason ?? "")));
}
