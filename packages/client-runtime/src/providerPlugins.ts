import {
  isProviderPreparationVariable,
  type ProviderInstanceConfig,
  type ProviderDriverKind,
  type ManagedPolicySummary,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerProviderPlugin,
} from "@t3tools/contracts";
import { mSource, msg, type M } from "gt-i18n";

let clientPlugins: ReadonlyArray<ServerProviderPlugin> = Object.freeze([]);

export const getProviderPluginClients = () => clientPlugins;

export function initializeProviderPluginClients(plugins: ReadonlyArray<ServerProviderPlugin>) {
  clientPlugins = Object.freeze(
    plugins.map((plugin) =>
      Object.freeze({ ...plugin, driverKinds: Object.freeze([...plugin.driverKinds]) }),
    ),
  );
}

export function providerPluginUnavailableReason(
  driverKind: string,
  serverPlugins: ReadonlyArray<ServerProviderPlugin> | undefined,
  clients: ReadonlyArray<ServerProviderPlugin> = clientPlugins,
  resolve: M = mSource,
): string | undefined {
  const remote = serverPlugins?.filter((plugin) =>
    plugin.driverKinds.some((driver) => driver === driverKind),
  );
  const local = clients.filter((plugin) =>
    plugin.driverKinds.some((driver) => driver === driverKind),
  );
  if (local.length === 0 && (!remote || remote.length === 0)) return undefined;
  if (local.length !== 1 || !local[0]!.available) {
    return resolve(msg`This provider's plugin is unavailable in this client.`);
  }
  if (remote?.length !== 1 || !remote[0]!.available) {
    return resolve(msg`This provider's plugin is unavailable on this device.`);
  }
  const selected = local[0]!;
  const announced = remote[0]!;
  if (
    selected.pluginId !== announced.pluginId ||
    selected.releaseId !== announced.releaseId ||
    selected.hostApiVersion !== announced.hostApiVersion ||
    selected.driverKinds.length !== announced.driverKinds.length ||
    !selected.driverKinds.every((driver) => announced.driverKinds.includes(driver))
  ) {
    return resolve(msg`The client and device need the same provider plugin release.`);
  }
  return undefined;
}

export function providerPreparationPresetChoices(
  plugins: ReadonlyArray<ServerProviderPlugin> | undefined,
  instance: ProviderInstanceConfig,
) {
  if (
    instance.driver === "codex" &&
    instance.config !== null &&
    typeof instance.config === "object" &&
    "setupMode" in instance.config &&
    instance.config.setupMode === "managed"
  )
    return [];
  return (plugins ?? []).flatMap((plugin) =>
    plugin.available
      ? (plugin.preparationPresets ?? []).flatMap((presets) =>
          !presets.driverKinds.includes(instance.driver)
            ? []
            : presets.choices.map(({ id, label }) => ({
                value: plugin.pluginId + "#" + id,
                label: plugin.pluginId + " · " + label,
              })),
        )
      : [],
  );
}

export function isProviderPreparationLocked(
  policy: ManagedPolicySummary | undefined,
  driver: ProviderDriverKind,
) {
  const environmentPrefix = "environment.";
  return (
    policy?.limits?.providers?.lockedInstanceFields?.[driver]?.some(
      (field) =>
        field === "environment" ||
        (field.startsWith(environmentPrefix) &&
          isProviderPreparationVariable(field.slice(environmentPrefix.length))),
    ) ?? false
  );
}

function parkProvider<Provider extends { readonly driver: string }>(
  provider: Provider,
  plugins: ReadonlyArray<ServerProviderPlugin> | undefined,
  clients: ReadonlyArray<ServerProviderPlugin>,
): Provider {
  const reason = providerPluginUnavailableReason(provider.driver, plugins, clients);
  return reason === undefined
    ? provider
    : {
        ...provider,
        availability: "unavailable",
        unavailableReason: reason,
        enabled: false,
        installed: false,
        status: "disabled",
        message: reason,
      };
}

export function applyProviderPluginCompatibility(
  config: ServerConfig,
  clients: ReadonlyArray<ServerProviderPlugin> = clientPlugins,
): ServerConfig {
  let changed = false;
  const providers = config.providers.map((provider) => {
    const next = parkProvider(provider, config.providerPlugins, clients);
    changed ||= next !== provider;
    return next;
  });
  return changed ? { ...config, providers } : config;
}

export function adaptProviderPluginConfigEvent(
  plugins: ReadonlyArray<ServerProviderPlugin> | undefined,
  event: ServerConfigStreamEvent,
  clients: ReadonlyArray<ServerProviderPlugin>,
): readonly [ReadonlyArray<ServerProviderPlugin> | undefined, ServerConfigStreamEvent] {
  switch (event.type) {
    case "snapshot":
      return [
        event.config.providerPlugins,
        { ...event, config: applyProviderPluginCompatibility(event.config, clients) },
      ];
    case "providerStatuses":
      return [
        plugins,
        {
          ...event,
          payload: {
            providers: event.payload.providers.map((provider) =>
              parkProvider(provider, plugins, clients),
            ),
          },
        },
      ];
    case "providerStatusDeltas":
      return [
        plugins,
        {
          ...event,
          payload: {
            providers: event.payload.providers.map((provider) =>
              parkProvider(provider, plugins, clients),
            ),
          },
        },
      ];
    default:
      return [plugins, event];
  }
}
