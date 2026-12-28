import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";

// Feed each consumer's events in commit order. A tool finishing while its run is still
// running cannot end background work. The run transition itself triggers a fresh read.
// Unknown runs (including a subscription starting mid-run) keep the normal checks.
export function makeForegroundWorkTracker() {
  const running = new Map<ThreadId, RunId>();
  return (event: OrchestrationV2DomainEvent): boolean => {
    const { threadId } = event;
    switch (event.type) {
      case "run.created":
      case "run.updated":
        if (event.payload.status === "running") running.set(threadId, event.payload.id);
        else if (running.get(threadId) === event.payload.id) running.delete(threadId);
        return false;
      case "thread.deleted":
      case "thread.archived":
        running.delete(threadId);
        return false;
      case "turn-item.updated":
        return event.payload.runId !== null && running.get(threadId) === event.payload.runId;
      default:
        return false;
    }
  };
}
