import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "../auth.ts";
import { MessageId, ThreadId } from "../baseSchemas.ts";

export const MESSAGE_READ_CHECK_WS_METHODS = {
  check: "fork.messageReadCheck.check",
} as const;

const MESSAGE_READ_CHECK_MAX_IDS = 64;

export const MessageReadStatus = Schema.Literals(["read", "unread", "unknown"]);
export type MessageReadStatus = typeof MessageReadStatus.Type;

export const MessageReadCheckInput = Schema.Struct({
  threadId: ThreadId,
  messageIds: Schema.NonEmptyArray(MessageId).check(Schema.isMaxLength(MESSAGE_READ_CHECK_MAX_IDS)),
});
export type MessageReadCheckInput = typeof MessageReadCheckInput.Type;

export const MessageReadCheckResult = Schema.Struct({
  statuses: Schema.Record(MessageId, MessageReadStatus),
});
export type MessageReadCheckResult = typeof MessageReadCheckResult.Type;

export const WsMessageReadCheckRpc = Rpc.make(MESSAGE_READ_CHECK_WS_METHODS.check, {
  payload: MessageReadCheckInput,
  success: MessageReadCheckResult,
  error: EnvironmentAuthorizationError,
});
