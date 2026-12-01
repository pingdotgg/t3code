import {
  pluginContributionScopes,
  type PluginClientManifest,
  type PluginManifest,
  type PluginSnapshot,
} from "@t3tools/contracts";

import * as Stream from "effect/Stream";

const manifests = new WeakMap<PluginManifest, PluginClientManifest>();
const catalogs = new WeakMap<PluginSnapshot["catalog"], PluginSnapshot["catalog"]>();
const installations = new WeakMap<PluginSnapshot["installed"], PluginSnapshot["installed"]>();

const publicManifest = (manifest: PluginManifest): PluginClientManifest => {
  const cached = manifests.get(manifest);
  if (cached) return cached;
  const { contributes, ...metadata } = manifest;
  const activationScopes = pluginContributionScopes(manifest);
  const {
    providers: _providers,
    automation: _automation,
    providerTools,
    ...publicContributions
  } = contributes ?? {};
  const providerFlags = {
    ...(providerTools?.accountSync ? { accountSync: true as const } : {}),
    ...(providerTools?.crossProviderSkills ? { crossProviderSkills: true as const } : {}),
  };
  const visible = {
    ...publicContributions,
    ...(Object.keys(providerFlags).length ? { providerTools: providerFlags } : {}),
  };
  const projected = {
    ...metadata,
    ...(activationScopes.length ? { activationScopes } : {}),
    ...(Object.keys(visible).length ? { contributes: visible } : {}),
  };
  manifests.set(manifest, projected);
  return projected;
};

export const pluginSnapshotForClient = ({ installed, catalog }: PluginSnapshot): PluginSnapshot => {
  let publicCatalog = catalogs.get(catalog);
  if (!publicCatalog) {
    publicCatalog = catalog.map(publicManifest);
    catalogs.set(catalog, publicCatalog);
  }
  let publicInstalled = installations.get(installed);
  if (!publicInstalled) {
    publicInstalled = installed.map((entry) => ({
      ...entry,
      manifest: publicManifest(entry.manifest),
    }));
    installations.set(installed, publicInstalled);
  }
  return { catalog: publicCatalog, installed: publicInstalled };
};

const emptyCatalog: PluginSnapshot["catalog"] = [];

export const pluginSnapshotsForClient = <E, R>(
  changes: Stream.Stream<PluginSnapshot, E, R>,
  view: "enabled" | undefined,
) =>
  (view === "enabled"
    ? changes.pipe(
        Stream.map(({ installed }) => ({
          catalog: emptyCatalog,
          installed: installed.filter(({ enabled }) => enabled),
        })),
        Stream.changesWith(
          (previous, next) =>
            previous.installed.length === next.installed.length &&
            previous.installed.every((entry, index) => entry === next.installed[index]),
        ),
      )
    : changes
  ).pipe(Stream.map(pluginSnapshotForClient));
