import {
  DEFAULT_MODEL_BY_PROVIDER,
  defaultInstanceIdForDriver,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type ProjectId,
  type ProviderDriverKind,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";

interface Candidate {
  readonly provider: ServerProvider;
  readonly enabled: boolean;
}

const isAvailable = (candidate: Candidate) =>
  candidate.enabled && candidate.provider.availability !== "unavailable";

/**
 * Disabled instances may retain ready status until reconciliation. A warning still offers the
 * models of sub-providers that report no problem of their own.
 */
const isHealthy = (candidate: Candidate) => {
  if (!isAvailable(candidate)) return false;
  const { status, subProviders, models } = candidate.provider;
  if (status === "ready") return true;
  if (status !== "warning") return false;
  const usable = new Set(
    subProviders?.flatMap((subProvider) =>
      subProvider.unavailableReason === undefined ? [subProvider.name] : [],
    ),
  );
  return models.some((model) => model.subProvider !== undefined && usable.has(model.subProvider));
};

const firstSelectable = (candidates: ReadonlyArray<Candidate>) =>
  candidates.find(isHealthy) ??
  candidates.find((candidate) => isAvailable(candidate) && candidate.provider.status !== "error");

/** The model a provider instance offers first: its default, else its first built-in model. */
function defaultProviderModel(provider: ServerProvider): string | undefined {
  return (
    provider.models.find((model) => model.isDefault && !model.isCustom)?.slug ??
    provider.models.find((model) => !model.isCustom)?.slug ??
    provider.models[0]?.slug ??
    DEFAULT_MODEL_BY_PROVIDER[provider.driver]
  );
}

/**
 * The model a new thread in the project starts with when nothing names one, as the composer
 * picks it: in picker order (each driver's default instance first), the first usable instance of
 * the first driver, else of any driver, with that instance's default model.
 */
export function resolveAutomaticModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  projectId: ProjectId | null,
): ModelSelection | null {
  const byDriver = new Map<ProviderDriverKind, Candidate[]>();
  for (const provider of providers) {
    const candidate = {
      provider,
      enabled: resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId),
    };
    const bucket = byDriver.get(provider.driver);
    if (bucket) bucket.push(candidate);
    else byDriver.set(provider.driver, [candidate]);
  }
  const ordered = [...byDriver.entries()].flatMap(([driver, bucket]) => {
    const isDefault = (candidate: Candidate) =>
      candidate.provider.instanceId === defaultInstanceIdForDriver(driver);
    return [...bucket.filter(isDefault), ...bucket.filter((candidate) => !isDefault(candidate))];
  });
  const firstDriver = ordered[0]?.provider.driver;
  const chosen =
    firstSelectable(ordered.filter((candidate) => candidate.provider.driver === firstDriver)) ??
    firstSelectable(ordered);
  if (chosen === undefined) return null;
  const model = defaultProviderModel(chosen.provider);
  return model ? { instanceId: chosen.provider.instanceId, model } : null;
}
