import { useGT } from "gt-react";
import { useMessages } from "../../../../apps/web/src/i18n/messages.ts";

import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { useNowMinute } from "../../../../apps/web/src/hooks/useNowMinute.ts";
import { cn } from "../../../../apps/web/src/lib/utils.ts";

const STAGE_COUNT = 5;

type Tone = "active" | "ready" | "attention" | "failed";

/** Where a status sits on To Do → In Progress → In Review → To Verify → Done; null off that path. */
function taskStage(status: string): { readonly stage: number; readonly tone: Tone } | null {
  switch (status.trim().toLowerCase()) {
    case "queued":
    case "to do":
      return { stage: 1, tone: "active" };
    case "in progress":
      return { stage: 2, tone: "active" };
    case "needs you":
    case "needs input":
    case "blocked":
      return { stage: 2, tone: "attention" };
    case "failed":
      return { stage: 2, tone: "failed" };
    case "in review":
      return { stage: 3, tone: "active" };
    case "to verify":
    case "needs review":
      return { stage: 4, tone: "ready" };
    case "done":
      return { stage: 5, tone: "ready" };
    default:
      return null;
  }
}

const NEEDS_YOU_STATUSES = new Set([
  "needs you",
  "needs input",
  "blocked",
  "failed",
  "needs review",
  "to verify",
]);

/** Whether the task waits on the user rather than on an agent. */
export function taskNeedsYou(status: string): boolean {
  return NEEDS_YOU_STATUSES.has(status.trim().toLowerCase());
}

const TONE_CLASS: Record<Tone, string> = {
  active: "bg-primary",
  ready: "bg-emerald-500",
  attention: "bg-amber-500",
  failed: "bg-red-500",
};

function RunningLabel(props: { readonly startedAt: string }) {
  const gt = useGT();
  const m = useMessages();
  const now = useNowMinute();
  const elapsed = formatCompactRelativeTime(props.startedAt, m, Date.parse(`${now}:00Z`));
  return <span className="truncate font-medium text-primary">{gt`Running · ${{ elapsed }}`}</span>;
}

/** The task's stage as a segmented bar, and how long its agent has been running. */
export function TaskStageProgress(props: {
  readonly status: string;
  readonly latestRunStatus: string | null | undefined;
  readonly latestRunStartedAt: string | null | undefined;
}) {
  const gt = useGT();
  const stage = taskStage(props.status);
  if (stage === null) return null;
  const running = props.latestRunStatus === "running" && props.latestRunStartedAt;
  return (
    <div className="mt-1.5" data-card-progress="">
      <div
        className="flex gap-0.5"
        role="img"
        aria-label={gt`Stage ${{ stage: stage.stage }} of ${{ count: STAGE_COUNT }}`}
      >
        {Array.from({ length: STAGE_COUNT }, (_, index) => (
          <span
            key={index}
            className={cn(
              "h-[3px] flex-1 rounded-full",
              index < stage.stage ? TONE_CLASS[stage.tone] : "bg-foreground/10",
            )}
          />
        ))}
      </div>
      <div className="mt-1 flex items-center justify-between gap-2 text-[11px] leading-4 text-muted-foreground">
        {running ? <RunningLabel startedAt={props.latestRunStartedAt!} /> : <span />}
        <span className="shrink-0 tabular-nums">
          {gt`${{ stage: stage.stage }} of ${{ count: STAGE_COUNT }}`}
        </span>
      </div>
    </div>
  );
}
