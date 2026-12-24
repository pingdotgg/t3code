import {
  OrchestrationV2AppThread,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";

const APP_THREAD_FIELDS = Object.keys(OrchestrationV2AppThread.fields);

/** A thread with nothing run yet, as a server projects it right after `thread` was created. */
export const threadProjection = (
  thread: OrchestrationV2ThreadShell,
): OrchestrationV2ThreadProjection => ({
  // Every field the thread record and the shell row share, as the server projects both.
  thread: {
    ...(Object.fromEntries(
      APP_THREAD_FIELDS.flatMap((key) =>
        key in thread ? [[key, thread[key as keyof typeof thread]]] : [],
      ),
    ) as OrchestrationV2ThreadProjection["thread"]),
    settledAt: thread.settledAt ?? null,
    lastVisitedAt: thread.lastVisitedAt ?? null,
  },
  runs: [],
  attempts: [],
  nodes: [],
  subagents: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: [],
  messages: [],
  plans: [],
  turnItems: [],
  checkpointScopes: [],
  checkpoints: [],
  contextHandoffs: [],
  contextTransfers: [],
  visibleTurnItems: [],
  updatedAt: thread.updatedAt,
});
