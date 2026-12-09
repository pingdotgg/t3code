import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ProjectId } from "./baseSchemas.ts";

/**
 * Work signals: read-only facts about the user's recent work in a project's repository, for
 * agent prompts such as the daily summary and "Ask the board". Nothing here writes to git.
 */
export const WorkSignalsInput = Schema.Struct({ projectId: ProjectId });
export type WorkSignalsInput = typeof WorkSignalsInput.Type;

export const WorkSignalCommit = Schema.Struct({
  sha: Schema.String,
  subject: Schema.String,
  authoredAt: IsoDateTime,
  /** False while the commit is on a local branch only. */
  pushed: Schema.Boolean,
  /** Work item numbers named in the message as `AB#1234` or `#1234`. */
  adoRefs: Schema.Array(Schema.String),
});
export type WorkSignalCommit = typeof WorkSignalCommit.Type;

export const WorkSignalWorktree = Schema.Struct({
  path: Schema.String,
  branch: Schema.NullOr(Schema.String),
});
export type WorkSignalWorktree = typeof WorkSignalWorktree.Type;

export const WorkSignalsGit = Schema.Struct({
  repo: Schema.String,
  /** False when the project is not a git checkout or git could not be read; `note` says why. */
  available: Schema.Boolean,
  note: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  upstream: Schema.NullOr(Schema.String),
  ahead: Schema.NullOr(NonNegativeInt),
  behind: Schema.NullOr(NonNegativeInt),
  /** Start of the commit window: midnight two working days back, on the server's clock. */
  since: IsoDateTime,
  /** The author the recent commits are filtered by (`git config user.email`). */
  author: Schema.NullOr(Schema.String),
  recentCommits: Schema.Array(WorkSignalCommit),
  unpushedCommits: Schema.Array(WorkSignalCommit),
  uncommittedFiles: NonNegativeInt,
  worktrees: Schema.Array(WorkSignalWorktree),
  /** Every work item number named by the recent and unpushed commits. */
  adoRefs: Schema.Array(Schema.String),
});
export type WorkSignalsGit = typeof WorkSignalsGit.Type;

export class WorkSignalsError extends Schema.TaggedError<WorkSignalsError>()("WorkSignalsError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

/** A saved day of the daily-update skill's output, or the latest copy when absent. */
export const DailyUpdatesInput = Schema.Struct({
  date: Schema.optional(Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u))),
});
export type DailyUpdatesInput = typeof DailyUpdatesInput.Type;

/** What is missing before the daily-update skill's output can be read. */
export const DailyUpdatesSetup = Schema.Literals([
  "skill-missing",
  "config-missing",
  "no-directory",
]);
export type DailyUpdatesSetup = typeof DailyUpdatesSetup.Type;

/**
 * What the daily-update skill has saved, read from its configured output folder. `setup` says
 * what is missing when the skill or its config is not there; nothing else is read then.
 */
export const DailyUpdatesResult = Schema.Struct({
  setup: Schema.NullOr(DailyUpdatesSetup),
  /** Dated updates in the folder, newest first. */
  dates: Schema.Array(Schema.String),
  /** The asked-for day, or `latest`; null when it has not been saved. */
  selected: Schema.NullOr(
    Schema.Struct({
      date: Schema.String,
      markdown: Schema.String,
      /** The matching JSON record as saved; null when there is none. */
      json: Schema.NullOr(Schema.String),
    }),
  ),
});
export type DailyUpdatesResult = typeof DailyUpdatesResult.Type;
