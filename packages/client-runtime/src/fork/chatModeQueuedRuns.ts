import { isChatThread } from "@t3tools/contracts";

import type { ThreadStructure } from "../state/models.ts";

type Projection = ThreadStructure;
type Run = Projection["runs"][number];

export function filterChatModeQueuedRuns(
  projection: Pick<Projection, "messages"> & {
    readonly thread: Pick<Projection["thread"], "tags">;
  },
  queuedRuns: ReadonlyArray<Run>,
): ReadonlyArray<Run> {
  if (!isChatThread(projection.thread) || queuedRuns.length === 0) {
    return queuedRuns;
  }
  const visibleMessageIds = new Set(projection.messages.map((message) => message.id));
  return queuedRuns.filter((run) => visibleMessageIds.has(run.userMessageId));
}
