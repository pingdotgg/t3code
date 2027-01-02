import {
  buildTraitsTriggerDisplay,
  getDescriptorStringValue,
  isReasoningControl,
  isReasoningSelect,
  selectableProviderOptionChoices,
} from "@t3tools/client-runtime/model-traits";
import { rankModelPickerSearch } from "@t3tools/client-runtime/model-search";
import { groupModelsBySubProvider } from "@t3tools/client-runtime/providerSubProviders";
import { resolveModelShortName } from "@t3tools/client-runtime/provider-clients";
import { DEFAULT_MODEL_BY_PROVIDER, type ProviderOptionDescriptor } from "@t3tools/contracts/model";
import { isProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  buildExplicitProviderOptionSelectionsFromDescriptors,
  compatibleProviderOptionSelections,
  getProviderOptionCurrentLabel,
  getProviderOptionDescriptors,
} from "@t3tools/shared/model";

import { mSource, msg, type M } from "gt-i18n";
import type { ProviderModelOption } from "../../model.ts";
import type {
  ComposerCatalog,
  ComposerCatalogModel,
  ComposerCatalogProvider,
  ModelFavorite,
  ModelOptionSelection,
  PickerTab,
} from "../../domain/composer/composerSchemas.ts";

/** The providers turned on in settings; the catalog also lists those turned off. */
export const enabledProviders = (
  catalog: ComposerCatalog | null,
): ReadonlyArray<ComposerCatalogProvider> =>
  catalog?.providers.filter((entry) => entry.enabled) ?? [];

/** An enabled provider of the catalog. */
export function findCatalogProvider(
  catalog: ComposerCatalog | null,
  provider: ProviderInstanceId,
): ComposerCatalogProvider | undefined {
  return catalog?.providers.find((entry) => entry.enabled && entry.instanceId === provider);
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

export function selectsPlanAgent(selections: ReadonlyArray<ModelOptionSelection>): boolean {
  return selections.some((selection) => selection.id === "agent" && selection.value === "plan");
}

/**
 * apps/web's withoutPlanAgentOption: plan mode is the composer's own toggle, so OpenCode's plan
 * agent is not offered as an agent. A hidden plan agent falls back only to the declared default.
 */
export function withoutPlanAgentOption(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ProviderOptionDescriptor> {
  return descriptors.flatMap((descriptor) => {
    if (descriptor.type !== "select" || descriptor.id !== "agent") return [descriptor];
    const options = descriptor.options.filter((option) => option.id !== "plan");
    if (options.length === 0) return [];
    const { currentValue: storedValue, ...rest } = descriptor;
    const currentValue =
      storedValue && options.some((option) => option.id === storedValue)
        ? storedValue
        : options.find((option) => option.isDefault)?.id;
    return [{ ...rest, options, ...(currentValue ? { currentValue } : {}) }];
  });
}

/** The model's option descriptors with the composer's selections applied as current values. */
export function currentDescriptors(
  model: ComposerCatalogModel | undefined,
  selections: ReadonlyArray<ModelOptionSelection>,
): ReadonlyArray<ProviderOptionDescriptor> {
  if (!model || model.descriptors.length === 0) return [];
  return getProviderOptionDescriptors({
    caps: { optionDescriptors: [...withoutPlanAgentOption(model.descriptors)] },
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

/**
 * `selections` with option `id` set to `value`. As apps/web's replaceDescriptorCurrentValue, other
 * options the model cannot run with the pick move to their nearest value.
 */
export function withSelection(
  model: ComposerCatalogModel | undefined,
  selections: ReadonlyArray<ModelOptionSelection>,
  id: string,
  value: string | boolean,
): ReadonlyArray<ModelOptionSelection> {
  const picked = { id, value };
  return compatibleProviderOptionSelections(
    withoutPlanAgentOption(model?.descriptors ?? []),
    [...selections.filter((selection) => selection.id !== id), picked] as never,
    [picked] as never,
  ) as ReadonlyArray<ModelOptionSelection>;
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
// Older servers offer Ultracode as a level. It changes the workflow, so it keeps its name.
// Max and Ultra sit above the bar scale. Default and Auto leave the level to the agent.
const NAMED_LEVELS = new Set(["ultracode", "max", "default", "auto", "ultra"]);
const OFF_LEVELS = new Set(["off", "none"]);
// More bars than this no longer fit the glyph's height in whole pixels.
const MAX_BARS = 7;

/**
 * apps/web's resolveEffortGlyph: a reasoning select as bars, one per ordinary level, filled up to
 * the current one, with an off level as none filled. Max, Default, Auto, Ultra, prompt-injected
 * and workflow levels keep their names.
 */
export function resolveEffortGlyph(descriptor: SelectDescriptor, current: string | null) {
  const special = new Set([...(descriptor.promptInjectedValues ?? []), ...NAMED_LEVELS]);
  const listed = descriptor.options.filter((option) => !special.has(option.id));
  const last = listed.at(-1);
  if (listed.length < 2 || listed.length > MAX_BARS || current === null || last === undefined) {
    return null;
  }
  // ACP agents may list levels high to low; an off level last marks that order.
  const levels = OFF_LEVELS.has(last.id) ? listed.toReversed() : listed;
  const startsAtOff = OFF_LEVELS.has(levels[0]?.id ?? "");
  const count = startsAtOff ? levels.length - 1 : levels.length;
  if (special.has(current)) {
    const label = descriptor.options.find((option) => option.id === current)?.label ?? current;
    return { count, filled: count, special: label, label };
  }
  const index = levels.findIndex((option) => option.id === current);
  const level = levels[index];
  if (level === undefined) return null;
  return { count, filled: startsAtOff ? index : index + 1, special: null, label: level.label };
}

/** apps/web's effortBarHeights: bars rising by one whole-pixel step from about half height. */
export function effortBarHeights(count: number, maxBar: number): Array<number> {
  // Rounding each bar separately mixes 1px and 2px steps, so round the step once.
  const step = Math.max(1, Math.round(maxBar / 2 / Math.max(count - 1, 1)));
  return Array.from({ length: count }, (_, index) => maxBar - (count - 1 - index) * step);
}

export function describeEffort(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  resolve: M = mSource,
  /** The prompt asks for Ultrathink (shared isClaudeUltrathinkPrompt). */
  promptUltrathink = false,
  /** The Appearance setting: level names, or bars for ordinary levels. */
  effortDisplay: "label" | "bars" = "label",
) {
  if (descriptors.length === 0) return null;
  const reasoning = descriptors.find(isReasoningSelect);
  // apps/web's ultrathinkPromptControlled: a model whose effort the prompt can raise says so.
  const ultrathink =
    promptUltrathink &&
    reasoning !== undefined &&
    reasoning.type === "select" &&
    (reasoning.promptInjectedValues?.length ?? 0) > 0;
  const display = buildTraitsTriggerDisplay({
    descriptors,
    primarySelectDescriptorId: reasoning?.id ?? null,
    ultrathinkPromptControlled: ultrathink,
  });
  const { effort } = splitDescriptors(descriptors);
  const glyph =
    effort?.type === "select"
      ? resolveEffortGlyph(
          effort,
          ultrathink && effort === reasoning ? "ultrathink" : getDescriptorStringValue(effort),
        )
      : null;
  // Workflow levels such as Ultracode always show their name; the setting names every level.
  const word = glyph
    ? (glyph.special ?? (effortDisplay === "label" ? glyph.label : null))
    : !effort
      ? null
      : ultrathink && effort === reasoning
        ? "Ultrathink"
        : effort.type === "boolean"
          ? effort.currentValue === true
            ? resolve(msg`${{ option: effort.label }} On`)
            : resolve(msg`${{ option: effort.label }} Off`)
          : (getProviderOptionCurrentLabel(effort) ??
            (effort.id === "thinking" ? effort.label : null));
  // Agent options such as modes live in the picker; the trigger adds only the context window.
  const contextWindowDescriptor = descriptors.find(
    (descriptor) => descriptor.type === "select" && descriptor.id === "contextWindow",
  );
  return {
    word,
    /** Bars drawn when no word names the level. */
    glyph: word === null && glyph !== null ? { count: glyph.count, filled: glyph.filled } : null,
    contextWindow:
      contextWindowDescriptor === undefined
        ? null
        : getProviderOptionCurrentLabel(contextWindowDescriptor),
    speed:
      display.speedIcon === "ultrafast"
        ? "Ultrafast"
        : display.speedIcon === "fast"
          ? "Fast"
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

/**
 * apps/web's selectable rail tiles: an enabled provider that is ready, needs setup, or holds the
 * selected model marked unavailable.
 */
export const pickerTabSelectable = (
  provider: ComposerCatalogProvider,
  unavailableProvider: ProviderInstanceId | null,
) =>
  provider.enabled &&
  (provider.pickerReady || provider.offersSetup || provider.instanceId === unavailableProvider);

/** apps/web's adjacentModelPickerProvider: favorites, then each provider, wrapping around. */
export function adjacentPickerTab(
  providers: ReadonlyArray<ComposerCatalogProvider>,
  current: PickerTab,
  direction: 1 | -1,
  unavailableProvider: ProviderInstanceId | null = null,
): PickerTab {
  const tabs: Array<PickerTab> = [
    "favorites",
    ...providers
      .filter((p) => pickerTabSelectable(p, unavailableProvider))
      .map((p) => p.instanceId),
  ];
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

/** apps/web's modelPickerSubProviderSectionKey. */
export const subProviderSectionKey = (provider: ProviderInstanceId, name: string) =>
  `subprovider:${provider}:${name}`;

/**
 * The picker's rows as shown: a provider tab folds its older models away unless they are
 * expanded or one of them is current. A provider whose models run on several backends lists each
 * as a section instead, which shows its models when expanded; search and Favorites stay flat.
 */
export function visibleModelRows(
  options: ReadonlyArray<ProviderModelOption>,
  filter: {
    readonly query: string;
    readonly provider: PickerTab;
    readonly favorites: ReadonlyArray<ModelFavorite>;
    readonly expandedLegacy: ReadonlyArray<ProviderInstanceId>;
    readonly current: string;
    readonly providers?: ReadonlyArray<ComposerCatalogProvider>;
    /** Sub-provider sections (`subProviderSectionKey`) whose models show. */
    readonly expandedSubProviders?: ReadonlyArray<string>;
  },
) {
  const searching = filter.query.trim().length > 0;
  const ranked = rankModels(options, filter);
  const favoriteKeys = new Set(filter.favorites.map((fav) => `${fav.provider}::${fav.model}`));
  const legacyProvider = filter.provider === "favorites" ? null : filter.provider;
  const catalogProvider =
    searching || legacyProvider === null
      ? undefined
      : filter.providers?.find((entry) => entry.instanceId === legacyProvider);
  const subProviders = catalogProvider?.subProviders;
  if (legacyProvider !== null && subProviders !== undefined && subProviders.length > 0) {
    const { ungrouped, groups } = groupModelsBySubProvider(
      ranked,
      subProviders,
      (row) => catalogProvider?.models.find((model) => model.slug === row.model)?.subProvider,
    );
    const sections = groups.map(({ subProvider, models }) => {
      const key = subProviderSectionKey(legacyProvider, subProvider.name);
      return {
        key,
        name: subProvider.name,
        unavailableReason: subProvider.unavailableReason ?? null,
        models,
        expanded: filter.expandedSubProviders?.includes(key) === true,
      };
    });
    return {
      rows: [
        ...ungrouped,
        ...sections.flatMap((section) => (section.expanded ? section.models : [])),
      ],
      ungrouped,
      sections,
      legacy: [],
      legacyExpanded: false,
      searching,
      favoriteKeys,
    };
  }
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
  return { rows, ungrouped: rows, sections: [], legacy, legacyExpanded, searching, favoriteKeys };
}

// apps/web's RUNTIME_MODEL_CATALOG_DRIVERS: these discover models at runtime, so a refresh can
// briefly omit the model the user chose.
const RUNTIME_MODEL_CATALOG_DRIVERS: ReadonlySet<string> = new Set([
  "codex",
  "opencode",
  "antigravity",
  "cursor",
  "githubCopilot",
  "pi",
  "acpRegistry",
]);

/**
 * apps/web's appendUnavailableDynamicModelSelection: the selected model of a runtime-catalog
 * provider that no longer lists it stays in the picker, marked unavailable, rather than vanishing.
 */
export function withUnavailableSelection(
  options: ReadonlyArray<ProviderModelOption>,
  catalog: ComposerCatalog | null,
  provider: ProviderInstanceId,
  model: string,
): { readonly options: ReadonlyArray<ProviderModelOption>; readonly unavailable: string | null } {
  const entry = catalog?.providers.find((candidate) => candidate.instanceId === provider);
  const slug = model.trim();
  if (entry === undefined || slug.length === 0) return { options, unavailable: null };
  const driver = entry.driver;
  if (!RUNTIME_MODEL_CATALOG_DRIVERS.has(driver)) return { options, unavailable: null };
  // These markers follow the session's current model rather than naming a missing one.
  if (
    (driver === "antigravity" || driver === "acpRegistry") &&
    isProviderDriverKind(driver) &&
    slug === DEFAULT_MODEL_BY_PROVIDER[driver]
  ) {
    return { options, unavailable: null };
  }
  if (
    entry.models.some((candidate) => candidate.slug === slug) ||
    options.some((option) => option.provider === provider && option.model === slug)
  ) {
    return { options, unavailable: null };
  }
  return {
    options: [
      ...options,
      { provider, providerLabel: entry.displayName, model: slug, modelLabel: slug },
    ],
    unavailable: `${provider}::${slug}`,
  };
}

/**
 * apps/web's shouldIncludeModelPickerOption: a provider that isn't ready offers no models, save
 * the selected one it no longer lists.
 */
export function withPickerReadyProviders(
  picker: {
    readonly options: ReadonlyArray<ProviderModelOption>;
    readonly unavailable: string | null;
  },
  catalog: ComposerCatalog | null,
) {
  const unready = new Set(
    catalog?.providers.flatMap((entry) => (entry.pickerReady ? [] : [entry.instanceId])),
  );
  return unready.size === 0
    ? picker
    : {
        ...picker,
        options: picker.options.filter(
          (option) =>
            !unready.has(option.provider) ||
            `${option.provider}::${option.model}` === picker.unavailable,
        ),
      };
}

/**
 * apps/web's lockedProvider: a started thread that can't switch providers lists only its driver's
 * models. Another instance of that driver stays listed, disabled (`lockedOut`).
 */
export function withProviderLock(
  options: ReadonlyArray<ProviderModelOption>,
  catalog: ComposerCatalog | null,
  lockedInstance: ProviderInstanceId | null | undefined,
): ReadonlyArray<ProviderModelOption> {
  if (lockedInstance == null) return options;
  const driverOf = (instanceId: ProviderInstanceId) =>
    findCatalogProvider(catalog, instanceId)?.driver ?? instanceId;
  const driver = driverOf(lockedInstance);
  return options.filter((option) => driverOf(option.provider) === driver);
}

/** The row can't be picked in a thread locked to `lockedInstance`. */
export const lockedOut = (
  row: Pick<ProviderModelOption, "provider">,
  lockedInstance: ProviderInstanceId | null | undefined,
) => lockedInstance != null && row.provider !== lockedInstance;
