import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { ForkCommaDraftFields } from "./forkCommaDrafts.ts";
import { OrchestrationV2UserInputQuestion } from "./orchestrationV2.ts";

/** Every assistant message and `send_to_user` text since the user's last turn or answer, oldest first. */
const BotContext = Schema.Array(Schema.String);

/** One open picker on a bot thread, with what the bot last said before asking it. */
export const ForkBotQuestion = Schema.Struct({
  threadId: ThreadId,
  botId: TrimmedNonEmptyString,
  requestId: RuntimeRequestId,
  createdAt: IsoDateTime,
  questions: Schema.Array(OrchestrationV2UserInputQuestion),
  responseCapability: Schema.Literals(["live", "message", "not_resumable"]),
  context: BotContext,
});
export type ForkBotQuestion = typeof ForkBotQuestion.Type;

/** fork: comma-drafts. One open Comma draft a bot wrote, with what the bot said before it. */
export const ForkBotDraft = Schema.Struct({
  threadId: ThreadId,
  botId: TrimmedNonEmptyString,
  turnItemId: TurnItemId,
  createdAt: IsoDateTime,
  context: BotContext,
  conversationId: ForkCommaDraftFields.conversationId,
  platform: ForkCommaDraftFields.platform,
  recipientName: ForkCommaDraftFields.recipientName,
  recipientAddress: ForkCommaDraftFields.recipientAddress,
  subject: ForkCommaDraftFields.subject,
  text: ForkCommaDraftFields.text,
  attachments: ForkCommaDraftFields.attachments,
  url: ForkCommaDraftFields.url,
});
export type ForkBotDraft = typeof ForkBotDraft.Type;

export const ForkBotQuestionsResult = Schema.Struct({
  questions: Schema.Array(ForkBotQuestion),
  // Only the destination travels through the index. Credentials stay on the live call.
  secretThreads: Schema.optional(Schema.Array(ThreadId)),
  // A server from before drafts sends none.
  drafts: Schema.Array(ForkBotDraft).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});
export type ForkBotQuestionsResult = typeof ForkBotQuestionsResult.Type;
