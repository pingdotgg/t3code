import {
  defaultInstanceIdForDriver,
  isProviderCheckoutInvestigationCapable,
  resolveReportedProviderEnabled,
  textGeneratorForSelection,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import { isObject } from "effect/Predicate";
import { scopedProjectKey } from "./environment/scoped.ts";
import { getProviderClient } from "./providerClients.ts";

const MODEL_KEYS = [
  "defaultModelSelection",
  "fallbackModelSelection",
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "speechPostProcessingModelSelection",
] as const satisfies readonly (keyof ServerSettings)[];
export type ScopedModelKey = (typeof MODEL_KEYS)[number];

export function usesTextGeneration(key: ScopedModelKey): boolean {
  return key !== "defaultModelSelection" && key !== "fallbackModelSelection";
}

export interface ScopedModelTarget {
  readonly projectId: ProjectId | null;
  readonly providers: readonly ServerProvider[];
  readonly settings: ServerSettings;
}

// Text generators take precedence over providers at dispatch. Check the destination's
// local ID too, so translating a provider never redirects text to a different API.
export function matchingScopedModel(
  selection: Pick<ModelSelection, "instanceId" | "model">,
  from: ScopedModelTarget,
  to: ScopedModelTarget,
  textGeneration: boolean,
): ServerProvider | "generator" | undefined {
  if (textGeneration) {
    const source = textGeneratorForSelection(from.settings, selection.instanceId);
    if (source) {
      const target = textGeneratorForSelection(to.settings, selection.instanceId);
      return target?.enabled && target.kind === source.kind && target.baseUrl === source.baseUrl
        ? "generator"
        : undefined;
    }
  }
  const local = matchingProviderInstance(selection, from, to);
  return local && textGeneration && textGeneratorForSelection(to.settings, local.instanceId)
    ? undefined
    : local;
}

// Registry hydration creates default instances even without a settings entry.
function isImplicitDefault(provider: ServerProvider, target: ScopedModelTarget) {
  const client = getProviderClient(provider.driver);
  return (
    client !== undefined &&
    client.hasDefaultInstance !== false &&
    provider.instanceId === defaultInstanceIdForDriver(provider.driver) &&
    !target.settings.providerInstances[provider.instanceId]
  );
}

// The server probes a default if any project enables it. Only the current scope can use it.
function enabledInScope(provider: ServerProvider, target: ScopedModelTarget) {
  return (
    provider.enabled && resolveReportedProviderEnabled(target.settings, target.projectId, provider)
  );
}

function sharedModelScope(provider: ServerProvider, target: ScopedModelTarget, model: string) {
  const instance = target.settings.providerInstances[provider.instanceId];
  const { auth } = provider;
  if (auth.endpoint || auth.status === "unauthenticated") return undefined;
  if (auth.workspaceId) {
    if (auth.status !== "authenticated" || !auth.email?.trim() || !auth.type) return undefined;
  } else {
    if (!instance && (!isImplicitDefault(provider, target) || !enabledInScope(provider, target)))
      return undefined;
    if (instance?.environment?.length || auth.profileId) return undefined;
  }
  if (instance && instance.driver !== provider.driver) return undefined;
  const config = instance?.config ?? {};
  if (!isObject(config)) return undefined;
  return getProviderClient(provider.driver)?.sharedModelScope?.(auth, config, model);
}

/** Match a setting, never a session or credentials. */
export function matchingProviderInstance(
  selection: Pick<ModelSelection, "instanceId" | "model">,
  from: ScopedModelTarget,
  to: ScopedModelTarget,
): ServerProvider | undefined {
  const source = from.providers.find((provider) => provider.instanceId === selection.instanceId);
  if (!source) return undefined;
  const { auth } = source;
  const email = auth.email?.trim().toLowerCase();
  const sameAccount = (provider: ServerProvider) =>
    (!auth.workspaceId || provider.auth.type === auth.type) &&
    provider.auth.workspaceId === auth.workspaceId &&
    provider.auth.email?.trim().toLowerCase() === email;
  const scope = sharedModelScope(source, from, selection.model);
  const exact = to.providers.find((provider) => provider.instanceId === source.instanceId);
  if (exact) {
    if (exact.driver !== source.driver) return undefined;
    // Only providers that identify both accounts can disprove an exact ID match.
    const differentAccount =
      scope !== undefined &&
      !sameAccount(exact) &&
      sharedModelScope(exact, to, selection.model) !== undefined;
    const placeholder =
      !auth.workspaceId &&
      isImplicitDefault(exact, to) &&
      !enabledInScope(exact, to) &&
      enabledInScope(source, from);
    if (!differentAccount && !placeholder) return exact;
  }
  if (!scope) return undefined;
  const candidatesFor = (target: ScopedModelTarget) =>
    target.providers.filter(
      (provider) =>
        provider.driver === source.driver &&
        sameAccount(provider) &&
        sharedModelScope(provider, target, selection.model) === scope,
    );
  const candidates = candidatesFor(to);
  if (candidates.length !== 1) return undefined;
  const local = candidates[0]!;
  if (auth.workspaceId) return local;

  // Catalog-only providers can share a model choice, not an account. Do not infer
  // an instance from a custom alias or break ties by which catalog loaded first.
  if (candidatesFor(from).length !== 1) return undefined;
  const listed = (provider: ServerProvider) =>
    provider.enabled &&
    provider.installed &&
    provider.status === "ready" &&
    provider.availability !== "unavailable" &&
    !provider.modelsRetained &&
    provider.models.some((model) => !model.isCustom && model.slug === selection.model);
  return listed(source) && listed(local) ? local : undefined;
}

/** Compare the model and all options in the destination's instance namespace. */
function sameScopedModelSelection(
  selection: ModelSelection | null,
  from: ScopedModelTarget,
  other: ModelSelection | null,
  to: ScopedModelTarget,
  textGeneration = false,
): boolean {
  if (!selection || !other) return Equal.equals(selection, other);
  if (textGeneration) {
    const a = textGeneratorForSelection(from.settings, selection.instanceId);
    const b = textGeneratorForSelection(to.settings, other.instanceId);
    if (a || b) {
      return a?.kind === b?.kind && a?.baseUrl === b?.baseUrl && Equal.equals(selection, other);
    }
  }
  // Preserve exact comparisons while provider snapshots are loading.
  if (
    !from.providers.some((provider) => provider.instanceId === selection.instanceId) ||
    !to.providers.some((provider) => provider.instanceId === other.instanceId)
  ) {
    return Equal.equals(selection, other);
  }
  const local = matchingProviderInstance(selection, from, to);
  return (
    local?.instanceId === other.instanceId &&
    Equal.equals({ ...selection, instanceId: local.instanceId }, other)
  );
}

// An exact ID can win one way while the reverse lookup is ambiguous. Check
// every direction so the displayed environment cannot change the result.
export function scopedModelSelectionsAreMixed<T extends ScopedModelTarget>(
  targets: readonly T[],
  selection: (target: T) => ModelSelection | null,
  textGeneration = false,
): boolean {
  return targets.some((from) =>
    targets.some(
      (to) =>
        from !== to &&
        !sameScopedModelSelection(selection(from), from, selection(to), to, textGeneration),
    ),
  );
}

export interface ScopedModelSource extends ScopedModelTarget {
  readonly providersFor: (id: EnvironmentId) => readonly ServerProvider[] | undefined;
}

// Resolve before planning any writes. A missing or ambiguous account must not leave a partial save.
export function resolveScopedModelPatches<
  T extends Pick<ScopedModelTarget, "settings" | "projectId"> & {
    readonly environmentId: EnvironmentId;
  },
>(
  sharedPatch: ServerSettingsPatch,
  source: ScopedModelSource,
  getTargets: () => readonly T[],
  resetTextGenerationModel = false,
) {
  // Checkouts on the same server can enable different instances.
  const patches = new Map<string, ServerSettingsPatch>();
  let targets: readonly T[] | undefined;
  for (const key of MODEL_KEYS) {
    const selection = sharedPatch[key];
    if (!selection?.instanceId) continue;
    // Reset restores each server's stock selection, even across different accounts.
    if (key === "textGenerationModelSelection" && resetTextGenerationModel) continue;
    const needsTextGeneration = usesTextGeneration(key);
    targets ??= getTargets();
    for (const destination of targets) {
      const { environmentId, projectId, settings } = destination;
      // Like the picker's availability check, providers that have not loaded yet do not refuse the save.
      const providers = source.providersFor(environmentId);
      if (!providers) continue;
      const local = matchingScopedModel(
        { instanceId: selection.instanceId, model: selection.model ?? "" },
        source,
        { providers, settings, projectId },
        needsTextGeneration,
      );
      if (local === "generator") continue;
      if (
        !local ||
        !resolveReportedProviderEnabled(settings, projectId, local) ||
        (needsTextGeneration &&
          (local.supportsTextGeneration === false ||
            local.models.some(
              (model) => model.slug === selection.model && model.supportsTextGeneration === false,
            ))) ||
        (key === "reviewGuideModelSelection" && !isProviderCheckoutInvestigationCapable(local))
      ) {
        return { unavailable: destination };
      }
      if (local.instanceId !== selection.instanceId) {
        const target =
          projectId === null ? environmentId : scopedProjectKey({ environmentId, projectId });
        patches.set(target, {
          ...(patches.get(target) ?? sharedPatch),
          [key]: { ...selection, instanceId: local.instanceId },
        });
      }
    }
  }

  return { patches };
}
