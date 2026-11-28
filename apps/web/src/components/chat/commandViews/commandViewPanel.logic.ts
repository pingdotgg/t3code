import { type CommandView, parseCommandView } from "@t3tools/shared/commandViews";
import type { DpPairDigestView, GlabPipelineStage } from "@t3tools/shared/commandViews/types";

export type StageStatus = "failed" | "running" | "pending" | "warning" | "passed" | "skipped";

const WAITING_JOB_STATUSES = new Set([
  "created",
  "pending",
  "preparing",
  "scheduled",
  "waiting_for_resource",
]);

/**
 * One status per stage, as GitLab rolls it up: a failure that is allowed to fail only warns, and a
 * stage whose jobs were all skipped, manual or canceled counts as skipped.
 */
export function stageStatus(stage: GlabPipelineStage): StageStatus {
  const { jobs } = stage;
  if (jobs.some((job) => job.status === "failed" && !job.allowFailure)) return "failed";
  if (jobs.some((job) => job.status === "running")) return "running";
  if (jobs.some((job) => WAITING_JOB_STATUSES.has(job.status))) return "pending";
  if (jobs.some((job) => job.status === "failed")) return "warning";
  if (jobs.some((job) => job.status === "success")) return "passed";
  return "skipped";
}

export interface CommandViewOutputInput {
  readonly command: string;
  readonly output: string;
  readonly truncated: boolean;
  readonly running: boolean;
  readonly exitCode: number | undefined;
}

/** The parsed view for settled, complete output of a successful command; otherwise undefined. */
export function commandViewForOutput(input: CommandViewOutputInput): CommandView | undefined {
  if (input.running || input.truncated) return undefined;
  if (input.exitCode !== undefined && input.exitCode !== 0) return undefined;
  return parseCommandView(input.command, input.output);
}

const ISO_TIMESTAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?/;

/** dp reports its last check-in only inside the digest's activity line, e.g. "dp activity: <ISO time>". */
export function digestLastCheckIn(view: DpPairDigestView): string | undefined {
  const line = view.sections.find((section) => section.name === "activity")?.lines[0];
  return line === undefined ? undefined : ISO_TIMESTAMP.exec(line)?.[0];
}
