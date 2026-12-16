import { msg, type Msg } from "gt-react";
import type { OrchestrationV2TurnItem, OrchestrationV2Subagent } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const ACTIVE_SUBAGENT_STATUSES = new Set<OrchestrationV2Subagent["status"]>([
  "pending",
  "running",
  "waiting",
]);

/** Claude can reuse resumed agent ids. Active agents supersede outcomes; settled agents must start after notification. */
export function subagentResumedSince(
  agent: Pick<OrchestrationV2Subagent, "status" | "startedAt">,
  notifiedAt: string,
): boolean {
  if (ACTIVE_SUBAGENT_STATUSES.has(agent.status)) return true;
  if (agent.startedAt === null) return false;
  const notifiedAtMillis = Date.parse(notifiedAt);
  return (
    !Number.isNaN(notifiedAtMillis) && DateTime.toEpochMillis(agent.startedAt) > notifiedAtMillis
  );
}

const STATUS_VISUALS: Record<
  OrchestrationV2TurnItem["status"],
  { dotClass: string; label: string | Msg }
> = {
  pending: { dotClass: "bg-info", label: msg({ context: "subagent status" })`Queued` },
  running: { dotClass: "bg-info", label: msg({ context: "subagent status" })`Running` },
  waiting: { dotClass: "bg-info", label: msg({ context: "subagent status" })`Waiting` },
  idle: {
    dotClass: "bg-muted-foreground/50",
    label: msg({ context: "subagent status" })`Idle · resumable`,
  },
  completed: { dotClass: "bg-success", label: msg({ context: "subagent status" })`Completed` },
  failed: { dotClass: "bg-destructive", label: msg({ context: "subagent status" })`Failed` },
  cancelled: {
    dotClass: "bg-muted-foreground/60",
    label: msg({ context: "subagent status" })`Stopped`,
  },
  interrupted: {
    dotClass: "bg-muted-foreground/60",
    label: msg({ context: "subagent status" })`Stopped`,
  },
};

export function subagentStatusVisual(status: OrchestrationV2TurnItem["status"]) {
  return STATUS_VISUALS[status];
}
