import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { hasAnyThreadDeliveryStatus } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { CloudUploadIcon, EyeIcon, GitCommitIcon, RocketIcon } from "lucide-react";
import type { CSSProperties } from "react";

import { cn } from "../lib/utils";
import { PULL_REQUEST_STATE_PRESENTATION, PullRequestGlyph } from "./pullRequest/pullRequestIcons";
import { Badge } from "./ui/badge";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

type ThreadDeliveryStatusValue = NonNullable<EnvironmentThreadShell["deliveryStatus"]>;

const MergedIcon = PullRequestGlyph.merged;
const MERGED_LABEL_STYLE = { "--label": "#8b5cf6" } as CSSProperties;

export function hasThreadDeliveryStatus(
  status: EnvironmentThreadShell["deliveryStatus"] | null | undefined,
): status is ThreadDeliveryStatusValue {
  return hasAnyThreadDeliveryStatus(status);
}

export function ThreadDeliveryStatusIcons(props: {
  readonly status: EnvironmentThreadShell["deliveryStatus"] | null | undefined;
}) {
  const gt = useGT();
  const status = props.status;
  if (!hasThreadDeliveryStatus(status)) return null;

  return (
    <span
      className="inline-flex shrink-0 items-center gap-1"
      data-testid="thread-delivery-status-icons"
    >
      {status.awaitingCommit ? (
        <SharedTooltipTrigger
          render={
            <span
              role="img"
              aria-label={gt({ context: "thread delivery status" })`Awaiting commit`}
              className="inline-flex shrink-0 items-center text-warning-foreground"
            />
          }
          label={<T context="thread delivery status">Awaiting commit</T>}
          side="right"
        >
          <GitCommitIcon aria-hidden className="size-3.5" />
        </SharedTooltipTrigger>
      ) : null}
      {status.awaitingPush ? (
        <SharedTooltipTrigger
          render={
            <span
              role="img"
              aria-label={gt({ context: "thread delivery status" })`Awaiting push`}
              className="inline-flex shrink-0 items-center text-warning-foreground"
            />
          }
          label={<T context="thread delivery status">Awaiting push</T>}
          side="right"
        >
          <CloudUploadIcon aria-hidden className="size-3.5" />
        </SharedTooltipTrigger>
      ) : null}
      {status.inReview ? (
        <SharedTooltipTrigger
          render={
            <span
              role="img"
              aria-label={gt({ context: "thread delivery status" })`In review`}
              className="inline-flex shrink-0 items-center text-info-foreground"
            />
          }
          label={<T context="thread delivery status">In review</T>}
          side="right"
        >
          <EyeIcon aria-hidden className="size-3.5" />
        </SharedTooltipTrigger>
      ) : null}
      {status.awaitingMerge ? (
        <SharedTooltipTrigger
          render={
            <span
              role="img"
              aria-label={gt({ context: "thread delivery status" })`Awaiting merge`}
              className="inline-flex shrink-0 items-center text-warning-foreground"
            />
          }
          label={<T context="thread delivery status">Awaiting merge</T>}
          side="right"
        >
          <MergedIcon aria-hidden className="size-3.5" />
        </SharedTooltipTrigger>
      ) : null}
      {status.merged ? (
        <SharedTooltipTrigger
          render={
            <span
              role="img"
              aria-label={gt({ context: "thread delivery status" })`Merged`}
              className={cn(
                "inline-flex shrink-0 items-center",
                PULL_REQUEST_STATE_PRESENTATION.merged.toneClassName,
              )}
            />
          }
          label={<T context="thread delivery status">Merged</T>}
          side="right"
        >
          <MergedIcon aria-hidden className="size-3.5" />
        </SharedTooltipTrigger>
      ) : null}
      {status.deployed ? (
        <SharedTooltipTrigger
          render={
            <span
              role="img"
              aria-label={gt({ context: "thread delivery status" })`Deployed`}
              className="inline-flex shrink-0 items-center text-success-foreground"
            />
          }
          label={<T context="thread delivery status">Deployed</T>}
          side="right"
        >
          <RocketIcon aria-hidden className="size-3.5" />
        </SharedTooltipTrigger>
      ) : null}
    </span>
  );
}

export function ThreadDeliveryStatusLabels(props: {
  readonly status: EnvironmentThreadShell["deliveryStatus"] | null | undefined;
}) {
  const status = props.status;
  if (!hasThreadDeliveryStatus(status)) return null;

  return (
    <div
      className="mx-auto flex w-full min-w-0 max-w-(--chat-content-max-width) flex-wrap items-center gap-1.5 px-1 pb-2"
      data-testid="thread-delivery-status-labels"
    >
      {status.awaitingCommit ? (
        <SharedTooltipTrigger
          render={<Badge size="sm" variant="warning" />}
          label={<T>Detected as awaiting commit from the latest message</T>}
        >
          <GitCommitIcon aria-hidden />
          <span>
            <T context="thread delivery status">Awaiting commit</T>
          </span>
        </SharedTooltipTrigger>
      ) : null}
      {status.awaitingPush ? (
        <SharedTooltipTrigger
          render={<Badge size="sm" variant="warning" />}
          label={<T>Detected as awaiting push from the latest message</T>}
        >
          <CloudUploadIcon aria-hidden />
          <span>
            <T context="thread delivery status">Awaiting push</T>
          </span>
        </SharedTooltipTrigger>
      ) : null}
      {status.inReview ? (
        <SharedTooltipTrigger
          render={<Badge size="sm" variant="info" />}
          label={<T>Detected as in review from the latest message</T>}
        >
          <EyeIcon aria-hidden />
          <span>
            <T context="thread delivery status">In review</T>
          </span>
        </SharedTooltipTrigger>
      ) : null}
      {status.awaitingMerge ? (
        <SharedTooltipTrigger
          render={<Badge size="sm" variant="warning" />}
          label={<T>Detected as awaiting merge from the latest message</T>}
        >
          <MergedIcon aria-hidden />
          <span>
            <T context="thread delivery status">Awaiting merge</T>
          </span>
        </SharedTooltipTrigger>
      ) : null}
      {status.merged ? (
        <SharedTooltipTrigger
          render={<Badge size="sm" variant="label" style={MERGED_LABEL_STYLE} />}
          label={<T>Detected as merged from the latest message</T>}
        >
          <MergedIcon aria-hidden />
          <span>
            <T context="thread delivery status">Merged</T>
          </span>
        </SharedTooltipTrigger>
      ) : null}
      {status.deployed ? (
        <SharedTooltipTrigger
          render={<Badge size="sm" variant="success" />}
          label={<T>Detected as deployed from the latest message</T>}
        >
          <RocketIcon aria-hidden />
          <span>
            <T context="thread delivery status">Deployed</T>
          </span>
        </SharedTooltipTrigger>
      ) : null}
    </div>
  );
}
