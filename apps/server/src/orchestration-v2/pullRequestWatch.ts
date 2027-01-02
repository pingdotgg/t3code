import { graphemePrefix } from "@t3tools/shared/graphemes";
import type {
  OrchestrationV2Notification,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type {
  PullRequestCheck,
  PullRequestComment,
  PullRequestDetail,
} from "@t3tools/contracts/pullRequest";
import type {
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@t3tools/contracts/threadPullRequest";
import {
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto digest is effectful; a sync hash keeps evaluatePullRequestWatch pure.
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** Bounds consecutive comment-only wakes to stop bot reply loops; check, conflict, or push news resets it. */
export const PULL_REQUEST_WATCH_WAKE_LIMIT = 10;
/** How long a head may go without any check before the agent is told none reported. */
export const PULL_REQUEST_WATCH_NO_CHECKS_MS = 15 * 60_000;
const LISTED_ITEMS = 10;
const SNIPPET_LENGTH = 200;

export type PullRequestWatchChange =
  | { readonly kind: "checks-failed"; readonly failed: ReadonlyArray<PullRequestCheck> }
  | { readonly kind: "checks-passed"; readonly count: number; readonly required: boolean }
  | {
      readonly kind: "checks-finished";
      readonly passed: number;
      readonly failing: ReadonlyArray<PullRequestCheck>;
    }
  | { readonly kind: "checks-awaiting-approval"; readonly checks: ReadonlyArray<PullRequestCheck> }
  | { readonly kind: "remarks"; readonly remarks: ReadonlyArray<PullRequestComment> }
  | { readonly kind: "no-checks"; readonly minutes: number }
  | { readonly kind: "conflicting" }
  | { readonly kind: "needs-rebase" }
  | { readonly kind: "merge-queue-removed"; readonly reason: string | null };

export interface PullRequestWatchReport {
  readonly changes: ReadonlyArray<PullRequestWatchChange>;
  readonly currentFailures: ReadonlyArray<PullRequestCheck>;
  readonly next: ThreadPullRequestWatch;
  readonly exhausted: boolean;
}

// A cancellation blocks a pass like a failure, but the watch reports the two separately.
const isFailedCheck = (check: PullRequestCheck) =>
  check.status === "failure" || check.status === "cancelled";

// The watch stores failures newest first. A later checks-finished notice can replace a
// queued retry, so keep that order across reads even when the host lists the retry last.
function orderedFailures(
  checks: ReadonlyArray<PullRequestCheck>,
  names: readonly string[],
  attemptIds: ReadonlyArray<string | null> | undefined,
) {
  const previous = new Map<string, { nameIndex: number; attempts: Map<string, number> }>();
  names.forEach((name, index) => {
    let entry = previous.get(name);
    if (!entry) {
      entry = { nameIndex: index, attempts: new Map() };
      previous.set(name, entry);
    }
    const id = attemptIds?.[index];
    // A name-only status can share its display name with a more recent check run.
    if (id === null) entry.nameIndex = index;
    else if (id !== undefined) entry.attempts.set(id, index);
  });

  const newlyFailed: PullRequestCheck[] = [];
  const retained: Array<{ check: PullRequestCheck; index: number }> = [];
  for (const check of checks) {
    if (!isFailedCheck(check)) continue;
    const prior = previous.get(check.name);
    // Older watches and some hosts identify failures by name alone.
    const index =
      prior && check.attemptId !== undefined && prior.attempts.size > 0
        ? prior.attempts.get(check.attemptId)
        : prior?.nameIndex;
    if (index === undefined) newlyFailed.push(check);
    else retained.push({ check, index });
  }
  retained.sort((a, b) => a.index - b.index);
  return { newlyFailed, failed: [...newlyFailed, ...retained.map(({ check }) => check)] };
}

// A GitHub Actions job's URL extends its workflow run's URL; their names need not match.
const workflowRunOf = (url: string | null) => url?.match(/^.*\/actions\/runs\/\d+/)?.[0] ?? null;
const isRunJob = (check: PullRequestCheck) => /\/actions\/runs\/\d+\/job/.test(check.url ?? "");
// A fork approval holds a whole run. An environment holds one job, and a run can have several.
// Older versions saved the bare run URL for both.
const approvalKey = (check: PullRequestCheck) => {
  const run = workflowRunOf(check.url);
  if (run === null) return check.name;
  return isRunJob(check) ? `${run} ${check.name}` : `${run}/`;
};

const runningReview = Schema.Struct({
  status: Schema.Literal("running"),
  has_any_findings: Schema.NullOr(Schema.Literal(false)),
  has_unresolved_findings: Schema.NullOr(Schema.Literal(false)),
});
// The connector can send an all-null security review when only code review runs.
const inactiveReview = Schema.Struct({
  commit_sha: Schema.Null,
  status: Schema.Null,
  has_any_findings: Schema.Null,
  has_unresolved_findings: Schema.Null,
});
const decodeCodexProgress = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      code_review: runningReview,
      security_review: Schema.optional(Schema.Union([Schema.Null, inactiveReview, runningReview])),
    }),
  ),
);

const botLogin = (remark: PullRequestComment) =>
  remark.author?.login.toLowerCase().replace(/\[bot\]$/, "");

/** Identifies the failed pre-merge checks in a CodeRabbit summary; null when it lists none. */
function preMergeFailuresDigest(body: string): string | null {
  const start = body.indexOf("<!-- pre_merge_checks_walkthrough_start -->");
  if (start === -1) return null;
  const end = body.indexOf("<!-- pre_merge_checks_walkthrough_end -->", start);
  const section = body.slice(start, end === -1 ? undefined : end);
  // The heading carries a count; a passed check's explanation can quote the bare words.
  const failures = section.search(/Failed checks(?:: | \()\d/);
  if (failures === -1) return null;
  return NodeCrypto.createHash("sha256").update(section.slice(failures)).digest("base64url");
}

const vercelProject =
  /^(?:<a href="https:\/\/vercel\.com\/[^"]+"><sup><img [^<>]+><\/sup><\/a> )?\[[\w.-]+\]\(https:\/\/vercel\.com\/[^\s()]+\)$/;
const vercelDeployment =
  /^!\[(Ready|Building|Skipped|Ignored)\]\(https:\/\/[^\s()]+\) \[\1\]\(https:\/\/[^\s()]+\)$/;
const vercelAction = /^\[(Preview|v0)\]\(https:\/\/[^\s()]+\)$/;
const vercelUpdated =
  /^<relative-time datetime="[\dT:.Z-]+">[A-Z][a-z]{2} \d{1,2}, \d{4} \d{1,2}:\d{2}[ap]m UTC<\/relative-time>$/;
const vercelRequestReview =
  /^<a href="https:\/\/vercel\.com\/vercel-agent\/request-review\?[^\s"<>]+" rel="noreferrer"><picture><source media="\(prefers-color-scheme: dark\)" srcset="https:\/\/agents-vade-review\.vercel\.sh\/request-review-dark\.svg"><source media="\(prefers-color-scheme: light\)" srcset="https:\/\/agents-vade-review\.vercel\.sh\/request-review-light\.svg"><img src="https:\/\/agents-vade-review\.vercel\.sh\/request-review-light\.svg" alt="Request Review"><\/picture><\/a>$/;

function isRoutineVercelUpdate(body: string): boolean {
  if (!/^\[vc\]: #\S+\r?\n/.test(body)) return false;
  const [, intro, ...lines] = body.split(/\r?\n/);
  if (
    intro !==
    "The latest updates on your projects. Learn more about [Vercel for GitHub](https://vercel.link/github-learn-more)."
  ) {
    return false;
  }
  // One comment can mix failed deployments with a collapsed table of skipped projects.
  let sawDeployment = false;
  for (const line of lines) {
    if (
      line === "" ||
      line === "| Project | Deployment | Actions | Updated |" ||
      line === "| :--- | :----- | :------ | :------ |" ||
      /^<details><summary>\d+ Skipped Deployments?<\/summary>$/.test(line) ||
      line === "</details>" ||
      vercelRequestReview.test(line)
    ) {
      continue;
    }
    if (!line.startsWith("| ") || !line.endsWith(" |")) return false;
    const cells = line.slice(2, -2).split(" | ");
    const [project, deployment, actions, updated] = cells;
    if (
      cells.length !== 4 ||
      !vercelProject.test(project!) ||
      !vercelDeployment.test(deployment!) ||
      (actions !== "" && !actions!.split(", ").every((action) => vercelAction.test(action))) ||
      !vercelUpdated.test(updated!)
    ) {
      return false;
    }
    sawDeployment = true;
  }
  return sawDeployment;
}

function isRoutineBotUpdate(
  remark: PullRequestComment,
  reported: ThreadPullRequestWatch["reportedPreMergeFailures"],
): boolean {
  const login = botLogin(remark);
  if (login === "vercel" && remark.kind === "issue-comment") {
    return isRoutineVercelUpdate(remark.body);
  }
  if (login === "chatgpt-codex-connector" && remark.kind === "issue-comment") {
    const header = remark.body.slice(0, 2_000);
    const state =
      /^<!-- codex-pull-request-review-summary -->\s*<!-- codex-review-state:v1 ([^\r\n]+) -->/.exec(
        header,
      )?.[1];
    return (
      state !== undefined &&
      header.includes("<summary><strong>Codex Review Summary</strong>: 🔄 Running</summary>") &&
      Option.isSome(decodeCodexProgress(state))
    );
  }
  if (login !== "coderabbitai") return false;
  if (
    /<!-- This is an auto-generated reply by CodeRabbit -->[\s\S]*?<summary>[^\p{L}<]*Actions? performed<\/summary>\s*(?:<dl>\s*<dd>\s*<br>\s*)?(?:Full review|Review) triggered\./u.test(
      remark.body.slice(0, 1_000),
    )
  ) {
    return true;
  }
  // Other notices share this marker, such as "Too many files!", which the agent can act on.
  if (
    !/<!-- This is an auto-generated comment: rate limited by coderabbit\.ai -->\s*> \[!WARNING\]\s*> ## Review limit reached\s/.test(
      remark.body.slice(0, 2_000),
    )
  ) {
    return false;
  }
  // The notice sits above the last walkthrough, whose failed checks may not have been reported.
  const failures = preMergeFailuresDigest(remark.body);
  return failures === null || (reported?.remarkId === remark.id && reported.digest === failures);
}

/** The host has shown checks running, not just none yet. */
export const pullRequestWatchChecksRunning = (watch: ThreadPullRequestWatch) =>
  watch.checksPending === true && watch.checksAwaitedSince == null;

/**
 * A narrowed watch that finds only other news does not wake for it, and does not mark it told
 * either: the next wake reports what still holds, and so does a watch widened again.
 */
function withholdNews(
  watch: ThreadPullRequestWatch,
  headMoved: boolean,
  { changes, next, currentFailures }: PullRequestWatchReport,
): PullRequestWatchReport {
  const withheld = new Set(changes.map((change) => change.kind));
  const told: ThreadPullRequestWatch = headMoved
    ? {
        ...watch,
        failedChecks: [],
        failedAttemptIds: undefined,
        passed: false,
        passedChecks: [],
        owedChecks: [],
        awaitingApproval: [],
        conflicting: false,
        rebaseRequired: undefined,
      }
    : watch;
  // Keep the last reported attempt for each still-failing check. A retry may
  // have the same name but a different ID, and both arrays share indices.
  const stillFailing = new Set(next.failedChecks);
  const checks =
    withheld.has("checks-failed") ||
    withheld.has("checks-passed") ||
    withheld.has("checks-finished") ||
    withheld.has("checks-awaiting-approval");
  return {
    changes: [],
    currentFailures,
    exhausted: false,
    next: {
      ...next,
      ...(checks && {
        // A failure told before that has since passed is news when it fails again.
        failedChecks: told.failedChecks.filter((name) => stillFailing.has(name)),
        failedAttemptIds: told.failedAttemptIds?.filter((_, i) =>
          stillFailing.has(told.failedChecks[i]!),
        ),
        passed: told.passed,
        passedChecks: told.passedChecks,
        // Dropping a recovered failure also drops the evidence of a completed rerun.
        owedChecks: withheld.has("checks-finished") ? next.failedChecks : (told.owedChecks ?? []),
        awaitingApproval: (next.awaitingApproval ?? []).filter((key) =>
          told.awaitingApproval?.includes(key),
        ),
      }),
      ...(withheld.has("no-checks") && {
        checksAwaitedSince: watch.checksAwaitedSince,
        checksExpected: watch.checksExpected,
        checksPending: watch.checksPending,
      }),
      ...(withheld.has("remarks") && {
        remarksThrough: watch.remarksThrough,
        remarkIds: watch.remarkIds,
        reportedPreMergeFailures: watch.reportedPreMergeFailures,
      }),
      ...(withheld.has("conflicting") && { conflicting: told.conflicting }),
      ...(withheld.has("needs-rebase") && { rebaseRequired: told.rebaseRequired }),
      ...(withheld.has("merge-queue-removed") && {
        mergeQueueRemovalId: watch.mergeQueueRemovalId,
      }),
      wakes: headMoved ? 0 : watch.wakes,
    },
  };
}

export function evaluatePullRequestWatch(
  watch: ThreadPullRequestWatch,
  detail: Pick<
    PullRequestDetail,
    | "capabilities"
    | "headSha"
    | "checks"
    | "mergeability"
    | "viewer"
    | "author"
    | "rebaseRequired"
    | "mergeQueueRemoval"
  >,
  remarks: ReadonlyArray<PullRequestComment> | null,
  now: number,
): PullRequestWatchReport {
  const changes: Array<PullRequestWatchChange> = [];
  // A read without a head says nothing about pushes, so it keeps the last known one.
  const headSha = detail.headSha ?? watch.headSha;
  const headMoved = watch.headSha !== null && headSha !== watch.headSha;
  const checksBaseline = watch.awaitingBaseline !== undefined && !headMoved;

  // Hosts can return no checks on read failure; preserve prior state.
  let failedChecks = headMoved ? [] : watch.failedChecks;
  let failedAttemptIds = headMoved ? undefined : watch.failedAttemptIds;
  let passed = headMoved ? false : watch.passed;
  let passedChecks = headMoved ? [] : watch.passedChecks;
  let owedChecks = headMoved ? [] : (watch.owedChecks ?? []);
  const owedBefore = owedChecks;
  let awaitingApproval = headMoved ? [] : (watch.awaitingApproval ?? []);
  // A watch with no answer (saved before the field, or since a push) waits only while the clock
  // below runs.
  let checksPending = headMoved ? false : (watch.checksPending ?? watch.checksAwaitedSince != null);
  // An unavailable approval read cannot establish success or that no checks exist.
  const unread = detail.checks.some((check) => check.placeholder === true);
  const checks = detail.checks.filter((check) => check.placeholder !== true);
  const { failed, newlyFailed } = orderedFailures(checks, failedChecks, failedAttemptIds);
  const held = checks.filter((check) => check.status === "action-required");
  const unfinished = checks.filter((check) => check.status === "pending" || held.includes(check));
  const newlyAwaiting: PullRequestCheck[] = [];
  // What passed before a hold is not news on the first read, or when an older version saw it.
  let passedEarlier = watch.headSha === null && held.length > 0;
  const failedBefore = failedChecks;
  let toldFailed = false;
  if (checks.length > 0) {
    // A run awaiting approval waits on a person, like a review, so only running checks count.
    // An unfinished baseline read keeps the seed below for the next one.
    checksPending =
      checks.some((check) => check.status === "pending") ||
      (checksBaseline && unread && watch.checksPending === true);
    // The baseline hides failures from before the watch, but CI running or unknown at the start
    // can fail before the first read.
    toldFailed =
      newlyFailed.length > 0 &&
      (!checksBaseline || watch.checksPending === true || watch.checksUnknown === true);
    if (toldFailed) {
      changes.push({ kind: "checks-failed", failed: newlyFailed });
    }
    failedChecks = failed.map((check) => check.name);
    failedAttemptIds = failed.some((check) => check.attemptId !== undefined)
      ? failed.map((check) => check.attemptId ?? null)
      : undefined;

    // Even the first read can find blocked CI. Runs on one head can appear in separate reads.
    const awaitingNow = new Set<string>();
    for (const check of held) {
      const key = approvalKey(check);
      if (awaitingNow.has(key)) continue;
      awaitingNow.add(key);
      // v0.1.17 saved a bare run URL even when it silently recorded the initial hold.
      if (awaitingApproval.includes(workflowRunOf(key) ?? "")) passedEarlier = true;
      if (!awaitingApproval.includes(key)) newlyAwaiting.push(check);
    }

    // Reads can omit a hold. Keep a run's until its jobs show up, and a check's until it has a
    // result. GitHub shows one of several same-named checks, so any result under the name counts.
    const nameUnfinished = (name: string) => {
      const matching = checks.filter((check) => check.name === name);
      return (
        matching.length === 0 ||
        matching.some((check) => check.status === "pending" || check.status === "action-required")
      );
    };
    // GitHub deduplicates jobs across runs, so a visible pending job may hide one in an awaited run.
    // A pending check without a URL could be such a job; one with another host's URL cannot.
    const jobsPending = checks.some(
      (check) =>
        check.status === "pending" && (check.url === null || workflowRunOf(check.url) !== null),
    );
    const finished = new Set(
      jobsPending
        ? []
        : checks
            .filter((check) => check.status !== "action-required" && check.status !== "pending")
            .map((check) => workflowRunOf(check.url)),
    );
    awaitingApproval = [
      ...awaitingNow,
      ...awaitingApproval.filter((key) => {
        const run = workflowRunOf(key);
        if (awaitingNow.has(key)) return false;
        if (run === null) return nameUnfinished(key);
        if (key.startsWith(`${run} `)) return nameUnfinished(key.slice(run.length + 1));
        return !finished.has(run) && !held.some((check) => workflowRunOf(check.url) === run);
      }),
    ];
  }
  const required = checks.filter((check) => check.required === true);
  // Holds this read shows leave the other checks to pass alone. Required ones wait for a held
  // workflow run, whose jobs may be required, but not for an optional job.
  const gate = required.length > 0 ? required : checks.filter((check) => !held.includes(check));
  const apart = checks
    .filter((check) => required.length === 0 || (check.required !== true && isRunJob(check)))
    .map(approvalKey);
  const passedNow =
    gate.length > 0 &&
    awaitingApproval.every((key) => apart.includes(key)) &&
    gate.every((check) => check.status !== "pending" && !isFailedCheck(check));
  if (checks.length > 0 && !(unread && passedNow)) {
    const gateNames = gate.map((check) => check.name);
    // A pass told on this head stays told through reruns until a gate check fails.
    const told = passed && passedChecks.length === 0 ? gateNames : passedChecks;
    const gateFailed = gate.some(isFailedCheck);
    // Checks can start and finish between sweeps; a new name in the gate is news.
    const gateGrew = gateNames.some((name) => !told.includes(name));
    // Other checks still pending when required ones passed are owed one wake when all settle.
    // Only those are owed, so later advisory churn never wakes. One turned required is gate news.
    const owed =
      !gateFailed && told.length > 0
        ? checks
            .filter((check) => check.required !== true && owedChecks.includes(check.name))
            .map((check) => check.name)
        : [];
    const settled =
      failed.length === 0 &&
      awaitingApproval.length === 0 &&
      checks.every((check) => check.status !== "pending");
    // A read can miss a hold, so nothing owed is dropped while one is known.
    owedChecks = !gateFailed && told.length > 0 && awaitingApproval.length > 0 ? owedChecks : owed;
    if (passedNow && (told.length === 0 || gateGrew)) {
      // CI running or unknown at the start that has since settled green is news. The start rollup
      // can be pending only on optional checks, so a passed gate alone is not.
      const ranBefore = watch.checksPending === true || failedBefore.length > 0;
      const news = checksBaseline
        ? (watch.checksPending === true || watch.checksUnknown === true) &&
          (required.length === 0 || settled)
        : required.length > 0 || ranBefore || !passedEarlier;
      if (news) {
        changes.push({ kind: "checks-passed", count: gate.length, required: required.length > 0 });
      }
      owedChecks =
        required.length > 0
          ? unfinished.filter((check) => check.required !== true).map((check) => check.name)
          : [];
    } else if (settled && owed.length > 0) {
      changes.push({ kind: "checks-passed", count: checks.length, required: false });
      owedChecks = [];
    } else if (gateFailed) {
      // A failed gate never sends the passed wake. A failure seen while other checks run, or a
      // rerun, owes one wake once all have finished; one first told after the others finished gets
      // it now. When every check failed, the failed wake lists all of CI. Only emptiness of the
      // owed list matters, and the failed checks are never empty.
      const rerun = failedBefore.some((name) => !failedChecks.includes(name));
      const running =
        unread ||
        awaitingApproval.length > 0 ||
        checks.some((check) => check.status === "pending" || check.status === "action-required");
      if (running) {
        if (owedBefore.length > 0 || rerun || newlyFailed.length > 0) owedChecks = failedChecks;
      } else if (owedBefore.length > 0 || rerun || (toldFailed && failed.length < checks.length)) {
        changes.push({
          kind: "checks-finished",
          passed: checks.filter((check) => check.status === "success").length,
          failing: failed,
        });
      }
    }
    passed = passedNow;
    // Without required checks, told names add up, so a varying check list cannot wake twice.
    passedChecks = gateFailed
      ? []
      : !passedNow
        ? told
        : required.length > 0
          ? gateNames
          : [...new Set([...told, ...gateNames])];
  }
  const awaiting = changes.some((change) => change.kind === "checks-passed") ? held : newlyAwaiting;
  if (awaiting.length > 0) changes.push({ kind: "checks-awaiting-approval", checks: awaiting });

  // Only a head never read with checks waits for them; a legacy watch's clock starts at its next
  // push. CI can register late on any host, so every host waits, but running out of time is news
  // only where a host always reports checks, checks ran before the push, or the watch holds its
  // thread until merge: elsewhere an empty list can mean there are none.
  const awaitedBefore =
    headMoved || watch.awaitingBaseline === "all"
      ? DateTime.formatIso(DateTime.makeUnsafe(now))
      : (watch.checksAwaitedSince ??
        (watch.checksExpected ? DateTime.formatIso(DateTime.makeUnsafe(now)) : null));
  let checksAwaitedSince = checks.length > 0 ? null : awaitedBefore;
  let checksExpected =
    checksAwaitedSince !== null &&
    (watch.checksExpected === true || pullRequestWatchChecksRunning(watch));
  const awaitedMs = checksAwaitedSince === null ? 0 : now - Date.parse(checksAwaitedSince);
  if (!unread && awaitedMs >= PULL_REQUEST_WATCH_NO_CHECKS_MS) {
    if (
      detail.capabilities.checksAlwaysReport === true ||
      checksExpected ||
      watch.until === "merged"
    ) {
      changes.push({ kind: "no-checks", minutes: Math.round(awaitedMs / 60_000) });
    }
    checksAwaitedSince = null;
    checksExpected = false;
    checksPending = false;
  } else if (checksAwaitedSince !== null) {
    checksPending = true;
  }

  const own = (detail.viewer ?? detail.author?.login)?.toLowerCase();
  const through = Date.parse(watch.remarksThrough);
  const startedAt = Date.parse(watch.startedAt);
  const activeAt = (remark: PullRequestComment) => remark.editedAt ?? remark.createdAt;
  // Hosts can stamp remarks to the second, so remarks at the boundary time are told apart by ID.
  // remarksThrough starts at the watch's whole second; a stamp with milliseconds is exact, so one
  // before the start is old.
  const fresh = (remarks ?? []).filter((remark) => {
    const at = Date.parse(activeAt(remark));
    return (
      (at > through || (at === through && !watch.remarkIds.includes(remark.id))) &&
      (at >= startedAt || at % 1000 === 0) &&
      remark.author?.login.toLowerCase() !== own
    );
  });
  let reportedPreMergeFailures = watch.reportedPreMergeFailures;
  const actionable = fresh.filter(
    (remark) => !isRoutineBotUpdate(remark, watch.reportedPreMergeFailures),
  );
  for (const remark of actionable) {
    if (remark.kind !== "issue-comment" || botLogin(remark) !== "coderabbitai") continue;
    const digest = preMergeFailuresDigest(remark.body);
    if (digest !== null) reportedPreMergeFailures = { remarkId: remark.id, digest };
    else if (reportedPreMergeFailures?.remarkId === remark.id) reportedPreMergeFailures = undefined;
  }
  if (actionable.length > 0) changes.push({ kind: "remarks", remarks: actionable });
  const latest = Math.max(through, ...fresh.map((remark) => Date.parse(activeAt(remark))));
  const atLatest = fresh.filter((remark) => Date.parse(activeAt(remark)) === latest);
  const remarksThrough = latest === through ? watch.remarksThrough : activeAt(atLatest[0]!);
  const remarkIds = [
    ...(latest === through ? watch.remarkIds : []),
    ...atLatest.map((remark) => remark.id),
  ];

  // A conflict or rebase a push did not resolve is news for the new head. One from before the watch
  // is news too: GitHub starts no pull_request workflows on a conflict, so no check would wake it.
  const toldConflict = !headMoved && watch.conflicting;
  if (detail.mergeability === "conflicting" && !toldConflict) {
    changes.push({ kind: "conflicting" });
  }
  const toldRebase = !headMoved && watch.rebaseRequired === true;
  if (detail.rebaseRequired === true && !toldRebase) {
    changes.push({ kind: "needs-rebase" });
  }
  const rebaseRequired = detail.rebaseRequired ?? (headMoved ? undefined : watch.rebaseRequired);
  // "unknown" is a host still computing after a push; only a clean answer clears a conflict.
  const conflicting =
    detail.mergeability === "unknown" ? toldConflict : detail.mergeability === "conflicting";

  // The queue's checks run on a commit of its own, so its head can stay green after the queue
  // drops it. After the first read, IDs avoid comparing the server clock with the host clock.
  // The initial read uses whole seconds to exclude historical removals.
  const removal = detail.mergeQueueRemoval;
  if (
    removal !== undefined &&
    // Merging also records a removal, up to a second before the pull request reads as merged.
    removal.reason !== "merged" &&
    removal.id !== watch.mergeQueueRemovalId &&
    (watch.mergeQueueRemovalId !== undefined ||
      Date.parse(removal.removedAt) >= Math.floor(Date.parse(watch.startedAt) / 1000) * 1000)
  ) {
    changes.push({ kind: "merge-queue-removed", reason: removal.reason });
  }
  // Null records an empty baseline; historical IDs are saved without waking the watch.
  const mergeQueueRemovalId = removal?.id ?? watch.mergeQueueRemovalId ?? null;

  const commentsOnly = changes.length > 0 && changes.every((change) => change.kind === "remarks");
  const progress = headMoved || (changes.length > 0 && !commentsOnly);
  const wakes = (progress ? 0 : watch.wakes) + (commentsOnly ? 1 : 0);
  const report: PullRequestWatchReport = {
    changes,
    currentFailures: failed,
    next: {
      startedAt: watch.startedAt,
      headSha,
      failedChecks,
      ...(failedAttemptIds && { failedAttemptIds }),
      passed,
      passedChecks,
      owedChecks,
      awaitingApproval,
      remarksThrough,
      remarkIds,
      ...(reportedPreMergeFailures !== undefined && { reportedPreMergeFailures }),
      conflicting,
      rebaseRequired,
      mergeQueueRemovalId,
      wakes,
      // Only a read that cannot be trusted to show the checks leaves the baseline to the next one.
      ...(checksBaseline &&
        (unread || (detail.headSha === undefined && checks.length === 0)) && {
          awaitingBaseline: "checks" as const,
          ...(watch.checksUnknown && { checksUnknown: true }),
        }),
      checksAwaitedSince,
      checksPending,
      ...(checksExpected && { checksExpected }),
      ...(watch.until !== undefined && { until: watch.until }),
      ...(watch.wakeOn !== undefined && { wakeOn: watch.wakeOn }),
    },
    exhausted: commentsOnly && wakes >= PULL_REQUEST_WATCH_WAKE_LIMIT,
  };
  const wanted =
    watch.wakeOn === undefined ||
    changes.some((change) => (change.kind === "remarks") === (watch.wakeOn === "reviews"));
  return wanted ? report : withholdNews(watch, headMoved, report);
}

/**
 * Whether the watch is sure to wake its thread: running checks whose end is news, or a merge or
 * review the agent waits for. Stricter than holding the thread, since a watch can stop holding
 * silently, as when no check ever shows up or a rerun passes again.
 */
export function pullRequestWatchWillWake(
  link: Pick<ThreadPullRequestLink, "source" | "snapshot" | "watch">,
): boolean {
  const { watch, snapshot } = link;
  if (watch === undefined || link.source === "stack-dismissed") return false;
  // The agent gets no wake for a merge or close it made itself. Until a read shows it here,
  // AgentPullRequestEnds has it.
  if (snapshot !== null && snapshot.state !== "open") return false;
  if (watch.until === "merged" || watch.wakeOn === "reviews") return true;
  if (!pullRequestWatchChecksRunning(watch) || (watch.awaitingApproval ?? []).length > 0) {
    return false;
  }
  const owed = (watch.owedChecks ?? []).length > 0;
  const failed = watch.failedChecks.length > 0;
  return watch.passed || watch.passedChecks.length > 0 ? owed && !failed : owed || !failed;
}

// GitHub renders these, so in a remark's prose they are presentation, not what the reviewer said.
// Lowercase only: `Promise<T>` is a type argument.
const TAG_NAMES =
  "a|abbr|b|blockquote|br|caption|cite|code|dd|del|details|div|dl|dt|em|h[1-6]|hr|i|img|ins|kbd|li|mark|ol|p|picture|pre|q|s|samp|small|source|span|strike|strong|sub|summary|sup|table|tbody|td|tfoot|th|thead|tr|tt|ul|var";
// A code span comes first so its tags stay literal; it cannot cross a blank line. A tag stops at
// the next `<`, which keeps unclosed openers from rescanning the rest of the body.
const PROSE_MARKUP = new RegExp(
  "(?<!`)(?<ticks>`+)(?!`)(?:(?!\\n[ \\t\\r]*\\n)[\\s\\S])*?(?<!`)\\k<ticks>(?!`)" +
    `|<(?<closing>/?)(?<name>${TAG_NAMES})(?=[\\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>`,
  "g",
);

function withoutTags(prose: string): string {
  // An opener glued to an identifier is a type argument (`Vec<code>`); it and its closer stay.
  const kept = new Map<string, number>();
  let text = "";
  let from = 0;
  for (const match of prose.matchAll(PROSE_MARKUP)) {
    const name = match.groups?.name;
    if (name === undefined) continue;
    const held = kept.get(name) ?? 0;
    if (match.groups?.closing === "/") {
      if (held > 0) {
        kept.set(name, held - 1);
        continue;
      }
    } else if (/\w/.test(prose.charAt(match.index - 1))) {
      kept.set(name, held + 1);
      continue;
    }
    text += `${prose.slice(from, match.index)} `;
    from = match.index + match[0].length;
  }
  return text + prose.slice(from);
}

// Drops HTML tags from Markdown prose. Fenced and indented code blocks pass through untouched.
function withoutMarkup(body: string): string {
  const parts: Array<string> = [];
  let prose: Array<string> = [];
  let fence: string | undefined;
  let afterText = false;
  const code = (line: string) => {
    if (prose.length > 0) parts.push(withoutTags(prose.join("\n")));
    prose = [];
    parts.push(line);
    afterText = false;
  };
  for (const line of body.split("\n")) {
    if (fence !== undefined) {
      const closer = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line)?.[1];
      if (
        closer !== undefined &&
        closer.charAt(0) === fence.charAt(0) &&
        closer.length >= fence.length
      ) {
        fence = undefined;
      }
      code(line);
      continue;
    }
    const opener = /^ {0,3}(`{3,}|~{3,})([\s\S]*)$/.exec(line);
    if (opener?.[1] !== undefined && !(opener[1].startsWith("`") && opener[2]?.includes("`"))) {
      fence = opener[1];
      code(line);
    } else if (!afterText && /^(?: {4}| {0,3}\t)\s*\S/.test(line)) {
      // Indented code needs a blank line before it; after text the indent is a continuation.
      code(line);
    } else {
      prose.push(line);
      afterText = line.trim() !== "";
    }
  }
  if (prose.length > 0) parts.push(withoutTags(prose.join("\n")));
  return parts.join("\n");
}

function snippet(body: string): string {
  const text = withoutMarkup(body.replaceAll(/<!--[\s\S]*?-->/g, " "))
    .replaceAll(/\s+/g, " ")
    .trim();
  if (text.length <= SNIPPET_LENGTH) return text;
  return `${graphemePrefix(text, SNIPPET_LENGTH - 3)}...`;
}

function listed<T>(items: ReadonlyArray<T>, line: (item: T) => string): Array<string> {
  const lines = items.slice(0, LISTED_ITEMS).map(line);
  if (items.length > LISTED_ITEMS) lines.push(`  - and ${items.length - LISTED_ITEMS} more`);
  return lines;
}

const approvalBatch = (checks: ReadonlyArray<PullRequestCheck>) => ({
  total: checks.length,
  lines: checks
    .slice(0, LISTED_ITEMS)
    .map((check) => `  - ${check.name}${check.url ? ` ${check.url}` : ""}`),
});

const approvalLines = (
  batch: { readonly total: number; readonly lines: readonly string[] },
  commit: string,
) => [
  `- Checks are waiting for approval or action from a maintainer${commit}:`,
  ...batch.lines,
  ...(batch.total > batch.lines.length ? [`  - and ${batch.total - batch.lines.length} more`] : []),
];

const failedCheckLine = (check: PullRequestCheck) =>
  `  - ${check.name}${check.status === "failure" ? "" : ` (${check.status})`}${check.url ? ` ${check.url}` : ""}`;

const isCancelled = (check: PullRequestCheck) => check.status === "cancelled";

function cancellationLabel(checks: ReadonlyArray<PullRequestCheck>) {
  if (!checks.some(isCancelled)) return;
  return checks.every(isCancelled) ? "cancelled" : "failed and others were cancelled";
}

function changeLines(
  change: PullRequestWatchChange,
  context: { readonly baseBranch: string; readonly commit: string },
): Array<string> {
  switch (change.kind) {
    case "checks-failed":
      return [
        `- Checks ${cancellationLabel(change.failed) ?? "failed"}${context.commit}:`,
        ...listed(change.failed, failedCheckLine),
      ];
    case "checks-finished": {
      const cancelled = change.failing.filter(isCancelled).length;
      const failed = change.failing.length - cancelled;
      const counts = [`${change.passed} passed`];
      if (failed > 0) counts.push(`${failed} still failing`);
      if (cancelled > 0) counts.push(`${cancelled} cancelled`);
      return [
        `- Every check has finished${context.commit}: ${counts.join(", ")}:`,
        ...listed(change.failing, failedCheckLine),
      ];
    }
    case "checks-awaiting-approval":
      return approvalLines(approvalBatch(change.checks), context.commit);
    case "checks-passed":
      return [
        `- All ${change.count} ${change.required ? "required " : ""}${change.count === 1 ? "check" : "checks"} passed${context.commit}.`,
      ];
    case "remarks":
      return [
        `- ${change.remarks.length} new ${change.remarks.length === 1 ? "comment" : "comments"}:`,
        ...listed(change.remarks, (remark) => {
          const where = remark.path === null ? "" : ` on ${remark.path}`;
          const body = snippet(remark.body);
          const verdict = remark.reviewState ?? "reviewed";
          const said =
            body.length > 0
              ? `"${body}"`
              : remark.approvalConfirmed === false
                ? `${verdict} (not confirmed as current)`
                : verdict;
          return `  - ${remark.author?.login ?? "someone"}${where}: ${said}${remark.url ? ` ${remark.url}` : ""}`;
        }),
      ];
    case "no-checks":
      return [
        `- No checks have reported${context.commit} after ${change.minutes} minutes. None may be configured to run on this change.`,
      ];
    case "needs-rebase":
      return [`- The branch requires a rebase onto ${context.baseBranch}.`];
    case "conflicting":
      return [`- The branch now conflicts with ${context.baseBranch}.`];
    case "merge-queue-removed":
      return [
        `- It was removed from the merge queue without merging${change.reason === null ? "" : `: ${change.reason}`}.`,
      ];
  }
}

const SUMMARY: Record<PullRequestWatchChange["kind"], string> = {
  "checks-failed": "checks failed",
  "checks-passed": "checks passed",
  "checks-finished": "checks finished",
  "checks-awaiting-approval": "checks await approval",
  remarks: "new comments",
  "no-checks": "no checks reported",
  conflicting: "merge conflict",
  "needs-rebase": "rebase required",
  "merge-queue-removed": "removed from merge queue",
};

const WATCHING_CLOSING =
  "Look into each item and act on it as your task requires. This PR stays linked and watched, so do not link, watch, or list it again. End your turn when you are done, and T3 Code wakes you on the next change. When you hand the work back to the user, call unwatch_pull_request first so the thread returns to their inbox.";
const WATCHING_CLOSING_PLURAL =
  "Look into each item and act on it as your task requires. Each PR T3 Code still watches stays linked and watched, so do not link, watch, or list them again. End your turn when you are done, and T3 Code wakes you on the next change. When you hand the work back to the user, call unwatch_pull_request for each first so the thread returns to their inbox.";

/** Only the agent knows whether its reply leaves something open once the thread can settle. */
export const PULL_REQUEST_ENDED_CLOSING =
  "A merged or closed PR can settle this thread when your turn ends. If you leave work unfinished or need the user's answer, first call t3_thread_organize with action unsettle to keep it open. A later wake clears that, so call it again if that turn also leaves something open.";

/** Sent only on an indefinite snooze: a timed one brings the thread back by itself. */
export const SNOOZED_WAKE_NOTE =
  "This thread is snoozed with no end time, and this wake does not end the snooze, so the user will not see your reply. If what they are waiting for happened, you changed something, or you need them, call t3_thread_organize with action unsnooze before you reply. Otherwise leave it snoozed, and do not snooze it again.";

export interface PullRequestWatchWake {
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
}

function watchOutcome(outcomes: ReadonlyArray<OrchestrationV2Notification["outcome"]>) {
  if (outcomes.includes("failed")) return "failed";
  if (outcomes.includes("cancelled")) return "cancelled";
  return outcomes.every((outcome) => outcome === "completed") ? "completed" : "updated";
}

/** One wake for news on several pull requests, with the closing instructions said once. */
export function combinePullRequestWatchWakes(
  wakes: readonly [PullRequestWatchWake, ...ReadonlyArray<PullRequestWatchWake>],
): PullRequestWatchWake {
  if (wakes.length === 1) return wakes[0];
  const closings = [
    [`\n\n${PULL_REQUEST_ENDED_CLOSING}`, PULL_REQUEST_ENDED_CLOSING],
    [`\n\n${WATCHING_CLOSING}`, WATCHING_CLOSING_PLURAL],
  ] as const;
  const outcomes = wakes.map((wake) => wake.notification.outcome);
  return {
    text: [
      ...wakes.map(({ text }) => {
        const closing = closings.find(([single]) => text.endsWith(single));
        return closing ? text.slice(0, -closing[0].length) : text;
      }),
      ...closings.flatMap(([single, combined]) =>
        wakes.some(({ text }) => text.endsWith(single)) ? [combined] : [],
      ),
    ].join("\n\n"),
    notification: {
      source: { kind: "monitor" },
      outcome: watchOutcome(outcomes),
      summary: wakes.map((wake) => wake.notification.summary).join("; "),
    },
  };
}

export function pullRequestWatchEndMessage(input: {
  readonly number: number;
  readonly url: string;
  readonly detail: Pick<PullRequestDetail, "state" | "baseBranch" | "mergeCommitSha" | "mergedBy">;
}): { readonly text: string; readonly notification: OrchestrationV2Notification } {
  const { detail } = input;
  const merged = detail.state === "merged";
  const how = merged
    ? [
        `was merged into ${detail.baseBranch}`,
        detail.mergedBy ? ` by ${detail.mergedBy.login}` : "",
        detail.mergeCommitSha ? ` as ${detail.mergeCommitSha.slice(0, 7)}` : "",
      ].join("")
    : "was closed without merging";
  return {
    text: `${[
      `Pull request #${input.number} (${input.url}) ${how}, so T3 Code stopped watching it.`,
      ...(merged ? [] : ["If it is reopened, call watch_pull_request to watch it again."]),
    ].join(" ")}\n\n${PULL_REQUEST_ENDED_CLOSING}`,
    notification: {
      source: { kind: "monitor" },
      outcome: merged ? "completed" : "updated",
      summary: `#${input.number}: ${merged ? "merged" : "closed"}, stopped watching`,
    },
  };
}

const NARROWED = {
  checks: "checks, conflicts, or the merge queue",
  reviews: "comments or reviews",
} as const;

function watchText(
  number: number,
  url: string,
  lines: readonly string[],
  wakeOn: ThreadPullRequestWatch["wakeOn"],
  exhausted = false,
) {
  return [
    `Update on pull request #${number} (${url}), which T3 Code is watching for you:`,
    ...lines,
    ...(wakeOn === undefined || exhausted
      ? []
      : [
          "",
          `This watch wakes you only for ${NARROWED[wakeOn]}, and the merge or close. To wait for anything else, call watch_pull_request with another wakeOn.`,
        ]),
    "",
    exhausted
      ? `T3 Code stopped watching after ${PULL_REQUEST_WATCH_WAKE_LIMIT} comment-only updates in a row. Call watch_pull_request to watch it again.`
      : WATCHING_CLOSING,
  ].join("\n");
}

export function combineQueuedCheckNotice(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
  wake: PullRequestWatchWake,
) {
  const { source } = wake.notification;
  if (source.kind !== "monitor") return;
  const { pullRequest: stamp, approvalBatch: incoming } = source;
  if ((!incoming && !source.failureBatch) || !stamp?.headSha || source.otherPullRequests) return;
  const link = threadPullRequestsOf(projection.thread).find((candidate) =>
    threadPullRequestKeysEqual(candidate, stamp),
  );
  if (!link) return;
  const queued = new Set(
    projection.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
  );
  for (const message of projection.messages) {
    if (!queued.has(message.id) || !message.notification) continue;
    const previous = message.notification.source;
    if (
      previous.kind !== "monitor" ||
      previous.otherPullRequests ||
      !previous.pullRequest ||
      previous.pullRequest.watchStartedAt !== stamp.watchStartedAt ||
      previous.pullRequest.headSha !== stamp.headSha ||
      !threadPullRequestKeysEqual(previous.pullRequest, stamp)
    ) {
      continue;
    }

    if (source.failureBatch && previous.failureBatch) return { ...message, ...wake };
    if (!incoming || !previous.approvalBatch) continue;
    const batch = {
      total: previous.approvalBatch.total + incoming.total,
      lines: [...previous.approvalBatch.lines, ...incoming.lines].slice(0, LISTED_ITEMS),
    };
    return {
      ...message,
      text: watchText(
        stamp.number,
        link.url,
        approvalLines(batch, ` on ${stamp.headSha.slice(0, 7)}`),
        link.watch?.wakeOn,
      ),
      notification: { ...message.notification, source: { ...previous, approvalBatch: batch } },
    };
  }
}

export function pullRequestWatchMessage(input: {
  readonly number: number;
  readonly url: string;
  readonly baseBranch: string;
  readonly headSha: string | null;
  readonly report: PullRequestWatchReport;
}): { readonly text: string; readonly notification: OrchestrationV2Notification } {
  const { changes, currentFailures, exhausted } = input.report;
  const context = {
    baseBranch: input.baseBranch,
    commit: input.headSha === null ? "" : ` on ${input.headSha.slice(0, 7)}`,
  };
  const only = changes.length === 1 ? changes[0] : undefined;
  const approvals =
    only?.kind === "checks-awaiting-approval" ? approvalBatch(only.checks) : undefined;
  const failureBatch = changes.every(
    (change) => change.kind === "checks-failed" || change.kind === "checks-finished",
  );
  // checks-failed holds only new jobs, so a cancellation could hide an earlier failure. List them
  // all unless checks-finished already does.
  const finished = changes.some((change) => change.kind === "checks-finished");
  const lines = changes.flatMap((change) =>
    changeLines(
      change.kind === "checks-failed" && !finished
        ? { ...change, failed: currentFailures }
        : change,
      context,
    ),
  );
  const outcomes = changes.map((change) => {
    switch (change.kind) {
      case "checks-failed":
      case "checks-finished":
        return currentFailures.every(isCancelled) ? "cancelled" : "failed";
      case "conflicting":
      case "needs-rebase":
      case "merge-queue-removed":
        return "failed";
      case "checks-passed":
        return "completed";
      default:
        return "updated";
    }
  });
  const summary = changes.map((change) => {
    const label = change.kind === "checks-failed" && cancellationLabel(currentFailures);
    return label ? `checks ${label}` : SUMMARY[change.kind];
  });
  if (exhausted) summary.push("stopped watching");
  return {
    text: watchText(input.number, input.url, lines, input.report.next.wakeOn, exhausted),
    notification: {
      source: {
        kind: "monitor",
        ...(approvals && { approvalBatch: approvals }),
        ...(failureBatch && { failureBatch: true as const }),
      },
      outcome: watchOutcome(outcomes),
      summary: `#${input.number}: ${summary.join(", ")}`,
    },
  };
}

/**
 * A cheap superset of active threads whose payload may hold a pull request `watch` key: in
 * canonical JSON the key is the token `"watch"` or escapes one of its ASCII letters as `\u00XX`.
 * Partial indexes reject json_each, so readers recheck links exactly and must spell this the same.
 */
export const PULL_REQUEST_WATCH_CANDIDATE_CONDITION = `deleted_at IS NULL AND archived_at IS NULL
  AND (instr(payload_json, '"watch"') > 0 OR instr(payload_json, char(92) || 'u00') > 0)`;
