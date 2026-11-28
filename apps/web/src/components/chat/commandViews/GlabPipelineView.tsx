import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import type {
  GlabPipelineJob,
  GlabPipelineView as PipelineViewModel,
} from "@t3tools/shared/commandViews/types";
import { useGT } from "gt-react";
import {
  ChevronRightIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleXIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  TriangleAlertIcon,
  type LucideIcon,
} from "lucide-react";
import { Fragment, type ComponentProps } from "react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import { Badge } from "../../ui/badge";
import { InlineButton } from "../../ui/button";
import { resolveExternalWebLinkHref } from "../externalLinkContextMenu";
import { type StageStatus, stageStatus } from "./commandViewPanel.logic";

type Gt = ReturnType<typeof useGT>;
type BadgeVariant = NonNullable<ComponentProps<typeof Badge>["variant"]>;

const WAITING_STATUSES = new Set([
  "created",
  "pending",
  "preparing",
  "scheduled",
  "waiting_for_resource",
]);

function pipelineStatusVariant(status: string): BadgeVariant {
  if (status === "success") return "success";
  if (status === "failed") return "error";
  if (status === "running" || WAITING_STATUSES.has(status)) return "info";
  return "secondary";
}

function pipelineStatusText(gt: Gt, status: string): string {
  if (WAITING_STATUSES.has(status)) return gt("Pending");
  switch (status) {
    case "success":
      return gt("Passed");
    case "failed":
      return gt("Failed");
    case "running":
      return gt("Running");
    case "canceled":
      return gt("Canceled");
    case "skipped":
      return gt("Skipped");
    case "manual":
      return gt("Manual");
    default:
      return status;
  }
}

export function PipelineStatusBadge({ status }: { readonly status: string }) {
  const gt = useGT();
  return <Badge variant={pipelineStatusVariant(status)}>{pipelineStatusText(gt, status)}</Badge>;
}

const STAGE_ICON: Record<StageStatus, { readonly icon: LucideIcon; readonly tone: string }> = {
  failed: { icon: CircleXIcon, tone: "text-destructive-foreground" },
  running: { icon: CircleDotIcon, tone: "text-info-foreground" },
  pending: { icon: CircleDashedIcon, tone: "text-icon-muted" },
  warning: { icon: TriangleAlertIcon, tone: "text-warning-foreground" },
  passed: { icon: CircleCheckIcon, tone: "text-success-foreground" },
  skipped: { icon: CircleDashedIcon, tone: "text-icon-muted" },
};

function stageStatusText(gt: Gt, status: StageStatus): string {
  switch (status) {
    case "failed":
      return gt("failed");
    case "running":
      return gt("running");
    case "pending":
      return gt("pending");
    case "warning":
      return gt("passed with warnings");
    case "passed":
      return gt("passed");
    case "skipped":
      return gt("skipped");
  }
}

function FailedJobRow({ job }: { readonly job: GlabPipelineJob }) {
  const gt = useGT();
  const href = resolveExternalWebLinkHref(job.webUrl);
  const detail = [
    job.allowFailure ? gt("Allowed to fail") : null,
    job.failureReason ?? null,
    job.durationSeconds === undefined ? null : formatDuration(job.durationSeconds * 1000),
  ].filter((part) => part !== null);
  const Icon = job.allowFailure ? TriangleAlertIcon : CircleXIcon;
  return (
    <li className="flex min-h-7 min-w-0 items-center gap-2">
      <Icon
        aria-hidden
        className={cn(
          "size-3.5 shrink-0",
          job.allowFailure ? "text-warning-foreground" : "text-destructive-foreground",
        )}
      />
      <span className="shrink-0 font-mono text-foreground">{job.name}</span>
      <span className="min-w-0 flex-1 truncate text-muted-foreground">{detail.join(" · ")}</span>
      {href ? (
        <InlineButton
          tone="muted"
          render={<a href={href} target="_blank" rel="noreferrer" />}
          aria-label={gt("Open the {job} log", { job: job.name })}
        >
          {gt("Open log")}
          <ExternalLinkIcon aria-hidden className="size-3 shrink-0" />
        </InlineButton>
      ) : null}
    </li>
  );
}

export function GlabPipelineView({ view }: { readonly view: PipelineViewModel }) {
  const gt = useGT();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const href = resolveExternalWebLinkHref(view.webUrl);
  const failedJobs = view.stages
    .flatMap((stage) => stage.jobs)
    .filter((job) => job.status === "failed");
  const finishedAt =
    view.finishedAt === undefined ? "" : formatDayAwareTimestamp(view.finishedAt, timestampFormat);
  return (
    <div className="space-y-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
        <span className="text-sm font-medium text-foreground">
          {gt("Pipeline #{id}", { id: view.id })}
        </span>
        <PipelineStatusBadge status={view.status} />
        {view.ref ? (
          <span className="inline-flex min-w-0 items-center gap-1">
            <GitBranchIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
            <span className="truncate font-mono">{view.ref}</span>
          </span>
        ) : null}
        {view.durationSeconds === undefined ? null : (
          <span className="tabular-nums">{formatDuration(view.durationSeconds * 1000)}</span>
        )}
        {finishedAt ? <span>{gt("Finished {time}", { time: finishedAt })}</span> : null}
        {href ? (
          <InlineButton tone="muted" render={<a href={href} target="_blank" rel="noreferrer" />}>
            {gt("View pipeline")}
            <ExternalLinkIcon aria-hidden className="size-3 shrink-0" />
          </InlineButton>
        ) : null}
      </div>
      {view.stages.length > 0 ? (
        <ol
          className="flex flex-wrap items-center gap-x-1.5 gap-y-1"
          aria-label={gt("Pipeline stages")}
        >
          {view.stages.map((stage, index) => {
            const status = stageStatus(stage);
            const { icon: Icon, tone } = STAGE_ICON[status];
            return (
              <Fragment key={stage.name}>
                {index > 0 ? (
                  <li aria-hidden>
                    <ChevronRightIcon className="size-3 shrink-0 text-icon-muted" />
                  </li>
                ) : null}
                <li
                  className={cn(
                    "inline-flex items-center gap-1",
                    status === "failed"
                      ? "font-medium text-foreground"
                      : status === "running"
                        ? "text-foreground"
                        : "text-muted-foreground",
                  )}
                >
                  <Icon aria-hidden className={cn("size-3.5 shrink-0", tone)} />
                  {stage.name}
                  <span className="sr-only">{stageStatusText(gt, status)}</span>
                </li>
              </Fragment>
            );
          })}
        </ol>
      ) : null}
      {failedJobs.length > 0 ? (
        <div>
          <div className="pt-1.5 pb-0.5 font-medium text-muted-foreground">
            {gt("{count, plural, one {Failed job} other {Failed jobs}}", {
              count: failedJobs.length,
            })}
          </div>
          <ul className="flex flex-col">
            {failedJobs.map((job) => (
              <FailedJobRow key={job.id} job={job} />
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
