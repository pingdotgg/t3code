import { isGitHostTracker } from "@t3tools/client-runtime/issue-launch";
import type { IssueDetail, IssueRelatedRef } from "@t3tools/contracts";
import { sortBlockers } from "@t3tools/shared/issueLaunch";
import { useGT } from "gt-react";
import {
  CornerLeftUpIcon,
  FolderKanbanIcon,
  GitBranchIcon,
  HandIcon,
  ListTreeIcon,
  OctagonAlertIcon,
  SignalIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { IssueStateGlyph } from "../issue/issuePresentation";
import { PullRequestMetaRow } from "../pullRequest/PullRequestSummaryTab";

/**
 * The scope a related issue is read through. A git host's sits in the same repository; a Linear
 * or Jira key `ENG-12` names its team or project, which may differ from this issue's.
 */
export function relatedIssueScope(detail: Pick<IssueDetail, "tracker" | "scope">, key: string) {
  if (isGitHostTracker(detail.tracker)) return detail.scope;
  return /^([A-Za-z][A-Za-z0-9_]*)-\d+$/u.exec(key)?.[1] ?? detail.scope;
}

function RelatedIssue({
  issue,
  onOpen,
}: {
  readonly issue: IssueRelatedRef;
  readonly onOpen: ((issue: IssueRelatedRef) => void) | undefined;
}) {
  const body = (
    <>
      <IssueStateGlyph state={issue.state} className="size-3.5" />
      <span className="shrink-0 font-mono text-xs text-muted-foreground">{issue.displayKey}</span>
      <span className="min-w-0 truncate">{issue.title}</span>
    </>
  );
  const className =
    "flex min-w-0 items-center gap-1.5 rounded-sm text-left hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
  return onOpen ? (
    <button type="button" className={className} onClick={() => onOpen(issue)}>
      {body}
    </button>
  ) : (
    <a className={className} href={issue.url} target="_blank" rel="noopener noreferrer">
      {body}
    </a>
  );
}

function RelatedList({
  issues,
  onOpen,
}: {
  readonly issues: ReadonlyArray<IssueRelatedRef>;
  readonly onOpen: ((issue: IssueRelatedRef) => void) | undefined;
}) {
  return (
    <span className="flex min-w-0 flex-col gap-1">
      {issues.map((issue) => (
        <RelatedIssue key={issue.key} issue={issue} onOpen={onOpen} />
      ))}
    </span>
  );
}

/** Project, milestone, branch, parent and relations, for trackers that report them. */
export function IssueRelations({
  detail,
  onOpenIssue,
}: {
  readonly detail: IssueDetail;
  /** Opens a related issue beside this one; absent, the link goes to the tracker. */
  readonly onOpenIssue?: ((issue: IssueRelatedRef) => void) | undefined;
}) {
  const gt = useGT();
  const rows: Array<{ key: string; icon: ReactNode; label: string; value: ReactNode }> = [];
  const containers = detail.containers ?? [];
  if (containers.length > 0) {
    rows.push({
      key: "project",
      icon: <FolderKanbanIcon className="size-3.5" />,
      label: gt`Project`,
      value: (
        <span className="min-w-0 truncate">
          {containers.map((container) => container.name).join(" › ")}
        </span>
      ),
    });
  }
  if (detail.branchName) {
    rows.push({
      key: "branch",
      icon: <GitBranchIcon className="size-3.5" />,
      label: gt({ context: "git branch" })`Branch`,
      value: <span className="min-w-0 truncate font-mono text-xs">{detail.branchName}</span>,
    });
  }
  if (detail.priorityLabel) {
    rows.push({
      key: "priority",
      icon: <SignalIcon className="size-3.5" />,
      label: gt`Priority`,
      value: <span className="min-w-0 truncate">{detail.priorityLabel}</span>,
    });
  }
  // None of these may be a circle: the related issues' own status glyphs are circles.
  const groups: Array<[string, string, ReactNode, ReadonlyArray<IssueRelatedRef>]> = [
    [
      "parent",
      gt({ context: "parent issue" })`Parent`,
      <CornerLeftUpIcon key="parent" className="size-3.5" />,
      detail.parent ? [detail.parent] : [],
    ],
    [
      "sub-issues",
      gt`Sub-issues`,
      <ListTreeIcon key="sub" className="size-3.5" />,
      detail.subIssues ?? [],
    ],
    [
      "blocked-by",
      gt`Blocked by`,
      <OctagonAlertIcon key="by" className="size-3.5" />,
      sortBlockers(detail.blockedBy ?? []),
    ],
    [
      "blocking",
      gt({ context: "issues this issue blocks" })`Blocking`,
      <HandIcon key="blocking" className="size-3.5" />,
      detail.blocks ?? [],
    ],
  ];
  for (const [key, label, icon, issues] of groups) {
    if (issues.length === 0) continue;
    rows.push({
      key,
      icon,
      label,
      value: <RelatedList issues={issues} onOpen={onOpenIssue} />,
    });
  }
  if (rows.length === 0) return null;
  return (
    <div className="mt-2 space-y-2">
      {rows.map((row) => (
        <PullRequestMetaRow key={row.key} icon={row.icon} label={row.label}>
          {row.value}
        </PullRequestMetaRow>
      ))}
    </div>
  );
}
