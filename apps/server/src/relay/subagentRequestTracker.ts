import type { RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { type SubagentRequestAwareness, subagentAwaitsUser } from "@t3tools/shared/agentAwareness";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";

interface SubagentRequest {
  readonly topLevelThreadId: ThreadId;
  readonly requestId: RuntimeRequestId;
}

const waitingApprovalId = (thread: AgentAwarenessThread | null) =>
  thread !== null && thread.archivedAt === null && subagentAwaitsUser(thread)
    ? thread.pendingRuntimeRequest?.id
    : undefined;

/**
 * Subagents that wait on the user, by the top-level thread that announces the wait. Every
 * listener that alerts on a thread's awareness (the relay, Web Push) keeps one of these.
 * Its helpers are untraced: they run per event inside the caller's own span.
 */
export function makeSubagentRequestTracker<E>(input: {
  readonly readAwarenessThread: (
    threadId: ThreadId,
  ) => Effect.Effect<AgentAwarenessThread | null, E>;
  /** Re-evaluates a top-level thread whose child started or stopped waiting. */
  readonly enqueueTopLevel: (threadId: ThreadId) => Effect.Effect<void>;
}) {
  const subagentRequests = new Map<ThreadId, SubagentRequest>();

  const findTopLevelThreadId = Effect.fnUntraced(function* (child: AgentAwarenessThread) {
    const seen = new Set<ThreadId>([child.id]);
    let current: AgentAwarenessThread | null = child;
    while (
      current?.lineage.relationshipToParent === "subagent" ||
      current?.lineage.sideChat === true
    ) {
      const parentId: ThreadId | null = current.lineage.parentThreadId;
      if (parentId === null || seen.has(parentId)) return null;
      seen.add(parentId);
      current = yield* input.readAwarenessThread(parentId);
    }
    return current?.id ?? null;
  });

  const track = Effect.fnUntraced(function* (
    threadId: ThreadId,
    threadShell: AgentAwarenessThread | null,
  ) {
    const requestId = waitingApprovalId(threadShell);
    const previous = subagentRequests.get(threadId);
    // An unchanged wait still republishes its parent: a relink catch-up reaches it only here.
    if (threadShell === null || requestId === undefined) {
      if (previous === undefined) return;
      subagentRequests.delete(threadId);
      yield* input.enqueueTopLevel(previous.topLevelThreadId);
      return;
    }
    const topLevelThreadId =
      previous?.topLevelThreadId ?? (yield* findTopLevelThreadId(threadShell));
    if (topLevelThreadId === null) return;
    subagentRequests.set(threadId, { topLevelThreadId, requestId });
    yield* input.enqueueTopLevel(topLevelThreadId);
  });

  // The map can miss a child's update while publishing is off or the relay is
  // unlinked, so each waiting child is re-read before its parent is published.
  const currentFor = Effect.fnUntraced(function* (topLevelThreadId: ThreadId) {
    let pending: SubagentRequestAwareness | null = null;
    for (const [childId, entry] of subagentRequests) {
      if (entry.topLevelThreadId !== topLevelThreadId) continue;
      const child = yield* input.readAwarenessThread(childId);
      const requestId = waitingApprovalId(child);
      if (child === null || requestId === undefined) {
        subagentRequests.delete(childId);
        continue;
      }
      if (requestId !== entry.requestId) subagentRequests.set(childId, { ...entry, requestId });
      // The newest wait is the one to announce.
      if (pending === null || DateTime.isGreaterThan(child.updatedAt, pending.updatedAt)) {
        pending = {
          requestId,
          updatedAt: child.updatedAt,
          waitsForInput: child.pendingRuntimeRequest?.kind === "user_input",
        };
      }
    }
    return pending;
  });

  return { track, currentFor };
}
