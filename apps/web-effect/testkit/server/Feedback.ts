import { WS_METHODS } from "@t3tools/contracts/rpc";
import { answer } from "@t3tools/client-runtime/testkit/Wire";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ServerContext } from "./Context.ts";
import type { FakeThreads } from "./Threads.ts";

/** An agent's request to send the T3 team a report, which the user's answer settles. */
export const install = (ctx: ServerContext, threads: FakeThreads) => {
  const answered = answer(ctx.host, WS_METHODS.agentFeedbackAnswerRequest, (input) =>
    Effect.gen(function* () {
      const item = threads
        .projection(input.threadId)
        ?.turnItems.find((candidate) => candidate.id === input.turnItemId);
      if (item?.type !== "feedback_request") {
        ctx.miss(`an answer to unknown feedback request ${input.turnItemId}`);
        return;
      }
      const now = yield* DateTime.now;
      // The server settles the report's card in the timeline.
      threads.emit(input.threadId, [
        {
          type: "turn-item.updated",
          threadId: input.threadId,
          ...(item.runId === null ? {} : { runId: item.runId }),
          occurredAt: now,
          payload: {
            ...item,
            status: "completed",
            feedbackStatus: input.answer === "send" ? "sent" : "declined",
            updatedAt: now,
          },
        },
      ]);
    }),
  );
  // A link request's answer: the server links (or declines) and settles the card.
  const linkAnswers = answer(ctx.host, WS_METHODS.peerLinksAnswerRequest, (input) =>
    Effect.gen(function* () {
      const item = threads
        .projection(input.threadId)
        ?.turnItems.find((candidate) => candidate.id === input.turnItemId);
      if (item?.type !== "link_request") {
        ctx.miss(`an answer to unknown link request ${input.turnItemId}`);
        return;
      }
      const now = yield* DateTime.now;
      const { answer: reply } = input;
      threads.emit(input.threadId, [
        {
          type: "turn-item.updated",
          threadId: input.threadId,
          ...(item.runId === null ? {} : { runId: item.runId }),
          occurredAt: now,
          payload: {
            ...item,
            status: "completed",
            ...(reply.type === "link"
              ? {
                  linkStatus: "linked",
                  linkedLabel: reply.label ?? new URL(reply.urls[0]).host,
                  linkedAccess: reply.access,
                }
              : reply.type === "use-existing"
                ? { linkStatus: "linked" }
                : { linkStatus: "declined" }),
            updatedAt: now,
          },
        },
      ]);
    }),
  );
  return { answered, linkAnswers };
};

export type FakeFeedback = ReturnType<typeof install>;
