import * as Schema from "effect/Schema";
import { NonNegativeInt } from "./baseSchemas.ts";

export const ForkUpdaterPhase = Schema.Literals(["idle", "ready", "rebuilding", "error"]);
export type ForkUpdaterPhase = typeof ForkUpdaterPhase.Type;

export const ForkUpdaterStage = Schema.Literals([
  "merge",
  "build",
  "prepare",
  "package",
  "install",
  "relaunch",
]);
export type ForkUpdaterStage = typeof ForkUpdaterStage.Type;

export const ForkUpdaterProgress = Schema.Struct({
  cancellableRunId: Schema.optional(Schema.String),
  stage: ForkUpdaterStage,
  stageIndex: NonNegativeInt,
  stageCount: NonNegativeInt,
  fraction: Schema.Number,
});
export type ForkUpdaterProgress = typeof ForkUpdaterProgress.Type;

export const ForkUpdaterState = Schema.Struct({
  enabled: Schema.Boolean,
  phase: ForkUpdaterPhase,
  branch: Schema.NullOr(Schema.String),
  runningSha: Schema.NullOr(Schema.String),
  headSha: Schema.NullOr(Schema.String),
  aheadCount: NonNegativeInt,
  upstreamCount: NonNegativeInt,
  error: Schema.NullOr(Schema.String),
  progress: Schema.NullOr(ForkUpdaterProgress),
});
export type ForkUpdaterState = typeof ForkUpdaterState.Type;

export class ForkUpdaterError extends Schema.TaggedError<ForkUpdaterError>()("ForkUpdaterError", {
  operation: Schema.Literals(["subscribe", "check", "restart", "cancel"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Fork updater ${this.operation} failed.`;
  }
}
