import type { PipelineDraft, PipelineStepDefaults } from "@t3tools/client-runtime/pipeline-editor";
import {
  DEFAULT_SERVER_SETTINGS,
  type ModelSelection,
  type ServerConfig,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";

import { buildModelOptions } from "../modelPicker/modelOptions.ts";
import { scheduledTaskDefaultModel } from "./scheduledTaskDraft.ts";

/** The provider instances a pipeline step can run on in `config`'s environment. */
export function pipelineAvailableInstanceIds(config: ServerConfig | null): ReadonlySet<string> {
  return new Set(
    buildModelOptions(config, null, null).map((option) => option.selection.instanceId),
  );
}

export function pipelineStepDefaults(config: ServerConfig | null): PipelineStepDefaults {
  return {
    modelSelection: scheduledTaskDefaultModel(config, null),
    runtimeMode: (config?.settings ?? DEFAULT_SERVER_SETTINGS).defaultRuntimeMode,
  };
}

export function supportsPipelines(
  config: {
    readonly environment: { readonly capabilities: { readonly pipelines?: boolean } };
  } | null,
): boolean {
  return config?.environment.capabilities.pipelines === true;
}

/** Whether moving the draft to another machine would drop a model the user picked. */
export function draftHasCustomModels(
  draft: PipelineDraft,
  currentDefault: ModelSelection | null,
): boolean {
  return draft.steps.some(
    (step) =>
      step.modelSelection !== null &&
      (currentDefault === null || !modelSelectionsEqual(step.modelSelection, currentDefault)),
  );
}

/** Models belong to the environment; everything else in the draft carries over. */
export function withDraftModel(
  draft: PipelineDraft,
  modelSelection: ModelSelection | null,
): PipelineDraft {
  return { ...draft, steps: draft.steps.map((step) => ({ ...step, modelSelection })) };
}
