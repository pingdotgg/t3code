import type { ScopedThreadRef } from "@t3tools/contracts";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { useGT, useMessages, select } from "gt-react";
import { ArrowLeftIcon, ExternalLinkIcon } from "lucide-react";
import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";

import { resolvePullRequestState } from "./pullRequestPresentation";
import { useOpenLink } from "~/browser/useOpenLink";
import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { openOnHostLabel, showPullRequestLinkContextMenu } from "./pullRequestLinkContextMenu";

import { changeRequestTermKind } from "./changeRequestTerm";

interface CrumbsPullRequest {
  readonly url: string;
  readonly provider: string;
  readonly number: number;
  readonly repository: string;
  readonly state: "open" | "merged" | "closed";
  readonly isDraft: boolean;
}

/** What a detail's crumbs name: where it lives, and its own key linking to the host. */
export interface WorkItemCrumbsSubject {
  readonly url: string;
  /** The repository or tracker scope, such as `owner/repo` or a Linear team. */
  readonly scope: string;
  readonly scopeUrl: string | null;
  /** `#123`, or a tracker's own key. */
  readonly keyLabel: string;
  readonly keyAriaLabel: string;
  /** The host's name in "Open on GitHub" and the link's context menu. */
  readonly openLabel: string;
}

const openKeyContextMenu = (event: ReactMouseEvent, subject: WorkItemCrumbsSubject): void => {
  event.preventDefault();
  event.stopPropagation();
  void showPullRequestLinkContextMenu({
    url: subject.url,
    openLabel: subject.openLabel,
    position: { x: event.clientX, y: event.clientY },
    source: contextMenuSourceOf(event),
  });
};

function BackButton({
  onBack,
  label,
  tooltip,
}: {
  onBack: () => void;
  label: string;
  tooltip: string;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          onClick={onBack}
          className="-ms-1.25"
          aria-label={label}
        >
          <ArrowLeftIcon aria-hidden className="size-3.5" />
        </Button>
      }
      label={tooltip}
    />
  );
}

function KeyLink({
  subject,
  threadRef = null,
  toneClassName,
  openOnHostText,
}: {
  subject: WorkItemCrumbsSubject;
  threadRef?: ScopedThreadRef | null;
  toneClassName: string;
  openOnHostText: string;
}) {
  const openLink = useOpenLink(threadRef);
  return (
    <span className={cn("inline-flex shrink-0", toneClassName)}>
      <SharedTooltipTrigger
        render={
          <InlineButton
            tone={null}
            onClick={(event) => void openLink(subject.url, { event }).catch(console.error)}
            onAuxClick={(event) => {
              if (event.button === 1) void openLink(subject.url, { event }).catch(console.error);
            }}
            onContextMenu={(event) => openKeyContextMenu(event, subject)}
            aria-label={subject.keyAriaLabel}
          >
            {subject.keyLabel}
            <ExternalLinkIcon aria-hidden className="size-[13px]" />
          </InlineButton>
        }
        label={openOnHostText}
      />
    </span>
  );
}

/**
 * A detail's first line, shared by pull requests and issues: back, the scope, the key in its
 * state's ink, and a badge for any state but open.
 */
export function WorkItemDetailCrumbs({
  subject,
  threadRef = null,
  toneClassName,
  openOnHostText,
  badge,
  back,
  children,
}: {
  subject: WorkItemCrumbsSubject | null;
  threadRef?: ScopedThreadRef | null;
  toneClassName: string | null;
  openOnHostText: string;
  badge?: ReactNode;
  back?: { readonly onBack: () => void; readonly label: string; readonly tooltip: string };
  children?: ReactNode;
}) {
  const gt = useGT();
  const openLink = useOpenLink(threadRef);
  return (
    <div className="mt-2 flex min-h-6 min-w-0 items-center gap-1.5 pl-4 text-label text-muted-foreground">
      {subject && toneClassName ? (
        <>
          {back ? <BackButton {...back} /> : null}
          {/* Reversed, key first: once the scope no longer fits at its minimum width beside the key
              and what follows it, it wraps onto a clipped second line. */}
          <div className="flex h-6 min-w-0 grow flex-row-reverse flex-wrap items-center gap-x-1.5 gap-y-1 overflow-clip [overflow-clip-margin:2px]">
            <SharedTooltipTrigger
              render={
                subject.scopeUrl ? (
                  <InlineButton
                    tone="muted"
                    className="min-w-16 max-w-max grow-1000 basis-16"
                    onClick={(event) => {
                      if (subject.scopeUrl)
                        void openLink(subject.scopeUrl, { event }).catch(console.error);
                    }}
                    onAuxClick={(event) => {
                      if (event.button === 1 && subject.scopeUrl)
                        void openLink(subject.scopeUrl, { event }).catch(console.error);
                    }}
                  >
                    <span className="truncate">{subject.scope}</span>
                  </InlineButton>
                ) : (
                  <span className="min-w-16 max-w-max grow-1000 basis-16 truncate">
                    {subject.scope}
                  </span>
                )
              }
              label={
                subject.scopeUrl
                  ? gt`Open ${{ repository: subject.scope }} repository`
                  : subject.scope
              }
            />
            <span className="order-first flex h-full min-w-0 grow items-center gap-1.5">
              <KeyLink
                subject={subject}
                threadRef={threadRef}
                toneClassName={toneClassName}
                openOnHostText={openOnHostText}
              />
              {badge}
              {children}
            </span>
          </div>
        </>
      ) : null}
    </div>
  );
}

export function PullRequestDetailCrumbs({
  detail,
  threadRef = null,
  toneClassName,
  repositoryUrl,
  openOnHostText,
  onBack,
  children,
}: {
  detail: CrumbsPullRequest | null;
  threadRef?: ScopedThreadRef | null;
  toneClassName: string | null;
  repositoryUrl: string | null;
  openOnHostText: string;
  onBack: (() => void) | undefined;
  children?: ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const state = detail ? resolvePullRequestState(detail, messages) : null;
  const term = detail
    ? changeRequestTermKind(sourceControlClients.get(detail.provider).changeRequest)
    : null;
  return (
    <WorkItemDetailCrumbs
      threadRef={threadRef}
      subject={
        detail && term
          ? {
              url: detail.url,
              scope: detail.repository,
              scopeUrl: repositoryUrl,
              keyLabel: `#${detail.number}`,
              keyAriaLabel: gt`Open ${select(
                { term },
                {
                  mr: "merge request",
                  cr: "change request",
                  other: "pull request",
                },
              )} #${{ number: detail.number }} on host`,
              openLabel: openOnHostLabel(sourceControlClients.get(detail.provider)),
            }
          : null
      }
      toneClassName={state ? toneClassName : null}
      openOnHostText={openOnHostText}
      {...(onBack && term
        ? {
            back: {
              onBack,
              label: gt`Back to this thread's ${select(
                { term },
                {
                  mr: "merge requests",
                  cr: "change requests",
                  other: "pull requests",
                },
              )}`,
              tooltip: gt`Back to ${select(
                { term },
                {
                  mr: "merge requests",
                  cr: "change requests",
                  other: "pull requests",
                },
              )}`,
            },
          }
        : {})}
      badge={
        detail && state && (detail.state !== "open" || detail.isDraft) ? (
          <Badge
            size="status"
            variant={
              detail.state === "merged"
                ? "merged"
                : detail.state === "closed"
                  ? "error"
                  : "secondary"
            }
          >
            <state.Icon aria-hidden />
            <span className="@max-sm/pr-header:sr-only">{state.label}</span>
          </Badge>
        ) : null
      }
    >
      {children}
    </WorkItemDetailCrumbs>
  );
}
