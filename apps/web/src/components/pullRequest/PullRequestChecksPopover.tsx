import type * as React from "react";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { comparePullRequestSummaries } from "@t3tools/client-runtime/state/pull-requests";
import type {
  EnvironmentId,
  PullRequestCheck,
  PullRequestChecksState,
  PullRequestListEntry,
  PullRequestRef,
  ScopedThreadRef,
} from "@t3tools/contracts";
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
import { classifyPullRequestChecks, groupPullRequestChecks } from "./pullRequestDetail.logic";
import {
  PullRequestCheckStatusIcon,
  pullRequestChecksCountLabel,
  pullRequestCheckStatusLabel,
  pullRequestChecksStatePresentation,
  summarizePullRequestChecks,
} from "./pullRequestPresentation";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const noDetailAnswer = Atom.make(null);

function ChecksBody({
  checks,
  threadRef,
}: {
  checks: ReadonlyArray<PullRequestCheck>;
  threadRef: ScopedThreadRef | null;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const openLink = useOpenLink(threadRef);
  const [showAll, setShowAll] = useState(false);
  const { attention, running, completed } = groupPullRequestChecks(checks);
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
                  render={<span className="min-w-0 truncate">{check.name}</span>}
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
  checks: providedChecks,
  listEntry,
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
  listEntry?: Pick<PullRequestListEntry, "state" | "updatedAt" | "observedAt">;
  stale?: boolean;
  environmentId?: EnvironmentId;
  reference?: PullRequestRef;
  threadRef?: ScopedThreadRef | null;
  align?: "start" | "end";
  variant?: "icon" | "count" | "summary";
  /** Words beside the icon, for a list row that states its status instead of only showing it. */
  label?: React.ReactNode;
  className?: string;
  render?: React.ReactElement;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [side, setSide] = useState<"top" | "bottom">("bottom");
  const [open, setOpen] = useState(false);
  const target =
    !stale && providedChecks === undefined && environmentId !== undefined && reference !== undefined
      ? { environmentId, input: reference }
      : null;
  const detailQuery = useEnvironmentQuery(
    open && target ? pullRequestEnvironment.detail(target) : null,
    resolve,
  );
  // Only live replies populate this atom. Reading it keeps the label on close without polling.
  const answer = useAtomValue(
    listEntry && target ? pullRequestEnvironment.detailAnswers(target) : noDetailAnswer,
  )?.value;
  const currentAnswer =
    listEntry && answer && comparePullRequestSummaries(listEntry, answer) >= 0 ? answer : null;
  const detail = listEntry ? currentAnswer : detailQuery.error === null ? detailQuery.data : null;
  const staleDetail =
    stale ||
    (listEntry &&
      !currentAnswer &&
      detailQuery.data !== null &&
      !detailQuery.isPending &&
      detailQuery.error === null);
  const checks = providedChecks ?? detail?.checks;
  const visibleState =
    !stale &&
    checks !== undefined &&
    (currentAnswer ||
      detail?.hasHiddenCancellation ||
      (checksState === "failing" && checks.some((check) => check.status === "cancelled")))
      ? classifyPullRequestChecks(checks)
      : checksState;
  const hiddenCancellation =
    detail?.hasHiddenCancellation && (visibleState === "passing" || visibleState === "none");
  const displayState = hiddenCancellation ? "cancelled" : visibleState;
  const presentation = pullRequestChecksStatePresentation(displayState, resolve);
  const stateOnly = displayState === "none" || hiddenCancellation;
  const summary =
    checks === undefined || stale
      ? null
      : stateOnly
        ? presentation.label
        : summarizePullRequestChecks(checks, resolve);
  const variantLabel =
    variant === "count" && checks !== undefined
      ? pullRequestChecksCountLabel(checks, resolve)
      : variant === "summary"
        ? summary
        : null;
  return (
    <Popover
      onOpenChange={(open, details) => {
        setOpen(open);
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
            : label === undefined || stateOnly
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
        {variant === "summary" &&
        displayState === "pending" &&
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
            {summary !== null && (displayState !== checksState || displayState === "cancelled") ? (
              <span className="truncate">{summary}</span>
            ) : (
              label
            )}
            {!stateOnly && (
              <span className="sr-only">{gt`Checks: ${{ summary: presentation.label }}`}</span>
            )}
          </>
        ) : null}
        {variantLabel !== null ? (
          <span className="min-w-0 truncate tabular-nums">{variantLabel}</span>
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
        {summary === null || stateOnly ? null : (
          <p className="mb-2 text-muted-foreground text-xs">{summary}</p>
        )}
        {staleDetail ? (
          <p className="text-muted-foreground text-xs">
            <T>Check details are out of date. Refresh the pull request to update them.</T>
          </p>
        ) : detailQuery.error !== null ? (
          <p className="text-muted-foreground text-xs">{detailQuery.error}</p>
        ) : visibleState === "none" ? null : checks !== undefined ? (
          <ChecksBody checks={checks} threadRef={threadRef} />
        ) : environmentId !== undefined && reference !== undefined ? (
          <p className="text-muted-foreground text-xs">
            {detailQuery.isPending ? gt`Loading checks…` : gt`No checks reported`}
          </p>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}
