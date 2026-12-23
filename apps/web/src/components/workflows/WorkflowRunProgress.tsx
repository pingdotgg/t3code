import {
  workflowRunState,
  type WorkflowRunNode,
  type WorkflowRunTone,
} from "@t3tools/client-runtime/workflows";
import { useMessages } from "gt-react";

import { cn } from "../../lib/utils";

const SLOTS = 8;
// Past this long without a change, a run that says it is working is worth a second look.
const QUIET_MS = 15 * 60_000;

const DOT_TONE: Record<WorkflowRunTone, string> = {
  input: "bg-warning border-warning",
  failed: "bg-destructive border-destructive",
  working: "bg-info border-info",
  quiet: "bg-muted-foreground border-muted-foreground",
  done: "bg-success border-success",
};
export const WORKFLOW_TONE_TEXT: Record<WorkflowRunTone, string> = {
  input: "text-warning-foreground",
  failed: "text-destructive-foreground",
  working: "text-foreground",
  quiet: "text-muted-foreground",
  done: "text-muted-foreground",
};

/** A run's steps as a fixed-width track: done ones filled, the one it is on ringed. */
export function WorkflowRunTrack({
  node,
  className,
}: {
  readonly node: WorkflowRunNode;
  readonly className?: string;
}) {
  const m = useMessages();
  const { tone } = workflowRunState(node, m);
  const ended = node.run.endedAt !== null;
  const filled = Math.min(node.run.progress?.done ?? 0, ended ? SLOTS : SLOTS - 1);
  return (
    <span
      aria-hidden
      className={cn("relative flex w-14 shrink-0 items-center justify-between", className)}
    >
      <span className="absolute inset-x-0.5 top-1/2 h-px -translate-y-1/2 bg-border" />
      {Array.from({ length: SLOTS }, (_, index) => (
        <span
          key={index}
          className={cn(
            "relative rounded-full border",
            !ended && index === filled
              ? cn("size-2 bg-(--background) bg-clip-content p-px ring-2", DOT_TONE[tone])
              : index < filled
                ? cn(
                    "size-1.5",
                    ended ? DOT_TONE[tone] : "border-muted-foreground bg-muted-foreground",
                  )
                : "size-1.5 border-divider bg-(--background)",
          )}
        />
      ))}
    </span>
  );
}

/**
 * What a run is doing, in a few words, and since when: the step it is on while it works, else its
 * state. The time is when that began, so a row says each age once.
 */
export function useWorkflowRunPhase(
  node: WorkflowRunNode,
  nowMs: number,
): {
  readonly text: string;
  readonly tone: WorkflowRunTone;
  readonly since: string;
  /** Working, but quiet for long enough to be worth a second look. */
  readonly stalled: boolean;
} {
  const m = useMessages();
  const { run } = node;
  const state = workflowRunState(node, m);
  const ended = run.endedAt !== null;
  const step = run.progress?.step ?? null;
  // Only while it works: a queued or sleeping run says so, not the step it last ran.
  const onStep = !ended && step !== null && state.tone === "working";
  // Quiet since the run last changed or its current step began, whichever is later.
  const changedMs = Math.max(
    Date.parse(run.updatedAt),
    step === null ? 0 : Date.parse(step.startedAt),
  );
  const stalled = !ended && state.tone === "working" && nowMs - changedMs > QUIET_MS;
  const text = onStep ? step.name.replaceAll(/[-_]/g, " ") : state.word;
  return {
    text,
    tone: stalled ? "input" : state.tone,
    stalled,
    since: ended ? (run.endedAt ?? run.updatedAt) : onStep ? step.startedAt : run.updatedAt,
  };
}
