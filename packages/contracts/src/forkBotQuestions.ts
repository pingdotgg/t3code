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
  /** The bot's last assistant message or `send_to_user` text before the picker. */
  context: Schema.NullOr(Schema.String),
});
export type ForkBotQuestion = typeof ForkBotQuestion.Type;

export const ForkBotQuestionsResult = Schema.Struct({ questions: Schema.Array(ForkBotQuestion) });
export type ForkBotQuestionsResult = typeof ForkBotQuestionsResult.Type;
