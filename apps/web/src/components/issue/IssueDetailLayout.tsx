import type { IssueSummary } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { ExternalLinkIcon, TagIcon, UsersIcon } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { formatRelativeTimeLabel } from "~/timestampFormat";

import { InlineButton } from "../ui/button";
import { PullRequestDetailTitleRow } from "../pullRequest/PullRequestDetailLayout";
import { PullRequestMetaRow } from "../pullRequest/PullRequestSummaryTab";
import {
  PullRequestActorLabel,
  PullRequestLabelChip,
  PullRequestMetaLine,
} from "../pullRequest/pullRequestPresentation";
import { issueStatePresentation, issueTrackerPresentation } from "./issuePresentation";

export function IssueDetailTitle({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <PullRequestDetailTitleRow className="group mt-1 gap-1">
      <h2
        className="min-w-0 flex-1 text-base font-semibold leading-snug"
        dir={textDirection(title)}
      >
        {title}
      </h2>
      {/* Editability is only known once detail loads, so the edit button's slot is always held. */}
      {children ?? <span aria-hidden className="size-7 shrink-0 sm:size-6" />}
    </PullRequestDetailTitleRow>
  );
}

export function IssueDetailHeader({
  issue,
  onOpenLink,
  actions,
  notice,
  title,
  readOnly = false,
  about,
}: {
  issue: IssueSummary;
  onOpenLink?: (event: MouseEvent<HTMLButtonElement>) => void;
  actions?: ReactNode;
  notice?: ReactNode;
  title: ReactNode;
  readOnly?: boolean;
  about?: ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const tracker = issueTrackerPresentation(issue.tracker);
  const state = issueStatePresentation(issue.state);
  return (
    <div className="px-4 pb-1">
      <PullRequestDetailTitleRow className="h-7 gap-1 text-sm sm:text-xs">
        <span className="min-w-0 truncate font-medium text-muted-foreground">{issue.scope}</span>
        <InlineButton
          className={cn("shrink-0 font-medium", state.toneClassName)}
          aria-label={gt`Open ${{ issue: issue.displayKey }} on ${{ provider: tracker.providerName }}`}
          render={<a href={issue.url} target="_blank" rel="noopener noreferrer" />}
          onClick={onOpenLink}
        >
          {issue.displayKey}
          <ExternalLinkIcon aria-hidden className="size-2.5" />
        </InlineButton>
        <span className="flex-1" />
        {actions}
      </PullRequestDetailTitleRow>
      {notice}
      {title}
      <PullRequestMetaLine className="mt-2 min-h-5 text-xs text-muted-foreground">
        <PullRequestActorLabel actor={issue.author} />
        <span>
          <T>
            opened <Var>{formatRelativeTimeLabel(issue.createdAt, undefined, messages)}</Var>
          </T>
        </span>
        {issue.closedAt ? (
          <span>
            <T>
              closed <Var>{formatRelativeTimeLabel(issue.closedAt, undefined, messages)}</Var>
            </T>
          </span>
        ) : null}
        {readOnly ? (
          <span>
            <T>Read-only</T>
          </span>
        ) : null}
      </PullRequestMetaLine>
      {about}
    </div>
  );
}

export function IssueDetailMetaRows({
  issue,
  labelPicker,
  assigneePicker,
}: {
  issue: IssueSummary;
  labelPicker?: ReactNode;
  assigneePicker?: ReactNode;
}) {
  const gt = useGT();
  return (
    <div className="space-y-2 px-4 pb-3">
      <PullRequestMetaRow icon={<TagIcon className="size-3.5" />} label={gt`Labels`}>
        <span className="flex min-w-0 flex-wrap items-center gap-1">
          {issue.labels.length === 0 ? (
            <span className="text-muted-foreground">
              <T context="no labels">None</T>
            </span>
          ) : (
            issue.labels.map((label) => (
              <PullRequestLabelChip
                key={label.name}
                label={label}
                size="default"
                className="max-w-48"
              />
            ))
          )}
          {labelPicker}
        </span>
      </PullRequestMetaRow>
      <PullRequestMetaRow icon={<UsersIcon className="size-3.5" />} label={gt`Assignees`}>
        <span className="flex min-w-0 flex-wrap items-center gap-1.5">
          {issue.assignees.length === 0 ? (
            <span className="text-muted-foreground">
              <T context="no assignees">None</T>
            </span>
          ) : (
            issue.assignees.map((actor) => (
              <PullRequestActorLabel key={actor.login} actor={actor} />
            ))
          )}
          {assigneePicker}
        </span>
      </PullRequestMetaRow>
    </div>
  );
}
