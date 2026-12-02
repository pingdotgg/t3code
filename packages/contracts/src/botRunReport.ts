/**
 * Structured run result reports for bot, scheduled task, and workflow runs.
 * Reports are plain data: classification and notification rules are pure
 * helpers here, persistence and delivery live in the server service.
 */
import * as Schema from "effect/Schema";

import { IsoDateTime, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { BotId } from "./bot.ts";

export const BotRunReportOutcome = Schema.Literals([
  "delivered",
  "nothing_new",
  "needs_you",
  "failed",
]);
export type BotRunReportOutcome = typeof BotRunReportOutcome.Type;

export const BotRunReportSourceKind = Schema.Literals(["scheduled_task", "workflow", "bot"]);
export type BotRunReportSourceKind = typeof BotRunReportSourceKind.Type;

export const BotRunReportEvidence = Schema.Struct({
  label: TrimmedNonEmptyString,
  kind: Schema.Literals(["thread", "workflow_run", "file", "pull_request", "issue", "url", "note"]),
  reference: TrimmedNonEmptyString,
  detail: Schema.optionalKey(Schema.String),
});
export type BotRunReportEvidence = typeof BotRunReportEvidence.Type;

export const BotRunReportResumeTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("workflow_question"),
    runId: TrimmedNonEmptyString,
    questionName: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    kind: Schema.Literal("workflow_paused"),
    runId: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    kind: Schema.Literal("thread_approval"),
    threadId: ThreadId,
    requestId: Schema.optionalKey(Schema.String),
  }),
]);
export type BotRunReportResumeTarget = typeof BotRunReportResumeTarget.Type;

export const BotRunReport = Schema.Struct({
  id: TrimmedNonEmptyString,
  dedupeKey: TrimmedNonEmptyString,
  sourceKind: BotRunReportSourceKind,
  sourceId: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  outcome: BotRunReportOutcome,
  summary: Schema.String,
  botId: Schema.optionalKey(BotId),
  projectId: Schema.optionalKey(ProjectId),
  threadId: Schema.optionalKey(ThreadId),
  workflowRunId: Schema.optionalKey(Schema.String),
  scheduledTaskId: Schema.optionalKey(Schema.String),
  resumeTarget: Schema.optionalKey(BotRunReportResumeTarget),
  evidence: Schema.Array(BotRunReportEvidence),
  notifiedAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type BotRunReport = typeof BotRunReport.Type;

export const BotRunReportListInput = Schema.Struct({
  botId: Schema.optionalKey(BotId),
  projectId: Schema.optionalKey(ProjectId),
  limit: Schema.optionalKey(Schema.Number),
});
export type BotRunReportListInput = typeof BotRunReportListInput.Type;

export const BotRunReportListResult = Schema.Struct({
  reports: Schema.Array(BotRunReport),
});
export type BotRunReportListResult = typeof BotRunReportListResult.Type;

export const BotRunReportPublishInput = Schema.Struct({
  dedupeKey: TrimmedNonEmptyString,
  sourceKind: BotRunReportSourceKind,
  sourceId: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  outcome: BotRunReportOutcome,
  summary: Schema.String,
  botId: Schema.optionalKey(BotId),
  projectId: Schema.optionalKey(ProjectId),
  threadId: Schema.optionalKey(ThreadId),
  workflowRunId: Schema.optionalKey(Schema.String),
  scheduledTaskId: Schema.optionalKey(Schema.String),
  resumeTarget: Schema.optionalKey(BotRunReportResumeTarget),
  evidence: Schema.optionalKey(Schema.Array(BotRunReportEvidence)),
  occurredAt: Schema.optionalKey(IsoDateTime),
});
export type BotRunReportPublishInput = typeof BotRunReportPublishInput.Type;

export const BotRunReportPublishResult = Schema.Struct({
  report: BotRunReport,
  deduped: Schema.Boolean,
});
export type BotRunReportPublishResult = typeof BotRunReportPublishResult.Type;

export const BotRunReportResumeInput = Schema.Struct({
  reportId: TrimmedNonEmptyString,
  choice: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
});
export type BotRunReportResumeInput = typeof BotRunReportResumeInput.Type;

export const BotRunReportResumeResult = Schema.Struct({
  resumed: Schema.Boolean,
  runId: Schema.optionalKey(Schema.String),
  threadId: Schema.optionalKey(ThreadId),
});
export type BotRunReportResumeResult = typeof BotRunReportResumeResult.Type;

export class BotRunReportError extends Schema.TaggedError<BotRunReportError>()(
  "BotRunReportError",
  { message: Schema.String, cause: Schema.optionalKey(Schema.Unknown) },
) {}

const RUN_RESULT_MARKER =
  /<!--\s*simplycode:run-result\s*\{[^}]*"outcome"\s*:\s*"(delivered|nothing_new|needs_you|failed)"[^}]*\}\s*-->/i;
const NOTHING_NEW_LINE = /^\s*(\[nothing_new\]|OUTCOME:\s*NOTHING_NEW)\s*$/im;

export function classifyRunOutcomeFromOutput(output: {
  readonly text?: string | null;
  readonly workflowStatus?: string;
  readonly workflowResult?: unknown;
}): BotRunReportOutcome {
  const status = output.workflowStatus;
  if (status === "paused") return "needs_you";
  if (status === "stopped" || status === "cancelled") return "failed";
  if (status === "skipped") return "nothing_new";
  const result = output.workflowResult;
  if (typeof result === "object" && result !== null) {
    const record = result as Record<string, unknown>;
    if (record.outcome === "nothing_new" || record.nothingNew === true) return "nothing_new";
    if (record.outcome === "needs_you") return "needs_you";
    if (record.outcome === "failed") return "failed";
  }
  const text = output.text ?? "";
  const marker = RUN_RESULT_MARKER.exec(text);
  if (marker !== null) {
    return marker[1]!.toLowerCase() as BotRunReportOutcome;
  }
  if (NOTHING_NEW_LINE.test(text)) return "nothing_new";
  return "delivered";
}

export function shouldNotifyForRunReport(
  report: Pick<BotRunReport, "outcome" | "notifiedAt">,
): boolean {
  if (report.notifiedAt !== null) return false;
  return report.outcome !== "nothing_new";
}

const OUTCOME_TITLES: Record<BotRunReportOutcome, string> = {
  delivered: "Delivered",
  nothing_new: "Nothing new",
  needs_you: "Needs you",
  failed: "Failed",
};

export function formatRunReportNotification(report: BotRunReport): string {
  const lines = [`SimplyCode \u00b7 ${OUTCOME_TITLES[report.outcome]}`, report.title];
  if (report.summary.trim() !== "") {
    lines.push(report.summary.trim());
  }
  for (const evidence of report.evidence.slice(0, 5)) {
    lines.push(`${evidence.label}: ${evidence.reference}`);
  }
  if (report.workflowRunId !== undefined) {
    lines.push(`Run: ${report.workflowRunId}`);
  } else if (report.threadId !== undefined) {
    lines.push(`Thread: ${report.threadId}`);
  }
  return lines.join("\n");
}
