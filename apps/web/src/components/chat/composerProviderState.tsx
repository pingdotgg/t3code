import { type M, mSource } from "gt-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelCapabilities, ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import {
  buildExplicitProviderOptionSelectionsFromDescriptors,
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
  isClaudeUltrathinkPrompt,
  resolveSelectableModel,
  withImplicitFastModeDefault,
} from "@t3tools/shared/model";

import type { DraftId } from "../../composerDraftStore";
import { getProviderModelCapabilities, keepsUnavailableModelOptions } from "../../providerModels";
import {
  getReasoningTraitStep,
  type PromptUltrathink,
  type TraitsSelectionInput,
} from "./TraitsPicker";

type ComposerProviderStateInput = {
  provider: ProviderDriverKind;
  model: string;
  models: ReadonlyArray<ServerProviderModel>;
  promptInjectionState?: ComposerPromptInjectionState;
  modelOptions: ReadonlyArray<ProviderOptionSelection> | null | undefined;
  includePlanAgent?: boolean | undefined;
};

type ComposerPromptInjectionState = "none" | "ultrathink";

type ComposerProviderState = {
  provider: ProviderDriverKind;
  promptEffort: string | null;
  modelOptionsForDispatch: ReadonlyArray<ProviderOptionSelection> | undefined;
  composerFrameClassName?: string;
  composerSurfaceClassName?: string;
  modelPickerIconClassName?: string;
};

type ComposerTraitsTarget = {
  provider: ProviderDriverKind;
  instanceId: ProviderInstanceId;
  threadRef?: ScopedThreadRef | undefined;
  draftId?: DraftId | undefined;
  onDraftModelOptionsChange?: () => void;
  model: string;
  models: ReadonlyArray<ServerProviderModel>;
  modelOptions: ReadonlyArray<ProviderOptionSelection> | undefined;
  reportedModelSelection?: ModelSelection | null | undefined;
  promptUltrathink: PromptUltrathink;
  onPromptEdit: (edit: (prompt: string) => string) => void;
  includePlanAgent?: boolean | undefined;
};

export function composerFastestSpeed(
  provider: ProviderDriverKind,
  model: string,
  models: ReadonlyArray<ServerProviderModel>,
) {
  const { optionDescriptors } = getProviderModelCapabilities(models, model, provider);
  for (const descriptor of optionDescriptors ?? []) {
    if (descriptor.id === "fastMode" && descriptor.type === "boolean") {
      return { icon: "fast", option: { id: "fastMode", value: true } } as const;
    }
    if (descriptor.id === "serviceTier" && descriptor.type === "select") {
      for (const label of ["Ultrafast", "Fast"] as const) {
        const tier = descriptor.options.find((option) => option.label === label);
        if (tier)
          return {
            icon: label === "Ultrafast" ? "ultrafast" : "fast",
            option: { id: "serviceTier", value: tier.id },
          } as const;
      }
    }
  }
}

export function composerTurnSpeed(
  provider: ProviderDriverKind,
  model: string,
  models: ReadonlyArray<ServerProviderModel>,
  intent: import("../../composer-logic").ComposerSubmissionIntent | undefined,
  instanceId: ProviderInstanceId,
): import("@t3tools/contracts/orchestrationV2").TurnSpeedOption | undefined {
  if (intent !== "fastest") return;
  const speed = composerFastestSpeed(provider, model, models)?.option;
  const advertised = models.find((candidate) => candidate.slug === model);
  // Artificial Analysis Coding Agent Index, Codex harness, November 2026.
  // Astra xhigh and max tied at 53 (16.5 vs 25.1 min/task). Sol scored 50 vs 49.
  const measured =
    provider === "codex" &&
    instanceId === "codex" &&
    !advertised?.isCustom &&
    (model === "gpt-6.2-astra" || model === "gpt-6.2-sol");
  for (const descriptor of advertised?.capabilities?.optionDescriptors ?? []) {
    const { id } = descriptor;
    if (
      descriptor.type !== "select" ||
      (id !== "reasoningEffort" && id !== "effort" && id !== "thinking" && id !== "variant")
    )
      continue;
    const highestFirst = [
      "ultra",
      "max",
      "xhigh",
      "high",
      "medium",
      "low",
      "minimal",
      "none",
      "off",
    ];
    const order =
      measured && id === "reasoningEffort"
        ? ["xhigh", "max", "high", "medium", "low", ...highestFirst]
        : highestFirst;
    const value = order.find((level) => descriptor.options.some((option) => option.id === level));
    if (value) return { effort: { id, value }, ...(speed ? { speed } : {}) };
  }
  return speed;
}

export function getComposerPromptInjectionState(prompt: string): ComposerPromptInjectionState {
  return isClaudeUltrathinkPrompt(prompt) ? "ultrathink" : "none";
}

function resolveComposerOptionSelections(
  models: ReadonlyArray<ServerProviderModel>,
  model: string,
  provider: ProviderDriverKind,
  modelOptions: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  includePlanAgent: boolean | undefined,
): {
  caps: ModelCapabilities;
  selections: ReadonlyArray<ProviderOptionSelection> | undefined;
} {
  const caps = getProviderModelCapabilities(models, model, provider, includePlanAgent);
  return { caps, selections: withImplicitFastModeDefault(caps, modelOptions) };
}

export function getComposerProviderState(input: ComposerProviderStateInput): ComposerProviderState {
  const {
    provider,
    model,
    models,
    modelOptions,
    promptInjectionState = "none",
    includePlanAgent,
  } = input;
  if (keepsUnavailableModelOptions(provider, model)) {
    if (resolveSelectableModel(provider, model, models) === null) {
      const preservedOptions = modelOptions?.filter(
        (option) => includePlanAgent || option.id !== "agent" || option.value !== "plan",
      );
      return {
        provider,
        promptEffort: null,
        modelOptionsForDispatch:
          preservedOptions && preservedOptions.length > 0 ? preservedOptions : undefined,
      };
    }
  }
  const { caps, selections } = resolveComposerOptionSelections(
    models,
    model,
    provider,
    modelOptions,
    includePlanAgent,
  );
  const descriptors = getProviderOptionDescriptors({ caps, selections });
  const primarySelectDescriptor = descriptors.find(
    (descriptor): descriptor is Extract<(typeof descriptors)[number], { type: "select" }> =>
      descriptor.type === "select",
  );
  const primaryValue = getProviderOptionCurrentValue(primarySelectDescriptor ?? null);
  const promptEffort = typeof primaryValue === "string" ? primaryValue : null;
  const ultrathinkActive =
    (primarySelectDescriptor?.promptInjectedValues?.length ?? 0) > 0 &&
    promptInjectionState === "ultrathink";

  return {
    provider,
    promptEffort,
    modelOptionsForDispatch: buildExplicitProviderOptionSelectionsFromDescriptors(
      descriptors,
      selections,
    ),
    ...(ultrathinkActive
      ? {
          composerFrameClassName: "ultrathink-frame",
          composerSurfaceClassName: "shadow-[0_0_0_1px_rgba(255,255,255,0.07)_inset]",
          modelPickerIconClassName: "ultrathink-chroma",
        }
      : {}),
  };
}

/** The caret stays on the same character when stepping strips a typed Ultrathink prefix. */
export function getComposerReasoningStep(
  input: {
    provider: ProviderDriverKind;
    instanceId: ProviderInstanceId;
    model: string;
    models: ReadonlyArray<ServerProviderModel>;
    modelOptions: ReadonlyArray<ProviderOptionSelection> | null | undefined;
    reportedModelSelection?: ModelSelection | null | undefined;
    prompt: string;
    cursor: number;
    includePlanAgent?: boolean | undefined;
    direction: 1 | -1;
  },
  m: M = mSource,
): {
  prompt: string;
  cursor: number;
  modelOptions: ReadonlyArray<ProviderOptionSelection>;
} | null {
  const { prompt, cursor } = input;
  const { selections } = resolveComposerOptionSelections(
    input.models,
    input.model,
    input.provider,
    input.modelOptions,
    input.includePlanAgent,
  );
  const step = getReasoningTraitStep(
    {
      provider: input.provider,
      instanceId: input.instanceId,
      model: input.model,
      models: input.models,
      modelOptions: selections,
      reportedModelSelection: input.reportedModelSelection,
      prompt,
      includePlanAgent: input.includePlanAgent,
      direction: input.direction,
    },
    m,
  );
  if (!step) return null;
  return {
    prompt: step.prompt,
    cursor: Math.max(0, cursor + step.prompt.length - prompt.length),
    modelOptions: step.modelOptions,
  };
}

/**
 * The composer's traits input with the model's implicit defaults applied, so a pick writes what
 * the composer would send. Null without a draft or thread to persist to.
 */
export function resolveComposerTraitsInput(
  input: ComposerTraitsTarget,
): TraitsSelectionInput | null {
  const { threadRef, draftId, ...rest } = input;
  const { selections } = resolveComposerOptionSelections(
    input.models,
    input.model,
    input.provider,
    input.modelOptions,
    input.includePlanAgent,
  );
  const persistence = threadRef ? { threadRef } : draftId ? { draftId } : null;
  if (!persistence) return null;
  return { ...rest, ...persistence, modelOptions: selections };
}
