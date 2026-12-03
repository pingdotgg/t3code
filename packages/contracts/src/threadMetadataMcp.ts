import * as Schema from "effect/Schema";

import {
  CommandId,
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { THREAD_BRIEF_STATUS_MAX_CHARS, THREAD_BRIEF_TEXT_MAX_CHARS } from "./threadBrief.ts";
import { ThreadLinkedPullRequest } from "./threadPullRequest.ts";
import { ThreadTitleRegeneration } from "./threadTitle.ts";

export function hasOnlyPairedSurrogates(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const nextCodeUnit = value.charCodeAt(index + 1);
      if (index + 1 >= value.length || nextCodeUnit < 0xdc00 || nextCodeUnit > 0xdfff) {
        return false;
      }
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

const ThreadMetadataTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(512)).annotate({
  description: "New concise display title. Required only when action is rename.",
});

const ThreadMetadataClientRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(256))
  .check(
    Schema.makeFilter((value) =>
      hasOnlyPairedSurrogates(value)
        ? true
        : "clientRequestId must contain valid paired Unicode surrogates.",
    ),
  )
  .annotate({ description: "Stable idempotency key to reuse when retrying this mutation." });

/** Longer status text is accepted and cut to THREAD_BRIEF_STATUS_MAX_CHARS by the server. */
const THREAD_BRIEF_STATUS_INPUT_MAX_CHARS = THREAD_BRIEF_STATUS_MAX_CHARS * 4;

const ThreadMetadataBriefText = TrimmedNonEmptyString.check(
  Schema.isMaxLength(THREAD_BRIEF_TEXT_MAX_CHARS),
  Schema.makeFilter((value) => (/[\r\n\u2028\u2029]/u.test(value) ? "One line." : true)),
);

export const ThreadMetadataMcpAction = Schema.Literals(["rename", "regenerate_title", "brief"]);
export type ThreadMetadataMcpAction = typeof ThreadMetadataMcpAction.Type;

export const ThreadMetadataMcpUpdateInput = Schema.Struct({
  threadId: Schema.optional(ThreadId),
  action: ThreadMetadataMcpAction,
  title: Schema.optional(ThreadMetadataTitle),
  goal: Schema.optional(
    ThreadMetadataBriefText.annotate({
      description: "brief only: the outcome this thread works toward, one line.",
    }),
  ),
  next: Schema.optional(
    Schema.NullOr(ThreadMetadataBriefText).annotate({
      description: "brief only: the next step, or what it waits on, one line. null when done.",
    }),
  ),
  status: Schema.optional(
    Schema.NullOr(
      TrimmedNonEmptyString.check(Schema.isMaxLength(THREAD_BRIEF_STATUS_INPUT_MAX_CHARS)),
    ).annotate({
      description:
        "brief only: where we are, the end goal, the progress, and anything the user must do. Plain words, no jargon.",
    }),
  ),
  clientRequestId: Schema.optional(ThreadMetadataClientRequestId),
}).check(
  Schema.makeFilter((input) =>
    (input.action === "rename") === (input.title !== undefined)
      ? true
      : "rename requires title; other actions do not accept one.",
  ),
  Schema.makeFilter((input) =>
    (input.action === "brief") === (input.goal !== undefined) &&
    (input.action === "brief" || (input.next === undefined && input.status === undefined))
      ? true
      : "brief requires goal and takes next and status; other actions accept none.",
  ),
);
export type ThreadMetadataMcpUpdateInput = typeof ThreadMetadataMcpUpdateInput.Type;

export const ThreadMetadataMcpUpdateResult = Schema.Struct({
  threadId: ThreadId,
  action: ThreadMetadataMcpAction,
  commandId: CommandId,
  sequence: NonNegativeInt,
  title: Schema.String,
  titleRegeneration: Schema.NullOr(ThreadTitleRegeneration),
  linkedPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
  /** Absent from linked environments that predate briefs. */
  brief: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        goal: Schema.String,
        next: Schema.NullOr(Schema.String),
        status: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  updatedAt: IsoDateTime,
});
export type ThreadMetadataMcpUpdateResult = typeof ThreadMetadataMcpUpdateResult.Type;
