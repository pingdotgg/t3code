import type { EnvironmentId, PullRequestRef } from "@t3tools/contracts";
import { T } from "gt-react";
import { useState } from "react";

import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ChangeBreakdownGrid } from "./ChangeBreakdownGrid";
import { PullRequestDiffStat } from "./pullRequestPresentation";

/**
 * The pull request's diff stat, with a hover or focus split into code, tests, mocks, and generated
 * files. The split is read on first pointer or focus intent, so unopened tooltips cost the host
 * nothing. Standalone headers pass `focusable` so keyboard users can reach the trigger without
 * nesting interactive controls inside list-row buttons.
 */
export function PullRequestChangeBreakdownStat({
  environmentId,
  reference,
  additions,
  deletions,
  className,
  focusable = false,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  additions: number;
  deletions: number;
  className: string;
  focusable?: boolean;
}) {
  const [requested, setRequested] = useState(false);
  const query = useEnvironmentQuery(
    requested ? pullRequestEnvironment.changeBreakdown({ environmentId, input: reference }) : null,
  );
  const breakdown = query.data;
  if (additions === 0 && deletions === 0) return null;
  const requestBreakdown = () => {
    if (!requested) {
      setRequested(true);
      return;
    }
    if (query.error !== null && !query.isPending) {
      query.refresh();
    }
  };
  return (
    <Tooltip>
      <TooltipTrigger
        onPointerEnter={requestBreakdown}
        onFocus={requestBreakdown}
        render={
          <span
            tabIndex={focusable ? 0 : undefined}
            className={
              focusable
                ? "inline-flex rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                : "inline-flex"
            }
          >
            <PullRequestDiffStat
              additions={additions}
              deletions={deletions}
              className={className}
            />
          </span>
        }
      />
      {breakdown ? (
        <TooltipPopup side="bottom">
          <ChangeBreakdownGrid breakdown={breakdown} total={{ additions, deletions }} />
        </TooltipPopup>
      ) : query.isPending ? (
        <TooltipPopup side="bottom">
          <T>Loading breakdown</T>
        </TooltipPopup>
      ) : null}
    </Tooltip>
  );
}

/**
 * The split shown inline, for surfaces that already sit behind a hover, such as the thread
 * details card. It reads on mount, so it costs the host a request only once the card opens.
 */
export function PullRequestChangeBreakdownRows({
  environmentId,
  reference,
  className,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  className: string;
}) {
  const query = useEnvironmentQuery(
    pullRequestEnvironment.changeBreakdown({ environmentId, input: reference }),
  );
  if (!query.data) return null;
  return (
    <div className={className}>
      <ChangeBreakdownGrid breakdown={query.data} />
    </div>
  );
}
