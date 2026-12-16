import * as Schema from "effect/Schema";
import { MessageId, TrimmedNonEmptyString } from "./baseSchemas.ts";

const Sentence = TrimmedNonEmptyString.check(Schema.isMaxLength(240));
export const ThreadPurposeSummary = Schema.Struct({
  text: Sentence,
  scope: Schema.Array(TrimmedNonEmptyString.check(Schema.isMaxLength(100))).check(
    Schema.isMaxLength(5),
  ),
});
const Focus = Schema.Struct({ text: Sentence, messageId: Schema.NullOr(MessageId) });

export const ThreadPurpose = Schema.Struct({
  summary: ThreadPurposeSummary,
  pinned: Schema.NullOr(ThreadPurposeSummary),
  focus: Focus,
  paused: Schema.NullOr(Focus),
});
export type ThreadPurpose = typeof ThreadPurpose.Type;

export const AgentPurposeUpdate = Schema.Struct({
  summary: ThreadPurposeSummary,
  focus: Sentence,
  previous: Schema.Literals(["keep", "pause", "clear"]).annotate({
    description:
      "keep preserves any paused work. pause saves the outgoing focus as unfinished. clear removes resumed or resolved work.",
  }),
});
export const ThreadPurposeUpdate = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("agent"),
    value: AgentPurposeUpdate,
    messageId: Schema.NullOr(MessageId),
  }),
  Schema.Struct({ type: Schema.Literal("pin"), value: Schema.NullOr(ThreadPurposeSummary) }),
]);
export type ThreadPurposeUpdate = typeof ThreadPurposeUpdate.Type;
