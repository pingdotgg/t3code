import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt } from "./baseSchemas.ts";

export const RefereeModeKind = Schema.Literals(["desk", "game", "no-new-jobs", "full", "other"]);
export type RefereeModeKind = typeof RefereeModeKind.Type;

export const RefereeBlocking = Schema.Literals([
  "memory",
  "mode",
  "gate-turn",
  "reconciling",
  "cpuset",
  "thermal",
  "other",
]);
export type RefereeBlocking = typeof RefereeBlocking.Type;

export const RefereeRunningJob = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  sessionLabel: Schema.String,
  cwd: Schema.String,
  startedAt: Schema.String,
});
export type RefereeRunningJob = typeof RefereeRunningJob.Type;

export const RefereeQueuedJob = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  sessionLabel: Schema.String,
  cwd: Schema.String,
  position: PositiveInt,
  blocking: RefereeBlocking,
  reason: Schema.String,
  enqueuedAt: Schema.String,
});
export type RefereeQueuedJob = typeof RefereeQueuedJob.Type;

export const RefereePresent = Schema.Struct({
  status: Schema.Literal("present"),
  mode: Schema.Struct({
    name: Schema.String,
    kind: RefereeModeKind,
    held: Schema.Boolean,
    reason: Schema.String,
    admitJobs: Schema.Boolean,
  }),
  memory: Schema.Struct({
    budgetBytes: NonNegativeInt,
    freeBytes: NonNegativeInt,
  }),
  runningCount: NonNegativeInt,
  runningGateCount: NonNegativeInt,
  running: Schema.Array(RefereeRunningJob),
  queuedCount: NonNegativeInt,
  queue: Schema.Array(RefereeQueuedJob),
});
export type RefereePresent = typeof RefereePresent.Type;

export const RefereeAbsent = Schema.Struct({
  status: Schema.Literal("absent"),
  reason: Schema.Literals(["mac", "unsupported-platform", "not-running", "dp-missing"]),
});
export type RefereeAbsent = typeof RefereeAbsent.Type;

export const RefereeUnreadable = Schema.Struct({ status: Schema.Literal("unreadable") });
export type RefereeUnreadable = typeof RefereeUnreadable.Type;

export const RefereeStatus = Schema.Union([RefereePresent, RefereeAbsent, RefereeUnreadable]);
export type RefereeStatus = typeof RefereeStatus.Type;

export const REFEREE_MODE_AUTO_COMMAND = "dp referee mode set auto";

export function refereeModeKind(name: string): RefereeModeKind {
  switch (name) {
    case "1-desk":
    case "1":
      return "desk";
    case "1-game":
      return "game";
    case "2":
      return "no-new-jobs";
    case "3":
      return "full";
    default:
      return "other";
  }
}
