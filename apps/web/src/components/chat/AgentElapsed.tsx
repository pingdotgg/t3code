import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  workflowMemberCachedLabel,
  type RuntimeSubagent,
} from "@t3tools/client-runtime/state/subagentRuntime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts/orchestrationV2";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { msg, useMessages } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";
import { tickTextContent } from "~/lib/tickTextContent";

function formatElapsedSeconds(totalSeconds: number, resolve: MessageResolver): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(seconds / 60);
  if (minutes === 0) {
    return resolve(msg({ context: "elapsed time, seconds" })`${{ seconds }}s`);
  }
  const hours = Math.floor(minutes / 60);
  if (hours === 0) {
    return resolve(
      msg({
        context: "elapsed time, minutes and seconds",
      })`${{ minutes }}m ${{ seconds: String(seconds % 60).padStart(2, "0") }}s`,
    );
  }
  return resolve(
    msg({
      context: "elapsed time, hours and minutes",
    })`${{ hours }}h ${{ minutes: String(minutes % 60).padStart(2, "0") }}m`,
  );
}

function formatCompactElapsedSeconds(totalSeconds: number, resolve: MessageResolver): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  if (seconds < 60) return resolve(msg({ context: "elapsed time, seconds" })`${{ seconds }}s`);
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return resolve(msg({ context: "elapsed time, minutes" })`${{ minutes }}m`);
  if (minutes >= 600) {
    return resolve(
      msg({ context: "elapsed time, hours" })`${{ hours: Math.floor(minutes / 60) }}h`,
    );
  }
  return formatElapsedSeconds(seconds, resolve);
}

type Timing = Pick<RuntimeSubagent, "status" | "startedAt" | "completedAt">;

export function BackgroundWorkStatus({
  environmentId,
  label,
  timing,
}: {
  environmentId: EnvironmentId;
  label: string;
  timing: Timing | null;
}) {
  const running = timing?.status === "running" && timing.startedAt;
  return (
    <span className="ms-auto flex shrink-0 items-baseline gap-2 text-xs text-muted-foreground">
      {running ? null : label}
      {timing?.startedAt ? (
        <span className="min-w-14 text-right">
          <AgentElapsed environmentId={environmentId} agent={timing} />
        </span>
      ) : null}
    </span>
  );
}

export function AgentElapsed({
  environmentId,
  agent,
  compact = false,
}: {
  environmentId: EnvironmentId;
  agent: Timing;
  compact?: boolean;
}) {
  const m = useMessages();
  const format = compact ? formatCompactElapsedSeconds : formatElapsedSeconds;
  const live = isOrchestrationV2WorkActive(agent.status);
  const { status, startedAt, completedAt } = agent;
  if (deriveSubagentElapsedMs(agent, 0) === null) {
    return null;
  }
  return (
    <span
      ref={tickTextContent((nowMs) => {
        const elapsedMs = deriveSubagentElapsedMs(
          { status, startedAt, completedAt },
          toServerClock(environmentId, nowMs),
        );
        return elapsedMs === null ? "" : format(elapsedMs / 1000, m);
      }, live)}
      className="tabular-nums"
    />
  );
}

/** A workflow member's duration, or that a resumed run reused its answer instead of running it. */
export function WorkflowMemberElapsed({
  environmentId,
  member,
  compact = false,
}: {
  environmentId: EnvironmentId;
  member: Pick<RuntimeSubagent, "status" | "startedAt" | "completedAt" | "cached">;
  compact?: boolean;
}) {
  const m = useMessages();
  return member.cached ? (
    <span>{workflowMemberCachedLabel(m)}</span>
  ) : (
    <AgentElapsed environmentId={environmentId} agent={member} compact={compact} />
  );
}
