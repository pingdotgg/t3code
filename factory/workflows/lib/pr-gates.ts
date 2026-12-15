export type GateFamily =
  | "claude"
  | "grok"
  | "opencode"
  | "codex"
  | "copilot"
  | "antigravity-claude";

export type GateVerdict = "pass" | "fail" | "pending";
export type GateCheck = "pass" | "fail" | "pending" | "not-needed";

export interface FactoryGateComment {
  readonly builder: GateFamily | null;
  readonly reviewer: GateFamily | null;
  readonly verdict: GateVerdict;
  readonly security: "pass" | "block" | "pending" | "not-needed";
  readonly design: GateCheck;
  readonly qa: GateCheck;
  readonly spine: boolean;
  readonly sameFamily: boolean | null;
}

type CommentRow = Readonly<Record<string, unknown>>;

const isRow = (value: unknown): value is CommentRow => typeof value === "object" && value !== null;

const FAMILIES: ReadonlyArray<GateFamily> = [
  "claude",
  "grok",
  "opencode",
  "codex",
  "copilot",
  "antigravity-claude",
];

const familyOf = (value: string): GateFamily | null =>
  FAMILIES.find((family) => family === value) ?? null;

const canonicalFamily = (family: GateFamily | null) =>
  family === "antigravity-claude" ? "claude" : family;

const exactGateLine =
  /^factory-gates: builder=(\S+) reviewer=(\S+) verdict=(\S+) security=(\S+) design=(\S+) qa=(\S+) spine=(\S+)$/;

/** Parses only the exact machine-readable convention; all other comment text is discarded. */
export const parseLatestGateComment = (
  comments: unknown,
  owner: string,
): FactoryGateComment | null => {
  if (!Array.isArray(comments)) return null;
  const ownerLogin = owner.toLowerCase();
  const candidates: Array<{
    readonly index: number;
    readonly lineIndex: number;
    readonly at: number;
    readonly line: string;
  }> = [];
  comments.forEach((comment, index) => {
    if (
      !isRow(comment) ||
      typeof comment.body !== "string" ||
      comment.isMinimized === true ||
      !isRow(comment.author) ||
      typeof comment.author.login !== "string" ||
      comment.author.login.toLowerCase() !== ownerLogin
    )
      return;
    const at = typeof comment.createdAt === "string" ? Date.parse(comment.createdAt) : Number.NaN;
    comment.body.split(/\r?\n/).forEach((line, lineIndex) => {
      if (exactGateLine.test(line)) {
        candidates.push({
          index,
          lineIndex,
          at: Number.isFinite(at) ? at : index,
          line,
        });
      }
    });
  });
  if (candidates.length === 0) return null;
  const latest = candidates.toSorted(
    (a, b) => b.at - a.at || b.index - a.index || b.lineIndex - a.lineIndex,
  )[0];
  const match = exactGateLine.exec(latest?.line ?? "");
  if (match === null) return null;

  const builder = familyOf(match[1]!);
  const reviewer = familyOf(match[2]!);
  const verdictWord = match[3]!;
  const securityWord = match[4]!;
  const designWord = match[5]!;
  const qaWord = match[6]!;
  const spineWord = match[7]!;

  const verdict: GateVerdict =
    verdictWord === "PASS" ? "pass" : verdictWord === "FAIL" ? "fail" : "pending";
  const security =
    securityWord === "PASS"
      ? "pass"
      : securityWord === "BLOCK"
        ? "block"
        : securityWord === "NA"
          ? "not-needed"
          : "pending";
  const check = (word: string): GateCheck =>
    word === "PASS" ? "pass" : word === "FAIL" ? "fail" : word === "NA" ? "not-needed" : "pending";

  const left = canonicalFamily(builder);
  const right = canonicalFamily(reviewer);
  return {
    builder,
    reviewer,
    verdict,
    security,
    design: check(designWord),
    qa: check(qaWord),
    spine: spineWord === "yes",
    sameFamily: left !== null && right !== null ? left === right : null,
  };
};

/** Reports GitHub check state without inventing a CI system when none is returned. */
export const ciFromStatusCheckRollup = (
  rollup: unknown,
): "passing" | "failing" | "pending" | "none" => {
  if (rollup === null || rollup === undefined) return "none";
  const contexts = Array.isArray(rollup)
    ? rollup
    : isRow(rollup) && Array.isArray(rollup.contexts)
      ? rollup.contexts
      : [];
  if (contexts.length === 0) {
    if (!isRow(rollup) || typeof rollup.state !== "string") return "none";
    return ciState(rollup.state);
  }
  let sawPending = false;
  let sawKnown = false;
  for (const context of contexts) {
    if (!isRow(context)) continue;
    if (typeof context.conclusion === "string" && context.conclusion.trim() === "") {
      sawPending = true;
      sawKnown = true;
      continue;
    }
    const state =
      typeof context.conclusion === "string"
        ? context.conclusion
        : typeof context.state === "string"
          ? context.state
          : typeof context.status === "string"
            ? context.status
            : "";
    const ci = ciState(state);
    if (ci !== "none") sawKnown = true;
    if (ci === "failing") return "failing";
    if (ci === "pending") sawPending = true;
  }
  if (!sawKnown) return "none";
  return sawPending ? "pending" : "passing";
};

const ciState = (value: string): "passing" | "failing" | "pending" | "none" => {
  const state = value.toUpperCase();
  if (
    [
      "FAILURE",
      "ERROR",
      "CANCELLED",
      "CANCELED",
      "TIMED_OUT",
      "ACTION_REQUIRED",
      "STARTUP_FAILURE",
      "STALE",
    ].includes(state)
  )
    return "failing";
  if (
    ["PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED", "COMPLETED"].includes(
      state,
    )
  ) {
    return state === "COMPLETED" ? "passing" : "pending";
  }
  if (["SUCCESS", "NEUTRAL", "SKIPPED", "PASS"].includes(state)) return "passing";
  return "none";
};

export interface MergeQueueInput {
  readonly project: string;
  readonly number: number;
  readonly createdAt: number;
  readonly draft?: boolean;
  readonly gates?: {
    readonly verdict: GateVerdict;
    readonly security: "pass" | "block" | "pending" | "not-needed";
    readonly design: GateCheck;
    readonly qa: GateCheck;
    readonly spine?: boolean;
    readonly sameFamily?: boolean | null;
  };
  readonly ci?: "passing" | "failing" | "pending" | "none";
}

const MAX_MERGE_QUEUE_ENTRIES = 50;
const PR_CI_FAILING = "PR CI is failing";
const FACTORY_GATES_FAILING = "Factory gates are failing";

/** Open PRs pass gates first, then go oldest first. Failing gates or CI stop the queue. */
export const deriveMergeQueue = (rows: ReadonlyArray<MergeQueueInput>) => {
  const gatePassing = (row: MergeQueueInput) => {
    if (row.gates === undefined) return false;
    const { gates } = row;
    return (
      gates.verdict === "pass" &&
      (!gates.spine
        ? gates.security === "pass" || gates.security === "not-needed"
        : gates.security === "pass") &&
      gates.sameFamily !== true &&
      (gates.design === "pass" || gates.design === "not-needed") &&
      (gates.qa === "pass" || gates.qa === "not-needed")
    );
  };
  const entries = rows
    .filter((row) => row.draft !== true)
    .toSorted(
      (a, b) =>
        Number(gatePassing(b)) - Number(gatePassing(a)) ||
        a.createdAt - b.createdAt ||
        a.number - b.number,
    )
    .map(({ project, number }) => ({ project, number }));
  const omitted = Math.max(0, entries.length - MAX_MERGE_QUEUE_ENTRIES);
  const keptEntries = entries.slice(0, MAX_MERGE_QUEUE_ENTRIES);

  const stopped = rows.find(
    (row) =>
      row.draft !== true &&
      (row.ci === "failing" ||
        row.gates?.verdict === "fail" ||
        row.gates?.security === "block" ||
        row.gates?.design === "fail" ||
        row.gates?.qa === "fail" ||
        (row.gates?.spine === true && row.gates.security !== "pass") ||
        row.gates?.sameFamily === true),
  );
  if (stopped === undefined) {
    return { state: "moving" as const, stoppedBecause: null, entries: keptEntries, omitted };
  }
  const reason =
    stopped.ci === "failing"
      ? `${PR_CI_FAILING} for PR #${stopped.number}.`
      : `${FACTORY_GATES_FAILING} for PR #${stopped.number}.`;
  return { state: "stopped" as const, stoppedBecause: reason, entries: keptEntries, omitted };
};
