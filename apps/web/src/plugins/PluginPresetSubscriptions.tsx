import type { EnvironmentId } from "@t3tools/contracts";

import { useConnectedEnvironmentIds } from "../state/environments";
import { useDevicePluginPreferenceValue } from "./usePluginPreference";
import { usePluginPresentation } from "./usePluginPresentation";

function PluginPresetSubscription({ environmentId }: { environmentId: EnvironmentId }) {
  const pluginId = useDevicePluginPreferenceValue(`next-task-preset-plugin:${environmentId}`);
  usePluginPresentation(pluginId ? environmentId : null);
  return null;
}

export function PluginPresetSubscriptions() {
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  return connectedEnvironmentIds.map((environmentId) => (
    <PluginPresetSubscription key={environmentId} environmentId={environmentId} />
  ));
}
