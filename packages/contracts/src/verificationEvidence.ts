// Verification-with-evidence contracts: the resolved verdict report and the
// deterministic-check shapes shared by the verified pipeline workflow and the
// UI that renders its result. Pure logic only; nothing here runs anything.
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { BotId, TeamId } from "./bot.ts";

export const VerificationVerdict = Schema.Literals(["verified", "unconfirmed", "failed"]);
export type VerificationVerdict = typeof VerificationVerdict.Type;

export const DeterministicCheckSpec = Schema.Struct({
  name: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
});
export type DeterministicCheckSpec = typeof DeterministicCheckSpec.Type;

export const DeterministicCheckResult = Schema.Struct({
  name: TrimmedNonEmptyString,
  command: Schema.String,
  status: Schema.Literals(["passed", "failed", "skipped", "error"]),
  exitCode: Schema.NullOr(Schema.Int),
  summary: Schema.String,
});
export type DeterministicCheckResult = typeof DeterministicCheckResult.Type;

export const VerificationEvidenceItem = Schema.Struct({
  label: TrimmedNonEmptyString,
  kind: Schema.Literals(["source", "artifact", "check", "finding"]),
  reference: Schema.String,
  detail: Schema.optionalKey(Schema.String),
});
export type VerificationEvidenceItem = typeof VerificationEvidenceItem.Type;

export const VerificationReport = Schema.Struct({
  verdict: VerificationVerdict,
  summary: Schema.String,
  deterministicChecks: Schema.Array(DeterministicCheckResult),
  findings: Schema.Array(Schema.String),
  evidence: Schema.Array(VerificationEvidenceItem),
  checkerSkippedReason: Schema.optionalKey(Schema.String),
});
export type VerificationReport = typeof VerificationReport.Type;

export const isVerificationReport = Schema.is(VerificationReport);

/** Check runs that conclusively disprove the work, whatever the checker says. */
const conclusiveCheck = (check: DeterministicCheckResult) =>
  check.status === "failed" || check.status === "error";

/**
 * The one place verdicts are decided. A failed or errored deterministic check
 * is physical evidence and overrides every model verdict; a checker that could
 * not run caps the verdict at unconfirmed.
 */
export const resolveVerificationVerdict = (input: {
  readonly deterministicChecks: ReadonlyArray<DeterministicCheckResult>;
  readonly checkerVerdict: VerificationVerdict | null;
  readonly checkerFindings: ReadonlyArray<string>;
  readonly checkerSummary: string;
  readonly checkerEvidence: ReadonlyArray<VerificationEvidenceItem>;
  readonly checkerSkippedReason?: string;
}): VerificationReport => {
  const failing = input.deterministicChecks.filter(conclusiveCheck);
  const failingFindings = failing.map(
    (check) =>
      `Deterministic check "${check.name}" ${check.status === "error" ? "errored" : "failed"}${check.summary.trim().length > 0 ? `: ${check.summary.trim()}` : "."}`,
  );
  const failingEvidence: Array<VerificationEvidenceItem> = failing.map((check) => ({
    label: check.name,
    kind: "check",
    reference: check.command,
    ...(check.summary.trim().length > 0 ? { detail: check.summary.trim() } : {}),
  }));

  const findings = [...failingFindings, ...input.checkerFindings];
  const evidence = [...failingEvidence, ...input.checkerEvidence];

  let verdict: VerificationVerdict;
  if (failing.length > 0) {
    verdict = "failed";
  } else if (input.checkerVerdict === null) {
    verdict = "unconfirmed";
  } else {
    verdict = input.checkerVerdict;
  }

  const summary =
    input.checkerSummary.trim().length > 0
      ? input.checkerSummary.trim()
      : verdict === "failed" && failing.length > 0
        ? failingFindings.join(" ")
        : verdict === "unconfirmed"
          ? "The checker could not confirm this work."
          : "Verified.";

  return {
    verdict,
    summary,
    deterministicChecks: [...input.deterministicChecks],
    findings,
    evidence,
    ...(input.checkerSkippedReason !== undefined && input.checkerSkippedReason.trim().length > 0
      ? { checkerSkippedReason: input.checkerSkippedReason.trim() }
      : {}),
  };
};

/**
 * The two-stage verification pipeline draft: a work stage that must produce an
 * exact artifact with cited sources, then a review stage on a separate bot
 * that checks it and returns a verdict with evidence.
 */
export const buildVerificationPipelineTemplate = (input: {
  readonly teamId: TeamId;
  readonly workerBotId: BotId;
  readonly checkerBotId: BotId;
  readonly name?: string;
}): {
  readonly teamId: TeamId;
  readonly name: string;
  readonly description: string;
  readonly stages: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly botId: BotId;
    readonly kind: "work" | "review";
    readonly instructions: string;
    readonly onFail?: string;
  }>;
} => ({
  teamId: input.teamId,
  name: input.name ?? "Verified work",
  description:
    "Work is only reported as done after deterministic checks and an independent checker confirm it, with evidence.",
  stages: [
    {
      id: "work",
      name: "Work",
      botId: input.workerBotId,
      kind: "work",
      instructions: [
        "Do the task. When you finish, submit:",
        "- summary: what you did",
        "- artifact: the exact produced artifact (diff, file contents, command output) so the checker never has to guess",
        "- sources: every source you relied on, cited exactly",
        "If nothing new is true compared to what was asked, say so instead of claiming completion.",
      ].join("\n"),
    },
    {
      id: "verify",
      name: "Verify",
      botId: input.checkerBotId,
      kind: "review",
      instructions: [
        "You are the independent checker. You did not do this work.",
        "Compare the original request, the cited sources, the exact produced artifact, and the deterministic check results.",
        "Submit verdict, summary, findings and evidence:",
        '- verdict "verified" only when the evidence proves the work is done and correct',
        '- verdict "unconfirmed" when you cannot tell, with what is missing as findings',
        '- verdict "failed" when the evidence disproves it, with each concrete problem as one finding',
        "Cite concrete evidence items: label, kind (source, artifact, check or finding) and reference. Never claim verification without them.",
      ].join("\n"),
      onFail: "work",
    },
  ],
});
