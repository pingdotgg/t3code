import * as Effect from "effect/Effect";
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

const number = Schema.optionalKey(Schema.NullOr(Schema.Number));
const text = Schema.optionalKey(Schema.NullOr(Schema.String));

export const ProgressResourceUsage = Schema.Struct({
  /** Share of the reporting machine’s total CPU capacity, from 0 to 100. */
  cpuPercent: number,
  memoryBytes: number,
  peakMemoryBytes: number,
  diskReadBytesPerSec: number,
  diskWriteBytesPerSec: number,
  gpuPercent: number,
  gpuMemoryBytes: number,
  processCount: number,
  threadCount: number,
  sampledAt: text,
});
export type ProgressResourceUsage = typeof ProgressResourceUsage.Type;

export const ProgressUiOptions = Schema.Struct({
  presentation: Schema.optionalKey(Schema.Literals(["compact", "expanded"])),
  showSpeed: Schema.optionalKey(Schema.Boolean),
  showEta: Schema.optionalKey(Schema.Boolean),
  showBytes: Schema.optionalKey(Schema.Boolean),
  showResources: Schema.optionalKey(Schema.Boolean),
});
export type ProgressUiOptions = typeof ProgressUiOptions.Type;

const metrics = {
  kind: Schema.optionalKey(Schema.Literals(["build", "upload", "download"])),
  transferTarget: text,
  ui: Schema.optionalKey(ProgressUiOptions),
  rate: number,
  rateUnit: text,
  pid: number,
  resources: Schema.optionalKey(Schema.NullOr(ProgressResourceUsage)),
};

export const ProgressLaneSnapshot = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  detail: Schema.NullOr(Schema.String),
  percent: Schema.NullOr(Schema.Number),
  state: ProgressTaskState,
  current: Schema.NullOr(Schema.Number),
  total: Schema.NullOr(Schema.Number),
  unit: Schema.NullOr(Schema.String),
  etaSeconds: Schema.NullOr(Schema.Number),
  ...metrics,
  startedAt: Schema.String,
  updatedAt: Schema.String,
});
export type ProgressLaneSnapshot = typeof ProgressLaneSnapshot.Type;

export const ProgressTaskSnapshot = Schema.Struct({
  ...ProgressLaneSnapshot.fields,
  threadId: Schema.NullOr(Schema.String),
  terminalId: Schema.NullOr(Schema.String),
  source: ProgressTaskSource,
  groupId: text,
  lanes: Schema.Array(ProgressLaneSnapshot).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});
export type ProgressTaskSnapshot = typeof ProgressTaskSnapshot.Type;

const laneInput = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  detail: text,
  percent: number,
  state: Schema.optionalKey(ProgressTaskState),
  current: number,
  total: number,
  unit: text,
  etaSeconds: number,
  ...metrics,
});

export const ProgressReportHttpInput = Schema.Struct({
  action: Schema.optionalKey(Schema.Literal("report")),
  attemptId: Schema.optionalKey(TrimmedNonEmptyString),
  ...laneInput.fields,
  threadId: text,
  terminalId: text,
  groupId: text,
  lanes: Schema.optionalKey(Schema.Array(laneInput)),
  laneId: Schema.optionalKey(TrimmedNonEmptyString),
  laneLabel: text,
});
export type ProgressReportHttpInput = typeof ProgressReportHttpInput.Type;

export const ProgressCancelHttpInput = Schema.Struct({
  action: Schema.Literal("cancel"),
  id: TrimmedNonEmptyString,
  threadId: TrimmedNonEmptyString,
  attemptId: TrimmedNonEmptyString,
});
export type ProgressCancelHttpInput = typeof ProgressCancelHttpInput.Type;

export const ProgressHttpInput = Schema.Union([ProgressCancelHttpInput, ProgressReportHttpInput]);

export const ProgressListInput = Schema.Struct({
  includeHistory: Schema.optionalKey(Schema.Boolean),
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
