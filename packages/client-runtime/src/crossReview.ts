import { mFallback, msg, part as gtPart, plural } from "gt-i18n";
import type { M } from "gt-i18n";
import type {
  CrossReviewDecision,
  CrossReviewDecisionKind,
  CrossReviewFinding,
  CrossReviewLoop,
  CrossReviewRound,
  CrossReviewSeverity,
} from "@t3tools/contracts";

import { formatConjunctionList } from "./listFormat.ts";

const CROSS_REVIEW_SEVERITIES: ReadonlyArray<CrossReviewSeverity> = [
  "blocker",
  "major",
  "minor",
  "nit",
];

export interface CrossReviewTally {
  readonly findings: number;
  readonly accepted: number;
  readonly rejected: number;
  readonly deferred: number;
  readonly notSent: number;
}

const EMPTY_TALLY: CrossReviewTally = {
  findings: 0,
  accepted: 0,
  rejected: 0,
  deferred: 0,
  notSent: 0,
};

function crossReviewRoundFindings(round: Pick<CrossReviewRound, "reviews">) {
  return round.reviews.flatMap((review) =>
    review.findings.map((finding) => ({ finding, reviewerLabel: review.label })),
  );
}

export function sortCrossReviewFindings<T extends { readonly finding: CrossReviewFinding }>(
  entries: ReadonlyArray<T>,
): ReadonlyArray<T> {
  return [...entries].sort(
    (left, right) =>
      CROSS_REVIEW_SEVERITIES.indexOf(left.finding.severity) -
      CROSS_REVIEW_SEVERITIES.indexOf(right.finding.severity),
  );
}

export function crossReviewDecision(
  round: Pick<CrossReviewRound, "apply">,
  findingId: string,
): CrossReviewDecision | undefined {
  return round.apply?.decisions.find((decision) => decision.findingId === findingId);
}

function crossReviewRoundTally(round: CrossReviewRound): CrossReviewTally {
  const count = (kind: CrossReviewDecisionKind) =>
    round.apply?.decisions.filter((decision) => decision.decision === kind).length ?? 0;
  return {
    findings: crossReviewRoundFindings(round).length,
    accepted: count("accepted"),
    rejected: count("rejected"),
    deferred: count("deferred"),
    notSent: round.apply?.excludedFindingIds.length ?? 0,
  };
}

function crossReviewLoopTally(loop: Pick<CrossReviewLoop, "rounds">): CrossReviewTally {
  return loop.rounds.map(crossReviewRoundTally).reduce(
    (total, round) => ({
      findings: total.findings + round.findings,
      accepted: total.accepted + round.accepted,
      rejected: total.rejected + round.rejected,
      deferred: total.deferred + round.deferred,
      notSent: total.notSent + round.notSent,
    }),
    EMPTY_TALLY,
  );
}

/** The loop a thread shows: its newest. Loops arrive oldest first. */
export function latestCrossReviewLoop(
  loops: ReadonlyArray<CrossReviewLoop> | null | undefined,
): CrossReviewLoop | null {
  return loops?.at(-1) ?? null;
}

const location = (finding: CrossReviewFinding) =>
  finding.file === undefined
    ? ""
    : ` · \`${finding.line === undefined ? finding.file : `${finding.file}:${finding.line}`}\``;

const isAudit = (loop: CrossReviewLoop) => loop.config.scope === "project";

/** The whole loop as Markdown, to paste into an issue, a pull request or another agent. */
export function crossReviewLoopMarkdown(loop: CrossReviewLoop, threadTitle?: string): string {
  const kind = isAudit(loop) ? "Full audit" : "Cross-review";
  const lines = [`# ${kind}${threadTitle ? `: ${threadTitle}` : ""}`, ""];
  lines.push(
    `Implementer: ${loop.implementer.label} (${loop.implementer.modelSelection.model})`,
    `Reviewers: ${loop.rounds[0]?.reviews.map((review) => review.label).join(", ") ?? ""}`,
    ...(loop.endReason === undefined ? [] : [`Outcome: ${loop.endReason.replaceAll("_", " ")}`]),
    "",
  );
  for (const round of loop.rounds) {
    lines.push(`## Round ${round.number}`, "");
    for (const review of round.reviews) {
      lines.push(
        `### ${review.label}${review.verdict === undefined ? "" : ` · ${review.verdict.replaceAll("_", " ")}`}`,
      );
      if (review.failure !== undefined) lines.push("", `Failed: ${review.failure}`);
      if (review.summary !== undefined && review.summary.trim() !== "") {
        lines.push("", review.summary.trim());
      }
      lines.push("");
      for (const finding of review.findings) {
        const decision = crossReviewDecision(round, finding.id);
        lines.push(
          `- **${finding.id}** · ${finding.severity}${location(finding)} · ${finding.title}`,
          ...finding.detail
            .trim()
            .split("\n")
            .map((line) => `  ${line}`),
          ...(finding.suggestion === undefined ? [] : [`  Suggestion: ${finding.suggestion}`]),
          ...(decision === undefined
            ? round.apply?.excludedFindingIds.includes(finding.id) === true
              ? ["  → Not sent"]
              : []
            : [`  → ${decision.decision}: ${decision.reason}`]),
        );
      }
      if (review.findings.length > 0) lines.push("");
    }
    if (round.apply?.summary !== undefined && round.apply.summary.trim() !== "") {
      lines.push(`**${loop.implementer.label}:** ${round.apply.summary.trim()}`, "");
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export type CrossReviewTone = "working" | "attention" | "done" | "problem";

/** One line about a loop, the same on every client: what it is doing or how it ended. */
export interface CrossReviewStatus {
  readonly tone: CrossReviewTone;
  readonly title: string;
  readonly detail: string | null;
}

const findingCount = (count: number, resolve: M) =>
  resolve(
    msg`${plural(
      { count },
      {
        "=0": "No findings",
        one: gtPart`${{ count }} finding`,
        other: gtPart`${{ count }} findings`,
      },
    )}`,
  );

const tallyLine = (tally: CrossReviewTally, locale: string, resolve: M) => {
  const { accepted, rejected, deferred, notSent } = tally;
  // English never inflects these; the plural lets other languages agree with the count.
  const decisions = [
    accepted === 0
      ? null
      : resolve(
          msg`${plural({ count: accepted }, { other: gtPart`${{ count: accepted }} accepted` })}`,
        ),
    rejected === 0
      ? null
      : resolve(
          msg`${plural({ count: rejected }, { other: gtPart`${{ count: rejected }} rejected` })}`,
        ),
    deferred === 0
      ? null
      : resolve(
          msg`${plural({ count: deferred }, { other: gtPart`${{ count: deferred }} deferred` })}`,
        ),
    notSent === 0
      ? null
      : resolve(
          msg`${plural({ count: notSent }, { other: gtPart`${{ count: notSent }} not sent` })}`,
        ),
  ].filter((part) => part !== null);
  const findings = findingCount(tally.findings, resolve);
  return decisions.length === 0
    ? findings
    : resolve(
        msg`${{ findings }}: ${{ decisions: formatConjunctionList(decisions, locale, resolve) }}`,
      );
};

const roundTitle = (loop: CrossReviewLoop, round: number, resolve: M) => {
  const rounds = loop.config.maxRounds;
  if (isAudit(loop)) {
    return rounds === "untilClean"
      ? resolve(msg`Full audit, round ${{ round }}`)
      : resolve(msg`Full audit, round ${{ round }} of ${{ rounds }}`);
  }
  return rounds === "untilClean"
    ? resolve(msg`Cross-review, round ${{ round }}`)
    : resolve(msg`Cross-review, round ${{ round }} of ${{ rounds }}`);
};

export function crossReviewStatus(
  loop: CrossReviewLoop,
  locale = "en",
  resolve: M = mFallback,
): CrossReviewStatus {
  const round = loop.rounds.at(-1);
  const names = (labels: ReadonlyArray<string>) => formatConjunctionList(labels, locale, resolve);
  switch (loop.phase) {
    case "waiting_for_thread":
      return {
        tone: "working",
        title: roundTitle(loop, loop.rounds.length + 1, resolve),
        detail: resolve(msg("Starts when the agent finishes its turn")),
      };
    case "reviewing": {
      const pending = (round?.reviews ?? [])
        .filter((review) => review.status === "starting" || review.status === "running")
        .map((review) => review.label);
      return {
        tone: "working",
        title: roundTitle(loop, round?.number ?? 1, resolve),
        detail:
          pending.length === 0
            ? resolve(msg("Collecting the reviews"))
            : isAudit(loop) && round?.number === 1
              ? resolve(msg`${{ reviewers: names(pending) }} auditing the project`)
              : resolve(msg`${{ reviewers: names(pending) }} reviewing`),
      };
    }
    case "awaiting_send": {
      const reviewers = (round?.reviews ?? []).map((review) => review.label);
      return {
        tone: "attention",
        title: resolve(msg`Round ${{ round: round?.number ?? 1 }} reviews are in`),
        detail: resolve(
          msg`${{ findings: findingCount(round === undefined ? 0 : crossReviewRoundFindings(round).length, resolve) }} from ${{ reviewers: names(reviewers) }}`,
        ),
      };
    }
    case "applying":
      return {
        tone: "working",
        title: roundTitle(loop, round?.number ?? 1, resolve),
        detail: resolve(msg`${{ agent: loop.implementer.label }} is working through the findings`),
      };
    case "awaiting_next_round":
      return {
        tone: "attention",
        title: resolve(msg`Round ${{ round: round?.number ?? 1 }} applied`),
        detail:
          round === undefined ? null : tallyLine(crossReviewRoundTally(round), locale, resolve),
      };
    case "finished":
      return finishedStatus(loop, locale, resolve);
  }
}

function finishedStatus(loop: CrossReviewLoop, locale: string, resolve: M): CrossReviewStatus {
  const tally = tallyLine(crossReviewLoopTally(loop), locale, resolve);
  const rounds = loop.rounds.length;
  const audit = isAudit(loop);
  const reviewed = loop.rounds.some((round) =>
    round.reviews.some((review) => review.verdict !== undefined),
  );
  const agent = loop.implementer.label;
  switch (loop.endReason) {
    case "nothing_to_review":
      return {
        tone: "done",
        title:
          rounds === 0
            ? resolve(msg("Cross-review done: no changes to review"))
            : audit
              ? resolve(msg("Full audit done: nothing changed since the last round"))
              : resolve(msg("Cross-review done: nothing changed since the last round")),
        detail: rounds === 0 ? null : tally,
      };
    case "approved":
      return {
        tone: "done",
        title: audit
          ? resolve(msg("Full audit done: auditors found nothing new"))
          : resolve(msg("Cross-review done: reviewers found nothing new")),
        detail: rounds === 1 ? null : tally,
      };
    case "nothing_accepted":
      return {
        tone: "done",
        title: audit
          ? resolve(msg`Full audit done: ${{ agent }} changed nothing`)
          : resolve(msg`Cross-review done: ${{ agent }} changed nothing`),
        detail: tally,
      };
    case "max_rounds":
      return {
        tone: "done",
        title: audit
          ? resolve(
              msg`Full audit done after ${plural(
                { rounds },
                { one: gtPart`${{ rounds }} round`, other: gtPart`${{ rounds }} rounds` },
              )}`,
            )
          : resolve(
              msg`Cross-review done after ${plural(
                { rounds },
                { one: gtPart`${{ rounds }} round`, other: gtPart`${{ rounds }} rounds` },
              )}`,
            ),
        detail: tally,
      };
    case "stopped":
      return {
        tone: "done",
        title: audit ? resolve(msg("Full audit stopped")) : resolve(msg("Cross-review stopped")),
        detail: reviewed ? tally : null,
      };
    case "reviewers_failed":
      return {
        tone: "problem",
        title: audit
          ? resolve(msg("Full audit stopped: no audit came back"))
          : resolve(msg("Cross-review stopped: no review came back")),
        detail: loop.endDetail ?? null,
      };
    case "failed":
      return {
        tone: "problem",
        title: audit ? resolve(msg("Full audit failed")) : resolve(msg("Cross-review failed")),
        detail: loop.endDetail ?? null,
      };
    case "finished_by_user":
    case undefined:
      return {
        tone: "done",
        title: audit ? resolve(msg("Full audit done")) : resolve(msg("Cross-review done")),
        detail: reviewed ? tally : null,
      };
  }
}
