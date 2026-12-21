import { WS_METHODS } from "@t3tools/contracts";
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
    threads.updateProjection(input.threadId, (projection) => ({
      ...projection,
      visibleTurnItems: projection.visibleTurnItems.map((row) =>
        row.item.id === input.turnItemId && row.item.type === "secret_request"
          ? { ...row, item: { ...row.item, secretStatus } }
          : row,
      ),
    }));
  });
  return { stored, answered };
};

export type FakeSecrets = ReturnType<typeof install>;
