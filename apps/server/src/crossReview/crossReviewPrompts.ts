// What reviewers and the implementing agent read. Each prompt stands alone: a reviewer starts
// without the thread's history, and the implementer may have compacted it.
import type {
  CrossReviewDecision,
  CrossReviewFinding,
  CrossReviewReview,
  CrossReviewSeverity,
} from "@t3tools/contracts";

import { clip } from "./crossReviewLogic.ts";

// Room for findings in one message, well under the limit a turn's input may have.
const FINDINGS_BUDGET = 90_000;
const TASK_CONTEXT_BUDGET = 10_000;

export interface ReviewScopeFile {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
}

export interface ReviewScope {
  /** Where the change starts from, as a person reads it, such as "the start of this thread". */
  readonly baseLabel: string;
  /** A command a reviewer can run to see the whole change. */
  readonly diffCommand: string;
  readonly files: ReadonlyArray<ReviewScopeFile>;
  /** Changed files left out of `files` to keep the prompt short. */
  readonly omittedFiles: number;
  /** The unified diff, or null when it is too large to send. */
  readonly diff: string | null;
  /** Files whose content changed since the reviewer's last round. Absent in round 1. */
  readonly changedSinceLastReview?: ReadonlyArray<string>;
}

const SEVERITY_ORDER: ReadonlyArray<CrossReviewSeverity> = ["blocker", "major", "minor", "nit"];

const sortFindings = (findings: ReadonlyArray<CrossReviewFinding>) =>
  [...findings].sort(
    (left, right) => SEVERITY_ORDER.indexOf(left.severity) - SEVERITY_ORDER.indexOf(right.severity),
  );

const location = (finding: Pick<CrossReviewFinding, "file" | "line">) =>
  finding.file === undefined
    ? null
    : finding.line === undefined
      ? finding.file
      : `${finding.file}:${finding.line}`;

const fileList = (scope: ReviewScope) =>
  scope.files.length === 0
    ? "No files differ from the base."
    : [
        ...scope.files.map((file) => `- ${file.path} (+${file.additions} −${file.deletions})`),
        ...(scope.omittedFiles > 0 ? [`- …and ${scope.omittedFiles} more`] : []),
      ].join("\n");

const scopeSection = (scope: ReviewScope) => {
  const lines = [
    `The change runs from ${scope.baseLabel} to the files as they are now, including files not yet committed. See all of it with \`${scope.diffCommand}\`.`,
    "",
    fileList(scope),
  ];
  if (scope.changedSinceLastReview !== undefined) {
    lines.push(
      "",
      scope.changedSinceLastReview.length === 0
        ? "No file changed since your last review."
        : `Changed since your last review:\n${scope.changedSinceLastReview.map((path) => `- ${path}`).join("\n")}`,
    );
  }
  if (scope.diff === null)
    lines.push("", "The diff is too long to include here. Read it with the command above.");
  else lines.push("", "```diff", scope.diff, "```");
  return lines.join("\n");
};

const reviewRules = (folder: string | null) =>
  [
    "- Read the changed code and enough of what surrounds it to judge it. Read-only commands are fine: git diff, git log, searches, and type checks or tests that write nothing in this checkout.",
    "- Do not edit, create, delete, stage or commit any file, and do not run formatters or code generators. Another agent works in this checkout.",
    ...(folder === null ? [] : [`- Ignore ${folder}/. It holds review files, not the change.`]),
    "- Report what is actually wrong: bugs, missed cases, broken contracts between parts, security problems, missing tests for risky logic, and clear maintainability problems. Check each claim against the code before you report it.",
    "- Leave out praise, summaries of the change and matters of taste.",
    "- One finding per problem, at the file and line where it is.",
  ].join("\n");

const CLOSING =
  "Write your review as Markdown in your reply. Then submit the same findings as data. If you found nothing that should change, say so and submit an empty list.";

/** The user's requests in the thread, as reviewers read them: the first and the latest few. */
export const taskContextOf = (requests: ReadonlyArray<string>) => {
  const texts = requests.map((text) => text.trim()).filter((text) => text !== "");
  if (texts.length === 0) {
    return "The thread has no written request. Judge the change on its own.";
  }
  const picked = texts.length <= 4 ? texts : [texts[0]!, ...texts.slice(-3)];
  const each = Math.floor(TASK_CONTEXT_BUDGET / picked.length);
  return [
    "The user's requests in the thread, oldest first:",
    "",
    picked.map((text) => clip(text, each)).join("\n\n---\n\n"),
  ].join("\n");
};

export const firstReviewPrompt = (input: {
  readonly implementerLabel: string;
  readonly reviewerCount: number;
  readonly taskContext: string;
  readonly scope: ReviewScope;
  readonly reviewFolder: string | null;
}) =>
  [
    `You are reviewing work that another coding agent (${input.implementerLabel}) did in this repository${input.reviewerCount > 1 ? `, as one of ${input.reviewerCount} independent reviewers` : ""}. Find the real problems in the change. You do not fix them.`,
    "",
    "## What the change is for",
    input.taskContext,
    "",
    "## What to review",
    scopeSection(input.scope),
    "",
    "## How to review",
    reviewRules(input.reviewFolder),
    "",
    CLOSING,
  ].join("\n");

const auditRules = (folder: string | null, maxFindings: number) =>
  [
    "- Explore the whole project: its layout, entry points, the main flows, how the parts talk to each other, its tests and its build. `git ls-files` lists every tracked file.",
    "- Read-only commands are fine: searches, git log, and type checks or tests that write nothing in this checkout.",
    "- Do not edit, create, delete, stage or commit any file, and do not run formatters or code generators. Another agent works in this checkout.",
    ...(folder === null ? [] : [`- Ignore ${folder}/. It holds review files.`]),
    "- Report what is actually wrong or risky: bugs, missed cases, broken contracts between parts, security problems, data loss, performance traps, missing tests for risky logic, and clear maintainability problems. Check each claim against the code before you report it.",
    "- Leave out praise, summaries of the project and matters of taste.",
    `- One finding per problem, at the file and line where it is. Report at most ${maxFindings}, the most severe first.`,
  ].join("\n");

/** The first round of a full audit: the whole project as it is, not a change. */
export const firstAuditPrompt = (input: {
  readonly implementerLabel: string;
  readonly reviewerCount: number;
  readonly focus: string | undefined;
  readonly reviewFolder: string | null;
  readonly maxFindings: number;
}) =>
  [
    `You are auditing this repository from scratch${input.reviewerCount > 1 ? `, as one of ${input.reviewerCount} independent auditors` : ""}. Go through all of it in detail and find the real problems. You do not fix them; ${input.implementerLabel} weighs every finding afterwards and fixes the ones it agrees with.`,
    ...(input.focus === undefined
      ? []
      : ["", "## Where to look most closely", `The user asked: ${input.focus}`]),
    "",
    "## How to audit",
    auditRules(input.reviewFolder, input.maxFindings),
    "",
    CLOSING,
  ].join("\n");

export interface DecidedFinding {
  readonly finding: CrossReviewFinding;
  /** Absent when the implementer gave none, or the user held the finding back. */
  readonly decision?: CrossReviewDecision;
  readonly heldBack?: boolean;
}

const decisionLine = ({ finding, decision, heldBack }: DecidedFinding) => {
  const head = `- ${finding.id} (${finding.severity}) "${finding.title}"`;
  if (heldBack === true) return `${head}: the user did not send it to the implementer.`;
  if (decision === undefined) return `${head}: no decision was given.`;
  return `${head}: ${decision.decision}. ${decision.reason}`.trimEnd();
};

export const followUpReviewPrompt = (input: {
  readonly round: number;
  readonly implementerLabel: string;
  readonly ownFindings: ReadonlyArray<DecidedFinding>;
  readonly otherFindingsApplied: boolean;
  readonly scope: ReviewScope;
  readonly reviewFolder: string | null;
}) =>
  [
    `Round ${input.round}. ${input.implementerLabel} went through the last round's findings and changed the code.`,
    "",
    "## What happened to your findings",
    input.ownFindings.length === 0
      ? "You reported no findings last round."
      : input.ownFindings.map(decisionLine).join("\n"),
    ...(input.otherFindingsApplied
      ? [
          "",
          "Findings from other reviewers were applied too, so code you did not flag may have changed.",
        ]
      : []),
    "",
    "## What to review now",
    scopeSection(input.scope),
    "",
    "## How to review",
    "Check that the accepted fixes are correct and complete, and look for problems the new changes introduced. Do not report a fixed finding again. Raise a rejected or deferred finding again only if its reason is wrong and you can show why.",
    reviewRules(input.reviewFolder),
    "",
    CLOSING,
  ].join("\n");

export interface AttributedFinding {
  readonly finding: CrossReviewFinding;
  readonly reviewerLabel: string;
}

const findingBlock = ({ finding, reviewerLabel }: AttributedFinding, room: number) => {
  const where = location(finding);
  return [
    `### ${finding.id} · ${finding.severity}${where === null ? "" : ` · \`${where}\``} · ${reviewerLabel}`,
    `**${finding.title}**`,
    "",
    clip(finding.detail, Math.floor((room * 2) / 3)),
    ...(finding.suggestion === undefined || finding.suggestion.trim() === ""
      ? []
      : ["", `Suggestion: ${clip(finding.suggestion, Math.floor(room / 3))}`]),
  ].join("\n");
};

const findingsSection = (findings: ReadonlyArray<AttributedFinding>) => {
  const room = Math.max(600, Math.floor(FINDINGS_BUDGET / Math.max(1, findings.length)));
  const byId = new Map(findings.map((entry) => [entry.finding.id, entry]));
  return sortFindings(findings.map((entry) => entry.finding))
    .map((finding) => findingBlock(byId.get(finding.id)!, room))
    .join("\n\n");
};

export const applyPrompt = (input: {
  readonly round: number;
  readonly audit: boolean;
  readonly reviewerLabels: ReadonlyArray<string>;
  readonly findings: ReadonlyArray<AttributedFinding>;
  readonly note: string | undefined;
}) =>
  [
    input.audit && input.round === 1
      ? `Full audit, round 1: ${input.reviewerLabels.join(", ")} audited the whole project and reported ${input.findings.length} ${input.findings.length === 1 ? "finding" : "findings"}.`
      : `${input.audit ? "Full audit" : "Cross-review"}, round ${input.round}: ${input.reviewerLabels.join(", ")} reviewed the changes in this thread and reported ${input.findings.length} ${input.findings.length === 1 ? "finding" : "findings"}.`,
    "",
    "Reviewers can be wrong. Check each finding against the code before you act on it:",
    "- Fix the ones that are real problems.",
    "- Reject the ones that are wrong or not worth changing, and say why. The reviewer reads your reason.",
    input.audit
      ? "- Defer the ones that are real but too large or risky to fix here, and say why."
      : "- Defer the ones that are real but outside this change, and say why.",
    "Several reviewers may report the same problem. Fix it once and accept each of them.",
    ...(input.note === undefined || input.note.trim() === ""
      ? []
      : ["", `Note from the user: ${input.note.trim()}`]),
    "",
    "## Findings",
    "",
    findingsSection(input.findings),
    "",
    "When you are done, give a decision for every finding.",
  ].join("\n");

export const missingReportPrompt =
  "Your review is not finished until you submit it as data. Submit your findings now, as the instructions above describe, or an empty list if you found nothing that should change.";

export const missingResponsePrompt =
  "Give your decision on every finding from this cross-review round now, as the instructions above describe.";

/** The review file: the reviewer's own write-up, or its findings when it wrote none. */
export const reviewFileMarkdown = (input: {
  readonly audit: boolean;
  readonly threadTitle: string;
  readonly round: number;
  readonly review: Pick<CrossReviewReview, "label" | "modelSelection" | "verdict" | "summary">;
  readonly findings: ReadonlyArray<CrossReviewFinding>;
  readonly reply: string;
  readonly reviewedAt: string;
}) =>
  [
    `# ${input.audit ? "Full audit" : "Cross-review"}: ${input.threadTitle}`,
    "",
    `- Round: ${input.round}`,
    `- Reviewer: ${input.review.label} (${input.review.modelSelection.model})`,
    ...(input.review.verdict === undefined ? [] : [`- Verdict: ${input.review.verdict}`]),
    `- Date: ${input.reviewedAt}`,
    "",
    input.reply.trim() !== ""
      ? input.reply.trim()
      : [
          input.review.summary ?? "",
          "",
          input.findings.length === 0
            ? "No findings."
            : findingsSection(
                input.findings.map((finding) => ({ finding, reviewerLabel: input.review.label })),
              ),
        ].join("\n"),
    "",
  ].join("\n");
