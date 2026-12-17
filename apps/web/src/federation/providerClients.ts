import {
  initializeProviderClients,
  providerClients,
} from "@t3tools/client-runtime/provider-clients";
import type { ServerProviderPlugin } from "@t3tools/contracts";
import type { ClientProviderPlugin } from "@t3tools/plugin-api/client";
import {
  decodeProviderPluginSelection,
  planProviderOwnership,
  validateProviderPluginIdentity,
  validateProviderReleaseCompatibility,
  type ProviderPluginRelease,
} from "@t3tools/plugin-api/release";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import type { ProviderClientDefinition } from "@t3tools/provider-core/client";

import { isProviderClientDefinition } from "./clientDefinition";
import { loadHostRemote, resolveHostRemoteEntry } from "./host";

type RemoteLoader = (release: ProviderPluginRelease, index: number) => Promise<unknown>;

export function providerBrowserEntry(entry: string, pageHref: string): string {
  return resolveHostRemoteEntry(entry, pageHref);
}

const loadRemoteProvider: RemoteLoader = (release) =>
  loadHostRemote({
    entry: release.artifacts.web.entry,
    expose: release.artifacts.web.expose,
  });

async function loadProviderClients(
  release: ProviderPluginRelease,
  index: number,
  loadRemote: RemoteLoader,
): Promise<ClientProviderPlugin> {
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
      if (!isProviderClientDefinition(client) || client.label.trim() === "") {
        throw new Error(`Plugin '${release.pluginId}' exported an invalid provider client.`);
      }
    }
    return providerPlugin;
  } finally {
    clearTimeout(timeout);
  }
}

export async function initializeFederatedProviderClients(
  input: unknown,
  loadRemote: RemoteLoader = loadRemoteProvider,
): Promise<void> {
  const selection = decodeProviderPluginSelection(
    typeof input === "string" ? JSON.parse(input) : input,
  );
  const original = providerClients.definitions;
  planProviderOwnership(
    selection,
    [],
    original.map(({ driverKind }) => driverKind),
  );
  const claimed = new Set(
    selection.plugins.flatMap(({ release }) =>
      release.providers.map(({ driverKind }) => driverKind),
    ),
  );
  const definitions: Array<{ readonly order: number; readonly client: ProviderClientDefinition }> =
    original.flatMap((client, order) =>
      claimed.has(client.driverKind) ? [] : [{ order, client }],
    );
  const plugins = await Promise.all(
    selection.plugins.map(async ({ enabled, release }, index): Promise<ServerProviderPlugin> => {
      let available = false;
      if (enabled) {
        try {
          const loaded = await loadProviderClients(release, index, loadRemote);
          const byId = new Map(
            loaded.providers.map((provider) => [provider.localId, provider.client]),
          );
          for (const provider of release.providers) {
            definitions.push({ order: provider.driverOrder, client: byId.get(provider.localId)! });
          }
          available = true;
        } catch (error) {
          console.error(
            `Provider plugin '${release.pluginId}' is unavailable; continuing without it.`,
            error,
          );
        }
      }
      return {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        hostApiVersion: release.hostApiVersion,
        driverKinds: release.providers.map(({ driverKind }) => driverKind),
        available,
      };
    }),
  );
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
    definitions.map(({ client }) => client),
    plugins,
  );
}
