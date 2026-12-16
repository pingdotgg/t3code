import { type M, mSource } from "gt-react";
import {
  type ModelCapabilities,
  type ModelSelection,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderOptionSelection,
  type ScopedThreadRef,
  type ServerProviderModel,
} from "@t3tools/contracts";
import {
  buildExplicitProviderOptionSelectionsFromDescriptors,
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
  isClaudeUltrathinkPrompt,
  resolveSelectableModel,
  withImplicitFastModeDefault,
} from "@t3tools/shared/model";

import {
  type ComposerThreadTarget,
  type DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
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

/** Puts a pinned model in a composer draft; only a thread's own draft remembers it as sticky. */
export function applyPinnedModelToDraft(input: {
  readonly draftTarget: ComposerThreadTarget;
  readonly modelSelection: ModelSelection;
  readonly driverKind: ProviderDriverKind;
  readonly rememberAsSticky: boolean;
}): void {
  const { draftTarget, modelSelection, rememberAsSticky } = input;
  const draftStore = useComposerDraftStore.getState();
  draftStore.setModelSelection(draftTarget, modelSelection, {
    explicit: true,
    replaceOptions: true,
  });
  if (rememberAsSticky) draftStore.setStickyModelSelection(modelSelection);
  draftStore.setProviderModelOptions(draftTarget, input.driverKind, modelSelection.options ?? [], {
    instanceId: modelSelection.instanceId,
    model: modelSelection.model,
    persistSticky: rememberAsSticky,
  });
}

export type ComposerBottomRowMode = "both" | "custom";

export interface ComposerBottomRowModeInput {
  readonly hasPinnedModels: boolean;
  /** The composer itself is answering a question, so its footer belongs to that answer. */
  readonly answeringQuestion: boolean;
  readonly threadStarted: boolean;
  readonly isTurnRunning: boolean;
  readonly isEditingQueuedMessage: boolean;
  /** A manual toggle: "pins" opens the pinned models row beneath the custom controls. */
  readonly override: "pins" | "custom" | null;
}

export function resolveComposerBottomRowMode(input: ComposerBottomRowModeInput): {
  readonly canUsePinMode: boolean;
  readonly mode: ComposerBottomRowMode;
  readonly pinsOpenedManually: boolean;
} {
  const canUsePinMode = input.hasPinnedModels && !input.answeringQuestion;
  if (!canUsePinMode) {
    return { canUsePinMode: false, mode: "custom", pinsOpenedManually: false };
  }
  if (input.override !== null) {
    return {
      canUsePinMode: true,
      mode: input.override === "pins" ? "both" : "custom",
      pinsOpenedManually: input.override === "pins",
    };
  }
  // Only a thread with no prompts yet starts with the pinned models open.
  const showBothByDefault =
    !input.threadStarted && !input.isTurnRunning && !input.isEditingQueuedMessage;
  return {
    canUsePinMode: true,
    mode: showBothByDefault ? "both" : "custom",
    pinsOpenedManually: false,
  };
}
