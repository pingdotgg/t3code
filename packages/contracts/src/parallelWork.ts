import * as Schema from "effect/Schema";

import { IsoDateTime, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * How far two checkouts of one repository collide on files both of their threads wrote:
 * the same file, touching line ranges, or a merge Git reports as conflicting.
 */
export const ParallelWorkLevel = Schema.Literals(["shared_path", "overlapping_edits", "conflict"]);
export type ParallelWorkLevel = typeof ParallelWorkLevel.Type;

export const ParallelWorkThread = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: Schema.String,
});
export type ParallelWorkThread = typeof ParallelWorkThread.Type;

/** One checkout. Its changes belong to the checkout: several threads may share it. */
export const ParallelWorkSide = Schema.Struct({
  checkoutPath: TrimmedNonEmptyString,
  branch: Schema.NullOr(Schema.String),
  threads: Schema.Array(ParallelWorkThread),
});
export type ParallelWorkSide = typeof ParallelWorkSide.Type;

export const ParallelWorkPath = Schema.Struct({
  path: Schema.NonEmptyString,
  level: ParallelWorkLevel,
});
export type ParallelWorkPath = typeof ParallelWorkPath.Type;

export const ParallelWorkWarning = Schema.Struct({
  /** Stable for one pair of checkouts. */
  key: TrimmedNonEmptyString,
  /** The highest level among `paths`. */
  level: ParallelWorkLevel,
  repositoryLabel: Schema.String,
  sides: Schema.Tuple([ParallelWorkSide, ParallelWorkSide]),
  paths: Schema.Array(ParallelWorkPath),
  detectedAt: IsoDateTime,
});
export type ParallelWorkWarning = typeof ParallelWorkWarning.Type;

export const ParallelWorkSnapshot = Schema.Struct({
  warnings: Schema.Array(ParallelWorkWarning),
});
export type ParallelWorkSnapshot = typeof ParallelWorkSnapshot.Type;

export const ParallelWorkSubscribeInput = Schema.Struct({});
export type ParallelWorkSubscribeInput = typeof ParallelWorkSubscribeInput.Type;

const LEVEL_RANK: Record<ParallelWorkLevel, number> = {
  shared_path: 0,
  overlapping_edits: 1,
  conflict: 2,
};

export const parallelWorkLevelRank = (level: ParallelWorkLevel): number => LEVEL_RANK[level];

/** Overlapping edits and confirmed conflicts need a decision; a shared path is context only. */
export const isActionableParallelWork = (warning: Pick<ParallelWorkWarning, "level">): boolean =>
  warning.level !== "shared_path";
