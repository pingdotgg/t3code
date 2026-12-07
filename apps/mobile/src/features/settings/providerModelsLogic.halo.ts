import {
  normalizeProviderAccentColor,
  resolveProviderInstanceDisplayName,
} from "@t3tools/client-runtime/state/provider-instance-display";
import { isReasoningControl } from "@t3tools/client-runtime/model-traits";
import {
  isManagedDriverAllowed,
  isManagedSettingPath,
  isProviderDriverKind,
  resolveProviderInstanceEnabled,
  type ModelCapabilities,
  type ModelSelection,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ServerConfig,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import {
  createModelCapabilities,
  getProviderOptionCurrentValue,
  normalizeCustomModelSlug,
  readCustomModelEntries,
  toCustomModelSetting,
  type CustomModelDefinition,
} from "@t3tools/shared/model";
import { resolveModelFavoriteSlug, resolveModelPreferences } from "@t3tools/shared/serverSettings";
import { msg, type Msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";
import type { ModelOption } from "../../lib/modelOptions";
import { describeModelPresetEffort } from "../../lib/modelPresets";
import { resolveProviderOptionDescriptors } from "../../lib/providerOptions";

/** Matches web's limit, which the server enforces on every custom model it reads. */
const MAX_CUSTOM_MODEL_LENGTH = 256;
/** Web shows a filter field once a provider reports more models than this. */
export const MODEL_FILTER_THRESHOLD = 8;

export const CUSTOM_MODEL_PLACEHOLDER_BY_KIND: Partial<Record<string, string>> = {
  codex: "gpt-6.7-codex-ultra-preview",
  claudeAgent: "claude-sonnet-5",
  cursor: "claude-sonnet-4-6",
  opencode: "openai/gpt-5",
  pi: "anthropic/claude-sonnet-5",
};

type ModelFavorite = { readonly provider: ProviderInstanceId; readonly model: string };

export interface ProviderModelsEntry {
  readonly instanceId: ProviderInstanceId;
  readonly driver: string;
  readonly driverKind: ProviderDriverKind | null;
  readonly displayName: string;
  readonly iconUrl: string | undefined;
  readonly accentColor: string | undefined;
  readonly enabled: boolean;
  readonly liveProvider: ServerProvider | undefined;
  readonly explicitInstance: ProviderInstanceConfig | undefined;
  readonly customModels: ReadonlyArray<CustomModelDefinition>;
  readonly modelsForDisplay: ReadonlyArray<ServerProviderModel>;
  readonly hiddenModels: ReadonlyArray<string>;
  readonly favoriteModels: ReadonlyArray<string>;
  readonly modelOrder: ReadonlyArray<string>;
  /** Antigravity's server ignores `customModels`, and an unknown driver stays read-only. */
  readonly canManageCustomModels: boolean;
  readonly managedDisallowed: boolean;
  readonly managedInstanceLocked: boolean;
  /** The managed policy locks this instance's hidden models and order. */
  readonly preferencesLocked: boolean;
  /** The managed policy locks every favorite. */
  readonly favoritesLocked: boolean;
  readonly statusSummary: string;
}

function storedCustomModels(instance: ProviderInstanceConfig | undefined): CustomModelDefinition[] {
  const config = instance?.config;
  if (config === null || typeof config !== "object") return [];
  return readCustomModelEntries((config as Record<string, unknown>).customModels);
}

/** Live built-in models plus the stored custom ones, which keep any capabilities the server read. */
export function deriveProviderModelsForDisplay(input: {
  readonly liveModels: ReadonlyArray<ServerProviderModel> | undefined;
  readonly customModels: ReadonlyArray<CustomModelDefinition>;
}): ReadonlyArray<ServerProviderModel> {
  const liveCustomModelsBySlug = new Map(
    (input.liveModels ?? []).flatMap((model) =>
      model.isCustom ? [[model.slug, model] as const] : [],
    ),
  );
  const serverModels = input.liveModels?.filter((model) => !model.isCustom) ?? [];
  const serverSlugs = new Set(serverModels.map((model) => model.slug));
  const customModels = input.customModels.flatMap((entry): ServerProviderModel[] =>
    serverSlugs.has(entry.slug)
      ? []
      : [
          {
            slug: entry.slug,
            name: entry.name,
            isCustom: true,
            capabilities:
              entry.capabilities ?? liveCustomModelsBySlug.get(entry.slug)?.capabilities ?? null,
          },
        ],
  );
  return [...serverModels, ...customModels];
}

function providerStatusSummary(
  input: {
    readonly enabled: boolean;
    readonly managedDisallowed: boolean;
    readonly liveProvider: ServerProvider | undefined;
  },
  resolve: MessageResolver,
): string {
  if (input.managedDisallowed) return resolve(msg("Provider not allowed"));
  if (!input.enabled) return resolve(msg("Turned off"));
  const live = input.liveProvider;
  if (!live) return resolve(msg("Not reported yet"));
  if (!live.installed) return resolve(msg("Not installed"));
  if (live.auth.status === "unauthenticated") return resolve(msg("Not signed in"));
  if (live.availability === "unavailable") return resolve(msg("Unavailable"));
  if (live.auth.status === "authenticated") return resolve(msg("Signed in"));
  return resolve(msg("Ready"));
}

function isReady(entry: ProviderModelsEntry): boolean {
  const live = entry.liveProvider;
  return (
    entry.enabled &&
    !entry.managedDisallowed &&
    live !== undefined &&
    live.installed &&
    live.auth.status !== "unauthenticated" &&
    live.availability !== "unavailable"
  );
}

/**
 * Every provider instance an environment knows: the live ones in server order, then configured
 * instances it does not report. Ready providers come first; each tier keeps that order.
 */
export function buildEnvironmentProviderEntries(
  config: ServerConfig | null | undefined,
  options: {
    readonly legacyFavorites?: ReadonlyArray<ModelFavorite>;
    readonly resolve?: MessageResolver;
  } = {},
): ReadonlyArray<ProviderModelsEntry> {
  if (!config) return [];
  const resolve = options.resolve ?? m;
  const settings = config.settings;
  const preferences = resolveModelPreferences(settings, {
    favorites: options.legacyFavorites ? [...options.legacyFavorites] : [],
  });
  const instances = settings.providerInstances;
  const liveIds = new Set(config.providers.map((provider) => provider.instanceId));
  const candidates: Array<{
    readonly instanceId: ProviderInstanceId;
    readonly live: ServerProvider | undefined;
  }> = [
    ...config.providers.map((live) => ({ instanceId: live.instanceId, live })),
    ...(Object.keys(instances) as ProviderInstanceId[])
      .filter((instanceId) => !liveIds.has(instanceId))
      .map((instanceId) => ({ instanceId, live: undefined })),
  ];

  const entries = candidates.map(({ instanceId, live }): ProviderModelsEntry => {
    const explicitInstance = Object.hasOwn(instances, instanceId)
      ? instances[instanceId]
      : undefined;
    const driver = live?.driver ?? explicitInstance?.driver ?? instanceId;
    const driverKind = isProviderDriverKind(driver) ? driver : null;
    const managedDisallowed =
      driverKind !== null && !isManagedDriverAllowed(config.managedPolicy, driverKind);
    const enabled =
      live?.enabled ??
      (explicitInstance ? resolveProviderInstanceEnabled(explicitInstance) : false);
    const canManageCustomModels = driverKind !== null && driver !== "antigravity";
    const customModels = canManageCustomModels ? storedCustomModels(explicitInstance) : [];
    const providerPreferences = preferences.providerModelPreferences[instanceId];
    const favoriteModels = [
      ...new Set(
        preferences.favorites
          .filter((favorite) => favorite.provider === instanceId)
          .map((favorite) => resolveModelFavoriteSlug(config.providers, favorite)),
      ),
    ];
    return {
      instanceId,
      driver,
      driverKind,
      displayName: resolveProviderInstanceDisplayName({
        instanceId,
        driver: driver as ServerProvider["driver"],
        displayName: live?.displayName ?? explicitInstance?.displayName,
      }),
      iconUrl: live?.iconUrl,
      accentColor: normalizeProviderAccentColor(live?.accentColor ?? explicitInstance?.accentColor),
      enabled,
      liveProvider: live,
      explicitInstance,
      customModels,
      modelsForDisplay: deriveProviderModelsForDisplay({ liveModels: live?.models, customModels }),
      hiddenModels: providerPreferences?.hiddenModels ?? [],
      favoriteModels,
      modelOrder: providerPreferences?.modelOrder ?? [],
      canManageCustomModels,
      managedDisallowed,
      managedInstanceLocked: isManagedSettingPath(
        config.managedPolicy,
        `providerInstances.${instanceId}`,
      ),
      preferencesLocked: isManagedSettingPath(
        config.managedPolicy,
        `providerModelPreferences.${instanceId}`,
      ),
      favoritesLocked: isManagedSettingPath(config.managedPolicy, "favorites"),
      statusSummary: providerStatusSummary(
        { enabled, managedDisallowed, liveProvider: live },
        resolve,
      ),
    };
  });
  return entries
    .map((entry, index) => ({ entry, index, tier: isReady(entry) ? 0 : 1 }))
    .sort((left, right) => left.tier - right.tier || left.index - right.index)
    .map(({ entry }) => entry);
}

/** Favorites first when grouped, then the saved order, then the provider's own order. */
function sortModelsForProviderInstance<T extends { readonly slug: string }>(
  models: ReadonlyArray<T>,
  options?: {
    readonly modelOrder?: ReadonlyArray<string>;
    readonly favoriteModels?: ReadonlySet<string> | ReadonlyArray<string>;
    readonly groupFavorites?: boolean;
  },
): T[] {
  const favorites =
    options?.favoriteModels instanceof Set
      ? options.favoriteModels
      : new Set(options?.favoriteModels ?? []);
  const rank = new Map((options?.modelOrder ?? []).map((slug, index) => [slug, index]));
  const original = new Map(models.map((model, index) => [model.slug, index]));
  const favoriteRank = (model: T) =>
    options?.groupFavorites === true && favorites.has(model.slug) ? 0 : 1;
  return [...models].sort(
    (left, right) =>
      favoriteRank(left) - favoriteRank(right) ||
      (rank.get(left.slug) ?? Infinity) - (rank.get(right.slug) ?? Infinity) ||
      (original.get(left.slug) ?? Infinity) - (original.get(right.slug) ?? Infinity),
  );
}

export type ModelGroup = "favorite" | "visible" | "hidden";

export interface GroupedModels {
  readonly displayModels: ReadonlyArray<ServerProviderModel>;
  readonly groupOf: (model: Pick<ServerProviderModel, "slug" | "isCustom">) => ModelGroup;
  readonly favoriteCount: number;
  readonly hiddenCount: number;
}

/**
 * Favorites, then visible, then hidden models. A row toggled on its own keeps its placement from
 * `heldPlacements` until a bulk toggle or reopen. A favorite the provider no longer reports keeps a
 * stub row, or its star could never be cleared.
 */
export function groupModelsForDisplay(
  models: ReadonlyArray<ServerProviderModel>,
  options: {
    readonly favoriteModels: ReadonlyArray<string>;
    readonly hiddenModels: ReadonlyArray<string>;
    readonly modelOrder: ReadonlyArray<string>;
    readonly heldPlacements?: ReadonlyMap<string, boolean>;
  },
): GroupedModels {
  const favoriteSet = new Set(options.favoriteModels);
  const hiddenSet = new Set(options.hiddenModels);
  const reported = new Set(models.map((model) => model.slug));
  const listed: ServerProviderModel[] = [
    ...models,
    ...options.favoriteModels.flatMap((slug): ServerProviderModel[] =>
      reported.has(slug) ? [] : [{ slug, name: slug, isCustom: false, capabilities: null }],
    ),
  ];
  const placedHidden = new Set(
    listed
      .filter((model) => options.heldPlacements?.get(model.slug) ?? hiddenSet.has(model.slug))
      .map((model) => model.slug),
  );
  const groupOf = (model: Pick<ServerProviderModel, "slug" | "isCustom">): ModelGroup =>
    favoriteSet.has(model.slug)
      ? "favorite"
      : !model.isCustom && placedHidden.has(model.slug)
        ? "hidden"
        : "visible";
  const ordered = sortModelsForProviderInstance(listed, {
    favoriteModels: favoriteSet,
    groupFavorites: true,
    modelOrder: options.modelOrder,
  });
  const displayModels = [
    ...ordered.filter((model) => groupOf(model) === "favorite"),
    ...ordered.filter((model) => groupOf(model) === "visible"),
    ...ordered.filter((model) => groupOf(model) === "hidden"),
  ];
  return {
    displayModels,
    groupOf,
    favoriteCount: displayModels.filter((model) => favoriteSet.has(model.slug)).length,
    hiddenCount: displayModels.filter((model) => !model.isCustom && hiddenSet.has(model.slug))
      .length,
  };
}

/** Hides every built-in model, or shows them all once all are hidden. Custom models stay put. */
export function nextHiddenModelsForBulkToggle(
  models: ReadonlyArray<Pick<ServerProviderModel, "slug" | "isCustom">>,
  hiddenModels: ReadonlyArray<string>,
): string[] {
  const builtInSlugs = models.filter((model) => !model.isCustom).map((model) => model.slug);
  const builtInSlugSet = new Set(builtInSlugs);
  if (builtInSlugs.every((slug) => hiddenModels.includes(slug))) {
    return hiddenModels.filter((slug) => !builtInSlugSet.has(slug));
  }
  return [...new Set([...hiddenModels, ...builtInSlugs])];
}

/** The `modelOrder` after a one-step move, or null when the neighbour sits in another group. */
export function moveModelInGroup(
  displayModels: ReadonlyArray<Pick<ServerProviderModel, "slug" | "isCustom">>,
  groupOf: (model: Pick<ServerProviderModel, "slug" | "isCustom">) => ModelGroup,
  slug: string,
  direction: -1 | 1,
): string[] | null {
  const index = displayModels.findIndex((model) => model.slug === slug);
  const nextIndex = index + direction;
  if (index < 0 || nextIndex < 0 || nextIndex >= displayModels.length) return null;
  if (groupOf(displayModels[index]!) !== groupOf(displayModels[nextIndex]!)) return null;
  const next = displayModels.map((model) => model.slug);
  [next[index], next[nextIndex]] = [next[nextIndex]!, next[index]!];
  return next;
}

const PROVIDER_ALIAS_SLUGS = new Set(["default", "auto"]);

export function hasReasoningControl(model: ServerProviderModel): boolean {
  return (model.capabilities?.optionDescriptors ?? []).some(isReasoningControl);
}

/**
 * Reasoning is the norm, so only its absence is labeled, and only when other models have it.
 * Custom and null capabilities prove nothing, and alias slugs defer to the provider's own pick.
 */
export function describeModelCapabilities(
  model: ServerProviderModel,
  flagMissingReasoning: boolean,
  resolve: MessageResolver = m,
): string[] {
  const descriptors = model.capabilities?.optionDescriptors ?? [];
  const labels: string[] = [];
  const hasFastMode = descriptors.some(
    (descriptor) =>
      descriptor.id === "fastMode" ||
      (descriptor.id === "serviceTier" &&
        descriptor.type === "select" &&
        descriptor.options.some((option) => option.id === "fast" || option.label === "Fast")),
  );
  if (hasFastMode) labels.push(resolve(msg("Fast mode")));
  if (
    flagMissingReasoning &&
    !model.isCustom &&
    model.capabilities &&
    !PROVIDER_ALIAS_SLUGS.has(model.slug) &&
    !hasReasoningControl(model)
  ) {
    labels.push(resolve(msg("No reasoning")));
  }
  return labels;
}

export type CustomModelSlugValidation =
  | { readonly ok: true; readonly slug: string }
  | { readonly ok: false; readonly error: string };

export function validateNewCustomModelSlug(
  rawInput: string,
  builtInModels: ReadonlyArray<Pick<ServerProviderModel, "slug" | "isCustom">>,
  customModels: ReadonlyArray<Pick<CustomModelDefinition, "slug">>,
  resolve: MessageResolver = m,
): CustomModelSlugValidation {
  const slug = normalizeCustomModelSlug(rawInput);
  if (!slug) return { ok: false, error: resolve(msg("Enter a model slug.")) };
  if (builtInModels.some((model) => !model.isCustom && model.slug === slug)) {
    return { ok: false, error: resolve(msg("That model is already built in.")) };
  }
  if (slug.length > MAX_CUSTOM_MODEL_LENGTH) {
    return {
      ok: false,
      error: resolve(
        msg`Model slugs must be ${{ max: MAX_CUSTOM_MODEL_LENGTH }} characters or less.`,
      ),
    };
  }
  if (customModels.some((entry) => entry.slug === slug)) {
    return { ok: false, error: resolve(msg("That custom model is already saved.")) };
  }
  return { ok: true, slug };
}

/** The instance with `config.customModels` replaced; every other field round-trips untouched. */
export function nextConfigBlobWithCustomModels(
  instance: ProviderInstanceConfig,
  nextCustomModels: ReadonlyArray<CustomModelDefinition>,
): ProviderInstanceConfig {
  const config: Record<string, unknown> =
    instance.config !== null && typeof instance.config === "object"
      ? { ...(instance.config as Record<string, unknown>) }
      : {};
  config.customModels = nextCustomModels.map(toCustomModelSetting);
  return { ...instance, config };
}

/** An instance the server only defaults still needs its driver to be saved. */
export function nextInstanceWithEnabled(
  instance: ProviderInstanceConfig | undefined,
  driver: ProviderDriverKind,
  enabled: boolean,
): ProviderInstanceConfig {
  return { ...(instance ?? { driver }), enabled };
}

export interface CustomModelSave {
  readonly models: ReadonlyArray<CustomModelDefinition>;
  /** The models as the config stream will read them back once this save lands. */
  readonly key: string;
  /** The server accepted it; only its echo is outstanding. */
  readonly replied?: true;
  /** Another writer changed the list while this save was in flight, so its echo may never come. */
  readonly raced?: true;
}

export const customModelsKey = (models: ReadonlyArray<CustomModelDefinition>) =>
  JSON.stringify(readCustomModelEntries(models.map(toCustomModelSetting)));

/**
 * Saves land in order, so an echo settles its save and every one before. The latest match wins
 * because the stream can coalesce repeats. Any other change drops replied saves and marks in-flight
 * ones raced.
 */
export function pendingCustomModelSaves(
  saves: ReadonlyArray<CustomModelSave>,
  storedKey: string,
): ReadonlyArray<CustomModelSave> {
  const echoed = saves.findLastIndex((entry) => entry.key === storedKey);
  if (echoed >= 0) return saves.slice(echoed + 1);
  return saves.flatMap((entry) => (entry.replied ? [] : [{ ...entry, raced: true as const }]));
}

/** A failed or raced save is dropped; a successful one waits for its echo. */
export function settleCustomModelSave(
  saves: ReadonlyArray<CustomModelSave>,
  sent: CustomModelSave,
  saved: boolean,
): ReadonlyArray<CustomModelSave> {
  return saves.flatMap((entry) =>
    entry.models !== sent.models
      ? [entry]
      : saved && !entry.raced
        ? [{ ...entry, replied: true as const }]
        : [],
  );
}

export interface EditorChoice {
  readonly key: string;
  readonly id: string;
  readonly label: string;
  readonly isDefault: boolean;
  readonly description?: string;
}

export interface EditorDescriptor {
  readonly key: string;
  readonly type: "select" | "boolean";
  readonly id: string;
  readonly label: string;
  readonly choices: ReadonlyArray<EditorChoice>;
  readonly currentBooleanValue?: boolean | undefined;
  readonly description?: string | undefined;
}

export interface CustomModelDraft {
  readonly slug: string;
  readonly name: string;
  readonly descriptors: ReadonlyArray<EditorDescriptor>;
}

/** `Label` is `string` once resolved; the table below holds `msg()` messages. */
export interface DescriptorPreset<Label = string> {
  readonly id: string;
  readonly label: Label;
  readonly type: "select" | "boolean";
  readonly choices?: ReadonlyArray<{ id: string; label: Label; isDefault?: boolean }>;
}

const EFFORT_CHOICES = [
  { id: "low", label: msg({ context: "reasoning level" })`Low` },
  { id: "medium", label: msg({ context: "reasoning level" })`Medium`, isDefault: true },
  { id: "high", label: msg({ context: "reasoning level" })`High` },
  { id: "xhigh", label: msg({ context: "reasoning level" })`Extra High` },
] as const;

export const DESCRIPTOR_PRESETS_BY_KIND: Partial<
  Record<string, ReadonlyArray<DescriptorPreset<string | Msg>>>
> = {
  codex: [
    {
      id: "reasoningEffort",
      label: msg({ context: "model option name" })`Reasoning`,
      type: "select",
      choices: EFFORT_CHOICES,
    },
    {
      id: "serviceTier",
      label: msg({ context: "model option name" })`Speed`,
      type: "select",
      choices: [
        { id: "default", label: msg({ context: "speed tier" })`Standard`, isDefault: true },
        { id: "fast", label: msg({ context: "speed tier" })`Fast` },
      ],
    },
  ],
  claudeAgent: [
    {
      id: "effort",
      label: msg({ context: "model option name" })`Reasoning`,
      type: "select",
      choices: [
        { id: "low", label: msg({ context: "reasoning level" })`Low` },
        { id: "medium", label: msg({ context: "reasoning level" })`Medium` },
        { id: "high", label: msg({ context: "reasoning level" })`High`, isDefault: true },
        { id: "xhigh", label: msg({ context: "reasoning level" })`Extra High` },
        { id: "max", label: msg({ context: "reasoning level" })`Max` },
      ],
    },
    { id: "fastMode", label: msg({ context: "model option name" })`Fast Mode`, type: "boolean" },
    { id: "thinking", label: msg({ context: "model option name" })`Thinking`, type: "boolean" },
  ],
  cursor: [
    {
      id: "reasoning",
      label: msg({ context: "model option name" })`Reasoning`,
      type: "select",
      choices: EFFORT_CHOICES,
    },
    { id: "fastMode", label: msg({ context: "model option name" })`Fast Mode`, type: "boolean" },
    { id: "thinking", label: msg({ context: "model option name" })`Thinking`, type: "boolean" },
  ],
  pi: [
    {
      id: "thinking",
      label: msg({ context: "model option name" })`Thinking`,
      type: "select",
      choices: [
        { id: "off", label: msg({ context: "reasoning level" })`Off` },
        { id: "minimal", label: msg({ context: "reasoning level" })`Minimal` },
        { id: "low", label: msg({ context: "reasoning level" })`Low` },
        { id: "medium", label: msg({ context: "reasoning level" })`Medium`, isDefault: true },
        { id: "high", label: msg({ context: "reasoning level" })`High` },
        { id: "xhigh", label: msg({ context: "reasoning level" })`Extra High` },
        { id: "max", label: msg({ context: "reasoning level" })`Max` },
      ],
    },
  ],
  opencode: [
    {
      id: "variant",
      label: msg({ context: "model option name" })`Reasoning`,
      type: "select",
      choices: EFFORT_CHOICES,
    },
    {
      id: "agent",
      label: msg({ context: "model option name" })`Agent`,
      type: "select",
      choices: [
        { id: "build", label: msg({ context: "OpenCode agent name" })`Build`, isDefault: true },
        { id: "plan", label: msg({ context: "OpenCode agent name" })`Plan` },
      ],
    },
  ],
};

let nextKey = 0;
function newEditorKey(): string {
  nextKey += 1;
  return `k${nextKey}`;
}

/** A preset with its labels in the UI language, which is what the editor copies into a model. */
export function resolveDescriptorPreset(
  preset: DescriptorPreset<string | Msg>,
  resolve: MessageResolver = m,
): DescriptorPreset {
  const { choices, ...rest } = preset;
  return {
    ...rest,
    label: resolve(preset.label),
    ...(choices
      ? { choices: choices.map((choice) => ({ ...choice, label: resolve(choice.label) })) }
      : {}),
  };
}

export function choiceFromPreset(choice: {
  id: string;
  label: string;
  isDefault?: boolean;
}): EditorChoice {
  return { key: newEditorKey(), id: choice.id, label: choice.label, isDefault: !!choice.isDefault };
}

export function descriptorFromPreset(preset: DescriptorPreset): EditorDescriptor {
  return {
    key: newEditorKey(),
    type: preset.type,
    id: preset.id,
    label: preset.label,
    choices: (preset.choices ?? []).map(choiceFromPreset),
  };
}

export function emptyEditorDescriptor(): EditorDescriptor {
  return { key: newEditorKey(), type: "select", id: "", label: "", choices: [] };
}

export function emptyEditorChoice(): EditorChoice {
  return { key: newEditorKey(), id: "", label: "", isDefault: false };
}

/** Custom entries lack runtime profiles for prompt-injected choices, so those are not stored. */
function descriptorToEditor(descriptor: ProviderOptionDescriptor): EditorDescriptor {
  const promptInjected = new Set(
    descriptor.type === "select" ? (descriptor.promptInjectedValues ?? []) : [],
  );
  const choices =
    descriptor.type === "select"
      ? descriptor.options.filter((option) => !promptInjected.has(option.id))
      : [];
  const defaultChoice =
    choices.find((option) => option.id === descriptor.currentValue) ??
    choices.find((option) => option.isDefault);
  return {
    key: newEditorKey(),
    type: descriptor.type,
    id: descriptor.id,
    label: descriptor.label,
    ...(descriptor.description !== undefined ? { description: descriptor.description } : {}),
    ...(descriptor.type === "boolean" && descriptor.currentValue !== undefined
      ? { currentBooleanValue: descriptor.currentValue }
      : {}),
    choices: choices.map((option) => ({
      key: newEditorKey(),
      id: option.id,
      label: option.label,
      ...(option.description !== undefined ? { description: option.description } : {}),
      isDefault: option === defaultChoice,
    })),
  };
}

export function draftFromDefinition(entry: CustomModelDefinition): CustomModelDraft {
  return {
    slug: entry.slug,
    name: entry.name === entry.slug ? "" : entry.name,
    descriptors: (entry.capabilities?.optionDescriptors ?? []).map(descriptorToEditor),
  };
}

/** Claude context choices need runtime suffix mappings that custom entries do not carry. */
export function descriptorsFromCapabilities(
  capabilities: ModelCapabilities | null | undefined,
  driverKind: string | null,
): EditorDescriptor[] {
  return (capabilities?.optionDescriptors ?? [])
    .filter((descriptor) => driverKind !== "claudeAgent" || descriptor.id !== "contextWindow")
    .map(descriptorToEditor);
}

export function validateCustomModelDraft(
  draft: CustomModelDraft,
  resolve: MessageResolver = m,
): string | null {
  const seenIds = new Set<string>();
  for (const [index, descriptor] of draft.descriptors.entries()) {
    const position = index + 1;
    const id = descriptor.id.trim();
    if (!id) return resolve(msg`Option ${{ position }} needs an id.`);
    if (seenIds.has(id)) return resolve(msg`Option ${{ position }}: id "${{ id }}" is used twice.`);
    seenIds.add(id);
    if (!descriptor.label.trim()) return resolve(msg`Option ${{ position }} needs a label.`);
    if (descriptor.type !== "select") continue;
    if (descriptor.choices.length === 0) {
      return resolve(msg`Option ${{ position }} needs at least one choice.`);
    }
    const seenChoices = new Set<string>();
    for (const choice of descriptor.choices) {
      const choiceId = choice.id.trim();
      if (!choiceId) return resolve(msg`Option ${{ position }} has a choice without a value.`);
      if (seenChoices.has(choiceId)) {
        return resolve(msg`Option ${{ position }}: choice "${{ choiceId }}" is used twice.`);
      }
      seenChoices.add(choiceId);
    }
  }
  return null;
}

export function definitionFromDraft(draft: CustomModelDraft): CustomModelDefinition {
  const descriptors: ProviderOptionDescriptor[] = draft.descriptors.map((descriptor) => {
    const id = descriptor.id.trim();
    const label = descriptor.label.trim();
    if (descriptor.type === "boolean") {
      return {
        id,
        label,
        type: "boolean",
        ...(descriptor.description !== undefined ? { description: descriptor.description } : {}),
        ...(descriptor.currentBooleanValue !== undefined
          ? { currentValue: descriptor.currentBooleanValue }
          : {}),
      };
    }
    const options = descriptor.choices.map((choice) => ({
      id: choice.id.trim(),
      label: choice.label.trim() || choice.id.trim(),
      ...(choice.description !== undefined ? { description: choice.description } : {}),
      ...(choice.isDefault ? { isDefault: true } : {}),
    }));
    const currentValue = options.find((option) => option.isDefault)?.id;
    return {
      id,
      label,
      type: "select",
      ...(descriptor.description !== undefined ? { description: descriptor.description } : {}),
      options,
      ...(currentValue ? { currentValue } : {}),
    };
  });
  const name = draft.name.trim();
  return {
    slug: draft.slug,
    name: name || draft.slug,
    capabilities:
      descriptors.length > 0 ? createModelCapabilities({ optionDescriptors: descriptors }) : null,
  };
}

type PresetModel = Pick<ModelOption, "capabilities">;

/**
 * Every option a preset can pin for its model, reasoning first. Prompt-injected choices (such as
 * Claude's ultrathink) belong to the prompt, so a preset never stores them.
 */
export function modelPresetOptionDescriptors(
  option: PresetModel,
  selection: ModelSelection,
): ReadonlyArray<ProviderOptionDescriptor> {
  const descriptors = resolveProviderOptionDescriptors({
    capabilities: option.capabilities,
    selections: selection.options,
  }).flatMap((descriptor): ProviderOptionDescriptor[] => {
    if (descriptor.type !== "select") return [descriptor];
    const injected = new Set(descriptor.promptInjectedValues ?? []);
    const options = descriptor.options.filter((choice) => !injected.has(choice.id));
    if (options.length === 0) return [];
    return [options.length === descriptor.options.length ? descriptor : { ...descriptor, options }];
  });
  return [
    ...descriptors.filter((descriptor) => isReasoningControl(descriptor)),
    ...descriptors.filter((descriptor) => !isReasoningControl(descriptor)),
  ];
}

/** The selection with one option set; every other saved option stays as it was. */
export function applyModelPresetOptionChange(
  option: PresetModel,
  selection: ModelSelection,
  change: ProviderOptionSelection,
): ModelSelection {
  const descriptor = modelPresetOptionDescriptors(option, selection).find(
    (candidate) => candidate.id === change.id,
  );
  const valid =
    descriptor !== undefined &&
    (descriptor.type === "boolean"
      ? typeof change.value === "boolean"
      : typeof change.value === "string" &&
        descriptor.options.some((choice) => choice.id === change.value));
  if (!valid) return selection;
  return {
    ...selection,
    options: [...(selection.options ?? []).filter((item) => item.id !== change.id), change],
  };
}

/** Effort, then each option the preset sets away from the model's default, such as "High · Fast". */
export function describeModelPresetOptions(
  option: ModelOption,
  selection: ModelSelection,
  resolve: MessageResolver = m,
): string {
  const effort = describeModelPresetEffort(option, selection);
  const defaults = resolveProviderOptionDescriptors({
    capabilities: option.capabilities,
    selections: undefined,
  });
  const descriptors = modelPresetOptionDescriptors(option, selection);
  // The same descriptor `describeModelPresetEffort` reads, which `effort` already shows.
  const effortId = descriptors.find(
    (descriptor) =>
      descriptor.type === "select" &&
      (descriptor.role === "reasoning" ||
        descriptor.id === "reasoningEffort" ||
        descriptor.id === "effort"),
  )?.id;
  const extras = descriptors.flatMap((descriptor) => {
    if (effort && descriptor.id === effortId) return [];
    const value = getProviderOptionCurrentValue(descriptor, selection);
    const base = getProviderOptionCurrentValue(
      defaults.find((candidate) => candidate.id === descriptor.id),
      { instanceId: selection.instanceId, model: selection.model },
    );
    if (value === undefined || value === base) return [];
    if (descriptor.type === "boolean") {
      return [
        value === true ? descriptor.label : resolve(msg`${{ option: descriptor.label }} off`),
      ];
    }
    const label = descriptor.options.find((choice) => choice.id === value)?.label;
    return label ? [label] : [];
  });
  return [effort, ...extras].filter(Boolean).join(" · ");
}
