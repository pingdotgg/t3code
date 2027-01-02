import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { dispatchFailure, newCommandId } from "../../threadAccess.ts";
import { MessageToolkit } from "./tools.ts";

const UNREAD_TEXT_LIMIT = 4_000;

/** What the user wrote that no turn has read yet: a steer in flight or a queued message. */
const unreadFromUser = Effect.fn("MessageToolkit.unreadFromUser")(function* (threadId: ThreadId) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
    turnItemTypes: ["user_message"],
    turnItemStatuses: ["pending"],
  });
  return turnItems.flatMap((item) =>
    item.type === "user_message" && item.createdBy === "user" ? [item] : [],
  );
});

/** Untraced: a check at the start of each tool call, which has the span. */
const requireCaptain = Effect.fnUntraced(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "This tool");
  if (scope.capabilities.has("captain")) return thread;
  return yield* new OrchestratorMcpFailure({
    code: "capability_denied",
    message: "This thread is not a captain. Reply normally; the user sees your regular messages.",
  });
});

const makeHandlers = Effect.sync(() => {
  // Handed to the agent once: the message itself also reaches it, and a second refusal would loop.
  const returned = new Map<ThreadId, ReadonlySet<MessageId>>();
  return {
    send_to_user: McpToolAccess.actsAsCaller((input) =>
      Effect.succeed({
        sentMessage: input.message,
        message: "Shown to the user. Don't repeat it.",
      }),
    ),
    message_user: McpToolAccess.actsAsCaller((input) =>
      Effect.gen(function* () {
        const thread = yield* requireCaptain();
        // A failed read must not keep the captain from speaking.
        const unread = yield* unreadFromUser(thread.threadId).pipe(Effect.orElseSucceed(() => []));
        const seen = returned.get(thread.threadId);
        const fresh = unread.filter((item) => !seen?.has(item.messageId));
        if (unread.length === 0) returned.delete(thread.threadId);
        else returned.set(thread.threadId, new Set(unread.map((item) => item.messageId)));
        if (fresh.length > 0) {
          const said = fresh.map((item) => item.text).join("\n\n");
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Not sent. The user wrote while you were working:\n\n${said.slice(0, UNREAD_TEXT_LIMIT)}\n\nAccount for this message, then call \`message_user\` again.`,
          });
        }
        const threads = yield* ThreadManagementService.ThreadManagementService;
        yield* threads
          .sendCaptainMessage({
            threadId: thread.threadId,
            commandId: yield* newCommandId(),
            message: input.message,
          })
          .pipe(Effect.mapError(dispatchFailure));
        if (input.question === undefined) {
          return {
            sentMessage: input.message,
            message:
              "Sent to the user. If work remains, continue it and message again only if you have something new to report; otherwise update your status if it is no longer true and end your turn without another message.",
          };
        }
        yield* threads
          .askCaptainUser({
            threadId: thread.threadId,
            commandId: yield* newCommandId(),
            question: input.question.text,
            choices: input.question.choices ?? [],
          })
          .pipe(Effect.mapError(dispatchFailure));
        return {
          sentMessage: input.message,
          message:
            "Sent to the user with your question. Continue any work that does not depend on the answer. If there is none, update your status if it is no longer true and end your turn without another message.",
        };
      }),
    ),
    user_status_update: McpToolAccess.actsAsCaller((input) =>
      Effect.gen(function* () {
        const thread = yield* requireCaptain();
        const threads = yield* ThreadManagementService.ThreadManagementService;
        yield* threads
          .setCaptainStatus({
            threadId: thread.threadId,
            commandId: yield* newCommandId(),
            status: input.status.replace(/\s+/g, " "),
          })
          .pipe(Effect.mapError(dispatchFailure));
        return { message: "Status updated on the sidebar card." };
      }),
    ),
  } satisfies McpToolAccess.Handlers<typeof MessageToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(MessageToolkit, makeHandlers);
