import {
  branchChangesStatusRevision,
  revisionedQuery,
} from "@t3tools/client-runtime/state/revisionedQuery";
import type { EnvironmentId, ScopedThreadRef, VcsStatusResult } from "@t3tools/contracts";
import { useState } from "react";

import { selectActiveRightPanel, useRightPanelStore } from "~/rightPanelStore";
import { useEnvironmentQuery } from "~/state/query";
import { reviewEnvironment } from "~/state/review";
import { resolveChangesTotals } from "./GitActionsControl.logic";

type BreakdownState = "idle" | "intent" | "open";

export function useChangesPreview(input: {
  readonly activeThreadRef: ScopedThreadRef | null | undefined;
  readonly activeEnvironmentId: EnvironmentId | null;
  readonly gitCwd: string | null;
  readonly gitStatus: VcsStatusResult | null;
  readonly showChanges: boolean;
  readonly isRepo: boolean;
  readonly canReadFiles: boolean;
  readonly changesBaseRef: string | null;
  readonly ignoreWhitespace: boolean;
  readonly workspaceMutationId: string | null;
}) {
  const isDiffPanelOpen = useRightPanelStore(
    (state) => selectActiveRightPanel(state.byThreadKey, input.activeThreadRef) === "diff",
  );
  const [breakdownState, setBreakdownState] = useState<BreakdownState>("idle");
  const breakdownRequested = breakdownState !== "idle";
  const matchesDiffPanel = isDiffPanelOpen || input.changesBaseRef !== null;
  const statusTotals =
    matchesDiffPanel || !breakdownRequested ? null : resolveChangesTotals(input.gitStatus);
  const shouldFetch =
    matchesDiffPanel ||
    (statusTotals !== null &&
      statusTotals.breakdown === null &&
      (statusTotals.insertions > 0 || statusTotals.deletions > 0));
  const changesStatusRevision = branchChangesStatusRevision(input.gitStatus) ?? null;
  // With the Diff panel's inputs, both read one cached result. A hover-only fetch counts
  // whitespace like the status totals, so the row's numbers do not change under the pointer.
  const query = useEnvironmentQuery(
    shouldFetch &&
      input.showChanges &&
      input.isRepo &&
      input.canReadFiles &&
      changesStatusRevision !== null &&
      input.activeEnvironmentId !== null &&
      input.gitCwd !== null
      ? revisionedQuery(
          reviewEnvironment.diffPreview({
            environmentId: input.activeEnvironmentId,
            input: {
              cwd: input.gitCwd,
              ...(input.changesBaseRef ? { baseRef: input.changesBaseRef } : {}),
              ignoreWhitespace: matchesDiffPanel && input.ignoreWhitespace,
              metadataOnly: true,
              sourceKind: "branch-range",
            },
          }),
          input.workspaceMutationId,
          { detail: changesStatusRevision },
        )
      : null,
  );
  // A hover-only read keeps the complete status totals until the untracked half of the
  // preview arrives, instead of showing the tracked-only subtotal in between.
  const data = matchesDiffPanel || query.data?.incomplete !== true ? query.data : null;
  const resolvedTotals = breakdownRequested
    ? resolveChangesTotals(
        input.gitStatus,
        data?.sources.find((source) => source.kind === "branch-range"),
      )
    : null;
  const hasPopup =
    resolvedTotals !== null &&
    (resolvedTotals.insertions > 0 || resolvedTotals.deletions > 0) &&
    resolvedTotals.breakdown !== null;
  const markIntent = () => setBreakdownState((state) => (state === "open" ? "open" : "intent"));
  const clearIntent = () => setBreakdownState((state) => (state === "intent" ? "idle" : state));
  return {
    data,
    tooltipProps: {
      onOpenChange: (open: boolean) => {
        if (open) {
          setBreakdownState("open");
        } else if (!hasPopup) {
          setBreakdownState("idle");
        }
      },
      onOpenChangeComplete: (open: boolean) => {
        if (!open) setBreakdownState("idle");
      },
    },
    triggerProps: {
      onPointerEnter: markIntent,
      onPointerLeave: clearIntent,
      onFocus: markIntent,
      onBlur: clearIntent,
    },
  };
}
