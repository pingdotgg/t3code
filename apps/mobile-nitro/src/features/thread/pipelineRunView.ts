import {
  pipelineRunNeedsAttention,
  pipelineStepWaitLabel,
} from "@t3tools/client-runtime/pipeline-run-presentation";
import type { PipelineStepWait } from "@t3tools/client-runtime/state/pipeline-nesting";
import type { PipelineRun, PipelineRunStep } from "@t3tools/contracts";
import { type M, mFallback, msg } from "gt-i18n";

export type PipelineStepTone = "active" | "success" | "danger" | "muted" | "attention";

export function pipelineStepTone(status: PipelineRunStep["status"]): PipelineStepTone {
  switch (status) {
    case "running":
      return "active";
    case "completed":
      return "success";
    case "failed":
      return "danger";
    default:
      return "muted";
  }
}

/** The feedback history of one step, oldest first. */
export function stepRevisions(run: PipelineRun, stepIndex: number): PipelineRun["revisions"] {
  return run.revisions.filter((revision) => revision.stepIndex === stepIndex);
}

/** apps/mobile's runTone: the run's status pill. */
export function pipelineRunTone(
  run: PipelineRun,
  wait: PipelineStepWait | null,
  resolve: M = mFallback,
): { readonly label: string; readonly tone: PipelineStepTone } {
  switch (run.status) {
    case "running":
      return {
        label: resolve(msg({ context: "pipeline run status" })`Running`),
        tone: "active",
      };
    case "paused":
      if (!pipelineRunNeedsAttention(run, wait)) {
        return {
          label: resolve(msg({ context: "pipeline run status" })`Waiting`),
          tone: "active",
        };
      }
      if (wait === "possibly_stuck") {
        return { label: pipelineStepWaitLabel(wait, resolve), tone: "attention" };
      }
      return {
        label:
          run.pauseReason === "awaiting_continue"
            ? resolve(msg({ context: "pipeline run status" })`Paused`)
            : resolve(msg({ context: "pipeline run status" })`Needs attention`),
        tone: "attention",
      };
    case "completed":
      return {
        label: resolve(msg({ context: "pipeline run status" })`Completed`),
        tone: "success",
      };
    default:
      return {
        label: resolve(msg({ context: "pipeline run status" })`Cancelled`),
        tone: "muted",
      };
  }
}

/** Compact "Step n/N" label for the step the run is at. */
export function pipelineRunProgressLabel(run: PipelineRun, resolve: M = mFallback): string {
  const total = run.definition.steps.length;
  return resolve(msg`Step ${{ number: Math.min(run.currentStepIndex + 1, total) }}/${{ total }}`);
}
