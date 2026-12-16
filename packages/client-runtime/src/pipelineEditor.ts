import {
  CommandId,
  type ModelSelection,
  PIPELINE_MAX_STEPS,
  PIPELINE_NAME_MAX_LENGTH,
  PIPELINE_STEP_SKILLS_MAX,
  type PipelineDefinition,
  PipelineStepId,
  type PipelineStep,
  type PipelineUpsertInput,
  type RuntimeMode,
  normalizeSkillName,
  pipelineDefinitionIssues,
  resolvePipelineStepCompaction,
} from "@t3tools/contracts";
import { resolveStepIds } from "@t3tools/shared/pipelineStepIds";
import { mFallback, msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

/**
 * Pure pipeline-editor logic shared by the web and mobile settings forms: draft shape, step ids,
 * default templates, validation and the conversion to a `PipelineUpsertInput`. Randomness is
 * injected (`newId`) so the module stays pure.
 */

const FIRST_STEP_TEMPLATE = "{{input}}";
const FOLLOWING_STEP_TEMPLATE = "{{previous.output}}";

export interface PipelineStepDraft {
  /** Stable UI key; never sent to the server. */
  readonly key: string;
  /** The saved step id, or null for a step not saved yet (its id then follows its name). */
  readonly lockedId: string | null;
  readonly name: string;
  readonly modelSelection: ModelSelection | null;
  readonly runtimeMode: RuntimeMode;
  readonly skills: ReadonlyArray<string>;
  readonly promptTemplate: string;
  readonly pauseBefore: boolean;
  /** Undefined until the user sets it; the step then follows `resolvePipelineStepCompaction`. */
  readonly compactAfterHandoff?: boolean | undefined;
}

export interface PipelineDraft {
  /** Set when editing; null for a new pipeline. */
  readonly editingId: PipelineDefinition["id"] | null;
  /** Reused by every save attempt of a new pipeline so a retry cannot create it twice. */
  readonly commandId: string;
  readonly name: string;
  readonly steps: ReadonlyArray<PipelineStepDraft>;
  /** A run may start without a prompt. */
  readonly promptOptional: boolean;
  /** What `{{input}}` becomes when a run starts without a prompt. */
  readonly defaultPrompt: string;
}

export interface PipelineStepDefaults {
  readonly modelSelection: ModelSelection | null;
  readonly runtimeMode: RuntimeMode;
}

function defaultStepTemplate(index: number): string {
  return index === 0 ? FIRST_STEP_TEMPLATE : FOLLOWING_STEP_TEMPLATE;
}

function nextDefaultStepName(steps: ReadonlyArray<PipelineStepDraft>): string {
  const taken = new Set(steps.map((step) => step.name.trim().toLowerCase()));
  for (let n = steps.length + 1; ; n += 1) {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- saved into the pipeline definition and read by agents
    if (!taken.has(`step ${n}`)) return `Step ${n}`;
  }
}

/** A new step continues from the last one: same model and permissions, reading the previous output. */
export function newStepDraft(
  steps: ReadonlyArray<PipelineStepDraft>,
  defaults: PipelineStepDefaults,
  newId: () => string,
): PipelineStepDraft {
  const last = steps.at(-1);
  return {
    key: newId(),
    lockedId: null,
    name: nextDefaultStepName(steps),
    modelSelection: last?.modelSelection ?? defaults.modelSelection,
    runtimeMode: last?.runtimeMode ?? defaults.runtimeMode,
    skills: [],
    promptTemplate: defaultStepTemplate(steps.length),
    pauseBefore: false,
  };
}

/** What the editor shows for a step: its explicit choice, else the position default. */
export const draftStepCompaction = (draft: PipelineDraft, index: number): boolean =>
  resolvePipelineStepCompaction(draft.steps, index);

export function emptyPipelineDraft(
  defaults: PipelineStepDefaults,
  newId: () => string,
): PipelineDraft {
  return {
    editingId: null,
    commandId: newId(),
    name: "",
    steps: [newStepDraft([], defaults, newId)],
    promptOptional: false,
    defaultPrompt: "",
  };
}

function stepsToDrafts(
  steps: ReadonlyArray<
    Omit<PipelineStep, "modelSelection"> & Pick<PipelineStepDraft, "modelSelection">
  >,
  newId: () => string,
): ReadonlyArray<PipelineStepDraft> {
  return steps.map((step) => ({
    key: newId(),
    lockedId: step.id,
    name: step.name,
    modelSelection: step.modelSelection,
    runtimeMode: step.runtimeMode,
    skills: step.skills,
    promptTemplate: step.promptTemplate,
    pauseBefore: step.pauseBefore,
    ...(step.compactAfterHandoff === undefined
      ? {}
      : { compactAfterHandoff: step.compactAfterHandoff }),
  }));
}

export function pipelineToDraft(pipeline: PipelineDefinition, newId: () => string): PipelineDraft {
  return {
    editingId: pipeline.id,
    commandId: newId(),
    name: pipeline.name,
    steps: stepsToDrafts(pipeline.steps, newId),
    promptOptional: pipeline.promptOptional,
    defaultPrompt: pipeline.defaultPrompt,
  };
}

/**
 * A new, unsaved pipeline prefilled from a starter. Step ids stay locked to the starter's own,
 * because its prompts reference them (`{{steps.requirements.output}}`) and slugs of the names
 * would not match. With `availableInstanceIds`, a step on any other provider instance takes the
 * default model instead.
 */
export function starterToDraft(
  starter: {
    readonly name: string;
    readonly steps: ReadonlyArray<Omit<PipelineStep, "runtimeMode">>;
    readonly promptOptional?: boolean;
    readonly defaultPrompt?: string;
  },
  newId: () => string,
  defaults: PipelineStepDefaults,
  availableInstanceIds?: ReadonlySet<string>,
): PipelineDraft {
  return {
    editingId: null,
    commandId: newId(),
    name: starter.name,
    steps: stepsToDrafts(
      starter.steps.map((starterStep) => ({
        ...starterStep,
        runtimeMode: defaults.runtimeMode,
        modelSelection:
          availableInstanceIds === undefined ||
          availableInstanceIds.has(starterStep.modelSelection.instanceId)
            ? starterStep.modelSelection
            : defaults.modelSelection,
      })),
      newId,
    ),
    promptOptional: starter.promptOptional ?? false,
    defaultPrompt: starter.defaultPrompt ?? "",
  };
}

/** Moves an item by `delta` positions; returns the same array when it cannot move. */
export function moveStep<T>(
  items: ReadonlyArray<T>,
  index: number,
  delta: -1 | 1,
): ReadonlyArray<T> {
  const target = index + delta;
  if (index < 0 || index >= items.length || target < 0 || target >= items.length) return items;
  const next = [...items];
  const moved = next[index]!;
  next[index] = next[target]!;
  next[target] = moved;
  return next;
}

export interface PipelineDraftIssues {
  readonly name: string | null;
  readonly stepCount: string | null;
  /** Messages per step key. */
  readonly steps: ReadonlyMap<string, ReadonlyArray<string>>;
  /** Every message in one list, step messages prefixed with the step they belong to. */
  readonly messages: ReadonlyArray<string>;
  readonly valid: boolean;
}

/** `availableInstanceIds`: the provider instances this draft's environment can run; omit to skip the check. */
export function pipelineDraftIssues(
  draft: PipelineDraft,
  availableInstanceIds?: ReadonlySet<string>,
  resolve: M = mFallback,
): PipelineDraftIssues {
  const name = draft.name.trim()
    ? draft.name.trim().length > PIPELINE_NAME_MAX_LENGTH
      ? resolve(msg`Use at most ${{ max: PIPELINE_NAME_MAX_LENGTH }} characters.`)
      : null
    : resolve(msg("Give the pipeline a name."));
  const stepCount =
    draft.steps.length === 0
      ? resolve(msg("Add at least one step."))
      : draft.steps.length > PIPELINE_MAX_STEPS
        ? resolve(msg`A pipeline has at most ${{ max: PIPELINE_MAX_STEPS }} steps.`)
        : null;

  const ids = resolveStepIds(draft.steps);
  const steps = new Map<string, string[]>();
  const stepMessages: string[] = [];
  const add = (key: string, message: string, flatMessage = message) => {
    const messages = steps.get(key);
    if (messages) messages.push(message);
    else steps.set(key, [message]);
    stepMessages.push(flatMessage);
  };

  draft.steps.forEach((step, index) => {
    const stepName = step.name.trim();
    const label = stepName || resolve(msg`Step ${{ number: index + 1 }}`);
    const own = (message: string) =>
      add(step.key, message, resolve(msg`${{ step: label }}: ${{ message }}`));
    if (!stepName) own(resolve(msg("Give the step a name.")));
    else if (stepName.length > PIPELINE_NAME_MAX_LENGTH) {
      own(resolve(msg`Use at most ${{ max: PIPELINE_NAME_MAX_LENGTH }} characters for the name.`));
    }
    if (step.modelSelection === null) own(resolve(msg("Choose a model.")));
    else if (
      availableInstanceIds !== undefined &&
      !availableInstanceIds.has(step.modelSelection.instanceId)
    ) {
      own(
        resolve(
          msg`Provider ${{ instance: step.modelSelection.instanceId }} isn't available here.`,
        ),
      );
    }
    if (!step.promptTemplate.trim()) own(resolve(msg("Write a prompt template.")));
    if (step.skills.length > PIPELINE_STEP_SKILLS_MAX) {
      own(resolve(msg`A step has at most ${{ max: PIPELINE_STEP_SKILLS_MAX }} skills.`));
    }
    if (step.skills.some((skill) => normalizeSkillName(skill) !== skill)) {
      own(resolve(msg("A skill name has an invalid character.")));
    }
  });

  // Blank names are reported above, so give them distinct stand-ins instead of "used twice".
  const keyById = new Map(ids.map((id, index) => [id, draft.steps[index]!.key]));
  for (const issue of pipelineDefinitionIssues(
    draft.steps.map((step, index) => ({
      id: ids[index]!,
      name: step.name.trim() || `Step ${index + 1}`,
      promptTemplate: step.promptTemplate,
    })),
  )) {
    const key = keyById.get(issue.stepId);
    if (key !== undefined) add(key, issue.message);
  }

  return {
    name,
    stepCount,
    steps,
    messages: [
      ...(name === null ? [] : [name]),
      ...(stepCount === null ? [] : [stepCount]),
      ...stepMessages,
    ],
    valid: name === null && stepCount === null && steps.size === 0,
  };
}

/** Null when the draft has any issue. Create calls carry a commandId; edits carry `requireExisting`. */
export function draftToUpsertInput(draft: PipelineDraft): PipelineUpsertInput | null {
  if (!pipelineDraftIssues(draft).valid) return null;
  const ids = resolveStepIds(draft.steps);
  const steps = draft.steps.map((step, index) => ({
    id: PipelineStepId.make(ids[index]!),
    name: step.name.trim(),
    modelSelection: step.modelSelection!,
    runtimeMode: step.runtimeMode,
    skills: step.skills,
    promptTemplate: step.promptTemplate.trim(),
    pauseBefore: step.pauseBefore,
    ...(step.compactAfterHandoff === undefined
      ? {}
      : { compactAfterHandoff: step.compactAfterHandoff }),
  }));
  return {
    ...(draft.editingId !== null
      ? { id: draft.editingId, requireExisting: true }
      : { commandId: CommandId.make(draft.commandId) }),
    name: draft.name.trim(),
    steps,
    promptOptional: draft.promptOptional,
    defaultPrompt: draft.promptOptional ? draft.defaultPrompt.trim() : "",
  };
}

function draftSignature(draft: PipelineDraft): string {
  return JSON.stringify([
    draft.editingId,
    draft.name,
    draft.promptOptional,
    draft.promptOptional ? draft.defaultPrompt.trim() : "",
    draft.steps.map((step) => [
      step.lockedId,
      step.name,
      step.modelSelection?.instanceId,
      step.modelSelection?.model,
      [...(step.modelSelection?.options ?? [])]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((option) => [option.id, option.value]),
      step.runtimeMode,
      step.skills,
      step.promptTemplate,
      step.pauseBefore,
      step.compactAfterHandoff ?? null,
    ]),
  ]);
}

/** Compares what would be saved; UI keys and the command id are ignored. */
export function hasPipelineDraftChanges(initial: PipelineDraft, current: PipelineDraft): boolean {
  return draftSignature(initial) !== draftSignature(current);
}

/** "Plan (Claude Opus) → Implement (Codex) → Review"; the model is shown only where `modelLabel` knows it. */
export function pipelineStepSummary(
  steps: ReadonlyArray<{ readonly name: string; readonly modelSelection: ModelSelection }>,
  modelLabel: (selection: ModelSelection) => string | null,
): string {
  return steps
    .map((step) => {
      const label = modelLabel(step.modelSelection);
      return label ? `${step.name} (${label})` : step.name;
    })
    .join(" → ");
}

/** "3 steps: Plan, Build, Review" for a list row. */
export function describePipelineSteps(
  steps: ReadonlyArray<{ readonly name: string }>,
  resolve: M = mFallback,
): string {
  const count = steps.length;
  if (count === 0) {
    return resolve(
      msg`${plural({ count }, { one: part`${{ count }} step`, other: part`${{ count }} steps` })}`,
    );
  }
  return resolve(
    msg`${plural({ count }, { one: part`${{ count }} step: ${{ names: steps.map((step) => step.name).join(", ") }}`, other: part`${{ count }} steps: ${{ names: steps.map((step) => step.name).join(", ") }}` })}`,
  );
}
