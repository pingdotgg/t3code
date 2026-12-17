import {
  type AssetResource,
  type ExternalEditorDescriptor,
  mergeExternalEditors,
  type PluginDescriptor,
  type PluginEditorDescriptor,
  type PluginId,
  type PluginPanelDescriptor,
  type PluginPanelId,
  type PluginPanelLocation,
  type PluginRelativePath,
  type ServerConfig,
} from "@t3tools/contracts";

export const EMPTY_PLUGINS: ReadonlyArray<PluginDescriptor> = [];
export const EMPTY_PLUGIN_EDITORS: ReadonlyArray<PluginEditorDescriptor> = [];
const EMPTY_PLUGIN_PANELS: ReadonlyArray<PluginPanelDescriptor> = [];

export function collectEnabledPluginPanels(
  plugins: ReadonlyArray<PluginDescriptor> | undefined,
  location?: PluginPanelLocation,
): ReadonlyArray<PluginPanelDescriptor> {
  if (plugins === undefined || plugins.length === 0) {
    return EMPTY_PLUGIN_PANELS;
  }
  const panels: Array<PluginPanelDescriptor> = [];
  for (const plugin of plugins) {
    if (!plugin.enabled) continue;
    for (const panel of plugin.panels) {
      if (location === undefined || panel.location === location) {
        panels.push(panel);
      }
    }
  }
  return panels;
}

export function collectEnabledPluginEditors(
  plugins: ReadonlyArray<PluginDescriptor> | undefined,
): ReadonlyArray<PluginEditorDescriptor> {
  if (plugins === undefined || plugins.length === 0) {
    return EMPTY_PLUGIN_EDITORS;
  }
  const editors: Array<PluginEditorDescriptor> = [];
  for (const plugin of plugins) {
    if (!plugin.enabled) continue;
    editors.push(...plugin.editors);
  }
  return editors;
}

export function mergeServerExternalEditors(
  config: Pick<ServerConfig, "pluginEditors"> | null | undefined,
): ReadonlyArray<ExternalEditorDescriptor> {
  return mergeExternalEditors(config?.pluginEditors);
}

export function findPluginById(
  plugins: ReadonlyArray<PluginDescriptor> | undefined,
  pluginId: PluginId,
): PluginDescriptor | undefined {
  return plugins?.find((plugin) => plugin.id === pluginId);
}

export function findPluginPanel(
  plugins: ReadonlyArray<PluginDescriptor> | undefined,
  pluginId: PluginId,
  panelId: PluginPanelId,
):
  | {
      readonly plugin: PluginDescriptor;
      readonly panel: PluginPanelDescriptor;
    }
  | undefined {
  const plugin = findPluginById(plugins, pluginId);
  if (plugin === undefined || !plugin.enabled) {
    return undefined;
  }
  const panel = plugin.panels.find((candidate) => candidate.id === panelId);
  return panel === undefined ? undefined : { plugin, panel };
}

export function pluginAssetResource(
  pluginId: PluginId,
  relativePath: PluginRelativePath,
): AssetResource {
  return {
    _tag: "plugin-asset",
    pluginId,
    path: relativePath,
  };
}
