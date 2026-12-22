import {
  workflowMemberCachedLabel,
  type RuntimeSubagent,
} from "@t3tools/client-runtime/state/subagentRuntime";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { formatTimingNumber } from "@t3tools/shared/orchestrationTimingCopy";
import { msg, useMessages } from "gt-react";
import { getFormattingLocale } from "~/i18n/runtime";
import type { MessageResolver } from "~/i18n/messages";
import { tickTextContent } from "~/lib/tickTextContent";

function formatElapsedSeconds(
  totalSeconds: number,
  resolve: MessageResolver,
  locale: string | undefined,
): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(seconds / 60);
  if (minutes === 0) {
    return resolve(
      msg({
        context: "elapsed time, seconds",
      })`${{ seconds: formatTimingNumber(seconds, locale) }}s`,
    );
  }
  const hours = Math.floor(minutes / 60);
  if (hours === 0) {
    return resolve(
      msg({
        context: "elapsed time, minutes and seconds",
      })`${{ minutes: formatTimingNumber(minutes, locale) }}m ${{ seconds: formatTimingNumber(seconds % 60, locale, { integerDigits: 2 }) }}s`,
    );
  }
  return resolve(
    msg({
      context: "elapsed time, hours and minutes",
    })`${{ hours: formatTimingNumber(hours, locale) }}h ${{ minutes: formatTimingNumber(minutes % 60, locale, { integerDigits: 2 }) }}m`,
  );
}

function formatCompactElapsedSeconds(
  totalSeconds: number,
  resolve: MessageResolver,
  locale: string | undefined,
): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  if (seconds < 60)
    return resolve(
      msg({
        context: "elapsed time, seconds",
      })`${{ seconds: formatTimingNumber(seconds, locale) }}s`,
    );
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60)
    return resolve(
      msg({
        context: "elapsed time, minutes",
      })`${{ minutes: formatTimingNumber(minutes, locale) }}m`,
    );
  if (minutes >= 600) {
    return resolve(
      msg({
        context: "elapsed time, hours",
      })`${{ hours: formatTimingNumber(Math.floor(minutes / 60), locale) }}h`,
    );
  }
  return formatElapsedSeconds(seconds, resolve, locale);
}

type Timing = Pick<RuntimeSubagent, "status" | "startedAt" | "completedAt">;

export function BackgroundWorkStatus({ label, timing }: { label: string; timing: Timing | null }) {
  const running = timing?.status === "running" && timing.startedAt;
  return (
    <span className="ms-auto flex shrink-0 items-baseline gap-2 text-xs text-muted-foreground">
      {running ? null : label}
      {timing?.startedAt ? (
        <span className="min-w-14 text-right">
          <AgentElapsed agent={timing} />
        </span>
      ) : null}
    </span>
  );
}

export function AgentElapsed({ agent, compact = false }: { agent: Timing; compact?: boolean }) {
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
        const elapsedMs = deriveSubagentElapsedMs({ status, startedAt, completedAt }, nowMs);
        // Read at each tick: a hook would subscribe every timer to a value that rarely changes.
        return elapsedMs === null ? "" : format(elapsedMs / 1000, m, getFormattingLocale());
      }, live)}
      className="tabular-nums"
    />
  );
}

/** A workflow member's duration, or that a resumed run reused its answer instead of running it. */
export function WorkflowMemberElapsed({
  member,
  compact = false,
}: {
  member: Pick<RuntimeSubagent, "status" | "startedAt" | "completedAt" | "cached">;
  compact?: boolean;
}) {
  const m = useMessages();
  return member.cached ? (
    <span>{workflowMemberCachedLabel(m)}</span>
  ) : (
    <AgentElapsed agent={member} compact={compact} />
  );
}
