import type * as React from "react";
import { pullRequestCheckCapabilities } from "@t3tools/client-runtime/pull-request-checks";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  PullRequestCheck,
  PullRequestChecksState,
  PullRequestRef,
} from "@t3tools/contracts/pullRequest";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useOpenLink } from "~/browser/useOpenLink";

import { cn } from "~/lib/utils";
import { useServerConfigs } from "~/state/entities";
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

// Fetch only on open to avoid per-row requests.
function LazyChecksBody({
  environmentId,
  reference,
  threadRef,
  onViewLogs,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  threadRef: ScopedThreadRef | null;
  onViewLogs?: ((check: PullRequestCheck) => void) | undefined;
}) {
  const gt = useGT();
  const serverCapabilities = useServerConfigs().get(environmentId)?.environment.capabilities;
  const detailQuery = useEnvironmentQuery(
    pullRequestEnvironment.detail({ environmentId, input: reference }),
    useMessages(),
  );
  if (detailQuery.error !== null) {
    return <p className="text-muted-foreground text-xs">{detailQuery.error}</p>;
  }
  if (detailQuery.data === null) {
    return (
      <p className="text-muted-foreground text-xs">
        {detailQuery.isPending ? gt`Loading checks…` : gt`No checks reported`}
      </p>
    );
  }
  const { canReadCheckLogs } = pullRequestCheckCapabilities({
    detail: detailQuery.data,
    serverCapabilities,
    canRerunScope: false,
  });
  return (
    <ChecksBody
      checks={detailQuery.data.checks}
      threadRef={threadRef}
      onViewLogs={canReadCheckLogs ? onViewLogs : undefined}
    />
  );
}

function ChecksBody({
  checks,
  threadRef,
  onViewLogs,
}: {
  checks: ReadonlyArray<PullRequestCheck>;
  threadRef: ScopedThreadRef | null;
  onViewLogs?: ((check: PullRequestCheck) => void) | undefined;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const openLink = useOpenLink(threadRef);
  const [showAll, setShowAll] = useState(false);
  const { attention, running, completed } = groupPullRequestChecks(checks);
  const canCollapse = attention.length + running.length > 0 && completed.length > 0;
  const visibleChecks = [...attention, ...running, ...(showAll || !canCollapse ? completed : [])];
  const hasLogs =
    onViewLogs !== undefined && visibleChecks.some((check) => check.placeholder !== true);
  const hasDetails = visibleChecks.some((check) => check.url !== null);
  const hasActions = hasLogs || hasDetails;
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
            hasActions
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
                {hasActions ? (
                  <span className="inline-flex items-center justify-end gap-1">
                    {onViewLogs && check.placeholder !== true ? (
                      <Button variant="link" size="xs" onClick={() => onViewLogs(check)}>
                        <T context="noun, CI check logs button">Logs</T>
                      </Button>
                    ) : null}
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
                  </span>
                ) : null}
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
  stale = false,
  environmentId,
  reference,
  threadRef = null,
  onViewLogs,
  variant = "icon",
  align = "start",
  label,
  className,
  render,
}: {
  checksState: PullRequestChecksState;
  checks?: ReadonlyArray<PullRequestCheck>;
  stale?: boolean;
  environmentId?: EnvironmentId;
  reference?: PullRequestRef;
  threadRef?: ScopedThreadRef | null;
  onViewLogs?: ((check: PullRequestCheck) => void) | undefined;
  align?: "start" | "end";
  variant?: "icon" | "count";
  /** Words beside the icon, for a list row that states its status instead of only showing it. */
  label?: React.ReactNode;
  className?: string;
  render?: React.ReactElement;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [open, setOpen] = useState(false);
  const [side, setSide] = useState<"top" | "bottom">("bottom");
  const presentation = pullRequestChecksStatePresentation(checksState, resolve);
  const summary =
    checks === undefined || stale ? null : summarizePullRequestChecks(checks, resolve);
  const countLabel =
    variant === "count" && checks !== undefined
      ? pullRequestChecksCountLabel(checks, resolve)
      : null;
  const handleViewLogs = onViewLogs
    ? (check: PullRequestCheck) => {
        setOpen(false);
        onViewLogs(check);
      }
    : undefined;
  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen, details) => {
        setOpen(nextOpen);
        if (!nextOpen || !details.trigger) return;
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
        checks !== undefined &&
        !checks.some((check) => check.status === "action-required") ? (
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
        <p className="mb-2 font-medium text-sm">{presentation.label}</p>
        {summary === null ? null : <p className="mb-2 text-muted-foreground text-xs">{summary}</p>}
        {stale ? (
          <p className="text-muted-foreground text-xs">
            <T>Check details are out of date. Refresh the pull request to update them.</T>
          </p>
        ) : checks !== undefined ? (
          <ChecksBody checks={checks} threadRef={threadRef} onViewLogs={handleViewLogs} />
        ) : environmentId !== undefined && reference !== undefined ? (
          <LazyChecksBody
            environmentId={environmentId}
            reference={reference}
            threadRef={threadRef}
            onViewLogs={handleViewLogs}
          />
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}
