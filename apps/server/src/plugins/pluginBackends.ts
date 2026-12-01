import { SecretProviderKind, type PluginManifest, type ServerSettings } from "@t3tools/contracts";

export function activePluginDeviceHostBindings(
  settings: ServerSettings,
  plugins: ReadonlyArray<PluginManifest>,
) {
  return (settings.pluginDeviceHosts ?? []).filter(({ pluginId, contributionId, host }) =>
    plugins
      .find(({ id }) => id === pluginId)
      ?.contributes?.deviceHosts?.some(
        ({ id, protocol }) => id === contributionId && protocol === host.kind,
      ),
  );
}

export function activePluginSecretProviderBindings(
  settings: ServerSettings,
  plugins: ReadonlyArray<PluginManifest>,
) {
  return (settings.pluginSecretProviders ?? []).filter(({ pluginId, contributionId, kind }) =>
    plugins
      .find(({ id }) => id === pluginId)
      ?.contributes?.secretProviders?.some(
        ({ id, protocol }) => id === contributionId && protocol === kind,
      ),
  );
}

export function configuredSecretProviders(
  settings: ServerSettings,
): ServerSettings["secretProviders"] {
  if (!settings.pluginSecretProviders?.length) return settings.secretProviders;
  return {
    ...Object.fromEntries(
      settings.pluginSecretProviders.map(({ id, label, kind, config }) => [
        id,
        { label, kind: SecretProviderKind.make(kind), config },
      ]),
    ),
    ...settings.secretProviders,
  };
}
