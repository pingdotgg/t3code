import type { BotRunReport, BotRunReportOutcome, EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { RotateCcwIcon } from "lucide-react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

const outcomeLabel = (gt: ReturnType<typeof useGT>, outcome: BotRunReportOutcome): string => {
  switch (outcome) {
    case "delivered":
      return gt("Delivered");
    case "nothing_new":
      return gt("Nothing new");
    case "needs_you":
      return gt("Needs you");
    case "failed":
      return gt("Failed");
  }
};

function evidenceHref(
  evidence: BotRunReport["evidence"][number],
): { readonly kind: "thread" | "workflow" | "url"; readonly reference: string } | null {
  if (evidence.kind === "thread") return { kind: "thread", reference: evidence.reference };
  if (evidence.kind === "workflow_run") return { kind: "workflow", reference: evidence.reference };
  if (
    evidence.kind === "url" &&
    (evidence.reference.startsWith("https://") || evidence.reference.startsWith("http://"))
  ) {
    return { kind: "url", reference: evidence.reference };
  }
  return null;
}

function ReportRow({
  report,
  environmentId,
  canOperate,
}: {
  readonly report: BotRunReport;
  readonly environmentId: EnvironmentId;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const resume = useAtomCommand(serverEnvironment.resumeBotRunReport, {
    label: "bot run report resume",
  });
  const outcomeText = outcomeLabel(gt, report.outcome);
  const needsYou = report.outcome === "needs_you" && report.resumeTarget !== undefined;
  const isThreadApproval = report.resumeTarget?.kind === "thread_approval";
  return (
    <li className="flex flex-col gap-1.5 rounded-md border border-border/60 px-3 py-2">
      <div className="flex items-center gap-2">
        <Badge variant="outline">{outcomeText}</Badge>
        <span className="min-w-0 flex-1 truncate text-xs font-medium">{report.title}</span>
        <span className="shrink-0 text-2xs text-muted-foreground">
          {formatRelativeTimeLabel(report.createdAt)}
        </span>
      </div>
      {report.summary.trim() !== "" ? (
        <p className="line-clamp-3 text-2xs whitespace-pre-wrap text-muted-foreground">
          {report.summary}
        </p>
      ) : null}
      {report.outcome === "nothing_new" ? (
        <p className="text-2xs text-muted-foreground italic">
          <T>Quiet, no notification sent</T>
        </p>
      ) : null}
      {report.evidence.length > 0 ? (
        <ul className="flex flex-wrap gap-x-3 gap-y-1">
          {report.evidence.map((evidence) => {
            const href = evidenceHref(evidence);
            const key = `${evidence.kind}:${evidence.reference}:${evidence.label}`;
            if (href?.kind === "thread") {
              return (
                <li key={key}>
                  <Link
                    to="/$environmentId/$threadId"
                    params={{ environmentId, threadId: evidence.reference }}
                    className="text-2xs text-accent-foreground underline underline-offset-2 hover:text-foreground"
                  >
                    {evidence.label}
                  </Link>
                </li>
              );
            }
            if (href?.kind === "workflow") {
              return (
                <li key={key}>
                  <Link
                    to="/workflows"
                    search={{ env: environmentId, run: evidence.reference }}
                    className="text-2xs text-accent-foreground underline underline-offset-2 hover:text-foreground"
                  >
                    {evidence.label}
                  </Link>
                </li>
              );
            }
            if (href?.kind === "url") {
              return (
                <li key={key}>
                  <a
                    href={evidence.reference}
                    target="_blank"
                    rel="noreferrer"
                    className="text-2xs text-accent-foreground underline underline-offset-2 hover:text-foreground"
                  >
                    {evidence.label}
                  </a>
                </li>
              );
            }
            return (
              <li key={key} className="text-2xs text-muted-foreground">
                {evidence.label}
              </li>
            );
          })}
        </ul>
      ) : null}
      {needsYou ? (
        <div className="flex items-center gap-2 pt-0.5">
          {isThreadApproval ? (
            <Link
              to="/$environmentId/$threadId"
              params={{
                environmentId,
                threadId:
                  report.resumeTarget.kind === "thread_approval"
                    ? report.resumeTarget.threadId
                    : "",
              }}
            >
              <Button size="sm" variant="outline">
                <T>Open thread</T>
              </Button>
            </Link>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={!canOperate}
              onClick={() => {
                void resume({ environmentId, input: { reportId: report.id } });
              }}
            >
              <RotateCcwIcon className="size-3.5" />
              <T>Resume run</T>
            </Button>
          )}
        </div>
      ) : null}
    </li>
  );
}

export function BotRunReportsPanel({
  environmentId,
  canOperate = true,
}: {
  readonly environmentId: EnvironmentId;
  readonly canOperate?: boolean;
}) {
  const messages = useMessages();
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.botRunReportsLive({ environmentId, input: {} }),
    messages,
  );
  const reports = query.data?.reports ?? [];
  if (reports.length === 0) {
    return (
      <section className="px-4 py-3" data-testid="bot-run-reports-panel">
        <h2 className="text-xs font-medium">{gt("Run reports")}</h2>
        <p className="pt-1 text-2xs text-muted-foreground">
          <T>
            No run reports yet. Reports appear here as bot, scheduled task and workflow runs finish.
          </T>
        </p>
      </section>
    );
  }
  return (
    <section className="px-4 py-3" data-testid="bot-run-reports-panel">
      <h2 className="pb-2 text-xs font-medium">{gt("Run reports")}</h2>
      <ul className="flex flex-col gap-2">
        {reports.map((report) => (
          <ReportRow
            key={report.id}
            report={report}
            environmentId={environmentId}
            canOperate={canOperate}
          />
        ))}
      </ul>
    </section>
  );
}

/** Reads the environment setting and mounts the panel only when reports are on. */
export function BotRunReportsGate({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const enabled = useEnvironmentSettings(
    environmentId,
    (settings) => settings.botRunReportsEnabled,
  );
  if (!enabled) return null;
  return <BotRunReportsPanel environmentId={environmentId} />;
}
