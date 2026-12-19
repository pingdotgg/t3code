import {
  type CustomModelSetting,
  type ModelCapabilities,
  type ModelSelection,
  ProviderDriverKind,
  type ServerProviderModel,
  type ServerProviderUpdateRequiredModel,
} from "@t3tools/contracts";
import type { ModelInfo as ClaudeModelInfo } from "@anthropic-ai/claude-agent-sdk";
import * as Option from "effect/Option";
import {
  getModelSelectionStringOptionValue,
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
  readCustomModelEntries,
} from "@t3tools/shared/model";
import { compareSemverVersions } from "@t3tools/shared/semver";

import {
  type ClaudeCodeCompatibility,
  type ClaudeCodeProfile,
  decodeClaudeModelAdapter,
  decodeClaudeProfileAdapter,
} from "./ClaudeModelManifest.ts";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import { BUNDLED_MODEL_MANIFEST, resolveProviderCatalog } from "./ModelManifest.ts";

const CLAUDE = ProviderDriverKind.make("claudeAgent");
const EMPTY_CAPABILITIES: ModelCapabilities = { optionDescriptors: [] };

export interface ClaudeCatalogModel {
  readonly model: ServerProviderModel;
  readonly runtime: ClaudeCodeProfile;
  readonly compatibility: ClaudeCodeCompatibility;
  /** What to send Claude Code instead of the slug, from its own model list. */
  readonly apiModel?: string;
}

export interface ClaudeModelCatalog {
  readonly models: ReadonlyArray<ClaudeCatalogModel>;
}

function tryResolveClaudeModelCatalog(
  resolved: ModelCatalog.ProviderCatalog | undefined,
): ClaudeModelCatalog | null {
  if (!resolved) return null;

  const models: Array<ClaudeCatalogModel> = [];
  for (const entry of resolved.models) {
    const profile = decodeClaudeProfileAdapter(entry.profileAdapter ?? {});
    const adapter = decodeClaudeModelAdapter(entry.adapter ?? {});
    if (Option.isNone(profile) || Option.isNone(adapter)) return null;
    const model = ModelCatalog.catalogServerModel(resolved, entry);
    models.push({
      model: { ...model, capabilities: withUltracodeToggle(model.capabilities) },
      runtime: profile.value.claudeCode ?? {},
      compatibility: adapter.value.claudeCode ?? {},
    });
  }

  return {
    models,
  };
}

// The manifest keeps Ultracode as an effort level because released servers read it from main.
export function withUltracodeToggle(
  capabilities: ModelCapabilities | null,
): ModelCapabilities | null {
  const descriptors = capabilities?.optionDescriptors ?? [];
  const effortIndex = descriptors.findIndex(
    (descriptor) =>
      descriptor.id === "effort" &&
      descriptor.type === "select" &&
      descriptor.options.some((option) => option.id === "ultracode"),
  );
  const effort = descriptors[effortIndex];
  if (effort?.type !== "select") return capabilities;
  const ultracodeByDefault =
    (effort.currentValue ?? effort.options.find((option) => option.isDefault)?.id) === "ultracode";
  const hasXhigh = effort.options.some((option) => option.id === "xhigh");
  // Ultracode ran at xhigh, so a model that offered it keeps xhigh, and its default moves there.
  const options = effort.options.flatMap(({ isDefault, ...option }) => {
    if (option.id === "ultracode") {
      return hasXhigh
        ? []
        : [{ id: "xhigh", label: "Extra High", ...(isDefault ? { isDefault } : {}) }];
    }
    if (ultracodeByDefault && option.id === "xhigh") return [{ ...option, isDefault: true }];
    return [isDefault && !ultracodeByDefault ? { ...option, isDefault } : option];
  });
  return {
    optionDescriptors: descriptors.toSpliced(
      effortIndex,
      1,
      {
        ...effort,
        ...(effort.currentValue === "ultracode" ? { currentValue: "xhigh" } : {}),
        options,
      },
      {
        id: "ultracode",
        label: "Ultracode",
        type: "boolean",
        ...(ultracodeByDefault ? { currentValue: true } : {}),
      },
    ),
  };
}

/** Resolve the fallback on each read so its new-model badges can expire. */
export function resolveClaudeModelCatalog(
  catalog: ModelCatalog.ProviderCatalog | undefined,
): ClaudeModelCatalog {
  return (
    tryResolveClaudeModelCatalog(catalog) ??
    tryResolveClaudeModelCatalog(
      resolveProviderCatalog(BUNDLED_MODEL_MANIFEST, CLAUDE) ?? undefined,
    ) ?? {
      models: [],
    }
  );
}

export const BUNDLED_CLAUDE_MODEL_CATALOG = resolveClaudeModelCatalog(undefined);

export function scopeClaudeModelCatalog(
  catalog: ClaudeModelCatalog,
  customModels: ReadonlyArray<CustomModelSetting>,
): ClaudeModelCatalog {
  const customEntries = readCustomModelEntries(customModels);
  if (customEntries.length === 0) return catalog;
  const customAliases = new Set(customEntries.map((entry) => entry.slug.toLowerCase()));

  const builtInModels = catalog.models.map((entry) => {
    if (!entry.model.aliases?.some((alias) => customAliases.has(alias.toLowerCase()))) {
      return entry;
    }
    return {
      ...entry,
      model: {
        ...entry.model,
        aliases: entry.model.aliases.filter((alias) => !customAliases.has(alias.toLowerCase())),
      },
    };
  });
  const builtInSlugs = new Set(builtInModels.map((entry) => entry.model.slug));
  const customCatalogModels: Array<ClaudeCatalogModel> = [];
  for (const entry of customEntries) {
    if (!entry.capabilities || builtInSlugs.has(entry.slug)) continue;
    customCatalogModels.push({
      model: {
        slug: entry.slug,
        name: entry.name,
        isCustom: true,
        capabilities: withUltracodeToggle(entry.capabilities),
      },
      runtime: {},
      compatibility: {},
    });
  }

  return { models: [...builtInModels, ...customCatalogModels] };
}

const CLAUDE_EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

// Mythos is account-gated, so it stays out of the manifest: released servers fetch that file from
// main and would list it for every account. Claude Code reports it only where it is available.
const CLAUDE_REPORTED_ULTRACODE_MODELS = new Set(["claude-mythos-5-1", "claude-mythos-5-2"]);

function claudeReportedModelOffersUltracode(id: string): boolean {
  return CLAUDE_REPORTED_ULTRACODE_MODELS.has(id.replaceAll(".", "-"));
}

const CLAUDE_REPORTED_ULTRACODE_DESCRIPTOR = {
  id: "ultracode",
  label: "Ultracode",
  type: "boolean",
} as const;

function stripClaudeContextWindowSuffix(value: string): string {
  return value.replace(/\[[^\]]*\]$/, "").trim();
}

/** A custom entry replaces the reported one, so it takes that entry's Ultracode toggle. */
export function withClaudeReportedUltracode(
  models: ReadonlyArray<ServerProviderModel>,
  reported: ReadonlyArray<ClaudeModelInfo> | undefined,
): ReadonlyArray<ServerProviderModel> {
  const ultracodeIds = new Set(
    (reported ?? []).flatMap((info) => {
      const ids = [info.value, info.resolvedModel ?? ""].map((id) =>
        stripClaudeContextWindowSuffix(id).toLowerCase(),
      );
      return ids.some(claudeReportedModelOffersUltracode) ? ids.filter(Boolean) : [];
    }),
  );
  return models.map((model) => {
    const descriptors = model.capabilities?.optionDescriptors ?? [];
    if (
      !model.isCustom ||
      !ultracodeIds.has(stripClaudeContextWindowSuffix(model.slug).toLowerCase()) ||
      descriptors.some((descriptor) => descriptor.id === "ultracode")
    ) {
      return model;
    }
    return {
      ...model,
      capabilities: {
        ...model.capabilities,
        optionDescriptors: [...descriptors, CLAUDE_REPORTED_ULTRACODE_DESCRIPTOR],
      },
    };
  });
}

export function claudeReportedModels(
  catalog: ClaudeModelCatalog,
  customModels: ReadonlyArray<CustomModelSetting>,
  reported: ReadonlyArray<ClaudeModelInfo> | undefined,
): { models: ReadonlyArray<ServerProviderModel>; hasNonCatalogModels: boolean } {
  if (!reported?.length) return { models: [], hasNonCatalogModels: false };
  const catalogIds = new Set(
    catalog.models
      .flatMap(({ model }) => [model.slug, ...(model.aliases ?? [])])
      .map((id) => stripClaudeContextWindowSuffix(id).toLowerCase()),
  );
  const customIds = new Set(
    readCustomModelEntries(customModels).map((entry) =>
      stripClaudeContextWindowSuffix(entry.slug).toLowerCase(),
    ),
  );
  const known = new Set([...catalogIds, ...customIds]);
  // A family row's target can also be listed on its own with a modelPicker label.
  const labels = new Map<string, string>();
  for (const info of reported) {
    const value = info.value.trim();
    const id = stripClaudeContextWindowSuffix(value).toLowerCase();
    const label = info.displayName.trim();
    if (CLAUDE_CODE_FAMILY_ALIASES.has(id) || !label || label === value || labels.has(id)) continue;
    labels.set(id, label);
  }
  let hasNonCatalogModels = false;
  const models: Array<ServerProviderModel> = [];
  for (const info of reported) {
    const slug = info.value.trim();
    // `default` is Claude Code's pointer at its own default model, not a model.
    if (!slug || slug === "default") continue;
    const valueId = stripClaudeContextWindowSuffix(slug).toLowerCase();
    const resolvedId = stripClaudeContextWindowSuffix(info.resolvedModel ?? "").toLowerCase();
    const ids = [valueId, resolvedId].filter((id) => id.length > 0);
    const gatewayValue = !catalogIds.has(valueId);
    // Claude Code can report family routes from environment settings even on a gateway cache miss.
    const reportsGatewayModel = gatewayValue
      ? customIds.has(valueId) || !catalogIds.has(resolvedId)
      : resolvedId !== "" &&
        (customIds.has(valueId) || customIds.has(resolvedId)) &&
        !catalogIds.has(resolvedId) &&
        !catalogIds.has(stripClaudeBackendDecoration(resolvedId));
    if (reportsGatewayModel && !CLAUDE_CODE_FAMILY_ALIASES.has(valueId)) {
      hasNonCatalogModels = true;
    }
    // Claude Code lists a model that ANTHROPIC_DEFAULT_*_MODEL names only as the family rows.
    const routedModel =
      CLAUDE_CODE_FAMILY_ALIASES.has(valueId) &&
      resolvedId !== "" &&
      !catalogIds.has(resolvedId) &&
      !catalogIds.has(stripClaudeBackendDecoration(resolvedId)) &&
      !catalogIds.has(resolvedId.replace(/-\d{8}$/, ""))
        ? stripClaudeContextWindowSuffix(info.resolvedModel ?? "")
        : undefined;
    const rowIds = routedModel ? [resolvedId] : ids;
    if (rowIds.some((id) => known.has(id))) continue;
    for (const id of rowIds) known.add(id);
    const efforts = info.supportsEffort ? (info.supportedEffortLevels ?? []) : [];
    models.push({
      slug: routedModel ?? slug,
      name: routedModel ? (labels.get(resolvedId) ?? routedModel) : info.displayName.trim() || slug,
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          ...(efforts.length
            ? [
                {
                  id: "effort",
                  label: "Reasoning",
                  type: "select" as const,
                  // `default` is not an effort, so choosing it sends none and Claude Code picks.
                  options: [
                    { id: "default", label: "Default", isDefault: true },
                    ...efforts.map((id) => ({ id, label: CLAUDE_EFFORT_LABELS[id] ?? id })),
                  ],
                },
              ]
            : []),
          ...(ids.some(claudeReportedModelOffersUltracode)
            ? [CLAUDE_REPORTED_ULTRACODE_DESCRIPTOR]
            : []),
        ],
      },
    });
  }
  return { models, hasNonCatalogModels };
}

export function resolveClaudeCatalogModel(
  catalog: ClaudeModelCatalog,
  slugOrAlias: string | null | undefined,
): ClaudeCatalogModel | undefined {
  const value = slugOrAlias?.trim();
  if (!value) return undefined;
  return (
    catalog.models.find((entry) => entry.model.slug === value) ??
    catalog.models.find((entry) =>
      entry.model.aliases?.some((alias) => alias.toLowerCase() === value.toLowerCase()),
    )
  );
}

// Cloud backends decorate first-party ids: Bedrock adds a region prefix and a
// version ("us.anthropic.claude-opus-4-6-v1"), Vertex adds "@<date>".
function stripClaudeBackendDecoration(wireModel: string): string {
  return wireModel
    .replace(/^(?:[a-z-]+\.)?anthropic\./, "")
    .replace(/-v\d+(?::\d+)?$/, "")
    .replace(/@[^@]*$/, "");
}

/**
 * On Bedrock, Vertex and similar backends Claude Code does not accept the first-party slug: it
 * either sends it verbatim or, when `availableModels` excludes it, silently runs the default
 * model instead. Its model list names the id that does work, often a family alias that
 * `ANTHROPIC_DEFAULT_*_MODEL` points at a backend id.
 */
export function withClaudeCodeModelRoutes(
  catalog: ClaudeModelCatalog,
  reportedModels: ReadonlyArray<Pick<ClaudeModelInfo, "value" | "resolvedModel">>,
): ClaudeModelCatalog {
  const apiModels = new Map<string, string>();
  for (const reported of reportedModels) {
    if (reported.value === "default") continue;
    const wireModel = stripClaudeContextWindowSuffix(reported.resolvedModel ?? reported.value);
    const firstPartyModel = stripClaudeBackendDecoration(wireModel);
    if (firstPartyModel === wireModel) continue;
    const entry = resolveClaudeCatalogModel(catalog, firstPartyModel);
    if (!entry || apiModels.has(entry.model.slug)) continue;
    apiModels.set(entry.model.slug, stripClaudeContextWindowSuffix(reported.value));
  }
  if (apiModels.size === 0) return catalog;
  return {
    models: catalog.models.map((entry) => {
      const apiModel = apiModels.get(entry.model.slug);
      return apiModel ? { ...entry, apiModel } : entry;
    }),
  };
}

export function resolveClaudeModelSlug(catalog: ClaudeModelCatalog, slugOrAlias: string): string {
  return resolveClaudeCatalogModel(catalog, slugOrAlias)?.model.slug ?? slugOrAlias;
}

/** Claude reports dated IDs, such as `claude-opus-4-5-20251101`, that the catalog may not list. */
export function resolveClaudeReportedModelSlug(
  catalog: ClaudeModelCatalog,
  reported: string,
): string {
  return (
    (
      resolveClaudeCatalogModel(catalog, reported) ??
      resolveClaudeCatalogModel(catalog, reported.replace(/-\d{8}$/, ""))
    )?.model.slug ?? reported
  );
}

export function getClaudeCatalogModelCapabilities(
  catalog: ClaudeModelCatalog,
  slugOrAlias: string | null | undefined,
): ModelCapabilities {
  return resolveClaudeCatalogModel(catalog, slugOrAlias)?.model.capabilities ?? EMPTY_CAPABILITIES;
}

function isVersionSupported(
  compatibility: ClaudeCodeCompatibility,
  version: string | null | undefined,
): boolean {
  if (!compatibility.minVersion && !compatibility.maxVersionExclusive) return true;
  if (!version) return false;
  if (compatibility.minVersion && compareSemverVersions(version, compatibility.minVersion) < 0) {
    return false;
  }
  return !(
    compatibility.maxVersionExclusive &&
    compareSemverVersions(version, compatibility.maxVersionExclusive) >= 0
  );
}

export function resolveClaudeModelsForVersion(
  catalog: ClaudeModelCatalog,
  version: string | null | undefined,
): ReadonlyArray<ClaudeCatalogModel["model"]> {
  return catalog.models
    .filter((entry) => isVersionSupported(entry.compatibility, version))
    .map((entry) => entry.model);
}

export function resolveClaudeUpdateRequiredModels(
  catalog: ClaudeModelCatalog,
  version: string | null | undefined,
): ReadonlyArray<ServerProviderUpdateRequiredModel> {
  if (!version) return [];
  return catalog.models.flatMap(({ model, compatibility }) => {
    const minVersion = compatibility.minVersion;
    if (model.isLegacy || !minVersion || compareSemverVersions(version, minVersion) >= 0) {
      return [];
    }
    return [
      {
        slug: model.slug,
        name: model.name,
        ...(model.badge ? { badge: model.badge } : {}),
        minVersion,
      },
    ];
  });
}

// The two casks conflict, so moving to the faster channel means replacing the install.
const HOMEBREW_STABLE_CASK_UPDATE_COMMAND = "brew upgrade --cask claude-code";
const HOMEBREW_LATEST_CASK_SWITCH_COMMAND =
  "brew uninstall --cask claude-code && brew install --cask claude-code@latest";

export function formatClaudeVersionUpgradeMessage(
  catalog: ClaudeModelCatalog,
  version: string | null,
  channel?: { readonly latestVersion: string | null; readonly updateCommand: string | null },
): string | undefined {
  const unavailable = catalog.models
    .filter(
      (entry) =>
        entry.compatibility.minVersion &&
        (!version || compareSemverVersions(version, entry.compatibility.minVersion) < 0),
    )
    .toSorted((left, right) =>
      compareSemverVersions(left.compatibility.minVersion!, right.compatibility.minVersion!),
    )[0];
  if (!unavailable?.compatibility.minVersion) return undefined;
  const versionLabel = version ? `v${version}` : "the installed version";
  const minVersion = unavailable.compatibility.minVersion;
  const latestVersion = channel?.latestVersion;
  if (latestVersion && compareSemverVersions(latestVersion, minVersion) < 0) {
    const tooOld = `Claude Code ${versionLabel} is too old for ${unavailable.model.name}, which needs v${minVersion} or newer`;
    if (channel?.updateCommand === HOMEBREW_STABLE_CASK_UPDATE_COMMAND) {
      return `${tooOld}, but the claude-code Homebrew cask only has v${latestVersion}. Switch to the claude-code@latest cask: ${HOMEBREW_LATEST_CASK_SWITCH_COMMAND}`;
    }
    return `${tooOld}, but the newest version this install can update to is v${latestVersion}. Install Claude Code another way or wait for a newer release.`;
  }
  return `Claude Code ${versionLabel} is too old for ${unavailable.model.name}. Upgrade to v${minVersion} or newer to access it.`;
}

/** The status check words the upgrade before the install channel reports its newest version. */
export function scopeClaudeUpgradeMessageToChannel<
  P extends {
    readonly message?: string | undefined;
    readonly version: string | null;
    readonly versionAdvisory?:
      | { readonly latestVersion: string | null; readonly updateCommand: string | null }
      | undefined;
  },
>(catalog: ClaudeModelCatalog, provider: P): P {
  const channel = provider.versionAdvisory;
  if (
    !channel?.latestVersion ||
    provider.message === undefined ||
    provider.message !== formatClaudeVersionUpgradeMessage(catalog, provider.version)
  ) {
    return provider;
  }
  const message = formatClaudeVersionUpgradeMessage(catalog, provider.version, channel);
  return message === undefined ? provider : { ...provider, message };
}

/** Claude Code's effort levels, lowest first. */
export const CLAUDE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ClaudeEffortLevel = (typeof CLAUDE_EFFORT_LEVELS)[number];

function claudeEffortRank(level: string | undefined): number {
  return CLAUDE_EFFORT_LEVELS.indexOf(level as ClaudeEffortLevel);
}

/** One settings source's effort caps, with `modelSettings` keys as the user wrote them. */
export interface ClaudeEffortCapSource {
  readonly maxEffortLevel?: ClaudeEffortLevel;
  readonly modelMaxEffortLevels?: ReadonlyMap<string, ClaudeEffortLevel>;
}

const CLAUDE_1M_SUFFIX = "[1m]";
const CLAUDE_CODE_FAMILY_ALIASES: ReadonlySet<string> = new Set([
  "opus",
  "sonnet",
  "haiku",
  "fable",
]);

/**
 * Names the model a `modelSettings` key caps the way Claude Code does, which is narrower than the
 * catalog's aliases: only a family alias (optionally `[1m]`) resolves as an alias, and any other key
 * names the most specific model id it contains, so `claude-opus-5-5-20260101` and Bedrock ids match
 * while `claude-opus-5.5` matches nothing.
 */
function resolveClaudeModelSettingsKey(
  catalog: ClaudeModelCatalog,
  key: string,
): string | undefined {
  const lowered = key.trim().toLowerCase();
  const unsuffixed = lowered.endsWith(CLAUDE_1M_SUFFIX)
    ? lowered.slice(0, -CLAUDE_1M_SUFFIX.length)
    : lowered;
  if (CLAUDE_CODE_FAMILY_ALIASES.has(unsuffixed)) {
    return catalog.models.find(
      (entry) => !entry.model.isCustom && entry.model.aliases?.includes(unsuffixed),
    )?.model.slug;
  }
  let match: string | undefined;
  for (const { model } of catalog.models) {
    if (!model.isCustom && lowered.includes(model.slug) && model.slug.length > (match?.length ?? 0))
      match = model.slug;
  }
  return match;
}

/** Keys `modelSettings` caps by canonical slug, keeping the lowest cap when several keys name one model. */
function resolveClaudeModelMaxEffortLevels(
  catalog: ClaudeModelCatalog,
  levels: ReadonlyMap<string, ClaudeEffortLevel> | undefined,
): ReadonlyMap<string, ClaudeEffortLevel> {
  const resolved = new Map<string, ClaudeEffortLevel>();
  for (const [key, level] of levels ?? []) {
    const slug = resolveClaudeModelSettingsKey(catalog, key);
    if (!slug) continue;
    const current = resolved.get(slug);
    if (!current || claudeEffortRank(level) < claudeEffortRank(current)) resolved.set(slug, level);
  }
  return resolved;
}

/**
 * Claude Code clamps efforts above `maxEffortLevel` to the model's highest level under it, so
 * such options are relabelled, not removed, keeping stored selections valid. Per-model caps
 * replace their own source's top-level cap and `max` means none; across sources the lowest wins.
 */
export function capClaudeCatalogEffort(
  catalog: ClaudeModelCatalog,
  models: ReadonlyArray<ServerProviderModel>,
  sources: ReadonlyArray<ClaudeEffortCapSource>,
): ReadonlyArray<ServerProviderModel> {
  if (sources.length === 0) return models;
  const resolvedSources = sources.map((source) => ({
    maxEffortLevel: source.maxEffortLevel,
    modelMaxEffortLevels: resolveClaudeModelMaxEffortLevels(catalog, source.modelMaxEffortLevels),
  }));
  return models.map((model) => {
    // Custom model labels are user-authored, so they are left alone.
    if (model.isCustom || !model.capabilities?.optionDescriptors) return model;
    const modelMaxEffortLevel = resolvedSources.reduce<ClaudeEffortLevel | undefined>(
      (lowest, source) => {
        const level = source.modelMaxEffortLevels.get(model.slug) ?? source.maxEffortLevel;
        return level &&
          level !== "max" &&
          (!lowest || claudeEffortRank(level) < claudeEffortRank(lowest))
          ? level
          : lowest;
      },
      undefined,
    );
    if (!modelMaxEffortLevel) return model;
    const capRank = claudeEffortRank(modelMaxEffortLevel);
    return {
      ...model,
      capabilities: {
        ...model.capabilities,
        optionDescriptors: model.capabilities.optionDescriptors.map((descriptor) => {
          if (descriptor.id !== "effort" || descriptor.type !== "select") return descriptor;
          const cap = descriptor.options.reduce<{ rank: number; label: string } | undefined>(
            (best, option) => {
              const rank = claudeEffortRank(option.id);
              return rank >= 0 && rank <= capRank && rank > (best?.rank ?? -1)
                ? { rank, label: option.label }
                : best;
            },
            undefined,
          );
          if (!cap) return descriptor;
          return {
            ...descriptor,
            options: descriptor.options.map((option) => {
              const idRank = claudeEffortRank(option.id);
              const sentRank = claudeEffortRank(
                normalizeClaudeCatalogEffort(catalog, option.id, model.slug),
              );
              const displayedRank = idRank >= 0 ? idRank : sentRank;
              const runsRank = sentRank >= 0 ? sentRank : idRank;
              return displayedRank > cap.rank && runsRank > cap.rank
                ? { ...option, label: `${option.label} (capped to ${cap.label})` }
                : option;
            }),
          };
        }),
      },
    };
  });
}

export function resolveClaudeCatalogEffort(
  catalog: ClaudeModelCatalog,
  model: string | null | undefined,
  raw: string | null | undefined,
): string | undefined {
  if (!resolveClaudeCatalogModel(catalog, model)) {
    const effort = raw?.trim();
    return effort && (CLAUDE_EFFORT_LEVELS as ReadonlyArray<string>).includes(effort)
      ? effort
      : undefined;
  }

  const caps = getClaudeCatalogModelCapabilities(catalog, model);
  const descriptors = getProviderOptionDescriptors({
    caps,
    ...(raw ? { selections: [{ id: "effort", value: raw }] } : {}),
  });
  const descriptor = descriptors.find((candidate) => candidate.id === "effort");
  const value = getProviderOptionCurrentValue(descriptor);
  return typeof value === "string" ? value : undefined;
}

export function normalizeClaudeCatalogEffort(
  catalog: ClaudeModelCatalog,
  effort: string | null | undefined,
  model: string | null | undefined,
): string | undefined {
  if (!effort) return undefined;
  const effortMap = resolveClaudeCatalogModel(catalog, model)?.runtime.effortMap;
  if (!effortMap || !Object.prototype.hasOwnProperty.call(effortMap, effort)) return effort;
  return effortMap[effort] ?? undefined;
}

function resolveClaudeCatalogContextWindow(
  catalog: ClaudeModelCatalog,
  modelSelection: ModelSelection | undefined,
): string | undefined {
  const caps = getClaudeCatalogModelCapabilities(catalog, modelSelection?.model);
  const raw = getModelSelectionStringOptionValue(modelSelection, "contextWindow");
  const descriptors = getProviderOptionDescriptors({
    caps,
    ...(raw ? { selections: [{ id: "contextWindow", value: raw }] } : {}),
  });
  const descriptor = descriptors.find((candidate) => candidate.id === "contextWindow");
  const value = getProviderOptionCurrentValue(descriptor);
  return typeof value === "string" ? value : undefined;
}

export function resolveClaudeCatalogApiModelId(
  catalog: ClaudeModelCatalog,
  modelSelection: ModelSelection,
): string {
  const entry = resolveClaudeCatalogModel(catalog, modelSelection.model);
  const slug = entry?.apiModel ?? entry?.model.slug ?? modelSelection.model;
  const descriptors = getProviderOptionDescriptors({
    caps: entry?.model.capabilities ?? EMPTY_CAPABILITIES,
    selections: modelSelection.options,
  });
  for (const [optionId, suffixes] of Object.entries(entry?.runtime.modelSuffixes ?? {})) {
    const value = getProviderOptionCurrentValue(
      descriptors.find((descriptor) => descriptor.id === optionId),
    );
    if (typeof value === "string" && suffixes[value]) return `${slug}${suffixes[value]}`;
  }
  return slug;
}

export function resolveClaudeCatalogContextWindowTokens(
  catalog: ClaudeModelCatalog,
  modelSelection: ModelSelection | undefined,
): number | undefined {
  const entry = resolveClaudeCatalogModel(catalog, modelSelection?.model);
  if (!entry) return undefined;
  if (entry.runtime.fixedContextWindowTokens) return entry.runtime.fixedContextWindowTokens;
  const contextWindow = resolveClaudeCatalogContextWindow(catalog, modelSelection);
  return contextWindow ? entry.runtime.contextWindowTokens?.[contextWindow] : undefined;
}
