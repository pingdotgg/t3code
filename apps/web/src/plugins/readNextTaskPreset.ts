import type { EnvironmentId, ModelSelection } from "@t3tools/contracts";

import { readEnvironmentProviders } from "../state/environments";
import { readPresetDocument } from "./pluginModelPresetState";
import { readDevicePluginPreference } from "./usePluginPreference";
import { readEnabledPlugin } from "./usePluginPresentation";

export function readNextTaskPreset(environmentId: EnvironmentId): ModelSelection | null {
  const pluginId = readDevicePluginPreference(`next-task-preset-plugin:${environmentId}`);
  if (!pluginId) return null;
  const plugin = readEnabledPlugin(environmentId, pluginId);
  if (!plugin?.contributes?.composerModelPresets) return null;
  const preference = `composer-model-presets:${environmentId}:${plugin.id}`;
  const name = readDevicePluginPreference(`${preference}:next-task`);
  if (!name) return null;
  const { presets } = readPresetDocument(readDevicePluginPreference(preference));
  const selection = presets.find((preset) => preset.name === name)?.selection;
  if (!selection) return null;
  const provider = readEnvironmentProviders(environmentId)?.find(
    ({ instanceId }) => instanceId === selection.instanceId,
  );
  return provider?.enabled &&
    provider.availability !== "unavailable" &&
    provider.models.some(({ slug }) => slug === selection.model)
    ? selection
    : null;
}
