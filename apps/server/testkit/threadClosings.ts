import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import type * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";

/** Each time the thread was archived or settled so far, and whether one of its turns still ran. */
export const threadClosings = Effect.fn("threadClosings")(function* (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
) {
  const events = yield* orchestrator
    .streamStoredEventsFrom({
      threadId,
      afterSequence: 0,
      throughSequence: yield* orchestrator.getThreadEventSequence(threadId),
    })
    .pipe(Stream.runCollect);
  const running = new Set<RunId>();
  const closings: Array<string> = [];
  for (const { event } of events) {
    if (event.type === "run.created" || event.type === "run.updated") {
      if (event.payload.completedAt === null) running.add(event.payload.id);
      else running.delete(event.payload.id);
    }
    if (event.type === "thread.archived" || event.type === "thread.settled") {
      closings.push(running.size === 0 ? event.type : `${event.type} mid-turn`);
    }
  }
  return closings;
});

/** The thread's closings once it was closed. */
export const awaitThreadClosings = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId,
  eventType: "thread.archived" | "thread.settled",
) =>
  orchestrator
    .streamStoredEventsFrom({ threadId, afterSequence: 0, eventType })
    .pipe(Stream.runHead, Effect.andThen(threadClosings(orchestrator, threadId)));
