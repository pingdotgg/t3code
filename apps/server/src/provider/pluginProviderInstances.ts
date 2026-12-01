import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
  type PluginManifest,
  type ProviderInstanceConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import { sha256Hex } from "@t3tools/shared/sha256";

const pluginInstancePattern = /^plugin_[a-f0-9]{40}$/;
const acpDriver = ProviderDriverKind.make("acpRegistry");
const openCodeDriver = ProviderDriverKind.make("opencode");
const defaultOpenCode = ProviderInstanceId.make(openCodeDriver);
const openRouterKey = ProviderInstanceEnvironmentVariableName.make("OPENROUTER_API_KEY");

export function withPluginProviderInstances(
  settings: ServerSettings,
  plugins: ReadonlyArray<PluginManifest>,
): ServerSettings {
  const providerInstances: Record<string, ProviderInstanceConfig> = {};

  // Stored provider preferences can be restored by re-enabling the plugin.
  for (const [id, instance] of Object.entries(settings.providerInstances)) {
    if (!pluginInstancePattern.test(id)) providerInstances[id] = instance;
  }

  for (const plugin of plugins) {
    for (const provider of plugin.contributes?.providers ?? []) {
      const digest = sha256Hex(`${plugin.id}\0${provider.id}`).slice(0, 40);
      const id = ProviderInstanceId.make(`plugin_${digest}`);
      const overrides = settings.providerInstances[id];
      const config =
        overrides?.config !== null && typeof overrides?.config === "object" ? overrides.config : {};
      providerInstances[id] = {
        enabled: true,
        displayName: provider.name,
        ...overrides,
        driver: acpDriver,
        config: {
          ...config,
          source: "local",
          commandPath: provider.command,
          commandArgs: provider.args ?? [],
        },
      };
    }
  }

  for (const plugin of plugins) {
    for (const binding of plugin.contributes?.providerTools?.openRouter ?? []) {
      const instance =
        providerInstances[binding.instanceId] ??
        (binding.instanceId === defaultOpenCode ? { driver: openCodeDriver } : undefined);
      if (instance?.driver !== openCodeDriver) continue;
      providerInstances[binding.instanceId] = {
        ...instance,
        environment: [
          ...(instance.environment ?? []).filter(({ name }) => name !== openRouterKey),
          { name: openRouterKey, value: binding.secret, sensitive: true },
        ],
      };
    }
  }

  const projectSettingsOverrides = { ...settings.projectSettingsOverrides };
  for (const [projectId, overrides] of Object.entries(projectSettingsOverrides)) {
    const instances = overrides?.providerInstances;
    if (!instances) continue;
    const inactiveIds = Object.keys(instances).filter(
      (id) => pluginInstancePattern.test(id) && !Object.hasOwn(providerInstances, id),
    );
    if (inactiveIds.length === 0) continue;
    const activeInstances = { ...instances };
    for (const id of inactiveIds) delete activeInstances[ProviderInstanceId.make(id)];
    projectSettingsOverrides[ProjectId.make(projectId)] = {
      ...overrides,
      providerInstances: activeInstances,
    };
  }

  return { ...settings, providerInstances, projectSettingsOverrides };
}
