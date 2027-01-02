import { WS_METHODS } from "@t3tools/contracts/rpc";
import { answer } from "@t3tools/client-runtime/testkit/Wire";

import type { ServerContext } from "./Context.ts";
import type { FakeThreads } from "./Threads.ts";

/**
 * Secrets the server keeps out of chat: keys pasted into a draft, stored as owner-only files, and
 * answers to an agent's secret requests, which settle the request in its thread's timeline.
 */
export const install = (ctx: ServerContext, threads: FakeThreads) => {
  let storedCount = 0;
  const stored = answer(ctx.host, WS_METHODS.secretsStorePasted, () => {
    storedCount += 1;
    return { file: `/state/secrets/files/${storedCount.toString(16).padStart(32, "0")}` };
  });
  const answered = answer(ctx.host, WS_METHODS.secretsAnswerRequest, (input) => {
    const secretStatus = input.answer.type === "decline" ? "declined" : "saved";
    const item = threads
      .projection(input.threadId)
      ?.turnItems.find((candidate) => candidate.id === input.turnItemId);
    if (item?.type !== "secret_request") {
      ctx.miss(`an answer to unknown secret request ${input.turnItemId}`);
      return;
    }
    // The server settles the request's card in the timeline.
    threads.emit(input.threadId, [
      {
        type: "turn-item.updated",
        threadId: input.threadId,
        ...(item.runId === null ? {} : { runId: item.runId }),
        occurredAt: item.updatedAt,
        payload: { ...item, secretStatus },
      },
    ]);
  });
  return { stored, answered };
};

export type FakeSecrets = ReturnType<typeof install>;
