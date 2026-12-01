import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type PluginId,
  type PluginInstallation,
  type PluginSnapshot,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { pluginEnvironment } from "../rpc/plugins";
import { readEnvironment, useEnvironment } from "../state/environments";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";

const EMPTY_PLUGINS: readonly PluginInstallation[] = [];
const emptyPluginsAtom = Atom.make(AsyncResult.initial<PluginSnapshot>());

const pluginsAtom = (environmentId: EnvironmentId) =>
  pluginEnvironment.subscribe({ environmentId, input: { view: "enabled" } });

export function installedPluginSnapshot(result: AsyncResult.AsyncResult<PluginSnapshot, unknown>) {
  // A live stream keeps waiting for its next snapshot after emitting a successful value.
  return result._tag === "Success" ? result.value.installed : EMPTY_PLUGINS;
}

export function usePluginPresentation(environmentId: EnvironmentId | null) {
  const environment = useEnvironment(environmentId);
  const available =
    environment?.connection.phase === "connected" &&
    environment.serverConfig?.environment.capabilities.plugins === true;
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const result = useAtomValue(
    environmentId !== null && available && canRead ? pluginsAtom(environmentId) : emptyPluginsAtom,
  );
  return installedPluginSnapshot(result);
}

export function readPluginPresentation(environmentId: EnvironmentId) {
  const environment = readEnvironment(environmentId);
  if (
    environment?.connection.phase !== "connected" ||
    environment.serverConfig?.environment.capabilities.plugins !== true ||
    !readEnvironmentScope(environmentId, AuthOrchestrationReadScope)
  )
    return EMPTY_PLUGINS;
  const result = appAtomRegistry.get(pluginsAtom(environmentId));
  return installedPluginSnapshot(result);
}

export function readEnabledPlugin(environmentId: EnvironmentId, pluginId: PluginId) {
  return readPluginPresentation(environmentId).find(
    ({ enabled, manifest }) => enabled && manifest.id === pluginId,
  )?.manifest;
}
