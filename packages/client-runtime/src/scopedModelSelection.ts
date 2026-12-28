import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type ProviderInstanceId,
  defaultInstanceIdForDriver,
} from "@t3tools/contracts/providerInstance";
import {
  type ServerProvider,
  isProviderCheckoutInvestigationCapable,
} from "@t3tools/contracts/server";
import {
  type ServerSettings,
  type ServerSettingsPatch,
  resolveReportedProviderEnabled,
  textGeneratorForSelection,
} from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";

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

// Only accounts the provider declares as subscriptions, with a known workspace,
// establish that two different local instance IDs refer to the same account.
function subscriptionEmail({ auth }: ServerProvider) {
  if (
    auth.status !== "authenticated" ||
    auth.subscriptionAccount !== true ||
    auth.endpoint ||
    auth.endpointUnknown ||
    !auth.workspaceId?.trim()
  )
    return undefined;
  return auth.email?.trim().toLowerCase() || undefined;
}

// Settings and provider snapshots can arrive separately when an ID changes drivers.
function currentDriver(provider: ServerProvider, target: ScopedModelTarget) {
  const instance = target.settings.providerInstances[provider.instanceId];
  return !instance || instance.driver === provider.driver;
}

function matchingProviderInstance(
  instanceId: ProviderInstanceId,
  from: ScopedModelTarget,
  to: ScopedModelTarget,
): ServerProvider | undefined {
  const source = from.providers.find((provider) => provider.instanceId === instanceId);
  if (!source || !currentDriver(source, from)) return undefined;
  const found = to.providers.find((provider) => provider.instanceId === instanceId);
  // Another driver can own the same ID on the destination; a verified account can still match elsewhere.
  const exact =
    found && found.driver === source.driver && currentDriver(found, to) ? found : undefined;
  const email = subscriptionEmail(source);
  if (!email) return exact;
  const matches = (provider: ServerProvider) =>
    provider.driver === source.driver &&
    provider.auth.type === source.auth.type &&
    provider.auth.workspaceId === source.auth.workspaceId &&
    subscriptionEmail(provider) === email;
  const candidates = to.providers.filter(matches);
  // A verified account on another workspace cannot stand in for the selected one.
  if (!candidates.length) return exact && !subscriptionEmail(exact) ? exact : undefined;
  // A lone disabled account is still the same saved choice. Only disambiguate duplicates.
  const eligible =
    candidates.length === 1
      ? candidates
      : candidates.filter((provider) => {
          if (provider.availability === "unavailable") return false;
          const { instanceId, driver } = provider;
          const { settings, projectId } = to;
          // A named instance's settings can arrive after its catalog. Unknown is not disabled.
          if (
            !settings.providerInstances[instanceId] &&
            instanceId !== defaultInstanceIdForDriver(driver)
          ) {
            return (
              projectId === null ||
              settings.projectSettingsOverrides[projectId]?.providerInstances?.[instanceId]
                ?.enabled !== false
            );
          }
          return resolveReportedProviderEnabled(settings, projectId, provider);
        });
  if (exact && eligible.includes(exact)) return exact;
  const [match] = eligible;
  return eligible.length === 1 && match && currentDriver(match, to) ? match : undefined;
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
  const local = matchingProviderInstance(selection.instanceId, from, to);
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
  readonly offersModel: (
    settings: ServerSettings,
    provider: ServerProvider,
    model: string,
    textGeneration: boolean,
  ) => boolean;
  readonly providersFor: (id: EnvironmentId) => readonly ServerProvider[] | undefined;
}

type ScopedModelDestination = Pick<ScopedModelTarget, "settings" | "projectId"> & {
  readonly environmentId: EnvironmentId;
};

/** Translate only the model IDs in a settings change. An unavailable choice skips this destination. */
export function resolveScopedModelPatch(
  patch: ServerSettingsPatch,
  source: ScopedModelSource,
  { environmentId, projectId, settings }: ScopedModelDestination,
): ServerSettingsPatch | undefined {
  const result = { ...patch };
  for (const key of MODEL_KEYS) {
    const selection = patch[key];
    if (!selection?.instanceId) continue;
    const { instanceId, model } = selection;
    const textGeneration = usesTextGeneration(key);
    // Generators take precedence at dispatch. Never translate a provider onto a generator.
    const generator = textGeneration && textGeneratorForSelection(source.settings, instanceId);
    if (generator) {
      const target = textGeneratorForSelection(settings, instanceId);
      if (
        key === "reviewGuideModelSelection" ||
        !target?.enabled ||
        target.kind !== generator.kind ||
        target.baseUrl !== generator.baseUrl
      )
        return undefined;
      continue;
    }
    const local = matchingProviderInstance(instanceId, source, {
      providers: source.providersFor(environmentId) ?? [],
      settings,
      projectId,
    });
    if (
      !local ||
      local.availability === "unavailable" ||
      !resolveReportedProviderEnabled(settings, projectId, local) ||
      (textGeneration && textGeneratorForSelection(settings, local.instanceId)) ||
      (key === "reviewGuideModelSelection" && !isProviderCheckoutInvestigationCapable(local)) ||
      (model && !source.offersModel(settings, local, model, textGeneration))
    )
      return undefined;
    if (local.instanceId !== instanceId) {
      Object.assign(result, { [key]: { ...selection, instanceId: local.instanceId } });
    }
  }
  return result;
}

export function targetsLackingModel<T extends ScopedModelDestination>(
  targets: readonly T[],
  source: ScopedModelSource,
  patch: ServerSettingsPatch,
): readonly T[] {
  return targets.filter((target) => !resolveScopedModelPatch(patch, source, target));
}
