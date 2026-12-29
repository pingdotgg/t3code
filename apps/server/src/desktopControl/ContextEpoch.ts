import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

/**
 * Changes when the thread's agent may have lost what a tool result told it: a new provider session,
 * or a finished compaction. What Tandem sends once per context is sent again then.
 */
export const contextEpoch = Effect.fn("desktopControl.contextEpoch")(function* (
  threads: ThreadManagementService.ThreadManagementService["Service"],
  threadId: ThreadId,
) {
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  const records = yield* threads
    .getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["compaction"],
      turnItemStatuses: ["completed"],
    })
    .pipe(Effect.orElseSucceed(() => null));
  return `${shell?.activeProviderThreadId ?? ""}:${records?.turnItems.length ?? 0}`;
});
