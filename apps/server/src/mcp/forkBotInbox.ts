import {
  type CommandId,
  FORK_BOT_INBOX_MAX_MESSAGES,
  FORK_BOT_INBOX_MESSAGE_MAX_LENGTH,
  type MessageId,
  type OrchestrationV2AppThread,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadSendResult,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";
import { dispatchFailure } from "./threadAccess.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** fork: bots. `t3_thread_send` with `mode: "inbox"`: leaves the message for the bot's next run. */
export const forkBotInboxSend = Effect.fn("OrchestratorMcpService.forkBotInboxSend")(function* (
  threads: Pick<ThreadManagementServiceShape, "dispatch">,
  input: {
    readonly target: OrchestrationV2AppThread;
    readonly senderThreadId: ThreadId | undefined;
    readonly commandId: CommandId;
    readonly messageId: MessageId;
    readonly text: string;
    readonly link: string | undefined;
  },
) {
  const { target } = input;
  if (!target.botId) {
    return yield* invalid(
      "Only a bot thread has an inbox. Send with `queue` or `auto` to reach this thread.",
    );
  }
  if (Array.from(input.text).length > FORK_BOT_INBOX_MESSAGE_MAX_LENGTH) {
    return yield* invalid(
      `An inbox message holds at most ${FORK_BOT_INBOX_MESSAGE_MAX_LENGTH} characters. Point to the source instead of pasting it.`,
    );
  }
  const waiting = target.botInbox ?? [];
  if (
    waiting.length >= FORK_BOT_INBOX_MAX_MESSAGES &&
    !waiting.some((message) => message.messageId === input.messageId)
  ) {
    return yield* invalid(
      `This bot's inbox already holds ${FORK_BOT_INBOX_MAX_MESSAGES} messages for its next run. Send with \`queue\` if it needs to act now.`,
    );
  }
  yield* threads
    .dispatch({
      type: "thread.bot.inbox",
      commandId: input.commandId,
      threadId: target.id,
      add: {
        messageId: input.messageId,
        text: input.text,
        ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
      },
    })
    .pipe(Effect.mapError(dispatchFailure));
  return {
    threadId: target.id,
    ...(input.link === undefined ? {} : { link: input.link }),
    messageId: input.messageId,
    delivery: "inbox",
  } satisfies OrchestratorMcpThreadSendResult;
});
