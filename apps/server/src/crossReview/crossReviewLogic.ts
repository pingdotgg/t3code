import {
  CROSS_REVIEW_ROUND_CEILING,
  CrossReviewSeverity,
  type CrossReviewApply,
  type CrossReviewDecision,
  type CrossReviewEndReason,
  type CrossReviewFinding,
  type CrossReviewLoop,
  type CrossReviewMaxRounds,
  type CrossReviewReport,
  type CrossReviewResponse,
  type CrossReviewReview,
  type CrossReviewRound,
  type ModelSelection,
} from "@t3tools/contracts";

export const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;

const roundLimit = (maxRounds: CrossReviewMaxRounds): number =>
  maxRounds === "untilClean" ? CROSS_REVIEW_ROUND_CEILING : maxRounds;

/** One short, distinct prefix per reviewer label, so finding ids read as C1, A2, CL3. */
export const findingPrefixes = (labels: ReadonlyArray<string>): ReadonlyArray<string> => {
  const taken = new Set<string>();
  return labels.map((label, index) => {
    const letters = label.replace(/[^A-Za-z]/g, "").toUpperCase();
    for (let length = 1; length <= Math.min(3, letters.length); length += 1) {
      const candidate = letters.slice(0, length);
      if (!taken.has(candidate)) {
        taken.add(candidate);
        return candidate;
      }
    }
    const fallback = `R${index + 1}`;
    taken.add(fallback);
    return fallback;
  });
};

export const reviewerKeys = (selections: ReadonlyArray<ModelSelection>): ReadonlyArray<string> => {
  const seen = new Map<string, number>();
  return selections.map((selection) => {
    const base = `${selection.instanceId}:${selection.model}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return count === 1 ? base : `${base}#${count}`;
  });
};

const findingCount = (loop: Pick<CrossReviewLoop, "rounds">, reviewerKey: string) =>
  loop.rounds
    .flatMap((round) => round.reviews)
    .filter((review) => review.reviewerKey === reviewerKey)
    .reduce((total, review) => total + review.findings.length, 0);

export const MAX_FINDINGS_PER_REVIEW = 40;

/** Ids keep counting across rounds, so a finding is never confused with an earlier one. */
export const assignFindingIds = (
  loop: Pick<CrossReviewLoop, "rounds">,
  review: Pick<CrossReviewReview, "reviewerKey" | "findingPrefix">,
  report: CrossReviewReport,
): ReadonlyArray<CrossReviewFinding> => {
  const start = findingCount(loop, review.reviewerKey);
  // Every loop update carries all its findings to each watching client, so a runaway list is cut.
  const kept = [...report.findings]
    .sort(
      (left, right) =>
        CrossReviewSeverity.literals.indexOf(left.severity) -
        CrossReviewSeverity.literals.indexOf(right.severity),
    )
    .slice(0, MAX_FINDINGS_PER_REVIEW);
  return kept.map((finding, index) => ({
    id: `${review.findingPrefix}${start + index + 1}`,
    severity: finding.severity,
    title: finding.title.trim() === "" ? "Untitled finding" : clip(finding.title.trim(), 300),
    ...(finding.file === undefined || finding.file.trim() === ""
      ? {}
      : { file: finding.file.trim() }),
    ...(finding.line === undefined || finding.line < 1 ? {} : { line: finding.line }),
    detail: clip(finding.detail, 6_000),
    ...(finding.suggestion === undefined || finding.suggestion.trim() === ""
      ? {}
      : { suggestion: clip(finding.suggestion, 3_000) }),
  }));
};

const roundFindings = (round: Pick<CrossReviewRound, "reviews">) =>
  round.reviews.flatMap((review) =>
    review.findings.map((finding) => ({ finding, reviewerLabel: review.label })),
  );

export const sentFindings = (round: CrossReviewRound) => {
  const excluded = new Set(round.apply?.excludedFindingIds ?? []);
  return roundFindings(round).filter(({ finding }) => !excluded.has(finding.id));
};

/** Keeps one decision per finding that was sent, in the order the findings were. */
export const normalizeDecisions = (
  sent: ReadonlyArray<Pick<CrossReviewFinding, "id">>,
  response: CrossReviewResponse,
): ReadonlyArray<CrossReviewDecision> => {
  const byId = new Map<string, CrossReviewDecision>();
  for (const decision of response.decisions) {
    const id = decision.findingId.trim().toUpperCase();
    if (!byId.has(id))
      byId.set(id, { ...decision, findingId: id, reason: clip(decision.reason, 2_000) });
  }
  return sent.flatMap((finding) => {
    const decision = byId.get(finding.id.toUpperCase());
    return decision === undefined ? [] : [{ ...decision, findingId: finding.id }];
  });
};

/** How a round ends once every reviewer is done: on to the implementer, or the loop is over. */
export const afterReviews = (
  round: Pick<CrossReviewRound, "reviews">,
): { readonly end: CrossReviewEndReason } | { readonly end: null } => {
  const finished = round.reviews.filter((review) => review.status === "completed");
  if (finished.length === 0) return { end: "reviewers_failed" };
  return finished.every((review) => review.findings.length === 0)
    ? { end: "approved" }
    : { end: null };
};

/** How a loop goes on once the implementer answered a round. */
export const afterApply = (
  loop: Pick<CrossReviewLoop, "config">,
  round: Pick<CrossReviewRound, "number">,
  apply: Pick<CrossReviewApply, "decisions" | "unchanged">,
): CrossReviewEndReason | null => {
  const accepted = apply.decisions.some((decision) => decision.decision === "accepted");
  if (!accepted || apply.unchanged === true) return "nothing_accepted";
  if (round.number >= roundLimit(loop.config.maxRounds)) return "max_rounds";
  return null;
};
