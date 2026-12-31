import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";
import { createModelCapabilities, getModelSelectionStringOptionValue } from "@t3tools/shared/model";

import {
  needsExperimentalMode,
  type CopilotAgent,
  type CopilotAutoTier,
  type CopilotModel,
} from "./sdk.ts";

export const COPILOT_AUTO_MODEL = "auto";
const AGENT_OPTION_ID = "agent";
const AUTO_TIER_OPTION_ID = "autoTier";
const DEFAULT_AGENT = "default";

export const COPILOT_FALLBACK_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });

export const COPILOT_FALLBACK_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: COPILOT_AUTO_MODEL,
    name: "Auto",
    isCustom: false,
    isDefault: true,
    capabilities: COPILOT_FALLBACK_CAPABILITIES,
  },
];

export const copilotModel = (selection: ModelSelection) =>
  selection.model === "default" ? COPILOT_AUTO_MODEL : selection.model;

const contextTier = (selection: ModelSelection, model: CopilotModel | undefined) =>
  getModelSelectionStringOptionValue(selection, "contextWindow") ??
  (model !== undefined && promptBudgets(model).longIsFree ? "long_context" : "default");

export function copilotInference(
  selection: ModelSelection,
  models: ReadonlyArray<CopilotModel> = [],
) {
  const reasoningEffort = getModelSelectionStringOptionValue(selection, "reasoningEffort");
  const model = models.find(({ id }) => id === copilotModel(selection));
  return {
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    // Left out, Copilot picks the larger window even where it is dearer.
    contextTier:
      contextTier(selection, model) === "long_context"
        ? ("long_context" as const)
        : ("default" as const),
  };
}

/** The model options a company sets for its Copilot users, as its managed settings name them. */
const CompanyModelSettings = Schema.Struct({
  model: Schema.optional(Schema.String),
  effortLevel: Schema.optional(Schema.String),
  contextTier: Schema.optional(Schema.String),
  autoTier: Schema.optional(Schema.String),
  fusionTier: Schema.optional(Schema.String),
});
export type CompanyModelSettings = typeof CompanyModelSettings.Type;
export const decodeCompanyModelSettings = Schema.decodeUnknownOption(CompanyModelSettings);

/** Company options stand in for the ones the user did not choose. */
export function withCompanyOptions(
  selection: ModelSelection,
  company: CompanyModelSettings | undefined,
): ModelSelection {
  if (company?.model !== copilotModel(selection) || company.model === COPILOT_AUTO_MODEL) {
    return selection;
  }
  const chosen = selection.options ?? [];
  const defaults = [
    { id: "reasoningEffort", value: company.effortLevel },
    { id: "contextWindow", value: company.contextTier },
  ].flatMap(({ id, value }) =>
    value === undefined || chosen.some((option) => option.id === id) ? [] : [{ id, value }],
  );
  return { ...selection, options: [...chosen, ...defaults] };
}

/** What Auto favors when it picks a model; other models have no tiers. */
export const copilotAutoTier = (selection: ModelSelection): string | undefined =>
  copilotModel(selection) === COPILOT_AUTO_MODEL
    ? getModelSelectionStringOptionValue(selection, AUTO_TIER_OPTION_ID)
    : undefined;

const FUSION_AUTO_TIERS: Readonly<Record<string, string>> = {
  standard: "balance",
  high: "hydrafusion",
  max: "hydrafusion-max",
};

/** The tier a company sets for Auto, or null for Copilot's own default. */
export const companyAutoTier = (company: CompanyModelSettings | undefined): string | null =>
  company?.fusionTier === undefined
    ? (company?.autoTier ?? null)
    : (FUSION_AUTO_TIERS[company.fusionTier] ?? null);

/** The custom agent to run as, or undefined for Copilot's own. */
export function copilotAgent(selection: ModelSelection): string | undefined {
  const agent = getModelSelectionStringOptionValue(selection, AGENT_OPTION_ID);
  return agent === DEFAULT_AGENT ? undefined : agent;
}

/** The composer reads options per model, so every model, custom ones included, lists the agents. */
export function withCopilotAgents(
  models: ReadonlyArray<ServerProviderModel>,
  agents: ReadonlyArray<CopilotAgent>,
): ReadonlyArray<ServerProviderModel> {
  const choices = agents.filter(
    (agent) => agent.userInvocable !== false && agent.id !== DEFAULT_AGENT,
  );
  return models.map((model) => {
    const others = (model.capabilities?.optionDescriptors ?? []).filter(
      ({ id }) => id !== AGENT_OPTION_ID,
    );
    return {
      ...model,
      capabilities: createModelCapabilities({
        optionDescriptors:
          choices.length === 0
            ? others
            : [
                ...others,
                {
                  id: AGENT_OPTION_ID,
                  label: "Agent",
                  type: "select",
                  options: [
                    { id: DEFAULT_AGENT, label: "Default", isDefault: true },
                    ...choices.map(({ id, displayName, description }) => ({
                      id,
                      label: displayName.trim() || id,
                      ...(description.trim() ? { description: description.trim() } : {}),
                    })),
                  ],
                },
              ],
      }),
    };
  });
}

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

const formatTokens = (tokens: number) =>
  tokens >= 1_000_000
    ? `${Number((tokens / 1_000_000).toFixed(1))}M`
    : `${Math.round(tokens / 1_000)}K`;

/** Prompt budgets per tier, the size Copilot itself measures a conversation against. */
function promptBudgets(model: CopilotModel) {
  const prices = model.billing?.tokenPrices;
  const largest = model.capabilities.limits?.max_prompt_tokens;
  const long = prices?.longContext?.maxPromptTokens;
  const standard = prices?.maxPromptTokens;
  if (long === undefined || standard === undefined || long <= standard) {
    return { standard: largest, longIsFree: false };
  }
  const longIsFree = (
    ["inputPrice", "outputPrice", "cacheReadPrice", "cacheWritePrice", "cacheWrite1hPrice"] as const
  ).every((price) => (prices?.longContext?.[price] ?? prices?.[price]) === prices?.[price]);
  return { standard, long, longIsFree };
}

export function copilotContextWindow(
  selection: ModelSelection,
  models: ReadonlyArray<CopilotModel>,
): number | undefined {
  const model = models.find(({ id }) => id === selection.model);
  if (model === undefined) return undefined;
  const { standard, long } = promptBudgets(model);
  return contextTier(selection, model) === "long_context" ? (long ?? standard) : standard;
}

/**
 * Copilot still calls the model "Auto" where it runs as Fusion, and leaves the renaming to its
 * clients. A plan without the higher tiers gets Fusion too, with those tiers marked unavailable.
 */
const isFusion = (tiers: ReadonlyArray<CopilotAutoTier>) =>
  tiers.some(({ type }) => type === "fusion");

export const canUseAuto = (tiers: ReadonlyArray<CopilotAutoTier>) =>
  tiers.some(({ status }) => status?.enabled === true);

const autoTierDescriptors = (
  tiers: ReadonlyArray<CopilotAutoTier>,
): ReadonlyArray<ProviderOptionDescriptor> => {
  const usable = tiers.filter(({ status }) => status?.enabled === true);
  const preferred = usable.find(({ isDefault }) => isDefault) ?? usable[0];
  return usable.length < (isFusion(tiers) ? 1 : 2)
    ? []
    : [
        {
          id: AUTO_TIER_OPTION_ID,
          label: isFusion(tiers) ? "Effort Level" : "Tier",
          type: "select",
          options: usable.map(({ id, displayName, description }) => ({
            id,
            label: displayName.trim() || id,
            ...(description?.trim() ? { description: description.trim() } : {}),
            ...(id === preferred?.id ? { isDefault: true } : {}),
          })),
        },
      ];
};

function optionDescriptors(model: CopilotModel): ReadonlyArray<ProviderOptionDescriptor> {
  const efforts = model.supportedReasoningEfforts ?? [];
  const { standard, long, longIsFree } = promptBudgets(model);
  return [
    ...(efforts.length === 0
      ? []
      : [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select" as const,
            options: efforts.map((effort) => ({
              id: effort,
              label: EFFORT_LABELS[effort] ?? effort,
              ...(effort === model.defaultReasoningEffort ? { isDefault: true } : {}),
            })),
          },
        ]),
    ...(standard === undefined || long === undefined
      ? []
      : [
          {
            id: "contextWindow",
            label: "Context Window",
            type: "select" as const,
            options: [
              { id: "default", label: formatTokens(standard), isDefault: !longIsFree },
              {
                id: "long_context",
                label: formatTokens(long),
                isDefault: longIsFree,
                ...(longIsFree ? {} : { description: "Costs more per token" }),
              },
            ],
          },
        ]),
  ];
}

/** What GitHub publishes about a model, such as how long its provider keeps data. */
function modelNotice(model: CopilotModel): string | undefined {
  const texts = [
    model.warningText?.dataRetention,
    ...[model.warningMessages, model.issues, model.infoMessages].flatMap((messages) =>
      (messages ?? []).map(({ message }) => message),
    ),
  ].flatMap((text) => text?.replace(/\[([^\]]+)\]\(([^)\s]+)\)/gu, "$1 ($2)").trim() || []);
  return texts.length === 0 ? undefined : [...new Set(texts)].join(" ");
}

export function copilotProviderModels(
  models: ReadonlyArray<CopilotModel>,
  autoTiers: ReadonlyArray<CopilotAutoTier>,
): ReadonlyArray<ServerProviderModel> {
  const listed = models.flatMap((model) => {
    // Copilot lists Fusion's higher levels as models too, but runs them as levels of Auto.
    if (model.policy?.state === "disabled" || needsExperimentalMode(model.id)) return [];
    const notice = modelNotice(model);
    return [
      {
        slug: model.id,
        name:
          model.id === COPILOT_AUTO_MODEL && isFusion(autoTiers) ? "Copilot Fusion" : model.name,
        isCustom: false,
        ...(model.id === COPILOT_AUTO_MODEL ? { isDefault: true } : {}),
        ...(notice === undefined ? {} : { notice }),
        capabilities: createModelCapabilities({
          optionDescriptors:
            model.id === COPILOT_AUTO_MODEL
              ? autoTierDescriptors(autoTiers)
              : optionDescriptors(model),
        }),
      },
    ];
  });
  // Student plans run only on Auto and list no models at all, so look for Auto in its tiers.
  if (models.some(({ id }) => id === COPILOT_AUTO_MODEL) || !canUseAuto(autoTiers)) return listed;
  return [
    {
      slug: COPILOT_AUTO_MODEL,
      name: isFusion(autoTiers) ? "Copilot Fusion" : "Auto",
      isCustom: false,
      isDefault: true,
      capabilities: createModelCapabilities({ optionDescriptors: autoTierDescriptors(autoTiers) }),
    },
    ...listed,
  ];
}
