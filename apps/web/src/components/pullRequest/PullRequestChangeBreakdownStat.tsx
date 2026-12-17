import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import type { EnvironmentId, PullRequestChangeBreakdown, PullRequestRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { FlaskConicalOffIcon } from "lucide-react";
import { useState } from "react";

import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ChangeBreakdownGrid } from "./ChangeBreakdownGrid";
import { PullRequestDiffStat } from "./pullRequestPresentation";

type DiffTotals = { additions: number; deletions: number };

function totalsWithoutTestFiles(
  totals: DiffTotals,
  breakdown: PullRequestChangeBreakdown,
): DiffTotals | null {
  if (breakdown === null) return null;
  const { code, docs, generated, mocks, tests } = breakdown;
  const additions = code.additions + docs.additions + generated.additions;
  const deletions = code.deletions + docs.deletions + generated.deletions;
  // The PR detail and file stats can arrive at different times after a push.
  if (
    additions + mocks.additions + tests.additions !== totals.additions ||
    deletions + mocks.deletions + tests.deletions !== totals.deletions
  ) {
    return null;
  }
  return { additions, deletions };
}

/**
 * The pull request's diff stat, with a hover split into code, tests, mocks, and generated files.
 * In lists the split is read on first pointer or focus intent, so rows nobody hovers cost the
 * host nothing. A view of one pull request passes `eager` so the split is ready before the hover.
 */
export function PullRequestChangeBreakdownStat({
  environmentId,
  reference,
  additions,
  deletions,
  className,
  eager = false,
  excludeTestFiles = false,
  formatCount = formatDiffCount,
}: {
  environmentId: EnvironmentId;
  reference: PullRequestRef;
  additions: number;
  deletions: number;
  className: string;
  eager?: boolean;
  excludeTestFiles?: boolean;
  formatCount?: (count: number) => string;
}) {
  const gt = useGT();
  const [requested, setRequested] = useState(eager);
  const query = useEnvironmentQuery(
    requested ? pullRequestEnvironment.changeBreakdown({ environmentId, input: reference }) : null,
  );
  const breakdown = query.data;
  const fullTotals = { additions, deletions };
  const filteredTotals = excludeTestFiles ? totalsWithoutTestFiles(fullTotals, breakdown) : null;
  const shownTotals = filteredTotals ?? fullTotals;
  const status =
    filteredTotals !== null
      ? gt`Test files excluded`
      : excludeTestFiles && !query.isPending
        ? gt`Test line counts unavailable. Showing full totals.`
        : null;
  if (additions === 0 && deletions === 0) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        onPointerEnter={() => setRequested(true)}
        onFocus={() => setRequested(true)}
        render={
          <span className="inline-flex items-center gap-1">
            {filteredTotals !== null ? (
              <FlaskConicalOffIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
            ) : null}
            <PullRequestDiffStat
              {...shownTotals}
              className={className}
              showZero={filteredTotals !== null}
              formatCount={formatCount}
            />
            {status !== null ? <span className="sr-only">{status}</span> : null}
          </span>
        }
      />
      {breakdown && (!excludeTestFiles || filteredTotals !== null) ? (
        <TooltipPopup side="bottom">
          <ChangeBreakdownGrid
            breakdown={breakdown}
            total={shownTotals}
            excludeTestFiles={filteredTotals !== null}
            formatCount={formatCount}
          />
        </TooltipPopup>
      ) : query.isPending ? (
        <TooltipPopup side="bottom">
          <T>Loading breakdown</T>
        </TooltipPopup>
      ) : status !== null ? (
        <TooltipPopup side="bottom">{status}</TooltipPopup>
      ) : null}
    </Tooltip>
  );
}

/**
 * The split shown inline, for surfaces that already sit behind a hover, such as the thread
 * details card. It reads on mount, so it costs the host a request only once the card opens.
 */
export function PullRequestChangeBreakdownRows({
  formatCount,
  environmentId,
  reference,
  className,
}: {
  formatCount: (count: number) => string;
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
      <ChangeBreakdownGrid formatCount={formatCount} breakdown={query.data} />
    </div>
  );
}
