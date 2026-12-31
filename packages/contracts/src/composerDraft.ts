import * as Schema from "effect/Schema";

import { ProjectId, ThreadId } from "./baseSchemas.ts";
import { ThreadEnvMode } from "./environment.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ThreadGroup } from "./orchestrationV2.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

/** Longer drafts stay on the device they were typed on. */
export const COMPOSER_DRAFT_MAX_LENGTH = 32_768;

const ComposerDraftText = Schema.String.check(Schema.isMaxLength(COMPOSER_DRAFT_MAX_LENGTH));

/**
 * What an unsent new chat starts with. A field left out follows the project's default, as it does
 * in the client that wrote the draft.
 */
export const ComposerNewChat = Schema.Struct({
  projectId: ProjectId,
  modelSelection: Schema.optionalKey(ModelSelection),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  interactionMode: Schema.optionalKey(ProviderInteractionMode),
  workspace: Schema.optionalKey(
    Schema.Struct({
      mode: ThreadEnvMode,
      /** The new worktree's base; null takes the checkout's current branch. */
      baseBranch: Schema.NullOr(Schema.String),
      startFromOrigin: Schema.optionalKey(Schema.Boolean),
      /** Tracked repositories the new worktree takes, by path. */
      repositories: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
  group: Schema.optionalKey(ThreadGroup),
});
export type ComposerNewChat = typeof ComposerNewChat.Type;

/** A thread's unsent plain text. Empty text means the draft was sent or cleared. */
export const ComposerDraft = Schema.Struct({
  threadId: ThreadId,
  text: ComposerDraftText,
  /** Unique across the server's drafts and never reused; 0 for a thread that never had one. */
  revision: Schema.Int,
  /** Set while `threadId` is only reserved: sending the draft creates the thread. */
  newChat: Schema.optionalKey(ComposerNewChat),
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
  /** Required to save the first text of a thread that does not exist yet. */
  newChat: Schema.optionalKey(ComposerNewChat),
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
