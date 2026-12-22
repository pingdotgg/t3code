import * as Schema from "effect/Schema";

import {
  DreamRunId,
  IsoDateTime,
  LearningId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

export const LearningKind = Schema.Literals([
  "correction",
  "pitfall",
  "project_fact",
  "preference",
]);
export type LearningKind = typeof LearningKind.Type;

/** Only `active` learnings reach agents. Any other status can become active again. */
export const LearningStatus = Schema.Literals(["active", "disabled", "superseded", "archived"]);
export type LearningStatus = typeof LearningStatus.Type;

/** Bounded so several learnings fit in the block a new thread gets. */
export const LEARNING_TEXT_MAX_LENGTH = { situation: 300, guidance: 600, reason: 400 } as const;

/** What an agent reads. */
export const LearningText = Schema.Struct({
  situation: TrimmedNonEmptyString.check(Schema.isMaxLength(LEARNING_TEXT_MAX_LENGTH.situation)),
  guidance: TrimmedNonEmptyString.check(Schema.isMaxLength(LEARNING_TEXT_MAX_LENGTH.guidance)),
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(LEARNING_TEXT_MAX_LENGTH.reason)),
});
export type LearningText = typeof LearningText.Type;

export const LearningEvidence = Schema.Struct({
  threadId: ThreadId,
  sourceKind: Schema.Literals(["user_message", "command"]),
  /** The message id or the command's turn item id. */
  sourceId: TrimmedNonEmptyString,
  quote: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  /** When the message was sent or the command ran. */
  observedAt: IsoDateTime,
});
export type LearningEvidence = typeof LearningEvidence.Type;

export const Learning = Schema.Struct({
  ...LearningText.fields,
  id: LearningId,
  kind: LearningKind,
  status: LearningStatus,
  /** Its origin. Null when it came from threads of several projects. */
  projectId: Schema.NullOr(ProjectId),
  /** Newest first. */
  evidence: Schema.Array(LearningEvidence),
  supersededBy: Schema.NullOr(LearningId),
  /** How often a later run saw the same thing again. */
  reinforcedCount: NonNegativeInt,
  /** How often the user had to correct what this learning already covered. */
  recurrenceCount: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  /** How many threads started with it in their prompt. */
  deliveredCount: NonNegativeInt,
  lastDeliveredAt: Schema.NullOr(IsoDateTime),
});
export type Learning = typeof Learning.Type;

export const DreamRun = Schema.Struct({
  id: DreamRunId,
  trigger: Schema.Literals(["scheduled", "manual"]),
  status: Schema.Literals(["succeeded", "failed"]),
  /** The run reviewed work after `windowStart`, up to and including `windowEnd`. */
  windowStart: IsoDateTime,
  windowEnd: IsoDateTime,
  startedAt: IsoDateTime,
  finishedAt: IsoDateTime,
  /** Null when there was nothing to review, so no model was called. */
  modelSelection: Schema.NullOr(ModelSelection),
  threadCount: NonNegativeInt,
  estimatedInputTokens: NonNegativeInt,
  /** In the order they were made. A learning may have been deleted since. */
  changes: Schema.Array(
    Schema.Struct({
      learningId: LearningId,
      change: Schema.Literals(["created", "reinforced", "superseded", "recurred", "archived"]),
    }),
  ),
  rejectedCount: NonNegativeInt,
  /** Messages and commands too long to send whole, so the model saw only parts of them. */
  clippedCount: NonNegativeInt,
  /**
   * Threads never reviewed: the provider Dreaming uses is off for their project, or the model
   * failed on them after a day of failed runs.
   */
  skippedThreadCount: NonNegativeInt,
  error: Schema.NullOr(Schema.String),
});
export type DreamRun = typeof DreamRun.Type;

/** A run as clients see it: how many learnings it changed in each way, not which. */
export const DreamRunSummary = Schema.Struct({
  ...DreamRun.fields,
  changes: Schema.Struct({
    created: NonNegativeInt,
    reinforced: NonNegativeInt,
    superseded: NonNegativeInt,
    recurred: NonNegativeInt,
    archived: NonNegativeInt,
  }),
});
export type DreamRunSummary = typeof DreamRunSummary.Type;

export const DreamingStatus = Schema.Struct({
  running: Schema.Boolean,
  /** Null while Dreaming is off. */
  nextRunAt: Schema.NullOr(IsoDateTime),
  /** Newest first. */
  recentRuns: Schema.Array(DreamRunSummary),
  /** Changes whenever stored learnings do, so clients know to list them again. */
  revision: NonNegativeInt,
});
export type DreamingStatus = typeof DreamingStatus.Type;

export const LearningListInput = Schema.Struct({
  /** Every word must match the start of a word in the learning. Blank lists newest first. */
  query: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(1_000))),
  kind: Schema.optionalKey(LearningKind),
  projectId: Schema.optionalKey(ProjectId),
  status: Schema.optionalKey(LearningStatus),
  offset: Schema.optionalKey(NonNegativeInt),
  /** Default 50. */
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
});
export type LearningListInput = typeof LearningListInput.Type;

export const LearningListResult = Schema.Struct({
  learnings: Schema.Array(Learning),
  /** Matches before `offset` and `limit`. */
  total: NonNegativeInt,
});
export type LearningListResult = typeof LearningListResult.Type;

export const LearningUpdateInput = Schema.Struct({ id: LearningId, ...LearningText.fields });
export type LearningUpdateInput = typeof LearningUpdateInput.Type;

/** `active` enables a disabled learning and restores a superseded or archived one. */
export const LearningSetStatusInput = Schema.Struct({
  id: LearningId,
  status: Schema.Literals(["active", "disabled"]),
});
export type LearningSetStatusInput = typeof LearningSetStatusInput.Type;

export const LearningDeleteInput = Schema.Struct({ id: LearningId });
export type LearningDeleteInput = typeof LearningDeleteInput.Type;

export class LearningNotFoundError extends Schema.TaggedError<LearningNotFoundError>()(
  "LearningNotFoundError",
  { learningId: LearningId },
) {
  override get message(): string {
    return "This learning no longer exists.";
  }
}

export class LearningContainsSecretError extends Schema.TaggedError<LearningContainsSecretError>()(
  "LearningContainsSecretError",
  {},
) {
  override get message(): string {
    return "This text looks like it contains a password, key or token. Remove it and try again.";
  }
}

export class LearningStoreError extends Schema.TaggedError<LearningStoreError>()(
  "LearningStoreError",
  { operation: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `The learnings database failed to ${this.operation}.`;
  }
}

/** Why a run cannot start. A run that started and failed is a `DreamRun` with an `error`. */
export class DreamingUnavailableError extends Schema.TaggedError<DreamingUnavailableError>()(
  "DreamingUnavailableError",
  {
    reason: Schema.Literals(["disabled", "no-model", "internal"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "disabled":
        return "Dreaming is off. Turn it on in Settings.";
      case "no-model":
        return "Choose a model for Dreaming in Settings.";
      case "internal":
        return "Dreaming could not start.";
    }
  }
}
