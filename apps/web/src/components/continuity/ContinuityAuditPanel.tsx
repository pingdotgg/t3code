import {
  continuityCauseLabel,
  continuityDestinationLabel,
  continuityModeLabel,
  continuityOutcomeLabel,
  continuityReasonDescription,
  continuityReasonLabel,
} from "@t3tools/client-runtime/state/thread-continuity";
import type {
  ContinuityCauseMetric,
  ContinuityDecisionOutcome,
  ContinuityDecisionRecord,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { ClipboardListIcon } from "lucide-react";

import { formatIsoShort } from "../settings/ControlPlaneSettings.logic";
import { Badge } from "../ui/badge";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";

function outcomeVariant(outcome: ContinuityDecisionOutcome) {
  if (
    outcome === "pilot_admitted" ||
    outcome === "pilot_completed" ||
    outcome === "manual_admitted"
  ) {
    return "success" as const;
  }
  if (
    outcome === "pilot_stopped_by_user" ||
    outcome === "pilot_budget_exceeded" ||
    outcome === "pilot_uncertain" ||
    outcome === "shadow_needs_you"
  ) {
    return "warning" as const;
  }
  if (outcome === "pilot_refused_at_admission" || outcome === "shadow_vetoed") {
    return "error" as const;
  }
  if (outcome === "shadow_eligible") {
    return "info" as const;
  }
  return "outline" as const;
}

export function ContinuityAuditPanel({
  causeMetrics,
  openEpisodes,
  indeterminateEpisodes,
  decisions,
  onSelectThread,
}: {
  readonly causeMetrics: ReadonlyArray<ContinuityCauseMetric>;
  readonly openEpisodes: number;
  readonly indeterminateEpisodes: number;
  readonly decisions: ReadonlyArray<ContinuityDecisionRecord>;
  readonly onSelectThread: (threadId: ContinuityDecisionRecord["threadId"]) => void;
}) {
  const gt = useGT();
  const m = useMessages();

  return (
    <div className="space-y-6">
      <section className="rounded-lg border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
          <div>
            <h2 className="text-sm font-semibold text-foreground">
              <T>7-day diagnostic causes</T>
            </h2>
            <p className="text-xs text-muted-foreground">
              <T>Tracks why threads stopped before tuning automation thresholds.</T>
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" size="sm">
              <T>
                <Var>{openEpisodes}</Var> open
              </T>
            </Badge>
            <Badge variant={indeterminateEpisodes > 0 ? "warning" : "outline"} size="sm">
              <T>
                <Var>{indeterminateEpisodes}</Var> indeterminate
              </T>
            </Badge>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-border text-xs text-muted-foreground">
                <th className="px-4 py-2 font-medium">
                  <T>Cause</T>
                </th>
                <th className="px-4 py-2 text-right font-medium">
                  <T>Episodes</T>
                </th>
                <th className="px-4 py-2 text-right font-medium">
                  <T>Stalled min</T>
                </th>
                <th className="px-4 py-2 text-right font-medium">
                  <T>Shadow eligible</T>
                </th>
                <th className="px-4 py-2 text-right font-medium">
                  <T>Pilot admitted</T>
                </th>
              </tr>
            </thead>
            <tbody>
              {causeMetrics.map((metric) => (
                <tr key={metric.cause} className="border-b border-border/60 last:border-0">
                  <td className="px-4 py-2 font-medium text-foreground">
                    {m(continuityCauseLabel(metric.cause))}
                  </td>
                  <td className="px-4 py-2 text-right font-mono text-xs text-foreground">
                    {metric.episodes}
                  </td>
                  <td className="px-4 py-2 text-right font-mono text-xs text-muted-foreground">
                    {metric.stalledMinutes.toFixed(1)}
                  </td>
                  <td className="px-4 py-2 text-right font-mono text-xs text-muted-foreground">
                    {metric.predictedResumes}
                  </td>
                  <td className="px-4 py-2 text-right font-mono text-xs text-muted-foreground">
                    {metric.admittedResumes}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="rounded-lg border border-border bg-card">
        <div className="border-b border-border px-4 py-3">
          <h2 className="text-sm font-semibold text-foreground">
            <T>Decision audit ledger</T>
          </h2>
          <p className="text-xs text-muted-foreground">
            <T>Deduplicated by causal key so repeated scans never create noise.</T>
          </p>
        </div>
        {decisions.length === 0 ? (
          <Empty size="compact">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ClipboardListIcon />
              </EmptyMedia>
              <EmptyTitle>
                <T>No decisions recorded yet</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>Run Evaluate now in shadow mode to record initial continuity classifications.</T>
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="divide-y divide-border">
            {decisions.map((decision) => (
              <div
                key={decision.decisionId}
                className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:justify-between"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={outcomeVariant(decision.outcome)} size="sm">
                      {m(continuityOutcomeLabel(decision.outcome))}
                    </Badge>
                    <Badge variant="outline" size="sm">
                      {m(continuityDestinationLabel(decision.destination))}
                    </Badge>
                    <span className="font-mono text-xs text-muted-foreground">
                      {formatIsoShort(decision.updatedAt)}
                    </span>
                    {decision.feedbackVerdict !== null ? (
                      <Badge variant="info" size="sm">
                        {decision.feedbackVerdict === "should_have_continued"
                          ? gt`Should have continued`
                          : decision.feedbackVerdict === "should_have_stopped"
                            ? gt`Should have stopped`
                            : gt`Accurate`}
                      </Badge>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    className="text-left text-sm font-medium text-foreground underline-offset-4 hover:underline"
                    onClick={() => onSelectThread(decision.threadId)}
                  >
                    {decision.threadTitle ?? decision.threadId}
                  </button>
                  <p className="text-xs text-muted-foreground">
                    {m(continuityReasonLabel(decision.primaryReason))} ·{" "}
                    {m(continuityReasonDescription(decision.primaryReason))}
                  </p>
                </div>
                <span className="shrink-0 font-mono text-xs text-muted-foreground">
                  {m(continuityModeLabel(decision.mode))}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
