import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const THREAD_BRIEF_TEXT_MAX_CHARS = 280;
/** The plain-language status prose: a few short lines. The server cuts longer text to this. */
export const THREAD_BRIEF_STATUS_MAX_CHARS = 1200;

const ThreadBriefText = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_BRIEF_TEXT_MAX_CHARS),
  Schema.makeFilter((value) =>
    /[\r\n\u2028\u2029]/u.test(value) ? "A brief line must be a single line of text." : true,
  ),
);

const ThreadBriefStatusText = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_BRIEF_STATUS_MAX_CHARS),
);

/**
 * The goal and next step an agent keeps on its thread, so status reads need no model turn.
 * `status` is the agent's own plain answer to "where are we"; leaving it out clears it, since
 * an update that moved the goal or next step may have made the old prose wrong.
 */
export const ThreadBriefUpdate = Schema.Struct({
  goal: ThreadBriefText,
  next: Schema.NullOr(ThreadBriefText),
  status: Schema.optional(Schema.NullOr(ThreadBriefStatusText)),
});
export type ThreadBriefUpdate = typeof ThreadBriefUpdate.Type;

/** Read back from storage or a peer: plain strings, so a later text rule never fails a whole thread. */
export const ThreadBrief = Schema.Struct({
  goal: Schema.String,
  next: Schema.NullOr(Schema.String),
  /** Absent from briefs set before the status existed, and from older peers. */
  status: Schema.optional(Schema.NullOr(Schema.String)),
  updatedAt: IsoDateTime,
});
export type ThreadBrief = typeof ThreadBrief.Type;
