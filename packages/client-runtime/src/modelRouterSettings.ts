import {
  findModelTier,
  isManagedDriverAllowed,
  isProviderDriverKind,
  MODEL_TIER_DESCRIPTION_MAX_LENGTH,
  MODEL_TIER_NAME_MAX_LENGTH,
  MODEL_TIERS_MAX_COUNT,
  modelTierKey,
  resolveReportedProviderEnabled,
  type ManagedPolicySummary,
  type ModelRouter,
  type ModelSelection,
  type ModelTier,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { withImplicitFastModeDefault } from "@t3tools/shared/model";
import { msg, type Msg } from "gt-i18n";

import { isAwaitingFirstCheck } from "./state/newThreadProject.ts";
import { resolveProviderInstanceDisplayName } from "./state/providerInstanceDisplay.ts";

export type ModelTierState =
  | "ready"
  | "choose-model"
  | "instance-missing"
  | "instance-disabled"
  | "signed-out"
  | "provider-unavailable"
  | "model-unavailable"
  | "policy-blocked";

export interface ModelTierSource {
  readonly settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly managedPolicy?: ManagedPolicySummary | undefined;
}

export type ModelTierDraftProblem =
  | "name-required"
  | "name-too-long"
  | "name-taken"
  | "description-required"
  | "description-too-long";

export type ModelTierEdit =
  | { readonly kind: "add"; readonly tier: ModelTier }
  | { readonly kind: "replace"; readonly name: string; readonly tier: ModelTier }
  | { readonly kind: "remove"; readonly name: string };

export type ModelTierEditResult =
  | { readonly tiers: ReadonlyArray<ModelTier> }
  | { readonly problem: ModelTierDraftProblem | "tier-gone" | "too-many-tiers" };

function findProvider(selection: ModelSelection, providers: ReadonlyArray<ServerProvider>) {
  return providers.find((provider) => provider.instanceId === selection.instanceId);
}

function findModel(provider: ServerProvider, model: string) {
  return (
    provider.models.find((candidate) => candidate.slug === model) ??
    provider.models.find((candidate) =>
      candidate.aliases?.some((alias) => alias.toLowerCase() === model.toLowerCase()),
    )
  );
}

/** Whether a subagent on this tier would start now, for all projects. */
export function modelTierState(
  tier: Pick<ModelTier, "modelSelection">,
  { settings, providers, managedPolicy }: ModelTierSource,
): ModelTierState {
  const selection = tier.modelSelection;
  if (selection === null) return "choose-model";
  const provider = findProvider(selection, providers);
  const driver = provider?.driver ?? settings.providerInstances[selection.instanceId]?.driver;
  if (
    driver !== undefined &&
    isProviderDriverKind(driver) &&
    !isManagedDriverAllowed(managedPolicy, driver)
  ) {
    return "policy-blocked";
  }
  if (provider === undefined) return "instance-missing";
  if (!resolveReportedProviderEnabled(settings, null, provider)) return "instance-disabled";
  if (provider.availability === "unavailable") return "provider-unavailable";
  if (isAwaitingFirstCheck(provider)) return "ready";
  if (provider.auth.status === "unauthenticated") return "signed-out";
  if (!provider.installed || provider.status === "error") return "provider-unavailable";
  // An ACP agent can list the model only once the tier's own options are applied.
  return provider.models.length === 0 ||
    findModel(provider, selection.model) !== undefined ||
    (provider.driver === "acpRegistry" && (selection.options?.length ?? 0) > 0)
    ? "ready"
    : "model-unavailable";
}

export const MODEL_TIER_STATE_MESSAGES: Readonly<
  Record<Exclude<ModelTierState, "ready">, string | Msg>
> = {
  "choose-model": msg("Choose a model. Agents don't see this tier until you do."),
  "instance-missing": msg("This provider was removed. Choose another model."),
  "instance-disabled": msg("This provider is turned off."),
  "signed-out": msg("This provider is signed out."),
  "provider-unavailable": msg("This provider can't run right now. Check it in Providers."),
  "model-unavailable": msg("This provider no longer offers this model. Choose another one."),
  "policy-blocked": msg("Your organization's policy does not allow this provider."),
};

/**
 * The names of a tier's setup, with the options that differ from the model's defaults. Saved ids
 * stand in for a provider or model that is gone.
 */
export function modelTierSetup(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
): { readonly provider: string; readonly model: string; readonly options: ReadonlyArray<string> } {
  const provider = findProvider(selection, providers);
  const model = provider && findModel(provider, selection.model);
  const descriptors = model?.capabilities?.optionDescriptors ?? [];
  return {
    provider: provider ? resolveProviderInstanceDisplayName(provider) : selection.instanceId,
    model: model?.name ?? selection.model,
    options: (selection.options ?? []).flatMap((option) => {
      const descriptor = descriptors.find((candidate) => candidate.id === option.id);
      if (descriptor?.type === "select") {
        const choice = descriptor.options.find(({ id }) => id === option.value);
        return choice?.isDefault === true ? [] : [choice?.label ?? String(option.value)];
      }
      if (option.value === false) return [];
      return [descriptor?.label ?? String(option.value === true ? option.id : option.value)];
    }),
  };
}

/** `editing` is the saved name of the tier under edit, which may keep its own name. */
export function modelTierDraftProblem(
  draft: Pick<ModelTier, "name" | "description">,
  tiers: ReadonlyArray<ModelTier>,
  editing?: string,
): ModelTierDraftProblem | undefined {
  const name = draft.name.trim();
  if (name.length === 0) return "name-required";
  if (name.length > MODEL_TIER_NAME_MAX_LENGTH) return "name-too-long";
  if (
    (editing === undefined || modelTierKey(editing) !== modelTierKey(name)) &&
    findModelTier(tiers, name) !== undefined
  ) {
    return "name-taken";
  }
  const description = draft.description.trim();
  if (description.length === 0) return "description-required";
  if (description.length > MODEL_TIER_DESCRIPTION_MAX_LENGTH) return "description-too-long";
  return undefined;
}

export const MODEL_TIER_PROBLEM_MESSAGES: Readonly<
  Record<ModelTierDraftProblem | "tier-gone" | "too-many-tiers", string | Msg>
> = {
  "name-required": msg("Enter a name."),
  "name-too-long": msg`Use at most ${{ count: MODEL_TIER_NAME_MAX_LENGTH }} characters for the name.`,
  "name-taken": msg("Another tier already has this name."),
  "description-required": msg("Describe the work this tier is for. Agents choose a tier by it."),
  "description-too-long": msg`Use at most ${{ count: MODEL_TIER_DESCRIPTION_MAX_LENGTH }} characters for the description.`,
  "tier-gone": msg("This tier was removed or renamed somewhere else."),
  "too-many-tiers": msg`You can have up to ${{ count: MODEL_TIERS_MAX_COUNT }} tiers.`,
};

/**
 * Applies one edit to the latest saved tiers. Settings replace the whole list, so saving a list
 * read when an editor opened would undo what another client changed since.
 */
export function applyModelTierEdit(
  latest: ReadonlyArray<ModelTier>,
  edit: ModelTierEdit,
  providers: ReadonlyArray<ServerProvider>,
): ModelTierEditResult {
  if (edit.kind === "add") {
    if (latest.length >= MODEL_TIERS_MAX_COUNT) return { problem: "too-many-tiers" };
    const problem = modelTierDraftProblem(edit.tier, latest);
    return problem === undefined
      ? { tiers: [...latest, savedTier(edit.tier, providers)] }
      : { problem };
  }
  const index = latest.findIndex((tier) => modelTierKey(tier.name) === modelTierKey(edit.name));
  if (index === -1) return { problem: "tier-gone" };
  if (edit.kind === "remove") {
    return { tiers: latest.filter((_, position) => position !== index) };
  }
  const problem = modelTierDraftProblem(edit.tier, latest, edit.name);
  if (problem !== undefined) return { problem };
  return {
    tiers: latest.map((tier, position) =>
      position === index ? savedTier(edit.tier, providers) : tier,
    ),
  };
}

/** Spells out the Fast off the pickers show, or a provider such as Cursor applies its own default. */
function withImplicitFastMode(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
): ModelSelection {
  const provider = findProvider(selection, providers);
  const capabilities = provider && findModel(provider, selection.model)?.capabilities;
  if (!capabilities) return selection;
  const options = withImplicitFastModeDefault(capabilities, selection.options);
  return options === undefined ? selection : { ...selection, options };
}

function savedTier(tier: ModelTier, providers: ReadonlyArray<ServerProvider>): ModelTier {
  return {
    name: tier.name.trim(),
    description: tier.description.trim(),
    modelSelection:
      tier.modelSelection === null ? null : withImplicitFastMode(tier.modelSelection, providers),
  };
}

export type ModelRouterNotice = "no-tiers" | "no-models";

/** Why agents don't use a router that is on. */
export function modelRouterNotice(router: ModelRouter): ModelRouterNotice | undefined {
  if (!router.enabled || router.tiers.some((tier) => tier.modelSelection !== null)) return;
  return router.tiers.length === 0 ? "no-tiers" : "no-models";
}

export const MODEL_ROUTER_NOTICE_MESSAGES: Readonly<Record<ModelRouterNotice, string | Msg>> = {
  "no-tiers": msg("Agents won't use the router until you add a tier with a model."),
  "no-models": msg("Agents won't use the router until a tier has a model."),
};

/** Starting points, saved in English because agents read them. */
export const SUGGESTED_MODEL_TIERS: ReadonlyArray<ModelTier> = Object.entries({
  mechanical:
    "Git operations, renames, formatting, lint fixes, file moves, version bumps, quick lookups.",
  planning: "Implementation plans, roadmaps, and task breakdowns written before any code.",
  implementation:
    "Writing or editing code, building features, writing tests, standard feature work.",
  debugging: "Diagnosing failures, flaky tests, races, regressions, and stack traces.",
  architecture: "Architecture decisions, tradeoff analysis, redesigns, deep multi-file analysis.",
  extreme: "Multi-system migrations, codebase-wide rewrites, and platform-scale work.",
}).map(([name, description]) => ({ name, description, modelSelection: null }));
