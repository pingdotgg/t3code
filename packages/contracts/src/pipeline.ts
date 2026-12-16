import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  CommandId,
  ForwardCompatibleArray,
  IsoDateTime,
  NonNegativeInt,
  PipelineId,
  PipelineRunId,
  PipelineStepId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { ChatAttachment, PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "./chatAttachment.ts";
import {
  ComposerContextId,
  ComposerContextKind,
  OrchestrationMessageContext,
} from "./composerContext.ts";
import { IssueRef } from "./issue.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
} from "./orchestrationV2.ts";
import { RuntimeMode } from "./providerPolicy.ts";

export const PIPELINE_MAX_STEPS = 12;
export const PIPELINE_OUTPUT_PREVIEW_CHARS = 2_000;
export const PIPELINE_NAME_MAX_LENGTH = 80;
export const PIPELINE_STEP_SKILLS_MAX = 8;
const PIPELINE_REVISION_QUOTE_MAX_CHARS = 4_000;

/** The name part of a `$skill` mention, as the composer parses it. */
const PIPELINE_SKILL_NAME_PATTERN = /^(?=[a-zA-Z0-9:_-]*[a-zA-Z])[a-zA-Z0-9][a-zA-Z0-9:_-]*$/;
/** Accepts what a user types or pastes: `$review`, ` review `. Null when it is not a valid skill name. */
export function normalizeSkillName(raw: string): string | null {
  const name = raw.trim().replace(/^[$/]/, "");
  return PIPELINE_SKILL_NAME_PATTERN.test(name) ? name : null;
}
const PipelineSkillName = TrimmedNonEmptyString.check(
  Schema.isPattern(PIPELINE_SKILL_NAME_PATTERN),
);

export const PipelineStep = Schema.Struct({
  id: PipelineStepId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(PIPELINE_NAME_MAX_LENGTH)),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  skills: Schema.Array(PipelineSkillName).check(Schema.isMaxLength(PIPELINE_STEP_SKILLS_MAX)),
  promptTemplate: TrimmedNonEmptyString,
  pauseBefore: Schema.Boolean,
  /** Absent means the position default; see `resolvePipelineStepCompaction`. */
  compactAfterHandoff: Schema.optional(Schema.Boolean),
});
export type PipelineStep = typeof PipelineStep.Type;

/**
 * Whether a step's thread compacts once the next step has started (or, for the last step, the run
 * completed). An explicit value wins; otherwise every step but the last compacts.
 */
export function resolvePipelineStepCompaction(
  steps: ReadonlyArray<{ readonly compactAfterHandoff?: boolean | undefined }>,
  index: number,
): boolean {
  return steps[index]?.compactAfterHandoff ?? index < steps.length - 1;
}

export type PipelineTemplateReference =
  | { readonly kind: "input" }
  | { readonly kind: "previous" }
  | { readonly kind: "step"; readonly key: string }
  | { readonly kind: "unknown"; readonly expression: string };

export interface PipelineTemplateIssue {
  readonly stepId: string;
  readonly message: string;
}

const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;
const STEP_OUTPUT_EXPRESSION = /^steps\.(.+)\.output$/;

export function pipelineTemplateReferences(
  template: string,
): ReadonlyArray<PipelineTemplateReference> {
  return [...template.matchAll(PLACEHOLDER)].map((match): PipelineTemplateReference => {
    const expression = (match[1] ?? "").trim();
    if (expression === "input") return { kind: "input" };
    if (expression === "previous.output") return { kind: "previous" };
    const key = STEP_OUTPUT_EXPRESSION.exec(expression)?.[1]?.trim();
    return key ? { kind: "step", key } : { kind: "unknown", expression };
  });
}

/**
 * Matches the step id first, then the name ignoring case and surrounding space; -1 when none match.
 * Takes plain strings so editors can validate drafts before ids are branded.
 */
export function resolvePipelineStepKey(
  steps: ReadonlyArray<{ readonly id: string; readonly name: string }>,
  key: string,
): number {
  const trimmed = key.trim();
  const byId = steps.findIndex((step) => step.id === trimmed);
  if (byId !== -1) return byId;
  const lowered = trimmed.toLowerCase();
  return steps.findIndex((step) => step.name.trim().toLowerCase() === lowered);
}

/** OpenCode-style `agent: plan` is plan mode under another name, and pipelines have none. */
const isPlanAgentOption = (option: { readonly id: string; readonly value: unknown }) =>
  option.id === "agent" && option.value === "plan";

export function pipelineDefinitionIssues(
  steps: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly promptTemplate: string;
    readonly modelSelection?: {
      readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
    } | null;
  }>,
): ReadonlyArray<PipelineTemplateIssue> {
  const issues: PipelineTemplateIssue[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  steps.forEach((step, index) => {
    if (seenIds.has(step.id)) {
      issues.push({ stepId: step.id, message: `Step id "${step.id}" is used more than once.` });
    }
    seenIds.add(step.id);
    const name = step.name.trim().toLowerCase();
    if (seenNames.has(name)) {
      issues.push({ stepId: step.id, message: `Step name "${step.name}" is used more than once.` });
    }
    seenNames.add(name);
    if (step.modelSelection?.options?.some(isPlanAgentOption)) {
      issues.push({
        stepId: step.id,
        message: `Step "${step.name}" uses the plan agent; pipelines have no plan mode.`,
      });
    }

    for (const reference of pipelineTemplateReferences(step.promptTemplate)) {
      if (reference.kind === "unknown") {
        issues.push({
          stepId: step.id,
          message: `Step "${step.name}" uses unknown variable {{${reference.expression}}}.`,
        });
      } else if (reference.kind === "previous" && index === 0) {
        issues.push({
          stepId: step.id,
          message: `Step "${step.name}" is first, so {{previous.output}} has nothing to read.`,
        });
      } else if (reference.kind === "step") {
        const target = resolvePipelineStepKey(steps, reference.key);
        if (target === -1) {
          issues.push({
            stepId: step.id,
            message: `Step "${step.name}" refers to "${reference.key}", which is not a step.`,
          });
        } else if (target >= index) {
          issues.push({
            stepId: step.id,
            message: `Step "${step.name}" refers to "${reference.key}", which does not run before it.`,
          });
        }
      }
    }
  });
  return issues;
}

const PipelineName = TrimmedNonEmptyString.check(Schema.isMaxLength(PIPELINE_NAME_MAX_LENGTH));

const PipelineSteps = Schema.Array(PipelineStep)
  .check(Schema.isMinLength(1), Schema.isMaxLength(PIPELINE_MAX_STEPS))
  .check(Schema.makeFilter((steps) => pipelineDefinitionIssues(steps)[0]?.message ?? true));

const PipelineDefaultPrompt = TrimmedString.check(
  Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS),
);

/** Absent in definitions from older servers: they always require a starting prompt. */
const PipelineStartOptions = Schema.Struct({
  /** A run may start without a prompt, file or context. */
  promptOptional: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** What `{{input}}` becomes when a run starts without a prompt; "" for nothing. */
  defaultPrompt: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
});

/** Without the steps filter: a saved definition must keep decoding after the rules change. */
export const PipelineDefinition = Schema.Struct({
  id: PipelineId,
  name: PipelineName,
  steps: Schema.Array(PipelineStep),
  ...PipelineStartOptions.fields,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type PipelineDefinition = typeof PipelineDefinition.Type;

/** Without the steps filter: a stored run must keep decoding after the rules change. */
export const PipelineSnapshot = Schema.Struct({
  name: PipelineName,
  steps: Schema.Array(PipelineStep),
  defaultPrompt: PipelineStartOptions.fields.defaultPrompt,
});
export type PipelineSnapshot = typeof PipelineSnapshot.Type;

export const PipelineListInput = Schema.Struct({});
export type PipelineListInput = typeof PipelineListInput.Type;

export const PipelineListResult = Schema.Struct({
  pipelines: ForwardCompatibleArray(PipelineDefinition),
});
export type PipelineListResult = typeof PipelineListResult.Type;

export const PipelineUpsertInput = Schema.Struct({
  id: Schema.optional(PipelineId),
  requireExisting: Schema.optional(Schema.Boolean).annotate({
    description: "Reject the save if the pipeline no longer exists, for edits from a client form.",
  }),
  commandId: Schema.optional(CommandId),
  name: PipelineName,
  steps: PipelineSteps,
  /** Absent keeps the saved value, so a client that predates it cannot clear it. */
  promptOptional: Schema.optional(Schema.Boolean),
  /** Absent keeps the saved value; "" clears it. */
  defaultPrompt: Schema.optional(PipelineDefaultPrompt),
});
export type PipelineUpsertInput = typeof PipelineUpsertInput.Type;

export const PipelineMutationResult = Schema.Struct({ pipeline: PipelineDefinition });
export type PipelineMutationResult = typeof PipelineMutationResult.Type;

export const PipelineDeleteInput = Schema.Struct({ id: PipelineId });
export type PipelineDeleteInput = typeof PipelineDeleteInput.Type;

export const PipelineDeleteResult = Schema.Struct({ id: PipelineId });
export type PipelineDeleteResult = typeof PipelineDeleteResult.Type;

export const PipelineRunStatus = Schema.Literals(["running", "paused", "completed", "cancelled"]);
export type PipelineRunStatus = typeof PipelineRunStatus.Type;

export const PipelinePauseReason = Schema.Literals([
  "awaiting_continue",
  /** The step's turn ended without `handoff_pipeline_step`; its thread is still open to finish. */
  "awaiting_handoff",
  "step_failed",
  "step_stopped",
]);
export type PipelinePauseReason = typeof PipelinePauseReason.Type;

export const PipelineRunStepStatus = Schema.Literals([
  "pending",
  "running",
  "completed",
  "failed",
  "stopped",
  "skipped",
  "cancelled",
]);
export type PipelineRunStepStatus = typeof PipelineRunStepStatus.Type;

export const PipelineRunStep = Schema.Struct({
  index: NonNegativeInt,
  stepId: PipelineStepId,
  status: PipelineRunStepStatus,
  attempt: NonNegativeInt.annotate({ description: "0 until the step is first launched." }),
  childThreadId: Schema.NullOr(ThreadId).annotate({ description: "Thread of the latest attempt." }),
  pauseBefore: Schema.Boolean.annotate({
    description: "Run-level override, initialised from the snapshot.",
  }),
  outputPreview: Schema.NullOr(Schema.String).annotate({
    description: `At most ${PIPELINE_OUTPUT_PREVIEW_CHARS} characters; the full output stays on the server.`,
  }),
  error: Schema.NullOr(Schema.String),
  handedOff: Schema.Boolean.annotate({
    description:
      "True when the latest attempt's agent handed off its output; otherwise the output is its thread's last message.",
  }),
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  canRestoreWorkspace: Schema.Boolean.annotate({
    description:
      "True when the files as they were when the step started can be restored on retry: a snapshot is saved and the workspace is a T3-managed worktree.",
  }),
});
export type PipelineRunStep = typeof PipelineRunStep.Type;

export const PipelineRevisionAuthor = Schema.Literals(["user", "coordinator", "agent"]);
export type PipelineRevisionAuthor = typeof PipelineRevisionAuthor.Type;

/** Feedback sent to an earlier step; later steps redid their work because of it. */
export const PipelineRevision = Schema.Struct({
  stepIndex: NonNegativeInt,
  stepId: PipelineStepId,
  feedback: Schema.String,
  quote: Schema.NullOr(Schema.String).annotate({
    description: "The excerpt the feedback is about, when it was sent from a message.",
  }),
  sourceStepId: Schema.NullOr(PipelineStepId).annotate({
    description: "The step whose thread the feedback was written in, when there was one.",
  }),
  author: PipelineRevisionAuthor,
  createdAt: IsoDateTime,
});
export type PipelineRevision = typeof PipelineRevision.Type;

export const PipelineRunContextChip = Schema.Struct({
  contextId: ComposerContextId,
  kind: ComposerContextKind,
  label: Schema.String,
});
export type PipelineRunContextChip = typeof PipelineRunContextChip.Type;

export const PipelineRun = Schema.Struct({
  id: PipelineRunId,
  pipelineId: Schema.NullOr(PipelineId),
  definition: PipelineSnapshot,
  projectId: ProjectId,
  parentThreadId: ThreadId,
  input: Schema.String,
  /** Files and images that came with the starting prompt; steps that use `{{input}}` get them. */
  attachments: Schema.Array(ChatAttachment).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /** The starting context's records, without their contents; those stay on the server. */
  contextChips: Schema.Array(PipelineRunContextChip).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
  status: PipelineRunStatus,
  pauseReason: Schema.NullOr(PipelinePauseReason),
  error: Schema.NullOr(Schema.String),
  currentStepIndex: NonNegativeInt,
  steps: Schema.Array(PipelineRunStep),
  revisions: Schema.Array(PipelineRevision).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
});
export type PipelineRun = typeof PipelineRun.Type;

/**
 * The issue a run was started from. The server links the run's parent thread to it once the run
 * exists. `projectId` is the run's project on the machine that runs it.
 */
export const PipelineRunIssue = Schema.Struct({
  ...IssueRef.fields,
  host: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  displayKey: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
});
export type PipelineRunIssue = typeof PipelineRunIssue.Type;

export const PipelineRunStartInput = Schema.Struct({
  commandId: Schema.optional(CommandId),
  pipelineId: PipelineId,
  projectId: ProjectId,
  /** May be empty with `attachments` or `context`, or when the pipeline's prompt is optional. */
  input: TrimmedString.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
  context: Schema.optional(OrchestrationMessageContext),
  workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
  creationSource: Schema.optional(OrchestrationV2CreationSource),
  /** Only to servers that advertise `issueLaunch`. */
  issue: Schema.optional(PipelineRunIssue),
});
export type PipelineRunStartInput = typeof PipelineRunStartInput.Type;

export const PipelineRunSubscribeInput = Schema.Struct({ runId: PipelineRunId });
export type PipelineRunSubscribeInput = typeof PipelineRunSubscribeInput.Type;

/** Shared by continue, skipStep and rerunFromStep; the server rejects a stale `stepIndex`. */
export const PipelineRunStepActionInput = Schema.Struct({
  runId: PipelineRunId,
  stepIndex: NonNegativeInt,
});
export type PipelineRunStepActionInput = typeof PipelineRunStepActionInput.Type;

export const PipelineRunRetryInput = Schema.Struct({
  ...PipelineRunStepActionInput.fields,
  restoreWorkspace: Schema.optional(Schema.Boolean).annotate({
    description:
      "Restore the workspace files to how they were when the step started before running it again. Commits stay on the branch. Defaults to false: the retry starts from the current files.",
  }),
});
export type PipelineRunRetryInput = typeof PipelineRunRetryInput.Type;

/** Runs `stepIndex` and every later step again; earlier steps and their outputs stay. */
export const PipelineRunRerunInput = Schema.Struct({
  runId: PipelineRunId,
  stepIndex: NonNegativeInt.annotate({
    description: "A step at or before the run's current step.",
  }),
});
export type PipelineRunRerunInput = typeof PipelineRunRerunInput.Type;

/**
 * Sends feedback to an earlier step: it fixes its work in its own thread, then every later step
 * redoes theirs. A later step that is running is stopped.
 */
export const PipelineRunReviseInput = Schema.Struct({
  runId: PipelineRunId,
  stepIndex: NonNegativeInt.annotate({
    description: "A step before the run's current step, or the current one once it has stopped.",
  }),
  feedback: TrimmedNonEmptyString.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
  quote: Schema.optional(
    Schema.String.check(Schema.isMaxLength(PIPELINE_REVISION_QUOTE_MAX_CHARS)),
  ),
  sourceStepId: Schema.optional(PipelineStepId),
});
export type PipelineRunReviseInput = typeof PipelineRunReviseInput.Type;

export const PipelineRunCancelInput = Schema.Struct({ runId: PipelineRunId });
export type PipelineRunCancelInput = typeof PipelineRunCancelInput.Type;

export const PipelineRunSetPauseBeforeInput = Schema.Struct({
  runId: PipelineRunId,
  stepId: PipelineStepId,
  pauseBefore: Schema.Boolean,
});
export type PipelineRunSetPauseBeforeInput = typeof PipelineRunSetPauseBeforeInput.Type;

export const PipelineRunResult = Schema.Struct({ run: PipelineRun });
export type PipelineRunResult = typeof PipelineRunResult.Type;

/** What a sidebar needs to show a live run: its parent thread, status and step names. */
export const PipelineRunSummary = Schema.Struct({
  id: PipelineRunId,
  parentThreadId: ThreadId,
  name: Schema.String.annotate({ description: "The pipeline's name when the run started." }),
  status: PipelineRunStatus,
  pauseReason: Schema.NullOr(PipelinePauseReason),
  currentStepIndex: NonNegativeInt,
  steps: Schema.Array(
    Schema.Struct({
      stepId: TrimmedNonEmptyString,
      name: Schema.String,
      status: PipelineRunStepStatus,
      childThreadId: Schema.NullOr(ThreadId),
    }),
  ),
});
export type PipelineRunSummary = typeof PipelineRunSummary.Type;

export const PipelineRunsLiveInput = Schema.Struct({});
export type PipelineRunsLiveInput = typeof PipelineRunsLiveInput.Type;

/** Every running or paused run, re-sent in full whenever any run changes. */
export const PipelineRunsLiveResult = Schema.Struct({
  runs: ForwardCompatibleArray(PipelineRunSummary),
});
export type PipelineRunsLiveResult = typeof PipelineRunsLiveResult.Type;

export class PipelineError extends Schema.TaggedError<PipelineError>()("PipelineError", {
  message: Schema.String,
  pipelineId: Schema.optional(PipelineId),
  runId: Schema.optional(PipelineRunId),
  cause: Schema.optional(Schema.Defect()),
}) {}
