import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

const text = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const Index = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 999 }));
const Indices = Schema.Array(Index).check(Schema.isMaxLength(20));

/** The longest an excerpt from one message can be, as its owner cuts it. */
export const THREAD_GROUP_EXCERPT_LENGTH = 320;
/** The most threads one environment reads for one Organize run. */
export const THREAD_GROUP_EVIDENCE_THREADS = 200;
/** The largest encoded model input for one Organize run, in characters. */
export const THREAD_GROUP_INPUT_LIMIT = 64_000;

const Excerpt = text(THREAD_GROUP_EXCERPT_LENGTH);

/**
 * What a thread's owner read from its stored conversation for one Organize run. It is cut at the
 * source and never stored by the reader.
 */
export const ThreadGroupEvidence = Schema.Struct({
  threadId: ThreadId,
  /** The first request in the thread. */
  goal: Schema.optional(Excerpt),
  /** The newest request that says more than "continue". */
  request: Schema.optional(Excerpt),
  /** The newest finished assistant message. */
  outcome: Schema.optional(Excerpt),
  /** The threads whose agents sent a message here, newest first. */
  senders: Schema.Array(
    Schema.Struct({
      /** Absent: a thread in the owner's environment. */
      environmentId: Schema.optional(EnvironmentId),
      threadId: ThreadId,
      count: Schema.Int,
      text: Schema.optional(Excerpt),
    }),
  ),
});
export type ThreadGroupEvidence = typeof ThreadGroupEvidence.Type;

export const ThreadGroupEvidenceInput = Schema.Struct({
  threadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(THREAD_GROUP_EVIDENCE_THREADS)),
});
export type ThreadGroupEvidenceInput = typeof ThreadGroupEvidenceInput.Type;

export const ThreadGroupEvidenceResult = Schema.Struct({
  threads: Schema.Array(ThreadGroupEvidence),
});
export type ThreadGroupEvidenceResult = typeof ThreadGroupEvidenceResult.Type;

/** One end of a link: a movable thread, or an existing group through one of its members. */
const ThreadGroupRef = Schema.Union([
  Schema.Struct({ thread: Index }),
  Schema.Struct({ group: Index }),
]);
export type ThreadGroupRef = typeof ThreadGroupRef.Type;

/**
 * What the threads hold, joined by the client across environments. Every reference is a position
 * in this request: `threads` and `groups` align with the candidate `titles` and `groups`.
 */
export const ThreadGroupContext = Schema.Struct({
  threads: Schema.Array(
    Schema.Struct({
      machine: Index,
      project: Index,
      goal: Schema.optional(Excerpt),
      request: Schema.optional(Excerpt),
      outcome: Schema.optional(Excerpt),
      /** Positions in `pullRequests` of the thread's own pull requests. */
      pullRequests: Schema.optional(Indices),
      /** Positions of other pull requests in the same stack. */
      stack: Schema.optional(Indices),
    }),
  ).check(Schema.isMaxLength(100)),
  groups: Schema.Array(
    Schema.Struct({
      titles: Schema.Array(text(80)).check(Schema.isMaxLength(3)),
      goal: Schema.optional(Excerpt),
      pullRequests: Schema.optional(Indices),
    }),
  ).check(Schema.isMaxLength(100)),
  pullRequests: Schema.Array(
    Schema.Struct({
      /** The forge host and repository path, so equal numbers in two repositories differ. */
      repository: text(200),
      number: Schema.Int,
      title: Schema.optional(text(120)),
      state: Schema.optional(text(16)),
    }),
  ).check(Schema.isMaxLength(300)),
  /** Messages one thread's agent sent to another, from sender to receiver. */
  exchanges: Schema.Array(
    Schema.Struct({
      from: ThreadGroupRef,
      to: ThreadGroupRef,
      count: Schema.Int,
      text: Schema.optional(Excerpt),
    }),
  ).check(Schema.isMaxLength(200)),
  /** Threads made from another thread, from source to result. */
  relations: Schema.Array(
    Schema.Struct({
      kind: Schema.Literals(["fork", "delegation", "handoff"]),
      from: ThreadGroupRef,
      to: ThreadGroupRef,
    }),
  ).check(Schema.isMaxLength(200)),
});
export type ThreadGroupContext = typeof ThreadGroupContext.Type;

// The model refers to positions in this snapshot, never a thread id or a machine it could
// address directly.
export const ThreadGroupCandidates = Schema.Struct({
  titles: Schema.Array(Schema.String.check(Schema.isMaxLength(256))).check(Schema.isMaxLength(100)),
  groups: Schema.Array(Schema.String.check(Schema.isMaxLength(80))).check(Schema.isMaxLength(100)),
  /** Absent from older clients, which organize by title alone. */
  context: Schema.optional(ThreadGroupContext),
  /** The model for this run. Absent: the environment's text generation model. */
  modelSelection: Schema.optional(ModelSelection),
});
export type ThreadGroupCandidates = typeof ThreadGroupCandidates.Type;

export const ThreadGroupSuggestions = Schema.Struct({
  suggestions: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      existingGroup: Schema.NullOr(Schema.Int),
      threads: Schema.Array(Schema.Int),
      /** One short sentence on what the threads share. Title-only runs give none. */
      reason: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
    }),
  ),
});
export type ThreadGroupSuggestions = typeof ThreadGroupSuggestions.Type;

export const ThreadGroupSuggestionsResult = Schema.Struct({
  ...ThreadGroupSuggestions.fields,
  /**
   * The server read `context` for this run. An older server ignores `context` and leaves this
   * out, so a client never shows a title-only run as one that read the threads.
   */
  usedContext: Schema.optional(Schema.Boolean),
});
export type ThreadGroupSuggestionsResult = typeof ThreadGroupSuggestionsResult.Type;
