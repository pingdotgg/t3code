import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

/**
 * What sent the prompt that started a run: a scheduled task, a person, or anything else T3 Code
 * or an agent sends on its own. `undefined` when the run or its prompt cannot be read, so each
 * caller decides which way that fails.
 */
export const runPromptOrigin = Effect.fn("runOrigin.runPromptOrigin")(
  function* (threadId: ThreadId, runId: RunId) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
    const run = runs.find((candidate) => candidate.id === runId);
    if (run === undefined) return undefined;
    const prompt = (yield* threads.getMessagesById(threadId, [run.userMessageId])).get(
      run.userMessageId,
    );
    if (prompt === undefined) return undefined;
    if (prompt.scheduledTaskId !== undefined) return "scheduled" as const;
    return prompt.createdBy === "user" &&
      prompt.notification === undefined &&
      prompt.delegatedCompletion === undefined
      ? ("person" as const)
      : ("automatic" as const);
  },
  Effect.orElseSucceed(() => undefined),
);
