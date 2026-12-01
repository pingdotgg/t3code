import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** A bot file's stem. A plain file name, so `<botsDirectory>/<id>.md` never leaves the directory. */
export const ForkBotId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
);
export type ForkBotId = typeof ForkBotId.Type;

/** One bot file, as the sidebar and breadcrumb show it. The brief body stays on the server. */
export const ForkBot = Schema.Struct({
  id: ForkBotId,
  name: Schema.String,
  /** A lucide icon name from frontmatter. */
  icon: Schema.optional(Schema.String),
  color: Schema.optional(Schema.String),
  /** Bots that share a group render together under one sidebar row. */
  group: Schema.optional(Schema.String),
  /** This bot's thread is its group's row. */
  lead: Schema.optional(Schema.Boolean),
  /** Bots this brief links to by file path, the map's edges. */
  links: Schema.optional(Schema.Array(ForkBotId)),
  /** Absolute path, for the file viewer. */
  path: Schema.String,
});
export type ForkBot = typeof ForkBot.Type;

export const ForkBotsListResult = Schema.Struct({
  /** Null while the bots directory setting is empty. */
  directory: Schema.NullOr(Schema.String),
  bots: Schema.Array(ForkBot),
});
export type ForkBotsListResult = typeof ForkBotsListResult.Type;

/** The longest status line a bot keeps; the server cuts a longer one. */
const FORK_BOT_STATUS_MAX_LENGTH = 80;

/** What a bot said at the end of its last run: a note on its door, not the record. */
export const ForkBotReport = Schema.Struct({
  /** Open questions or decisions waiting on the user. */
  asks: NonNegativeInt,
  /** Messages and acts only the user can do, such as replies and important letters; not asks. */
  owed: Schema.optional(NonNegativeInt),
  /** One line, at most `FORK_BOT_STATUS_MAX_LENGTH` characters. */
  status: Schema.String,
  /** An ask or owed item is due within 48 hours. */
  due: Schema.Boolean,
  reportedAt: IsoDateTime,
});
export type ForkBotReport = typeof ForkBotReport.Type;

/** A bot's report as stored: the status flattened to one line and cut to fit. */
export function forkBotReport(
  input: Pick<ForkBotReport, "asks" | "owed" | "status" | "due">,
  now: DateTime.Utc,
): ForkBotReport {
  const line = Array.from(input.status.replace(/\s+/g, " ").trim());
  return {
    asks: input.asks,
    ...(input.owed ? { owed: input.owed } : {}),
    status:
      line.length > FORK_BOT_STATUS_MAX_LENGTH
        ? `${line
            .slice(0, FORK_BOT_STATUS_MAX_LENGTH - 1)
            .join("")
            .trimEnd()}…`
        : line.join(""),
    due: input.due,
    reportedAt: DateTime.formatIso(now),
  };
}
