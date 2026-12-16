import {
  jiraAgentIndicatorLabel,
  jiraAgentIndicatorShortLabel,
  jiraAgentIndicatorState,
  jiraAgentIssueLink,
  type JiraAgentIndicatorState,
} from "@t3tools/client-runtime/jira-agent/presentation";
import type {
  EnvironmentId,
  JiraAgentSessionLink,
  PipelineRunId,
  ThreadId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { useJiraAgentRunLink, useJiraAgentThreadLink } from "../../state/jiraAgent";
import { JiraIcon } from "../Icons";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const DOT_CLASS: Record<JiraAgentIndicatorState, string> = {
  working: "bg-info",
  "awaiting-input": "bg-warning",
  done: "bg-success",
  error: "bg-destructive",
  stopped: "bg-muted-foreground/50",
};

/** The Jira mark with the session's state; opens the issue where Jira shows the session. */
function JiraAgentIndicator({
  link,
  variant = "header",
}: {
  readonly link: JiraAgentSessionLink;
  readonly variant?: "header" | "badge" | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const state = jiraAgentIndicatorState(link.state);
  const label = jiraAgentIndicatorLabel(link.state, m);
  const shortLabel = jiraAgentIndicatorShortLabel(link.state, m);
  const issue = jiraAgentIssueLink(link);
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
              aria-label={`${label} · ${issue.label}`}
              className="relative inline-flex size-3.5 shrink-0 items-center justify-center text-muted-foreground"
            />
          }
        >
          <JiraIcon className="size-3" />
          {dot}
        </TooltipTrigger>
        <TooltipPopup>
          {label} · {issue.label}
        </TooltipPopup>
      </Tooltip>
    );
  }
  const content = (
    <>
      <span className="relative inline-flex size-3.5 items-center justify-center">
        <JiraIcon className="size-3" />
        {dot}
      </span>
      <span className="max-w-24 truncate">{issue.label}</span>
      {issue.href === null ? null : <ExternalLinkIcon aria-hidden className="size-3 opacity-60" />}
    </>
  );
  const className =
    "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md border border-border/60 px-1.5 text-xs text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          issue.href === null ? (
            <span role="img" aria-label={`${label} · ${issue.label}`} className={className} />
          ) : (
            <a
              href={issue.href}
              target="_blank"
              rel="noreferrer noopener"
              aria-label={gt`Open ${{ issue: issue.label }} in Jira. ${{ state: shortLabel }}`}
              className={className}
            />
          )
        }
      >
        {content}
      </TooltipTrigger>
      <TooltipPopup>
        <span className="block">{shortLabel}</span>
        {issue.href === null ? null : (
          <span className="block text-muted-foreground">
            <T>Open in Jira</T>
          </span>
        )}
      </TooltipPopup>
    </Tooltip>
  );
}

/** Renders only for a thread a Jira session started; the sessions stream is its sole source. */
export function JiraAgentThreadIndicator({
  environmentId,
  threadId,
  variant,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly variant?: "header" | "badge" | undefined;
}) {
  const link = useJiraAgentThreadLink(environmentId, threadId);
  return link === null ? null : <JiraAgentIndicator link={link} variant={variant} />;
}

/** Compact, so the run toolbar keeps to one line. */
export function JiraAgentRunIndicator({
  environmentId,
  runId,
}: {
  readonly environmentId: EnvironmentId;
  readonly runId: PipelineRunId;
}) {
  const link = useJiraAgentRunLink(environmentId, runId);
  return link === null ? null : <JiraAgentIndicator link={link} variant="badge" />;
}
