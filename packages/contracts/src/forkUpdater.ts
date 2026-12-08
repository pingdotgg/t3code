import * as Schema from "effect/Schema";
import { NonNegativeInt } from "./baseSchemas.ts";

export const ForkUpdaterPhase = Schema.Literals(["idle", "ready", "rebuilding", "error"]);
export type ForkUpdaterPhase = typeof ForkUpdaterPhase.Type;

export const ForkUpdaterState = Schema.Struct({
  enabled: Schema.Boolean,
  phase: ForkUpdaterPhase,
  branch: Schema.NullOr(Schema.String),
  runningSha: Schema.NullOr(Schema.String),
  headSha: Schema.NullOr(Schema.String),
  aheadCount: NonNegativeInt,
  error: Schema.NullOr(Schema.String),
});
export type ForkUpdaterState = typeof ForkUpdaterState.Type;

export class ForkUpdaterError extends Schema.TaggedError<ForkUpdaterError>()("ForkUpdaterError", {
  operation: Schema.Literals(["subscribe", "check", "restart"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Fork updater ${this.operation} failed.`;
  }
}
