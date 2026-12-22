import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
  TurnItemId,
} from "./baseSchemas.ts";

/** `command`: one an agent ran. Sent only to a search with `includeCommands`. */
export const OrchestrationThreadSearchSource = Schema.Literals(["user", "assistant", "command"]);
export type OrchestrationThreadSearchSource = typeof OrchestrationThreadSearchSource.Type;

/** Longer queries are cut to this before they are sent. */
export const THREAD_SEARCH_QUERY_MAX_LENGTH = 200;

/** The most threads an expanded search returns from each of the active and archived lists. */
export const THREAD_SEARCH_EXPANDED_LIMIT = 200;

// The server's SQLite client is synchronous and single-connection. Bound both
// scan input and response size so a search cannot monopolize that connection.
export const OrchestrationSearchThreadsInput = Schema.Struct({
  query: TrimmedString.check(
    Schema.isMinLength(2),
    Schema.isMaxLength(THREAD_SEARCH_QUERY_MAX_LENGTH),
  ),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
});
export type OrchestrationSearchThreadsInput = typeof OrchestrationSearchThreadsInput.Type;

export const OrchestrationThreadSearchMatch = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  source: OrchestrationThreadSearchSource,
  snippet: Schema.String.check(Schema.isMaxLength(240)),
  messageCreatedAt: Schema.NullOr(IsoDateTime),
  /**
   * 1 for whole words, 0.8 when a word only starts one, 0.3 when one is only inside words;
   * +0.25 for words together as typed, else +0.1 when near. 0.2 for words in different
   * messages, 0.1 for a command. Older servers omit it.
   */
  quality: Schema.optionalKey(Schema.Finite),
  /** How many of the thread's newest messages match; 1 for a command. Older servers omit it. */
  hits: Schema.optionalKey(Schema.Int),
  /** The message the snippet is from, or the last one before a command. Older servers omit it. */
  messageId: Schema.optionalKey(MessageId),
  /** The matching command's own item. */
  turnItemId: Schema.optionalKey(TurnItemId),
  /** The turn that ran the command, whose commands a client may still have to load. */
  runId: Schema.optionalKey(RunId),
  /**
   * The subagent under `threadId` that holds the message or command, when none of the thread's own
   * match. Sent only to a search with `includeSubagents` or `includeCommands`.
   */
  subagentThreadId: Schema.optionalKey(ThreadId),
  /**
   * Visible text to highlight inside `messageId` when the match came from a Markdown link
   * destination rather than the rendered text (e.g. the link label). Omitted for normal hits.
   */
  findQuery: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(240))),
});
export type OrchestrationThreadSearchMatch = typeof OrchestrationThreadSearchMatch.Type;

export const OrchestrationSearchThreadsResult = Schema.Struct({
  matches: Schema.Array(OrchestrationThreadSearchMatch),
  /** Threads past these also match, or may: the search stopped before reading every message. */
  hasMore: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationSearchThreadsResult = typeof OrchestrationSearchThreadsResult.Type;

export class OrchestrationSearchThreadsError extends Schema.TaggedError<OrchestrationSearchThreadsError>()(
  "OrchestrationSearchThreadsError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
