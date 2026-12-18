import {
  initializeProviderClients,
  providerClients,
} from "@t3tools/client-runtime/provider-clients";
import {
  isProviderPreparationVariable,
  PROVIDER_PREPARATION_ENV,
  type ProviderDriverKind,
  type ServerProviderPlugin,
} from "@t3tools/contracts";
import {
  decodeBrowserProviderSelection,
  type BrowserProviderSelection,
  remoteWebEntry,
} from "@t3tools/plugin-api/browser-selection";
import type { ClientProviderPlugin } from "@t3tools/plugin-api/client";
import {
  contributedDriverKinds,
  planProviderOwnership,
  validateProviderPluginIdentity,
  validateProviderReleaseCompatibility,
  type BrowserProviderRelease,
  decodeProviderPluginSelection,
} from "@t3tools/plugin-api/release";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import type {
  ProviderClientDefinition,
  ProviderPreparationOption,
} from "@t3tools/provider-core/client";

import { decodePreparationOptions, isProviderClientDefinition } from "./clientDefinition";
import { isInstalledProviderEntry, loadHostRemote, resolveHostRemoteEntry } from "./host";

type RemoteLoader = (release: BrowserProviderRelease, index: number) => Promise<unknown>;

export function providerBrowserEntry(entry: string, pageHref: string): string {
  return resolveHostRemoteEntry(entry, pageHref);
}

const loadRemoteProvider: RemoteLoader = (release) =>
  loadHostRemote({
    entry: release.artifacts.web.entry,
    expose: release.artifacts.web.expose,
  });

export async function initializeInstalledProviderClients(
  input: unknown,
  loadRemote: RemoteLoader = loadRemoteProvider,
) {
  const selection = decodeBrowserProviderSelection(input);
  return initializeSelection(selection, (release, index) => {
    const { entry } = release.artifacts.web;
    if (
      !isInstalledProviderEntry(entry) &&
      (selection.format === 1 || remoteWebEntry(entry) === undefined)
    ) {
      throw new Error("Expected a verified or operator-selected browser artifact.");
    }
    return loadRemote(release, index);
  });
}

function preparationOptions(release: BrowserProviderRelease, plugin: ClientProviderPlugin) {
  const options = new Map<ProviderDriverKind, ProviderPreparationOption>();
  const declarations = (release.preparations ?? []).filter((item) => item.optIn);
  const exported = decodePreparationOptions(
    plugin.preparations === undefined ? [] : plugin.preparations,
    { onExcessProperty: "error" },
  );
  if (exported.length !== declarations.length) {
    throw new Error("The plugin exported a different preparation catalog.");
  }
  for (const { localId, ...option } of exported) {
    const declaration = declarations.find((item) => item.localId === localId);
    if (!declaration) throw new Error("The plugin exported an undeclared preparation.");
    const names = new Set([PROVIDER_PREPARATION_ENV]);
    for (const { name } of option.environmentFields ?? []) {
      if (!declaration.environmentNames.includes(name) || names.has(name.toUpperCase())) {
        throw new Error("The plugin exported an undeclared or reserved preparation field.");
      }
      names.add(name.toUpperCase());
    }
    for (const driverKind of declaration.driverKinds) {
      if (options.has(driverKind)) throw new Error("Ambiguous preparation for this driver.");
      options.set(driverKind, {
        pluginId: release.pluginId,
        ...option,
        ...(declaration.presets ? { presets: [] } : {}),
      });
    }
  }
  return options;
}

async function loadProviderClients(
  release: BrowserProviderRelease,
  index: number,
  loadRemote: RemoteLoader,
) {
  validateProviderReleaseCompatibility(release, providerHostCompatibility);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const remote = await Promise.race([
      loadRemote(release, index),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error("Provider artifact loading timed out.")),
          10_000,
        );
      }),
    ]);
    validateProviderPluginIdentity(remote, release, "web");
    const { providerPlugin } = remote as { readonly providerPlugin: ClientProviderPlugin };
    for (const { client } of providerPlugin.providers) {
      if (
        !isProviderClientDefinition(client) ||
        client.label.trim() === "" ||
        client.preparations !== undefined ||
        client.environmentFields?.some(({ name }) => isProviderPreparationVariable(name))
      ) {
        throw new Error(`Plugin '${release.pluginId}' exported an invalid provider client.`);
      }
    }
    return {
      providers: providerPlugin.providers,
      options: preparationOptions(release, providerPlugin),
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function initializeFederatedProviderClients(
  input: unknown,
  loadRemote: RemoteLoader = loadRemoteProvider,
): Promise<void> {
  return initializeSelection(
    decodeProviderPluginSelection(typeof input === "string" ? JSON.parse(input) : input),
    loadRemote,
  );
}

async function initializeSelection(selection: BrowserProviderSelection, loadRemote: RemoteLoader) {
  const original = providerClients.definitions;
  planProviderOwnership(
    selection,
    [],
    original.map(({ driverKind }) => driverKind),
  );
  const claimed = new Set(contributedDriverKinds(selection));
  const definitions: Array<{ readonly order: number; readonly client: ProviderClientDefinition }> =
    original.flatMap(({ preparations: _previous, ...client }, order) =>
      claimed.has(client.driverKind) ? [] : [{ order, client }],
    );
  const loaded = await Promise.all(
    selection.plugins.map(async ({ enabled, release }, index) => {
      if (!enabled) return;
      try {
        return await loadProviderClients(release, index, loadRemote);
      } catch (error) {
        console.error(
          `Provider plugin '${release.pluginId}' is unavailable; continuing without it.`,
          error,
        );
        return;
      }
    }),
  );
  const clients = [...definitions, ...loaded.flatMap((plugin) => plugin?.providers ?? [])];
  const fields = new Map(
    clients.map(({ client }) => [
      client.driverKind,
      new Set(client.environmentFields?.map(({ name }) => name.toUpperCase())),
    ]),
  );
  const preparations = new Map<ProviderDriverKind, ProviderPreparationOption[]>();
  const plugins = selection.plugins.map(({ release }, index): ServerProviderPlugin => {
    const plugin = loaded[index];
    const collidesWithClaimedField =
      plugin &&
      Array.from(plugin.options).some(([driverKind, option]) =>
        option.environmentFields?.some(({ name }) =>
          fields.get(driverKind)?.has(name.toUpperCase()),
        ),
      );
    if (collidesWithClaimedField) {
      console.error(`Provider plugin '${release.pluginId}' conflicts with an existing field.`);
    } else if (plugin) {
      const byId = new Map(plugin.providers.map(({ localId, client }) => [localId, client]));
      for (const provider of release.providers) {
        definitions.push({ order: provider.driverOrder, client: byId.get(provider.localId)! });
      }
      for (const [driverKind, option] of plugin.options) {
        for (const { name } of option.environmentFields ?? []) {
          fields.get(driverKind)?.add(name.toUpperCase());
        }
        preparations.set(driverKind, [...(preparations.get(driverKind) ?? []), option]);
      }
    }
    return {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      driverKinds: release.providers.map(({ driverKind }) => driverKind),
      available: plugin !== undefined && !collidesWithClaimedField,
    };
  });
  definitions.sort(
    (left, right) =>
      left.order - right.order ||
      (left.client.driverKind < right.client.driverKind
        ? -1
        : left.client.driverKind > right.client.driverKind
          ? 1
          : 0),
  );
  // Only the awaited startup commits the catalog; an artifact that misses its deadline cannot publish later.
  initializeProviderClients(
    definitions.map(({ client }) => {
      const options = preparations.get(client.driverKind);
      return options ? { ...client, preparations: options } : client;
    }),
    plugins,
  );
}
