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
import { scopedProjectKey } from "./environment/scoped.ts";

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

type OffersModel = (settings: ServerSettings, provider: ServerProvider, model: string) => boolean;

// Text generators take precedence over providers at dispatch. Check the destination's
// local ID too, so translating a provider never redirects text to a different API.
function matchingScopedModel(
  { instanceId, model }: { instanceId: ProviderInstanceId; model: string | undefined },
  from: ScopedModelTarget,
  to: ScopedModelTarget,
  textGeneration: boolean,
  offersModel: OffersModel,
): ServerProvider | "generator" | undefined {
  if (textGeneration) {
    const source = textGeneratorForSelection(from.settings, instanceId);
    if (source) {
      const target = textGeneratorForSelection(to.settings, instanceId);
      return target?.enabled && target.kind === source.kind && target.baseUrl === source.baseUrl
        ? "generator"
        : undefined;
    }
  }
  const local = matchingProviderInstance(instanceId, from, to);
  if (
    !local ||
    !resolveReportedProviderEnabled(to.settings, to.projectId, local) ||
    local.availability === "unavailable" ||
    (model && !offersModel(to.settings, local, model)) ||
    (textGeneration &&
      (textGeneratorForSelection(to.settings, local.instanceId) ||
        local.supportsTextGeneration === false ||
        local.models.some(
          (entry) => entry.slug === model && entry.supportsTextGeneration === false,
        )))
  )
    return undefined;
  return local;
}

// Only accounts the provider declares as subscriptions, with a known workspace,
// establish that two different local instance IDs refer to the same account.
function subscriptionEmail({ auth }: ServerProvider) {
  if (
    auth.status !== "authenticated" ||
    auth.subscriptionAccount !== true ||
    auth.endpoint ||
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
  if (exact && matches(exact)) return exact;
  const candidates = to.providers.filter(matches);
  // Without a verified alternative, keep the same-ID slot unless it is a different verified account.
  if (candidates.length === 0) return exact && !subscriptionEmail(exact) ? exact : undefined;
  // A single disabled match can still be the same saved choice.
  const eligible =
    candidates.length === 1
      ? candidates
      : candidates.filter((provider) => {
          if (provider.availability === "unavailable") return false;
          // Missing settings for a named instance do not prove that it is disabled.
          if (
            !to.settings.providerInstances[provider.instanceId] &&
            provider.instanceId !== defaultInstanceIdForDriver(provider.driver)
          )
            return true;
          return resolveReportedProviderEnabled(to.settings, to.projectId, provider);
        });
  const match = eligible.length === 1 ? eligible[0] : undefined;
  return match && currentDriver(match, to) ? match : undefined;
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
  readonly offersModel: OffersModel;
  readonly providersFor: (id: EnvironmentId) => readonly ServerProvider[] | undefined;
}

type ScopedModelDestination = Pick<ScopedModelTarget, "settings" | "projectId"> & {
  readonly environmentId: EnvironmentId;
};

/** The model settings in `patch` that each target must be able to run. */
function modelSelections(patch: ServerSettingsPatch, resetTextGenerationModel: boolean) {
  return MODEL_KEYS.flatMap((key) => {
    const selection = patch[key];
    if (!selection?.instanceId) return [];
    // Reset restores each server's stock selection, even across different accounts.
    if (key === "textGenerationModelSelection" && resetTextGenerationModel) return [];
    return [{ key, selection, instanceId: selection.instanceId }];
  });
}

function destinationModel(
  { key, selection, instanceId }: ReturnType<typeof modelSelections>[number],
  source: ScopedModelSource,
  { environmentId, projectId, settings }: ScopedModelDestination,
) {
  const local = matchingScopedModel(
    { instanceId, model: selection.model },
    source,
    { providers: source.providersFor(environmentId) ?? [], settings, projectId },
    usesTextGeneration(key),
    source.offersModel,
  );
  return key === "reviewGuideModelSelection" &&
    local &&
    local !== "generator" &&
    !isProviderCheckoutInvestigationCapable(local)
    ? undefined
    : local;
}

/** The targets that cannot run a model `patch` sets, or have no single matching account for it. */
export function targetsLackingModel<T extends ScopedModelDestination>(
  targets: readonly T[],
  source: ScopedModelSource,
  patch: ServerSettingsPatch,
  resetTextGenerationModel = false,
): readonly T[] {
  const selections = modelSelections(patch, resetTextGenerationModel);
  return targets.filter((target) =>
    selections.some((selection) => !destinationModel(selection, source, target)),
  );
}

// Callers drop the targets that lack the model first. One that lacks it here lost it since then.
export function resolveScopedModelPatches<T extends ScopedModelDestination>(
  sharedPatch: ServerSettingsPatch,
  source: ScopedModelSource,
  getTargets: () => readonly T[],
  resetTextGenerationModel = false,
) {
  // Checkouts on the same server can enable different instances.
  const patches = new Map<string, ServerSettingsPatch>();
  const selections = modelSelections(sharedPatch, resetTextGenerationModel);
  if (selections.length === 0) return { patches };
  for (const destination of getTargets()) {
    const { environmentId, projectId } = destination;
    for (const model of selections) {
      const local = destinationModel(model, source, destination);
      if (!local) return { unavailable: destination };
      if (local === "generator" || local.instanceId === model.instanceId) continue;
      const target =
        projectId === null ? environmentId : scopedProjectKey({ environmentId, projectId });
      patches.set(target, {
        ...(patches.get(target) ?? sharedPatch),
        [model.key]: { ...model.selection, instanceId: local.instanceId },
      });
    }
  }

  return { patches };
}
