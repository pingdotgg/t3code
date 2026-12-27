import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ProgressTaskState = Schema.Literals([
  "normal",
  "indeterminate",
  "error",
  "paused",
  "completed",
]);
export type ProgressTaskState = typeof ProgressTaskState.Type;

export const ProgressTaskSource = Schema.Literals(["http", "osc", "terminal"]);
export type ProgressTaskSource = typeof ProgressTaskSource.Type;

export const ProgressTaskSnapshot = Schema.Struct({
  id: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  terminalId: Schema.NullOr(Schema.String),
  label: Schema.String,
  detail: Schema.NullOr(Schema.String),
  percent: Schema.NullOr(Schema.Number),
  state: ProgressTaskState,
  current: Schema.NullOr(Schema.Number),
  total: Schema.NullOr(Schema.Number),
  unit: Schema.NullOr(Schema.String),
  etaSeconds: Schema.NullOr(Schema.Number),
  source: ProgressTaskSource,
  startedAt: Schema.String,
  updatedAt: Schema.String,
});
export type ProgressTaskSnapshot = typeof ProgressTaskSnapshot.Type;

export const ProgressReportHttpInput = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  detail: Schema.optionalKey(Schema.NullOr(Schema.String)),
  percent: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  state: Schema.optionalKey(ProgressTaskState),
  current: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  total: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  unit: Schema.optionalKey(Schema.NullOr(Schema.String)),
  etaSeconds: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  threadId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  terminalId: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type ProgressReportHttpInput = typeof ProgressReportHttpInput.Type;

export const ProgressListInput = Schema.Struct({
  threadId: Schema.optionalKey(Schema.String),
});
export type ProgressListInput = typeof ProgressListInput.Type;

export const ProgressListResult = Schema.Struct({
  tasks: Schema.Array(ProgressTaskSnapshot),
});
export type ProgressListResult = typeof ProgressListResult.Type;

export const ProgressDismissInput = Schema.Struct({
  id: TrimmedNonEmptyString,
});
export type ProgressDismissInput = typeof ProgressDismissInput.Type;
