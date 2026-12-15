import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  defaultInstanceIdForDriver,
  type EnvironmentId,
  type ServerProvider,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react-native";

import { m } from "../../i18n/forkMessages";
import { appAtomRegistry } from "../../state/atom-registry";
import { phoneServerSettingsAtom } from "../../state/phone-server-settings";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { inspectDeviceRuntime, requireDeviceRuntime } from "../device-runtime/device-runtime";

export function phoneSignInNeeded(provider: ServerProvider) {
  return (
    provider.enabled &&
    provider.installed &&
    (provider.driver === "claudeAgent" || provider.driver === "codex") &&
    provider.instanceId === defaultInstanceIdForDriver(provider.driver) &&
    provider.auth.status === "unauthenticated"
  );
}

export async function refreshPhoneProviders(environmentId: EnvironmentId) {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.refreshProviders,
    {
      environmentId,
      input: { refreshModels: true, reloadSecrets: true },
    },
    { reportFailure: false },
  );
  if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
}

/** Only the local, default apt installation belongs to the phone installer. */
export async function updatePhoneClaude(
  environmentId: EnvironmentId,
  provider: Pick<ServerProvider, "driver" | "instanceId">,
) {
  if (
    provider.driver !== "claudeAgent" ||
    provider.instanceId !== defaultInstanceIdForDriver(provider.driver) ||
    appAtomRegistry.get(phoneServerSettingsAtom)?.environmentId !== environmentId
  )
    return false;
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  const instance = config?.settings.providerInstances[provider.instanceId];
  const options = instance?.config;
  if (
    !config ||
    config.managedPolicy ||
    (options &&
      typeof options === "object" &&
      "binaryPath" in options &&
      options.binaryPath &&
      options.binaryPath !== "claude")
  )
    return false;
  if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) {
    throw new Error(m(msg("This connection does not have permission to manage the environment.")));
  }
  const previous = config.providers.find(
    (entry) => entry.instanceId === provider.instanceId,
  )?.version;
  await requireDeviceRuntime().installProvider("upgrade-claude-code");
  await refreshPhoneProviders(environmentId);
  const { claudeVersion } = await inspectDeviceRuntime();
  if (!claudeVersion || previous === claudeVersion) throw new Error(m(msg("Update unchanged")));
  return true;
}
