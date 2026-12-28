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

function subscriptionEmail({ auth }: ServerProvider, sameSlot: boolean) {
  if (
    auth.status !== "authenticated" ||
    (!auth.subscriptionAccount && !sameSlot) ||
    auth.endpoint ||
    auth.endpointUnknown
  )
    return undefined;
  return auth.email?.trim().toLowerCase() || undefined;
}

// A plan label can change without changing the account. Never fall back from a verified
// subscription to a different credential just because it has the same local ID.
function sameAccount(a: ServerProvider, b: ServerProvider) {
  if (a.driver !== b.driver) return false;
  const sameId = a.instanceId === b.instanceId;
  if (!a.auth.subscriptionAccount && !b.auth.subscriptionAccount) return sameId;
  // Older servers omit the marker. They may confirm the same slot, never a different ID.
  const sameSlot = sameId && a.auth.type === b.auth.type;
  const email = subscriptionEmail(a, sameSlot);
  const other = subscriptionEmail(b, sameSlot);
  if (email !== other) return false;
  // A missing workspace can preserve an existing ID but cannot establish a new mapping.
  if (!email || !a.auth.workspaceId || !b.auth.workspaceId) return sameId;
  return a.auth.workspaceId === b.auth.workspaceId;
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
  const candidates = to.providers.filter((provider) => sameAccount(source, provider));
  // An exact ID only wins among enabled instances of the selected account.
  const eligible = candidates.filter((provider) => {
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
        settings.projectSettingsOverrides[projectId]?.providerInstances?.[instanceId]?.enabled !==
          false
      );
    }
    return resolveReportedProviderEnabled(settings, projectId, provider);
  });
  const match =
    eligible.length === 1 ? eligible[0] : eligible.find((p) => p.instanceId === instanceId);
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
  const a = from.providers.find((p) => p.instanceId === selection.instanceId);
  const b = to.providers.find((p) => p.instanceId === other.instanceId);
  // A saved choice names a specific instance. Only a new save needs to disambiguate aliases.
  if (!a || !b) return Equal.equals(selection, other);
  return (
    currentDriver(a, from) &&
    currentDriver(b, to) &&
    sameAccount(a, b) &&
    Equal.equals({ ...selection, instanceId: other.instanceId }, other)
  );
}

export function scopedModelSelectionsAreMixed<T extends ScopedModelTarget>(
  targets: readonly T[],
  selection: (target: T) => ModelSelection | null,
  textGeneration = false,
): boolean {
  // A missing catalog can only compare IDs. It must not hide a conflict between two loaded ones.
  return targets.some((from, i) =>
    targets.some(
      (to, j) =>
        j > i &&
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
