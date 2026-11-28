import type { JiraIssueView as JiraIssueViewModel } from "@t3tools/shared/commandViews/types";
import { useGT } from "gt-react";
import { BugIcon, ExternalLinkIcon, SignalIcon, UserIcon } from "lucide-react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import { Badge } from "../../ui/badge";
import { InlineButton } from "../../ui/button";
import { resolveExternalWebLinkHref } from "../externalLinkContextMenu";

const DONE_STATUSES = new Set(["done", "closed", "resolved"]);

// Jira writes offsets as "-0500"; Date only reliably parses "-05:00".
const colonOffset = (iso: string) => iso.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");

export function JiraIssueView({ view }: { readonly view: JiraIssueViewModel }) {
  const gt = useGT();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const href = resolveExternalWebLinkHref(view.url);
  const updated =
    view.updated === undefined
      ? ""
      : formatDayAwareTimestamp(colonOffset(view.updated), timestampFormat);
  return (
    <div className="space-y-1.5">
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 font-mono text-muted-foreground">{view.key}</span>
        <span className="min-w-0 truncate text-sm font-medium text-foreground">{view.summary}</span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
        <Badge variant={DONE_STATUSES.has(view.status.toLowerCase()) ? "success" : "info"}>
          {view.status}
        </Badge>
        {view.issueType ? (
          <span className="inline-flex items-center gap-1">
            <BugIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
            {view.issueType}
          </span>
        ) : null}
        {view.priority ? (
          <span className="inline-flex items-center gap-1">
            <SignalIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
            {view.priority}
          </span>
        ) : null}
        {view.assignee ? (
          <span className="inline-flex items-center gap-1">
            <UserIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
            {view.assignee}
          </span>
        ) : null}
        {updated ? <span>{gt("Updated {time}", { time: updated })}</span> : null}
        {href ? (
          <InlineButton tone="muted" render={<a href={href} target="_blank" rel="noreferrer" />}>
            {gt("Open in Jira")}
            <ExternalLinkIcon aria-hidden className="size-3 shrink-0" />
          </InlineButton>
        ) : null}
      </div>
    </div>
  );
}
