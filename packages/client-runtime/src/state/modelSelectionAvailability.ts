import {
  isManagedDriverAllowed,
  ProviderDriverKind,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { mFallback, msg, type M } from "gt-i18n";

type Config = Pick<ServerConfig, "providers" | "settings" | "managedPolicy">;
const antigravity = ProviderDriverKind.make("antigravity");

export type ModelSelectionUnavailable =
  | {
      readonly reason: "disallowed_by_policy";
      readonly driver: ProviderDriverKind;
      readonly displayName: string | undefined;
    }
  | { readonly reason: "disabled_for_project" }
  | { readonly reason: "provider_not_installed" }
  | { readonly reason: "provider_unauthenticated"; readonly provider: ServerProvider }
  | { readonly reason: "catalog_empty"; readonly provider: ServerProvider }
  | { readonly reason: "model_unavailable" };

/** A saved alias belongs to its catalog row, but an exact slug takes precedence. */
export function findSelectedModel(provider: ServerProvider | undefined, model: string) {
  return (
    provider?.models.find((candidate) => candidate.slug === model) ??
    provider?.models.find((candidate) => candidate.aliases?.includes(model))
  );
}

export function isProjectDisabledOverride(
  config: Config,
  instanceId: ProviderInstanceId,
  projectId: ProjectId | null,
): boolean {
  return (
    projectId !== null &&
    config.settings?.projectSettingsOverrides[projectId]?.providerInstances?.[instanceId]
      ?.enabled === false
  );
}

export function isProviderEnabledForProject(
  config: Config | null | undefined,
  provider: ServerProvider,
  projectId: ProjectId | null,
): boolean {
  return config?.settings
    ? resolveProjectProviderInstanceEnabled(config.settings, projectId, provider.instanceId)
    : provider.enabled;
}

export function canPickProvider(
  config: Config | null | undefined,
  provider: ServerProvider,
  projectId: ProjectId | null,
): boolean {
  return (
    isManagedDriverAllowed(config?.managedPolicy, provider.driver) &&
    isProviderEnabledForProject(config, provider, projectId) &&
    provider.installed &&
    provider.auth.status !== "unauthenticated" &&
    !(provider.driver === "antigravity" && provider.availability === "unavailable")
  );
}

export function hasEmptyAntigravityCatalog(provider: ServerProvider): boolean {
  return (
    provider.driver === "antigravity" &&
    provider.installed &&
    provider.auth.status === "authenticated" &&
    provider.models.length === 0
  );
}

/** Pass the project explicitly so an omitted project cannot bypass its provider override. */
export function classifyModelSelectionAvailability(
  config: Config | null | undefined,
  selection: ModelSelection | null | undefined,
  projectId: ProjectId | null,
): ModelSelectionUnavailable | null {
  if (!config || !selection) return null;
  const { instanceId } = selection;
  const provider = config.providers.find((candidate) => candidate.instanceId === instanceId);
  const instance = config.settings?.providerInstances[instanceId];
  const driver =
    provider?.driver ??
    instance?.driver ??
    (instanceId === "antigravity" ? antigravity : undefined);
  if (driver && !isManagedDriverAllowed(config.managedPolicy, driver)) {
    return {
      reason: "disallowed_by_policy",
      driver,
      displayName: provider?.displayName ?? instance?.displayName,
    };
  }
  if (
    provider
      ? !isProviderEnabledForProject(config, provider, projectId)
      : isProjectDisabledOverride(config, instanceId, projectId)
  ) {
    return { reason: "disabled_for_project" };
  }
  if (driver !== "antigravity") return null;
  if (!provider || !provider.installed || provider.availability === "unavailable") {
    return { reason: "provider_not_installed" };
  }
  if (provider.auth.status === "unauthenticated") {
    return { reason: "provider_unauthenticated", provider };
  }
  // Antigravity checks auth at startup. A saved model can run before the first catalog arrives.
  const model = selection.model.trim();
  if (provider.auth.status === "unknown" && model.length > 0) return null;
  if (hasEmptyAntigravityCatalog(provider)) return { reason: "catalog_empty", provider };
  return findSelectedModel(provider, model) ? null : { reason: "model_unavailable" };
}

export function isModelSelectionUnavailable(
  config: Config | null | undefined,
  selection: ModelSelection | null | undefined,
  projectId: ProjectId | null,
): boolean {
  return classifyModelSelectionAvailability(config, selection, projectId) !== null;
}

export function canSignInProvider(
  provider: ServerProvider | null | undefined,
  canManageProviders: boolean,
): boolean {
  return (
    canManageProviders &&
    provider?.installed === true &&
    provider.setup?.canAuthenticate === true &&
    (provider.auth.type === undefined ||
      provider.auth.type === "oauth-personal" ||
      provider.auth.type === "oauth-business")
  );
}

/** A null instance opens the model picker instead of a provider account. */
export function modelSelectionRecovery(
  unavailable: ModelSelectionUnavailable | null,
  permissions: { readonly canManageProviders: boolean; readonly canRefreshProviders: boolean },
  resolve: M = mFallback,
): { readonly label: string; readonly instanceId: ProviderInstanceId | null } | null {
  if (!unavailable) return null;
  switch (unavailable.reason) {
    case "provider_unauthenticated":
      return canSignInProvider(unavailable.provider, permissions.canManageProviders)
        ? {
            label: resolve(
              msg`Sign in to ${{ provider: unavailable.provider.displayName ?? "Antigravity" }}`,
            ),
            instanceId: unavailable.provider.instanceId,
          }
        : {
            label: resolve(msg("Sign in to Antigravity in Settings, or choose another model.")),
            instanceId: null,
          };
    case "catalog_empty":
      return permissions.canManageProviders && permissions.canRefreshProviders
        ? {
            label: resolve(msg("Refresh Antigravity models in provider settings.")),
            instanceId: unavailable.provider.instanceId,
          }
        : {
            label: resolve(msg("No Antigravity models available. Choose another model.")),
            instanceId: null,
          };
    case "provider_not_installed":
      return {
        label: resolve(msg("Antigravity is not installed on this machine. Choose another model.")),
        instanceId: null,
      };
    case "disabled_for_project":
    case "disallowed_by_policy":
    case "model_unavailable":
      return { label: resolve(msg("Model unavailable. Open model settings.")), instanceId: null };
  }
}
