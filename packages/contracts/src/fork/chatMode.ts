import * as Schema from "effect/Schema";

import {
  CommandId,
  IsoDateTime,
  MessageId,
  NodeId,
  RunId,
  ThreadId,
  TurnItemId,
} from "../baseSchemas.ts";
import { ChatAttachment } from "../chatAttachment.ts";

/** Immutable tag stamped on native Chat threads at creation. */
export const CHAT_THREAD_TAG = "t3:chat" as const;

export const CHAT_REPLY_MESSAGE_ID_PREFIX = "chat-reply:" as const;
export const CHAT_REPLY_TURN_ITEM_ID_PREFIX = "turn-item:chat-reply:" as const;

export const CHAT_REPLY_TOOL_NAME = "chat_reply" as const;
export const CHAT_REPLY_EDIT_TOOL_NAME = "chat_reply_edit" as const;
export const CHAT_REPLY_MAX_TEXT_LENGTH = 120_000;
export const CHAT_REPLY_MAX_PATHS = 8;

export function isChatThread(
  thread: { readonly tags?: ReadonlyArray<string> | undefined } | null | undefined,
): boolean {
  return thread?.tags?.includes(CHAT_THREAD_TAG) === true;
}

export function withoutChatThreadTag(tags: ReadonlyArray<string> | undefined): {
  readonly tags?: ReadonlyArray<string>;
} {
  if (tags === undefined) return {};
  if (!tags.includes(CHAT_THREAD_TAG)) return { tags };
  const remaining = tags.filter((tag) => tag !== CHAT_THREAD_TAG);
  return remaining.length === 0 ? {} : { tags: remaining };
}

export function isChatReplyMessageId(messageId: string | null | undefined): boolean {
  return typeof messageId === "string" && messageId.startsWith(CHAT_REPLY_MESSAGE_ID_PREFIX);
}

export function isChatReplyTurnItemId(turnItemId: string | null | undefined): boolean {
  return typeof turnItemId === "string" && turnItemId.startsWith(CHAT_REPLY_TURN_ITEM_ID_PREFIX);
}

export function chatReplyTurnItemIdForMessageId(messageId: MessageId): TurnItemId {
  return TurnItemId.make(`turn-item:${messageId}`);
}

export const ChatThreadCreateFields = {
  chat: Schema.optional(Schema.Boolean),
} as const;

export const ChatReplyEditedAtFields = {
  editedAt: Schema.optional(IsoDateTime),
} as const;

export const ChatReplyPublishCommand = Schema.Struct({
  type: Schema.Literal("chat.reply.publish"),
  commandId: CommandId,
  threadId: ThreadId,
  runId: RunId,
  nodeId: NodeId,
  messageId: MessageId,
  turnItemId: TurnItemId,
  text: Schema.String,
  attachments: Schema.Array(ChatAttachment),
  expectedProviderSessionId: Schema.optional(Schema.String),
});

export const ChatReplyEditCommand = Schema.Struct({
  type: Schema.Literal("chat.reply.edit"),
  commandId: CommandId,
  threadId: ThreadId,
  runId: RunId,
  messageId: MessageId,
  text: Schema.String,
  expectedProviderSessionId: Schema.optional(Schema.String),
});
