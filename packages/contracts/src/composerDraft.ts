import * as Schema from "effect/Schema";

import { ThreadId } from "./baseSchemas.ts";

/** Longer drafts stay on the device they were typed on. */
export const COMPOSER_DRAFT_MAX_LENGTH = 32_768;

const ComposerDraftText = Schema.String.check(Schema.isMaxLength(COMPOSER_DRAFT_MAX_LENGTH));

/** A thread's unsent plain text. Empty text means the draft was sent or cleared. */
export const ComposerDraft = Schema.Struct({
  threadId: ThreadId,
  text: ComposerDraftText,
  /** Unique across the server's drafts and never reused; 0 for a thread that never had one. */
  revision: Schema.Int,
});
export type ComposerDraft = typeof ComposerDraft.Type;

export const ComposerDraftsEvent = Schema.Struct({
  /** Lists every unsent draft, so a thread it leaves out has none. */
  snapshot: Schema.Boolean,
  drafts: Schema.Array(ComposerDraft),
});
export type ComposerDraftsEvent = typeof ComposerDraftsEvent.Type;

export const ComposerDraftWriteInput = Schema.Struct({
  threadId: ThreadId,
  text: ComposerDraftText,
  /** The write applies only while this is still the draft's revision. */
  baseRevision: Schema.Int,
});
export type ComposerDraftWriteInput = typeof ComposerDraftWriteInput.Type;

export const ComposerDraftWriteResult = Schema.Struct({
  applied: Schema.Boolean,
  /** The draft after the write, or the one that blocked it. */
  draft: ComposerDraft,
});
export type ComposerDraftWriteResult = typeof ComposerDraftWriteResult.Type;

export class ComposerDraftError extends Schema.TaggedError<ComposerDraftError>()(
  "ComposerDraftError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}
