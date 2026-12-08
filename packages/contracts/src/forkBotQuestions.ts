import * as Schema from "effect/Schema";

import { IsoDateTime, RuntimeRequestId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { OrchestrationV2UserInputQuestion } from "./orchestrationV2.ts";

/** One open picker on a bot thread, with what the bot last said before asking it. */
export const ForkBotQuestion = Schema.Struct({
  threadId: ThreadId,
  botId: TrimmedNonEmptyString,
  requestId: RuntimeRequestId,
  createdAt: IsoDateTime,
  questions: Schema.Array(OrchestrationV2UserInputQuestion),
  responseCapability: Schema.Literals(["live", "message", "not_resumable"]),
  /** Every assistant message and `send_to_user` text since the user's last turn or answer, oldest first. */
  context: Schema.Array(Schema.String),
});
export type ForkBotQuestion = typeof ForkBotQuestion.Type;

export const ForkBotQuestionsResult = Schema.Struct({ questions: Schema.Array(ForkBotQuestion) });
export type ForkBotQuestionsResult = typeof ForkBotQuestionsResult.Type;
