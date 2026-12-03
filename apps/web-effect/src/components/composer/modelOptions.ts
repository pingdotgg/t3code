import {
  buildTraitsTriggerDisplay,
  getDescriptorStringValue,
  isReasoningControl,
  isReasoningSelect,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import { rankModelPickerSearch } from "@t3tools/client-runtime/model-search";
import { resolveModelShortName } from "@t3tools/client-runtime/provider-clients";
import {
  isProviderDriverKind,
  type ProviderInstanceId,
  type ProviderOptionDescriptor,
} from "@t3tools/contracts";
import {
  buildExplicitProviderOptionSelectionsFromDescriptors,
  getProviderOptionCurrentLabel,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";

import { mFallback, msg, type M } from "gt-i18n";
import type { ProviderModelOption } from "../../model.ts";
import type {
  ComposerCatalog,
  ComposerCatalogModel,
  ComposerCatalogProvider,
  ModelFavorite,
  ModelOptionSelection,
  PickerTab,
} from "../../domain/composer/composerSchemas.ts";

export function findCatalogProvider(
  catalog: ComposerCatalog | null,
  provider: ProviderInstanceId,
): ComposerCatalogProvider | undefined {
  return catalog?.providers.find((entry) => entry.instanceId === provider);
}

/** The provider with its skills and commands for `cwd` when the server scanned that workspace. */
export function providerForCwd(
  provider: ComposerCatalogProvider | undefined,
  cwd: string,
): ComposerCatalogProvider | undefined {
  const workspace = provider?.workspaces?.find((entry) => entry.cwd === cwd);
  return provider === undefined || workspace === undefined
    ? provider
    : { ...provider, skills: workspace.skills, slashCommands: workspace.slashCommands };
}

export function findCatalogModel(
  catalog: ComposerCatalog | null,
  provider: ProviderInstanceId,
  model: string,
): ComposerCatalogModel | undefined {
  return findCatalogProvider(catalog, provider)?.models.find((entry) => entry.slug === model);
}

/** The model's option descriptors with the composer's selections applied as current values. */
export function currentDescriptors(
  model: ComposerCatalogModel | undefined,
  selections: ReadonlyArray<ModelOptionSelection>,
): ReadonlyArray<ProviderOptionDescriptor> {
  if (!model || model.descriptors.length === 0) return [];
  return getProviderOptionDescriptors({
    caps: { optionDescriptors: [...model.descriptors] },
    selections: selections as never,
  });
}

/** Only options the user set, normalized against the model's descriptors. */
export function explicitSelections(
  model: ComposerCatalogModel | undefined,
  selections: ReadonlyArray<ModelOptionSelection>,
): ReadonlyArray<ModelOptionSelection> {
  if (!model || selections.length === 0) return [];
  return (
    buildExplicitProviderOptionSelectionsFromDescriptors(
      currentDescriptors(model, selections),
      selections as never,
    ) ?? []
  );
}

export function withSelection(
  selections: ReadonlyArray<ModelOptionSelection>,
  id: string,
  value: string | boolean,
): ReadonlyArray<ModelOptionSelection> {
  return [...selections.filter((selection) => selection.id !== id), { id, value }];
}

type SelectDescriptor = Extract<ProviderOptionDescriptor, { type: "select" }>;
type BooleanDescriptor = Extract<ProviderOptionDescriptor, { type: "boolean" }>;

/** As apps/web's splitSpeed: service tiers, Fast and Ultracode sit in the picker footer. */
export function splitDescriptors(descriptors: ReadonlyArray<ProviderOptionDescriptor>) {
  const speedSelect =
    descriptors.find(
      (descriptor): descriptor is SelectDescriptor =>
        descriptor.type === "select" && descriptor.id === "serviceTier",
    ) ?? null;
  const fastToggle =
    descriptors.find(
      (descriptor): descriptor is BooleanDescriptor =>
        descriptor.type === "boolean" && descriptor.id === "fastMode",
    ) ?? null;
  const ultracodeToggle =
    descriptors.find(
      (descriptor): descriptor is BooleanDescriptor =>
        descriptor.type === "boolean" && descriptor.id === "ultracode",
    ) ?? null;
  const column = descriptors.filter(
    (descriptor) =>
      descriptor !== speedSelect && descriptor !== fastToggle && descriptor !== ultracodeToggle,
  );
  const effort = column.find(isReasoningControl) ?? null;
  return {
    speedSelect,
    fastToggle,
    ultracodeToggle,
    effort,
    others: column.filter((descriptor) => descriptor !== effort),
  };
}

/**
 * apps/web's describeComposerEffort with the "label" effort display: the effort word, a bolt for
 * Fast, a workflow mark for Ultracode, and the full traits text for screen readers.
 */
export function describeEffort(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  resolve: M = mFallback,
) {
  if (descriptors.length === 0) return null;
  const reasoning = descriptors.find(isReasoningSelect);
  const display = buildTraitsTriggerDisplay({
    descriptors,
    primarySelectDescriptorId: reasoning?.id ?? null,
    ultrathinkPromptControlled: false,
  });
  const { effort } = splitDescriptors(descriptors);
  const word = !effort
    ? null
    : effort.type === "boolean"
      ? effort.currentValue === true
        ? resolve(msg`${{ option: effort.label }} On`)
        : resolve(msg`${{ option: effort.label }} Off`)
      : (getProviderOptionCurrentLabel(effort) ?? (effort.id === "thinking" ? effort.label : null));
  // Agent options such as modes live in the picker; the trigger adds only the context window.
  const contextWindowDescriptor = descriptors.find(
    (descriptor) => descriptor.type === "select" && descriptor.id === "contextWindow",
  );
  return {
    word,
    contextWindow:
      contextWindowDescriptor === undefined
        ? null
        : getProviderOptionCurrentLabel(contextWindowDescriptor),
    speed:
      display.speedLabel === "Fast" || display.speedLabel === "Ultrafast"
        ? display.speedLabel
        : null,
    ultracode: display.ultracode,
    detail: display.label,
  };
}

/** apps/web's getTriggerDisplayModelName: the short name, such as "Opus 5.5". */
export function triggerModelName(
  model: { readonly name: string; readonly shortName?: string | undefined },
  driver: string,
): string {
  return (
    resolveModelShortName(model, isProviderDriverKind(driver) ? driver : undefined) ?? model.name
  );
}

/**
 * The model picker's rows: every model matching a search, else the favorites tab's or one
 * provider's models.
 */
export function rankModels(
  options: ReadonlyArray<ProviderModelOption>,
  filter: {
    readonly query: string;
    readonly provider: PickerTab;
    readonly favorites: ReadonlyArray<ModelFavorite>;
  },
): ReadonlyArray<ProviderModelOption> {
  if (filter.query.trim().length > 0) {
    return rankModelPickerSearch(options, filter.query, (option) => ({
      driverKind: option.provider,
      providerDisplayName: option.providerLabel,
      name: option.modelLabel,
      slug: option.model,
      isFavorite: filter.favorites.some(
        (fav) => fav.provider === option.provider && fav.model === option.model,
      ),
    }));
  }
  if (filter.provider === "favorites") {
    return options.filter((option) =>
      filter.favorites.some(
        (fav) => fav.provider === option.provider && fav.model === option.model,
      ),
    );
  }
  // apps/web's sortProviderModelItems: a tab lists its favorites first, each group in catalog order.
  const isFavorite = (option: ProviderModelOption) =>
    filter.favorites.some((fav) => fav.provider === option.provider && fav.model === option.model);
  const tab = options.filter((option) => option.provider === filter.provider);
  return [...tab.filter(isFavorite), ...tab.filter((option) => !isFavorite(option))];
}

/**
 * apps/web's getReasoningTraitStep without prompt-typed Ultrathink: the next pickable reasoning
 * level in `direction`, wrapping around, or null when the model has fewer than two.
 */
export function stepReasoningEffort(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  direction: 1 | -1,
): { readonly id: string; readonly value: string } | null {
  const descriptor = descriptors.find(isReasoningSelect);
  const choices = descriptor ? selectableProviderOptionChoices(descriptor) : [];
  if (!descriptor || choices.length < 2) return null;
  const ordered = direction > 0 ? descriptor.options : descriptor.options.toReversed();
  const position = ordered.findIndex(
    (option) => option.id === getDescriptorStringValue(descriptor),
  );
  const next = [...ordered.slice(position + 1), ...ordered.slice(0, Math.max(position, 0))].find(
    (option) => choices.includes(option),
  );
  return next ? { id: descriptor.id, value: next.id } : null;
}

/** apps/web's adjacentModelPickerProvider: favorites, then each provider, wrapping around. */
export function adjacentPickerTab(
  providers: ReadonlyArray<ComposerCatalogProvider>,
  current: PickerTab,
  direction: 1 | -1,
): PickerTab {
  const tabs: Array<PickerTab> = ["favorites", ...providers.map((p) => p.instanceId)];
  const index = tabs.indexOf(current);
  return (
    tabs[
      index < 0
        ? direction === 1
          ? 0
          : tabs.length - 1
        : (index + direction + tabs.length) % tabs.length
    ] ?? "favorites"
  );
}

/**
 * The picker's rows as shown: a provider tab folds its older models away unless they are
 * expanded or one of them is current.
 */
export function visibleModelRows(
  options: ReadonlyArray<ProviderModelOption>,
  filter: {
    readonly query: string;
    readonly provider: PickerTab;
    readonly favorites: ReadonlyArray<ModelFavorite>;
    readonly expandedLegacy: ReadonlyArray<ProviderInstanceId>;
    readonly current: string;
  },
) {
  const searching = filter.query.trim().length > 0;
  const ranked = rankModels(options, filter);
  const favoriteKeys = new Set(filter.favorites.map((fav) => `${fav.provider}::${fav.model}`));
  const legacyProvider = filter.provider === "favorites" ? null : filter.provider;
  const legacy =
    searching || legacyProvider === null
      ? []
      : ranked.filter(
          (row) => row.isLegacy === true && !favoriteKeys.has(`${row.provider}::${row.model}`),
        );
  const legacyExpanded =
    (legacyProvider !== null && filter.expandedLegacy.includes(legacyProvider)) ||
    legacy.some((row) => `${row.provider}::${row.model}` === filter.current);
  const rows =
    legacy.length === 0 || legacyExpanded ? ranked : ranked.filter((row) => !legacy.includes(row));
  return { rows, legacy, legacyExpanded, searching, favoriteKeys };
}
