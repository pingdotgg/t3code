import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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

function verifiedAccount({ auth }: ServerProvider) {
  const email = auth.email?.trim().toLowerCase();
  return auth.status === "authenticated" &&
    auth.subscriptionAccount &&
    !auth.endpoint &&
    !auth.endpointUnknown &&
    email &&
    auth.workspaceId
    ? { email, workspaceId: auth.workspaceId }
    : undefined;
}

function sameAccount(a: ServerProvider, b: ServerProvider) {
  const account = verifiedAccount(a);
  return (
    a.driver === b.driver && account !== undefined && Equal.equals(account, verifiedAccount(b))
  );
}

// Settings and provider snapshots can arrive separately when an ID changes drivers.
function currentDriver(provider: ServerProvider, target: ScopedModelTarget) {
  const instance = target.settings.providerInstances[provider.instanceId];
  return !instance || instance.driver === provider.driver;
}

function canReceive(provider: ServerProvider, target: ScopedModelTarget) {
  return (
    provider.availability !== "unavailable" &&
    currentDriver(provider, target) &&
    resolveReportedProviderEnabled(target.settings, target.projectId, provider)
  );
}

function uniqueAccountMatch(source: ServerProvider, target: ScopedModelTarget) {
  const matches = target.providers.filter(
    (provider) => sameAccount(source, provider) && canReceive(provider, target),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

// The same account wins under any ID. Without one, the same ID and driver is the same slot, even
// when each machine signs in to it with a different login.
function matchingProviderInstance(
  instanceId: ProviderInstanceId,
  from: ScopedModelTarget,
  to: ScopedModelTarget,
): ServerProvider | undefined {
  const source = from.providers.find((provider) => provider.instanceId === instanceId);
  if (!source || !currentDriver(source, from)) return undefined;
  return (
    uniqueAccountMatch(source, to) ??
    to.providers.find(
      (provider) =>
        provider.instanceId === instanceId &&
        provider.driver === source.driver &&
        canReceive(provider, to),
    )
  );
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
    (sameAccount(a, b) ||
      (a.instanceId === b.instanceId &&
        a.driver === b.driver &&
        !uniqueAccountMatch(a, to) &&
        !uniqueAccountMatch(b, from))) &&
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

/** A mixed switch reads as off, so a click turns the override on everywhere. */
export function modelOverrideSwitch(
  targets: readonly Pick<ScopedModelTarget, "settings">[],
  key: ScopedModelKey,
) {
  const overridden = targets.some(({ settings }) => settings[key] !== null);
  const mixed = overridden && targets.some(({ settings }) => settings[key] === null);
  return { overridden, switchState: { checked: overridden && !mixed, mixed } };
}

/** Whether saving `selection` turns the override on for any target that has it off. */
export function turnsOnModelOverride(
  targets: readonly ScopedModelDestination[],
  source: ScopedModelSource,
  key: ScopedModelKey,
  selection: ModelSelection,
): boolean {
  const off = targets.filter(({ settings }) => settings[key] === null);
  return targetsLackingModel(off, source, { [key]: selection }).length < off.length;
}

export function targetsLackingModel<T extends ScopedModelDestination>(
  targets: readonly T[],
  source: ScopedModelSource,
  patch: ServerSettingsPatch,
): readonly T[] {
  return targets.filter((target) => !resolveScopedModelPatch(patch, source, target));
}
