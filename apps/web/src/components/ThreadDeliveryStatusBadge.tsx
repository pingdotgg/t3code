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
import type { CSSProperties, ReactNode } from "react";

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

function GitMergeSolidIcon(props: { readonly className?: string | undefined }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      fill="currentColor"
      className={cn("opacity-100", props.className)}
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M12 1.5a10.5 10.5 0 1 0 0 21 10.5 10.5 0 0 0 0-21ZM7.5 9.05a2.1 2.1 0 1 1 2 0c0 2.05 1.85 3.15 4.45 3.15a2.1 2.1 0 1 1 0 2c-2.3 0-3.65.1-4.45.75a2.1 2.1 0 1 1-2 0V9.05Z"
      />
    </svg>
  );
}

function RocketSolidIcon(props: { readonly className?: string | undefined }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 24 24"
      fill="currentColor"
      className={cn("opacity-100", props.className)}
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M20.65 3.35a.85.85 0 0 0-.65-.24c-4.35.16-7.73 1.72-10.22 4.21l-.84.84-3.1.18a1.2 1.2 0 0 0-.98.61l-1.56 2.75a.85.85 0 0 0 .54 1.25l2.74.69 3.78 3.78.69 2.74a.85.85 0 0 0 1.25.54l2.75-1.56a1.2 1.2 0 0 0 .61-.98l.18-3.1.84-.84c2.49-2.49 4.05-5.87 4.21-10.22a.85.85 0 0 0-.24-.65Zm-6.15 4.4a1.75 1.75 0 1 1 0 3.5 1.75 1.75 0 0 1 0-3.5Z"
      />
      <path d="M5.6 15.15c-1.55.62-2.56 2.18-2.6 4.95a.85.85 0 0 0 .85.85c2.77-.04 4.33-1.05 4.95-2.6l-3.2-3.2Z" />
    </svg>
  );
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
    case "git-merge-solid":
      return <GitMergeSolidIcon className={className} />;
    case "rocket":
      return <RocketIcon aria-hidden className={className} />;
    case "rocket-solid":
      return <RocketSolidIcon className={className} />;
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
  /** Shown after the labels, such as the mark of a refresh in progress. */
  readonly trailing?: ReactNode;
}) {
  const gt = useGT();
  const status = props.status;
  if (!hasThreadDeliveryStatus(status)) return null;

  return (
    <div
      // The bot's messages-only view pins this row above its composer, so there it stays one line.
      className="mx-auto flex w-full min-w-0 max-w-(--chat-content-max-width) flex-wrap items-center gap-1.5 px-1 pb-2 in-data-[slot=bot-clean-feed]:flex-nowrap in-data-[slot=bot-clean-feed]:overflow-hidden"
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
      {props.trailing}
    </div>
  );
}
