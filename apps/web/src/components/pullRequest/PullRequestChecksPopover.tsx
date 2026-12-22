import type * as React from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  PullRequestCheck,
  PullRequestChecksState,
  PullRequestRef,
} from "@t3tools/contracts/pullRequest";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { pullRequestCheckNeedsAction } from "@t3tools/client-runtime/pull-request-checks";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useOpenLink } from "~/browser/useOpenLink";

import { cn } from "~/lib/utils";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";

import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { toastManager } from "../ui/toast";
import { groupPullRequestChecks } from "./pullRequestDetail.logic";
import {
  PullRequestCheckStatusIcon,
  pullRequestChecksCountLabel,
  pullRequestCheckStatusLabel,
  pullRequestChecksStatePresentation,
  summarizePullRequestChecks,
} from "./pullRequestPresentation";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

function isAwaitingActionOnly(
  checksState: PullRequestChecksState,
  checks: ReadonlyArray<PullRequestCheck> | undefined,
  provider: SourceControlProviderKind | undefined,
): boolean {
  return (
    checksState === "pending" &&
    checks !== undefined &&
    !checks.some((check) => check.status === "pending") &&
    checks.some((check) => pullRequestCheckNeedsAction(check, provider))
  );
}

// Fetch only on open to avoid per-row requests.
function LazyChecksBody({
  checksState,
  fallbackTitle,
  environmentId,
  reference,
  threadRef,
}: {
  checksState: PullRequestChecksState;
  fallbackTitle: string;
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  threadRef: ScopedThreadRef | null;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const detailQuery = useEnvironmentQuery(
    pullRequestEnvironment.detail({ environmentId, input: reference }),
    resolve,
  );
  if (detailQuery.error !== null) {
    return (
      <>
        <p className="mb-2 font-medium text-sm">{fallbackTitle}</p>
        <p className="text-muted-foreground text-xs">{detailQuery.error}</p>
      </>
    );
  }
  if (detailQuery.data === null) {
    return (
      <>
        <p className="mb-2 font-medium text-sm">{fallbackTitle}</p>
        <p className="text-muted-foreground text-xs">
          {detailQuery.isPending ? gt`Loading checks…` : gt`No checks reported`}
        </p>
      </>
    );
  }
  const title = isAwaitingActionOnly(
    checksState,
    detailQuery.data.checks,
    detailQuery.data.provider,
  )
    ? resolve(msg("Awaiting action"))
    : fallbackTitle;
  return (
    <>
      <p className="mb-2 font-medium text-sm">{title}</p>
      <ChecksBody
        checks={detailQuery.data.checks}
        provider={detailQuery.data.provider}
        threadRef={threadRef}
      />
    </>
  );
}

function ChecksBody({
  checks,
  provider,
  threadRef,
}: {
  checks: ReadonlyArray<PullRequestCheck>;
  provider?: SourceControlProviderKind | undefined;
  threadRef: ScopedThreadRef | null;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const openLink = useOpenLink(threadRef);
  const [showAll, setShowAll] = useState(false);
  const { attention, running, completed } = groupPullRequestChecks(checks, provider);
  const canCollapse = attention.length + running.length > 0 && completed.length > 0;
  const visibleChecks = [...attention, ...running, ...(showAll || !canCollapse ? completed : [])];
  const hasDetails = visibleChecks.some((check) => check.url !== null);
  if (checks.length === 0) {
    return (
      <p className="text-muted-foreground text-xs">
        <T>No checks reported</T>
      </p>
    );
  }
  return (
    <>
      <ScrollArea className="-me-3 w-auto max-h-64">
        <ul
          className={cn(
            "grid gap-x-2 gap-y-1 pe-3",
            hasDetails
              ? "grid-cols-[auto_minmax(0,1fr)_auto_auto]"
              : "grid-cols-[auto_minmax(0,1fr)_auto]",
          )}
        >
          {visibleChecks.map(
            (check, index) => (
              /* oxlint-disable react/no-array-index-key -- Check names can repeat; these status rows have no local state. */ <li
                key={`${index}:${check.name}`}
                className="col-span-full grid grid-cols-subgrid items-center text-xs"
              >
                <PullRequestCheckStatusIcon status={check.status} />
                <SharedTooltipTrigger
                  render={
                    <span dir="auto" className="min-w-0 truncate">
                      {check.name}
                    </span>
                  }
                  label={check.description ?? check.name}
                />
                <span className="justify-self-end whitespace-nowrap text-muted-foreground">
                  {pullRequestCheckStatusLabel(check, resolve)}
                </span>
                {check.url === null ? null : (
                  <button
                    type="button"
                    className="text-primary hover:underline"
                    onClick={() => {
                      if (!check.url) return;
                      void openLink(check.url).catch((error: unknown) => {
                        console.error(error);
                        toastManager.add({
                          type: "error",
                          title: resolve(msg("Unable to open check details")),
                        });
                      });
                    }}
                  >
                    <T>Details</T>
                  </button>
                )}
              </li>
            ) /* oxlint-enable react/no-array-index-key */,
          )}
        </ul>
      </ScrollArea>
      {canCollapse ? (
        <Button
          variant="ghost"
          size="xs"
          aria-expanded={showAll}
          onClick={() => setShowAll(!showAll)}
        >
          {showAll ? gt`Show less` : gt`Show all`}
        </Button>
      ) : null}
    </>
  );
}

export function PullRequestChecksPopover({
  checksState,
  checks,
  provider,
  stale = false,
  environmentId,
  reference,
  threadRef = null,
  variant = "icon",
  align = "start",
  label,
  className,
  render,
}: {
  checksState: PullRequestChecksState;
  checks?: ReadonlyArray<PullRequestCheck>;
  provider?: SourceControlProviderKind | undefined;
  stale?: boolean;
  environmentId?: EnvironmentId;
  reference?: PullRequestRef;
  threadRef?: ScopedThreadRef | null;
  align?: "start" | "end";
  variant?: "icon" | "count";
  /** Words beside the icon, for a list row that states its status instead of only showing it. */
  label?: React.ReactNode;
  className?: string;
  render?: React.ReactElement;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [side, setSide] = useState<"top" | "bottom">("bottom");
  const awaitingActionOnly = !stale && isAwaitingActionOnly(checksState, checks, provider);
  const basePresentation = pullRequestChecksStatePresentation(checksState, resolve);
  const presentation = awaitingActionOnly
    ? { ...basePresentation, label: resolve(msg("Awaiting action")) }
    : basePresentation;
  const summary =
    checks === undefined || stale ? null : summarizePullRequestChecks(checks, resolve, provider);
  const countLabel =
    variant === "count" && checks !== undefined
      ? pullRequestChecksCountLabel(checks, resolve, provider)
      : null;
  return (
    <Popover
      onOpenChange={(open, details) => {
        if (!open || !details.trigger) return;
        // The initial loading row can fit below the trigger even when the expanded checks cannot.
        const view = details.trigger.ownerDocument.defaultView;
        if (!view) return;
        const bounds = details.trigger.getBoundingClientRect();
        setSide(bounds.top > view.innerHeight - bounds.bottom ? "top" : "bottom");
      }}
    >
      <PopoverTrigger
        nativeButton={variant !== "icon"}
        // A labelled trigger is named by its visible words, then the checks summary below.
        aria-label={
          variant !== "icon"
            ? gt`Open checks: ${{ summary: summary ?? presentation.label }}`
            : label === undefined
              ? gt`Checks: ${{ summary: presentation.label }}`
              : undefined
        }
        render={
          variant !== "icon" ? (
            (render ?? <Button variant="ghost" size="sm" className={className} />)
          ) : (
            <span
              role="button"
              tabIndex={0}
              className={cn(
                "inline-flex shrink-0 cursor-pointer items-center",
                // A labelled trigger truncates before the row time beside it is cut off.
                label !== undefined && "min-w-0 shrink gap-1",
                className,
              )}
            />
          )
        }
        onClick={(event) => event.stopPropagation()}
      >
        {variant === "count" &&
        checksState === "pending" &&
        !stale &&
        checks?.some((check) => check.status === "pending") &&
        !checks.some((check) => pullRequestCheckNeedsAction(check, provider)) ? (
          <PullRequestCheckStatusIcon status="pending" />
        ) : (
          <presentation.Icon
            aria-hidden
            className={cn(
              label === undefined || variant !== "icon" ? "size-3.5" : "size-3 shrink-0",
              presentation.toneClassName,
            )}
          />
        )}
        {label !== undefined && variant === "icon" ? (
          <>
            {label}
            <span className="sr-only">{gt`Checks: ${{ summary: presentation.label }}`}</span>
          </>
        ) : null}
        {countLabel !== null ? (
          <span className="min-w-0 truncate tabular-nums">{countLabel}</span>
        ) : null}
      </PopoverTrigger>
      <PopoverPopup
        align={align}
        width="md"
        side={side}
        collisionAvoidance={{ align: "shift", fallbackAxisSide: "none" }}
        onClick={(event) => event.stopPropagation()}
      >
        {!stale &&
        checks === undefined &&
        environmentId !== undefined &&
        reference !== undefined ? (
          <LazyChecksBody
            checksState={checksState}
            fallbackTitle={presentation.label}
            environmentId={environmentId}
            reference={reference}
            threadRef={threadRef}
          />
        ) : (
          <>
            <p className="mb-2 font-medium text-sm">{presentation.label}</p>
            {summary === null ? null : (
              <p className="mb-2 text-muted-foreground text-xs">{summary}</p>
            )}
            {stale ? (
              <p className="text-muted-foreground text-xs">
                <T>Check details are out of date. Refresh the pull request to update them.</T>
              </p>
            ) : checks !== undefined ? (
              <ChecksBody checks={checks} provider={provider} threadRef={threadRef} />
            ) : null}
          </>
        )}
      </PopoverPopup>
    </Popover>
  );
}
