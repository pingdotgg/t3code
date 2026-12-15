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
  const statusTotals =
    isDiffPanelOpen || input.changesBaseRef !== null || !breakdownRequested
      ? null
      : resolveChangesTotals(input.gitStatus);
  const shouldFetch =
    isDiffPanelOpen ||
    input.changesBaseRef !== null ||
    (statusTotals !== null &&
      statusTotals.breakdown === null &&
      (statusTotals.insertions > 0 || statusTotals.deletions > 0));
  const changesStatusRevision = branchChangesStatusRevision(input.gitStatus) ?? null;
  // Same input and workspace revision as the Diff panel's branch query, so both read one
  // cached result, under the same status detail.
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
              ignoreWhitespace: input.ignoreWhitespace,
              metadataOnly: true,
              sourceKind: "branch-range",
            },
          }),
          input.workspaceMutationId,
          { detail: changesStatusRevision },
        )
      : null,
  );
  const isBreakdownPending = breakdownRequested && query.isPending;
  const resolvedTotals = breakdownRequested
    ? resolveChangesTotals(
        input.gitStatus,
        query.data?.sources.find((source) => source.kind === "branch-range"),
      )
    : null;
  const hasPopup =
    resolvedTotals !== null &&
    (resolvedTotals.insertions > 0 || resolvedTotals.deletions > 0) &&
    (resolvedTotals.breakdown !== null || isBreakdownPending);
  const markIntent = () => setBreakdownState((state) => (state === "open" ? "open" : "intent"));
  const clearIntent = () => setBreakdownState((state) => (state === "intent" ? "idle" : state));
  return {
    data: query.data,
    isBreakdownPending,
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
