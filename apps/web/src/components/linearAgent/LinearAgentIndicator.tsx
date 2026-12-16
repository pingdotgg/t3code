import {
  linearAgentIndicatorLabel,
  linearAgentIndicatorShortLabel,
  linearAgentIndicatorState,
  type LinearAgentIndicatorState,
} from "@t3tools/client-runtime/linear-agent/presentation";
import type {
  EnvironmentId,
  LinearAgentSessionLink,
  PipelineRunId,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { useLinearAgentRunLink, useLinearAgentThreadLink } from "../../state/linearAgent";
import { LinearIcon } from "../Icons";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const DOT_CLASS: Record<LinearAgentIndicatorState, string> = {
  working: "bg-info",
  "awaiting-input": "bg-warning",
  done: "bg-success",
  error: "bg-destructive",
  stopped: "bg-muted-foreground/50",
};

/** The Linear mark with the session's state; opens the issue where Linear shows the session. */
function LinearAgentIndicator({
  link,
  variant = "header",
}: {
  readonly link: LinearAgentSessionLink;
  readonly variant?: "header" | "badge" | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const state = linearAgentIndicatorState(link.state);
  const label = linearAgentIndicatorLabel(link.state, m);
  const shortLabel = linearAgentIndicatorShortLabel(link.state, m);
  const dot = (
    <span
      aria-hidden
      className={cn(
        "absolute -right-0.5 -top-0.5 size-1.5 rounded-full ring-1 ring-background",
        DOT_CLASS[state],
      )}
    />
  );
  if (variant === "badge") {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              role="img"
              aria-label={`${label} · ${link.issueIdentifier}`}
              className="relative inline-flex size-3.5 shrink-0 items-center justify-center text-muted-foreground"
            />
          }
        >
          <LinearIcon className="size-3" />
          {dot}
        </TooltipTrigger>
        <TooltipPopup>
          {label} · {link.issueIdentifier}
        </TooltipPopup>
      </Tooltip>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <a
            href={link.url}
            target="_blank"
            rel="noreferrer noopener"
            aria-label={gt`Open ${{ issue: link.issueIdentifier }} in Linear. ${{ state: shortLabel }}`}
            className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md border border-border/60 px-1.5 text-xs text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        <span className="relative inline-flex size-3.5 items-center justify-center">
          <LinearIcon className="size-3" />
          {dot}
        </span>
        <span className="max-w-24 truncate">{link.issueIdentifier}</span>
        <ExternalLinkIcon aria-hidden className="size-3 opacity-60" />
      </TooltipTrigger>
      <TooltipPopup>
        <span className="block">{shortLabel}</span>
        <span className="block text-muted-foreground">
          <T>Open in Linear</T>
        </span>
      </TooltipPopup>
    </Tooltip>
  );
}

/** Renders only for a thread a Linear session started; the sessions stream is its sole source. */
export function LinearAgentThreadIndicator({
  environmentId,
  threadId,
  variant,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly variant?: "header" | "badge" | undefined;
}) {
  const link = useLinearAgentThreadLink(environmentId, threadId);
  return link === null ? null : <LinearAgentIndicator link={link} variant={variant} />;
}

export function LinearAgentRunIndicator({
  environmentId,
  runId,
}: {
  readonly environmentId: EnvironmentId;
  readonly runId: PipelineRunId;
}) {
  const link = useLinearAgentRunLink(environmentId, runId);
  return link === null ? null : <LinearAgentIndicator link={link} />;
}
