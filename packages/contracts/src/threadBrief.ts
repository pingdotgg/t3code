import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const THREAD_BRIEF_TEXT_MAX_CHARS = 280;

const ThreadBriefText = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_BRIEF_TEXT_MAX_CHARS),
  Schema.makeFilter((value) =>
    /[\r\n\u2028\u2029]/u.test(value) ? "A brief line must be a single line of text." : true,
  ),
);

/** The goal and next step an agent keeps on its thread, so status reads need no model turn. */
export const ThreadBriefUpdate = Schema.Struct({
  goal: ThreadBriefText,
  next: Schema.NullOr(ThreadBriefText),
});
export type ThreadBriefUpdate = typeof ThreadBriefUpdate.Type;

/** Read back from storage or a peer: plain strings, so a later text rule never fails a whole thread. */
export const ThreadBrief = Schema.Struct({
  goal: Schema.String,
  next: Schema.NullOr(Schema.String),
  updatedAt: IsoDateTime,
});
export type ThreadBrief = typeof ThreadBrief.Type;
