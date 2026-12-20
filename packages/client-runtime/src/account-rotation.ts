import {
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  buildOrderedFallbackChain,
  chooseRotatedProviderInstance,
  isExplicitlyOptedOut,
  providerIdentityInput,
  resolveAccountIdentities,
  resolveModelSlug,
  resolveSharedUsageLimits,
  resolveUsageAsOf,
  summarizeModelUsage,
  type AccountIdentityInput,
  type AccountRotationInput,
} from "@t3tools/shared/accountRotation";
import type { ResolvedProjectSettings } from "@t3tools/shared/projectSettings";
import type { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";

export {
  chooseRotatedProviderInstance,
  resolveAccountIdentities,
  type AccountIdentityInput,
  type AccountRotationInput,
};

/**
 * Resolves the starting model selection for a new thread by rotating both the default and
 * fallback chain entries across marked accounts first, then applying usage-limit fallback with
 * consistent alias-merged and model-scoped usage windows.
 */
export function resolveRotatedNewThreadSelection(input: {
  readonly configuredDefaultSelection: ModelSelection | null;
  readonly fallbackDefaultSelection: ModelSelection | null;
  readonly fallbackModelSelection: ModelSelection | null;
  readonly rotation: ServerSettings["accountRotation"] | undefined;
  readonly projectDefaultSource: ResolvedProjectSettings["sources"]["defaultModelSelection"];
  readonly environmentId: EnvironmentId;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly threads: AccountRotationInput["threads"];
  readonly settings?: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly now: number;
}): {
  readonly selection: ModelSelection | null;
  readonly fallback: ReturnType<typeof resolveNewThreadModelSelection>["fallback"];
} {
  const {
    configuredDefaultSelection,
    fallbackDefaultSelection,
    fallbackModelSelection,
    rotation,
    projectDefaultSource,
    environmentId,
    providers,
    threads,
    settings,
    projectId,
    now,
  } = input;
  const rotationEnabled = rotation?.enabled === true;
  const eligibleInstanceIds = rotationEnabled
    ? new Set(rotation.instanceIds)
    : new Set<ProviderInstanceId>();
  const baseSelection = configuredDefaultSelection ?? fallbackDefaultSelection;
  const rotate = (selection: ModelSelection | null, respectProjectDefault: boolean) => {
    if (
      !selection ||
      !rotationEnabled ||
      eligibleInstanceIds.size === 0 ||
      (respectProjectDefault && projectDefaultSource === "project")
    ) {
      return selection;
    }
    const instanceId = chooseRotatedProviderInstance({
      selection,
      environmentId,
      providers,
      eligibleInstanceIds,
      threads,
      now,
      ...(settings && projectId ? { project: { settings, projectId } } : {}),
    });
    return instanceId === selection.instanceId ? selection : { ...selection, instanceId };
  };

  const rotatedBase = rotate(baseSelection, true);
  const asOf = resolveUsageAsOf(providers, now);
  const identities = resolveAccountIdentities(providers.map(providerIdentityInput));
  const sharedLimits = resolveSharedUsageLimits(providers, identities, asOf);
  const resolveCanonicalSelection = (selection: ModelSelection | null) => {
    if (!selection) return null;
    const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
    const slug = provider ? resolveModelSlug(provider, selection.model) : null;
    return slug && slug !== selection.model ? { ...selection, model: slug } : selection;
  };
  const canonicalBase = resolveCanonicalSelection(rotatedBase);
  const rawBase = canonicalBase
    ? providers.find((entry) => entry.instanceId === canonicalBase.instanceId)
    : undefined;
  const baseLimits = rawBase
    ? (sharedLimits.get(identities.get(rawBase.instanceId) ?? `instance:${rawBase.instanceId}`) ??
      rawBase.usageLimits)
    : undefined;
  const baseUsage =
    rawBase && canonicalBase
      ? summarizeModelUsage(rawBase.driver, baseLimits, asOf, canonicalBase.model)
      : undefined;

  const baseOptedOut =
    rotationEnabled &&
    rawBase !== undefined &&
    isExplicitlyOptedOut(rawBase.instanceId, providers, eligibleInstanceIds);

  if (rawBase && !baseOptedOut && baseUsage?.exhaustedWindow) {
    const chain = buildOrderedFallbackChain(rotation, fallbackModelSelection);
    for (const entry of chain) {
      if (
        rotationEnabled &&
        isExplicitlyOptedOut(entry.instanceId, providers, eligibleInstanceIds)
      ) {
        continue;
      }
      const rotatedEntry = rotate(entry, false);
      const canonicalEntry = resolveCanonicalSelection(rotatedEntry);
      if (!rotatedEntry || !canonicalEntry) continue;
      const rawFallback = providers.find(
        (candidate) => candidate.instanceId === canonicalEntry.instanceId,
      );
      if (!rawFallback) continue;
      const fallbackEnabled = settings
        ? resolveProjectProviderInstanceEnabled(settings, projectId, rawFallback.instanceId)
        : rawFallback.enabled;
      if (
        !fallbackEnabled ||
        !rawFallback.installed ||
        rawFallback.auth.status === "unauthenticated" ||
        rawFallback.status === "error" ||
        !isProviderAvailable(rawFallback) ||
        resolveModelSlug(rawFallback, canonicalEntry.model) === null
      ) {
        continue;
      }
      const fallbackLimits =
        sharedLimits.get(
          identities.get(rawFallback.instanceId) ?? `instance:${rawFallback.instanceId}`,
        ) ?? rawFallback.usageLimits;
      const fallbackUsage = summarizeModelUsage(
        rawFallback.driver,
        fallbackLimits,
        asOf,
        canonicalEntry.model,
      );
      if (fallbackUsage.exhausted) continue;
      const provider =
        baseLimits && baseLimits !== rawBase.usageLimits
          ? { ...rawBase, usageLimits: baseLimits }
          : rawBase;
      return {
        selection: rotatedEntry,
        fallback: { provider, resetsAt: baseUsage.exhaustedWindow.resetsAt ?? null },
      };
    }
  }
  return {
    selection: rotatedBase !== baseSelection ? rotatedBase : configuredDefaultSelection,
    fallback: null,
  };
}
