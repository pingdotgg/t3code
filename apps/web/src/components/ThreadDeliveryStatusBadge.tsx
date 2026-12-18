import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  hasAnyThreadDeliveryStatus,
  type ThreadDeliveryStatusBuiltinIcon,
  type ThreadDeliveryStatusIcon,
  type ThreadDeliveryStatusMatch,
  type ThreadDeliveryStatusTone,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ClockIcon,
  CloudUploadIcon,
  EyeIcon,
  FlaskConicalIcon,
  GitCommitIcon,
  RocketIcon,
  StarIcon,
  TagIcon,
  WrenchIcon,
} from "lucide-react";
import type { CSSProperties } from "react";

import { cn } from "../lib/utils";
import { PULL_REQUEST_STATE_PRESENTATION, PullRequestGlyph } from "./pullRequest/pullRequestIcons";
import { Badge } from "./ui/badge";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

type ThreadDeliveryStatusValue = NonNullable<EnvironmentThreadShell["deliveryStatus"]>;

const MergedIcon = PullRequestGlyph.merged;
const PURPLE_LABEL_STYLE = { "--label": "#8b5cf6" } as CSSProperties;

export const THREAD_DELIVERY_STATUS_ICON_TONE_CLASS: Record<ThreadDeliveryStatusTone, string> = {
  amber: "text-warning-foreground",
  blue: "text-info-foreground",
  purple: PULL_REQUEST_STATE_PRESENTATION.merged.toneClassName,
  green: "text-success-foreground",
  red: "text-destructive-foreground",
  gray: "text-muted-foreground",
};

export function threadDeliveryStatusBadgeProps(tone: ThreadDeliveryStatusTone): {
  readonly variant: "warning" | "info" | "label" | "success" | "error" | "secondary";
  readonly style?: CSSProperties;
} {
  switch (tone) {
    case "amber":
      return { variant: "warning" };
    case "blue":
      return { variant: "info" };
    case "purple":
      return { variant: "label", style: PURPLE_LABEL_STYLE };
    case "green":
      return { variant: "success" };
    case "red":
      return { variant: "error" };
    case "gray":
      return { variant: "secondary" };
  }
}

export function ThreadDeliveryStatusBuiltinGlyph(props: {
  readonly name: ThreadDeliveryStatusBuiltinIcon;
  readonly className?: string | undefined;
}) {
  const { name, className } = props;
  switch (name) {
    case "git-commit":
      return <GitCommitIcon aria-hidden className={className} />;
    case "cloud-upload":
      return <CloudUploadIcon aria-hidden className={className} />;
    case "eye":
      return <EyeIcon aria-hidden className={className} />;
    case "git-merge":
      return <MergedIcon aria-hidden className={className} />;
    case "rocket":
      return <RocketIcon aria-hidden className={className} />;
    case "check-circle":
      return <CheckCircle2Icon aria-hidden className={className} />;
    case "clock":
      return <ClockIcon aria-hidden className={className} />;
    case "alert-triangle":
      return <AlertTriangleIcon aria-hidden className={className} />;
    case "flask":
      return <FlaskConicalIcon aria-hidden className={className} />;
    case "wrench":
      return <WrenchIcon aria-hidden className={className} />;
    case "star":
      return <StarIcon aria-hidden className={className} />;
    case "tag":
      return <TagIcon aria-hidden className={className} />;
  }
}

export function ThreadDeliveryStatusIconGlyph(props: {
  readonly icon: ThreadDeliveryStatusIcon;
  readonly className?: string | undefined;
}) {
  if (props.icon.kind === "emoji") {
    return (
      <span
        aria-hidden
        className="inline-flex shrink-0 items-center justify-center text-xs leading-none"
      >
        {props.icon.emoji}
      </span>
    );
  }
  return <ThreadDeliveryStatusBuiltinGlyph name={props.icon.name} className={props.className} />;
}

export function resolveThreadDeliveryStatusLabel(
  match: Pick<ThreadDeliveryStatusMatch, "id" | "label">,
  gt: ReturnType<typeof useGT>,
): string {
  if (match.id === "awaiting-commit" && match.label === "Awaiting commit") {
    return gt({ context: "thread delivery status" })`Awaiting commit`;
  }
  if (match.id === "awaiting-push" && match.label === "Awaiting push") {
    return gt({ context: "thread delivery status" })`Awaiting push`;
  }
  if (match.id === "in-review" && match.label === "In review") {
    return gt({ context: "thread delivery status" })`In review`;
  }
  if (match.id === "awaiting-merge" && match.label === "Awaiting merge") {
    return gt({ context: "thread delivery status" })`Awaiting merge`;
  }
  if (match.id === "merged" && match.label === "Merged") {
    return gt({ context: "thread delivery status" })`Merged`;
  }
  if (match.id === "deployed" && match.label === "Deployed") {
    return gt({ context: "thread delivery status" })`Deployed`;
  }
  return match.label;
}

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
      data-delivery-status-icons=""
      data-testid="thread-delivery-status-icons"
    >
      {status.matches.map((match) => {
        const label = resolveThreadDeliveryStatusLabel(match, gt);
        return (
          <SharedTooltipTrigger
            key={match.id}
            render={
              <span
                role="img"
                aria-label={label}
                className={cn(
                  "inline-flex shrink-0 items-center",
                  match.icon.kind === "builtin" &&
                    THREAD_DELIVERY_STATUS_ICON_TONE_CLASS[match.tone],
                )}
              />
            }
            label={label}
            side="right"
          >
            <ThreadDeliveryStatusIconGlyph icon={match.icon} className="size-3.5" />
          </SharedTooltipTrigger>
        );
      })}
    </span>
  );
}

export function ThreadDeliveryStatusLabels(props: {
  readonly status: EnvironmentThreadShell["deliveryStatus"] | null | undefined;
}) {
  const gt = useGT();
  const status = props.status;
  if (!hasThreadDeliveryStatus(status)) return null;

  return (
    <div
      className="mx-auto flex w-full min-w-0 max-w-(--chat-content-max-width) flex-wrap items-center gap-1.5 px-1 pb-2"
      data-testid="thread-delivery-status-labels"
    >
      {status.matches.map((match) => {
        const label = resolveThreadDeliveryStatusLabel(match, gt);
        const badgeProps = threadDeliveryStatusBadgeProps(match.tone);
        return (
          <SharedTooltipTrigger
            key={match.id}
            render={<Badge size="sm" variant={badgeProps.variant} style={badgeProps.style} />}
            label={gt`Detected from the latest message: ${{ label }}`}
          >
            <ThreadDeliveryStatusIconGlyph icon={match.icon} />
            <span>{label}</span>
          </SharedTooltipTrigger>
        );
      })}
    </div>
  );
}
