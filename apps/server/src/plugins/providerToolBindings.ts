import type { PluginManifest, ServerSettings } from "@t3tools/contracts";

type Bindings = NonNullable<ServerSettings["pluginProviderTools"]>;

export function activeCatalogProviderToolBindings(
  bindings: Bindings,
  enabledPlugins: ReadonlyArray<PluginManifest>,
  enabledCatalogIds: ReadonlySet<string>,
  policy: { readonly openRouterAllowed: boolean; readonly direnvAllowed: boolean },
): Bindings {
  const active: Record<string, Bindings[string]> = {};
  for (const { id, contributes } of enabledPlugins) {
    if (!enabledCatalogIds.has(id) || !Object.hasOwn(bindings, id)) continue;
    const declared = contributes?.providerTools;
    if (declared === undefined) continue;
    const binding = bindings[id]!;
    active[id] = {
      ...(policy.openRouterAllowed &&
      declared.openRouter !== undefined &&
      binding.openRouter !== undefined
        ? { openRouter: binding.openRouter }
        : {}),
      ...(declared.accountPools !== undefined && binding.accountPools !== undefined
        ? { accountPools: binding.accountPools }
        : {}),
      ...(declared.roles !== undefined && binding.roles !== undefined
        ? { roles: binding.roles }
        : {}),
      ...(policy.direnvAllowed &&
      declared.direnvProjects !== undefined &&
      binding.direnvProjects !== undefined
        ? { direnvProjects: binding.direnvProjects }
        : {}),
    };
  }
  return active;
}

export function withCatalogProviderToolBindings(
  manifests: ReadonlyArray<PluginManifest>,
  settings: ServerSettings,
): ReadonlyArray<PluginManifest> {
  const bindings = settings.pluginProviderTools;
  if (bindings === undefined) return manifests;
  return manifests.map((manifest) => {
    const contributes = manifest.contributes;
    const tools = contributes?.providerTools;
    if (tools === undefined || !Object.hasOwn(bindings, manifest.id)) return manifest;
    return {
      ...manifest,
      contributes: { ...contributes, providerTools: { ...tools, ...bindings[manifest.id] } },
    };
  });
}
