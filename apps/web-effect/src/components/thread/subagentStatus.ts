import type { OrchestrationV2TurnItemStatus } from "@t3tools/contracts/orchestrationV2";
import { msg, type M } from "gt-i18n";

// apps/web V2LifecycleRow STATUS_VISUALS.

export function subagentStatusLabel(m: M, status: OrchestrationV2TurnItemStatus) {
  switch (status) {
    case "pending":
      return m(msg({ context: "subagent status" })`Queued`);
    case "running":
      return m(msg({ context: "subagent status" })`Running`);
    case "waiting":
      return m(msg({ context: "subagent status" })`Waiting`);
    case "idle":
      return m(msg({ context: "subagent status" })`Idle · resumable`);
    case "completed":
      return m(msg({ context: "subagent status" })`Completed`);
    case "failed":
      return m(msg({ context: "subagent status" })`Failed`);
    default:
      return m(msg({ context: "subagent status" })`Stopped`);
  }
}
