import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import {
  type PullRequestCheck,
  PullRequestComment,
  type PullRequestReaction,
} from "@t3tools/contracts/pullRequest";
import { ThreadPullRequestWatch } from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";
import { assert, describe, it } from "@effect/vitest";
import { offerablePromptSuggestion } from "@t3tools/provider-core/server/promptSuggestion";

import {
  PULL_REQUEST_WATCH_WAKE_LIMIT,
  evaluatePullRequestWatch as evaluate,
  pullRequestWatchMessage,
  refreshQueuedPullRequestMessage,
  combinePullRequestWatchWakes,
} from "./pullRequestWatch.ts";

// These cases read the head once or at one moment, so the no-checks notice never comes due.
const evaluatePullRequestWatch = (
  ...[from, read, remarks, reactions]: [
    ...(Parameters<typeof evaluate> extends [...infer Head, number, unknown?] ? Head : never),
    reactions?: Parameters<typeof evaluate>[4],
  ]
) => evaluate(from, read, remarks, 0, reactions);

const STARTED = "2026-10-02T12:00:00.000Z";

const watch = (overrides: Partial<ThreadPullRequestWatch> = {}): ThreadPullRequestWatch => ({
  startedAt: STARTED,
  headSha: null,
  failedChecks: [],
  passed: false,
  passedChecks: [],
  remarksThrough: STARTED,
  remarkIds: [],
  conflicting: false,
  wakes: 0,
  ...overrides,
});

const run = (id: number) => `https://github.com/o/r/actions/runs/${id}`;

const check = (name: string, status: PullRequestCheck["status"]): PullRequestCheck => ({
  name,
  status,
  description: null,
  url: `https://ci.example/${name}`,
});

type Detail = Parameters<typeof evaluatePullRequestWatch>[1];

const capabilities = (checksAlwaysReport: boolean): Detail["capabilities"] => ({
  diff: true,
  comment: true,
  actions: [],
  mergeMethods: [],
  search: false,
  review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
  reviewers: { request: false, listCandidates: false },
  checksAlwaysReport,
});

const detail = (overrides: Partial<Detail> = {}): Detail => ({
  capabilities: capabilities(true),
  headSha: "aaaaaaaaaa",
  checks: [check("lint", "success"), check("test", "pending")],
  mergeability: "mergeable",
  viewer: "agent-user",
  author: { login: "agent-user", name: null, avatarUrl: null },
  ...overrides,
});

const remark = (
  login: string,
  createdAt: string,
  body = "Please rename this.",
): PullRequestComment => ({
  id: `${login}-${createdAt}`,
  kind: "review-comment",
  author: { login, name: null, avatarUrl: null },
  body,
  createdAt,
  url: `https://github.com/o/r/pull/1#${login}`,
  path: "src/index.ts",
  reviewState: null,
});

const noRemarks: ReadonlyArray<PullRequestComment> = [];

describe("evaluatePullRequestWatch", () => {
  it.each(["pending"] as const)("reports a required rebase once with %s CI", (status) => {
    const blocked = detail({
      mergeability: "unknown",
      rebaseRequired: true,
      checks: [check("test", status)],
    });
    const first = evaluatePullRequestWatch(watch(), blocked, noRemarks);
    assert.include(
      first.changes.map((change) => change.kind),
      "needs-rebase",
    );
    assert.deepEqual(evaluatePullRequestWatch(first.next, blocked, noRemarks).changes, []);
    const unknown = evaluatePullRequestWatch(
      first.next,
      { ...blocked, rebaseRequired: undefined },
      noRemarks,
    );
    assert.deepEqual(evaluatePullRequestWatch(unknown.next, blocked, noRemarks).changes, []);
    const clean = evaluatePullRequestWatch(
      first.next,
      { ...blocked, rebaseRequired: false },
      noRemarks,
    );
    assert.deepEqual(evaluatePullRequestWatch(clean.next, blocked, noRemarks).changes, [
      { kind: "needs-rebase" },
    ]);
    assert.include(
      evaluatePullRequestWatch(
        first.next,
        { ...blocked, headSha: "bbbbbbbbbb" },
        noRemarks,
      ).changes.map((change) => change.kind),
      "needs-rebase",
    );
    const pushedChecking = evaluatePullRequestWatch(
      first.next,
      { ...blocked, headSha: "bbbbbbbbbb", rebaseRequired: undefined },
      noRemarks,
    );
    assert.deepEqual(pushedChecking.changes, []);
    assert.isUndefined(pushedChecking.next.rebaseRequired);
    assert.include(
      evaluatePullRequestWatch(
        pushedChecking.next,
        { ...blocked, headSha: "bbbbbbbbbb", rebaseRequired: true },
        noRemarks,
      ).changes.map((change) => change.kind),
      "needs-rebase",
    );
  });

  it.each([false])("baselines already-passed checks (required: %s)", (required) => {
    const green = detail({ checks: [{ ...check("test", "success"), required }] });
    const baseline = evaluatePullRequestWatch(watch({ awaitingBaseline: "all" }), green, noRemarks);
    assert.deepEqual(baseline.changes, []);
    assert.equal(baseline.next.headSha, green.headSha);
    assert.isTrue(baseline.next.passed);
    assert.deepEqual(baseline.next.passedChecks, ["test"]);
    assert.isFalse(baseline.exhausted);
    assert.deepEqual(evaluatePullRequestWatch(baseline.next, green, noRemarks).changes, []);

    const pending = evaluatePullRequestWatch(
      baseline.next,
      detail({ checks: [{ ...check("test", "pending"), required }] }),
      noRemarks,
    );
    assert.deepEqual(pending.changes, []);
    const failed = evaluatePullRequestWatch(
      pending.next,
      detail({ checks: [{ ...check("test", "failure"), required }] }),
      noRemarks,
    );
    assert.equal(failed.changes[0]?.kind, "checks-failed");
    const passed = evaluatePullRequestWatch(failed.next, green, noRemarks);
    assert.deepEqual(passed.changes, [{ kind: "checks-passed", count: 1, required }]);
    assert.deepEqual(
      evaluatePullRequestWatch(passed.next, { ...green, headSha: "bbbbbbbbbb" }, noRemarks).changes,
      [{ kind: "checks-passed", count: 1, required }],
    );
  });

  it.each([false])("reports CI that passes during registration once (required: %s)", (required) => {
    const green = detail({ checks: [{ ...check("test", "success"), required }] });
    for (const awaitingBaseline of ["all", "checks"] as const) {
      const first = evaluatePullRequestWatch(
        watch({ awaitingBaseline, checksPending: true }),
        green,
        noRemarks,
      );
      assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required }]);
      assert.isFalse(first.next.checksPending);
      assert.deepEqual(evaluatePullRequestWatch(first.next, green, noRemarks).changes, []);
    }
  });

  it("baselines existing failures and conflicts, then reports new ones", () => {
    const broken = detail({
      checks: [check("lint", "failure"), check("test", "pending")],
      mergeability: "conflicting",
      rebaseRequired: true,
    });
    const baseline = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      broken,
      noRemarks,
    );
    assert.deepEqual(baseline.changes, []);
    assert.deepEqual(baseline.next.failedChecks, ["lint"]);
    assert.isFalse(baseline.next.passed);
    assert.isTrue(baseline.next.conflicting);
    assert.isTrue(baseline.next.rebaseRequired);
    assert.deepEqual(evaluatePullRequestWatch(baseline.next, broken, noRemarks).changes, []);

    const failed = evaluatePullRequestWatch(
      baseline.next,
      { ...broken, checks: [check("lint", "failure"), check("test", "failure")] },
      noRemarks,
    );
    assert.deepEqual(failed.changes, [
      { kind: "checks-failed", failed: [check("test", "failure")] },
    ]);
    const clean = evaluatePullRequestWatch(
      failed.next,
      detail({ rebaseRequired: false }),
      noRemarks,
    );
    assert.deepEqual(clean.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(clean.next, broken, noRemarks).changes, [
      { kind: "checks-failed", failed: [check("lint", "failure")] },
      { kind: "conflicting" },
      { kind: "needs-rebase" },
    ]);
  });

  it("reports failures on the first read only when CI was pending at the start", () => {
    const red = detail({ checks: [check("lint", "failure"), check("test", "pending")] });
    const pending = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all", checksPending: true }),
      red,
      noRemarks,
    );
    assert.deepEqual(pending.changes, [
      { kind: "checks-failed", failed: [check("lint", "failure")] },
    ]);
    assert.deepEqual(
      evaluatePullRequestWatch(
        pending.next,
        detail({ checks: [check("lint", "failure"), check("test", "success")] }),
        noRemarks,
      ).changes,
      [{ kind: "checks-finished", passed: 1, failing: [check("lint", "failure")] }],
    );
    assert.deepEqual(
      evaluatePullRequestWatch(
        watch({ awaitingBaseline: "all", checksPending: false }),
        red,
        noRemarks,
      ).changes,
      [],
    );

    // A read the host could not finish keeps the baseline and must keep the seed with it.
    const placeholder = { ...check("Workflow approval status", "pending"), placeholder: true };
    const incomplete = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all", checksPending: true }),
      detail({ checks: [check("lint", "success"), placeholder] }),
      noRemarks,
    );
    assert.deepEqual(incomplete.changes, []);
    assert.deepEqual(
      evaluatePullRequestWatch(
        incomplete.next,
        detail({ checks: [check("lint", "success"), check("gated", "failure")] }),
        noRemarks,
      ).changes,
      [
        { kind: "checks-failed", failed: [check("gated", "failure")] },
        { kind: "checks-finished", passed: 1, failing: [check("gated", "failure")] },
      ],
    );
  });

  it("reports remarks after the watch started while baselining checks and conflicts", () => {
    const green = detail({
      checks: [check("test", "success")],
      mergeability: "conflicting",
    });
    const comments = [
      remark("reviewer", "2026-10-02T11:00:00Z"),
      remark("reviewer", "2026-10-02T12:06:00Z"),
    ];
    const baseline = evaluatePullRequestWatch(watch({ awaitingBaseline: "all" }), green, comments);
    assert.deepEqual(baseline.changes, [{ kind: "remarks", remarks: [comments[1]!] }]);
    assert.isTrue(baseline.next.passed);
    assert.isTrue(baseline.next.conflicting);
    assert.equal(baseline.next.wakes, 1);
    assert.deepEqual(evaluatePullRequestWatch(baseline.next, green, comments).changes, []);
  });

  it.each(["success"] as const)(
    "reports %s on checks that appear after a first read without any",
    (status) => {
      const empty = evaluatePullRequestWatch(
        watch({ awaitingBaseline: "all" }),
        detail({ checks: [] }),
        noRemarks,
      );
      assert.deepEqual(empty.changes, []);
      assert.isUndefined(empty.next.awaitingBaseline);
      assert.isTrue(empty.next.checksPending);
      assert.deepEqual(
        evaluatePullRequestWatch(empty.next, detail({ checks: [check("test", status)] }), noRemarks)
          .changes,
        status === "success"
          ? [{ kind: "checks-passed", count: 1, required: false }]
          : [{ kind: "checks-failed", failed: [check("test", "failure")] }],
      );
    },
  );

  it("reports pending advisory checks finishing after a required-check baseline", () => {
    const initial = detail({
      checks: [{ ...check("test", "success"), required: true }, check("bot", "pending")],
    });
    const baseline = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      initial,
      noRemarks,
    );
    assert.deepEqual(baseline.changes, []);
    const settled = evaluatePullRequestWatch(
      baseline.next,
      {
        ...initial,
        checks: [initial.checks[0]!, check("bot", "success")],
      },
      noRemarks,
    );
    assert.deepEqual(settled.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(
      evaluatePullRequestWatch(
        settled.next,
        {
          ...initial,
          checks: [initial.checks[0]!, check("bot", "success")],
        },
        noRemarks,
      ).changes,
      [],
    );
  });

  it("tells of a job held for a deployment review, and once more when the other checks pass", () => {
    const deploy = { ...check("deploy", "action-required"), url: `${run(1)}/job/2` };
    const running = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [check("test", "pending"), deploy] }),
      noRemarks,
    );
    assert.deepEqual(running.changes, [{ kind: "checks-awaiting-approval", checks: [deploy] }]);

    // A read that misses the hold keeps the wake owed.
    const omitted = evaluatePullRequestWatch(
      running.next,
      detail({ checks: [check("test", "success")] }),
      noRemarks,
    );
    assert.deepEqual(omitted.changes, []);
    // A queued workflow is listed under its own name until its jobs start.
    const queued = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [check("CI", "pending"), deploy] }),
      noRemarks,
    );
    const started = evaluatePullRequestWatch(
      queued.next,
      detail({ checks: [check("test", "pending"), deploy] }),
      noRemarks,
    );
    assert.deepEqual(started.changes, []);
    const held = detail({ checks: [check("test", "success"), deploy] });
    for (const before of [running, omitted, started]) {
      const settled = evaluatePullRequestWatch(before.next, held, noRemarks);
      assert.deepEqual(settled.changes, [
        { kind: "checks-passed", count: 1, required: false },
        { kind: "checks-awaiting-approval", checks: [deploy] },
      ]);
      assert.isFalse(settled.next.checksPending);
      assert.deepEqual(evaluatePullRequestWatch(settled.next, held, noRemarks).changes, []);
      // Losing sight of the hold for one read is not more news.
      const unseen = evaluatePullRequestWatch(
        settled.next,
        detail({ checks: [check("test", "success")] }),
        noRemarks,
      );
      assert.deepEqual(unseen.changes, []);
      assert.deepEqual(evaluatePullRequestWatch(unseen.next, held, noRemarks).changes, []);
      // A rerun during the same hold is reported like any other rerun.
      const rerun = evaluatePullRequestWatch(
        settled.next,
        detail({ checks: [check("test", "pending"), deploy] }),
        noRemarks,
      );
      assert.deepEqual(rerun.changes, []);
      assert.deepEqual(evaluatePullRequestWatch(rerun.next, held, noRemarks).changes, [
        { kind: "checks-passed", count: 1, required: false },
        { kind: "checks-awaiting-approval", checks: [deploy] },
      ]);
    }

    // CI that registers after the hold, or fails and is fixed during it, owes the same wake.
    const alone = evaluatePullRequestWatch(watch(), detail({ checks: [deploy] }), noRemarks);
    const failing = evaluatePullRequestWatch(
      running.next,
      detail({ checks: [check("test", "failure"), deploy] }),
      noRemarks,
    );
    const late = evaluatePullRequestWatch(
      alone.next,
      detail({ checks: [check("test", "pending"), deploy] }),
      noRemarks,
    );
    for (const before of [late, failing]) {
      assert.deepEqual(evaluatePullRequestWatch(before.next, held, noRemarks).changes, [
        { kind: "checks-passed", count: 1, required: false },
        { kind: "checks-awaiting-approval", checks: [deploy] },
      ]);
    }

    // CI can finish between reads, right after a push or as another job is held.
    const pushed = { headSha: "bbbbbbbbbb", checks: [check("test", "success"), deploy] };
    const preview = { ...check("preview", "action-required"), url: `${run(1)}/job/3` };
    const both = { checks: [check("test", "success"), deploy, preview] };
    for (const [read, holds] of [
      [pushed, [deploy]],
      [both, [deploy, preview]],
    ] as const) {
      assert.deepEqual(evaluatePullRequestWatch(alone.next, detail(read), noRemarks).changes, [
        { kind: "checks-passed", count: 1, required: false },
        { kind: "checks-awaiting-approval", checks: holds },
      ]);
    }

    // An optional hold, or its job after approval, leaves the required checks to pass alone.
    const required = { ...check("test", "success"), required: true };
    for (const status of ["action-required", "pending"] as const) {
      const optional = { checks: [required, check("lint", "pending"), { ...deploy, status }] };
      const passed = evaluatePullRequestWatch(running.next, detail(optional), noRemarks);
      assert.deepEqual(passed.changes[0], { kind: "checks-passed", count: 1, required: true });
      // The same required checks are not told twice when the owed check goes away.
      const gone = detail({ checks: [required, deploy] });
      assert.deepEqual(evaluatePullRequestWatch(passed.next, gone, noRemarks).changes, []);
      // The deploy stays owed through a read that misses it.
      const missed = evaluatePullRequestWatch(
        passed.next,
        detail({ checks: [required] }),
        noRemarks,
      );
      const deployed = detail({ checks: [required, { ...deploy, status: "success" }] });
      assert.deepEqual(missed.changes, []);
      assert.deepEqual(evaluatePullRequestWatch(missed.next, deployed, noRemarks).changes, [
        { kind: "checks-passed", count: 2, required: false },
      ]);
    }
    const gated = detail({ checks: [required, { ...deploy, required: true }] });
    const blocked = evaluatePullRequestWatch(alone.next, gated, noRemarks);
    assert.deepEqual(blocked.changes, []);
  });

  it("tells of each held job in one workflow run, and keeps a hold that a read misses", () => {
    const job = (name: string, status: PullRequestCheck["status"], id: number) => ({
      ...check(name, status),
      url: `${run(1)}/job/${id}`,
    });
    const test = job("test", "success", 1);
    const staging = job("deploy-staging", "action-required", 2);
    const first = evaluatePullRequestWatch(watch(), detail({ checks: [test, staging] }), noRemarks);
    assert.deepEqual(first.changes, [{ kind: "checks-awaiting-approval", checks: [staging] }]);

    // Older versions saved the run URL for a held job.
    const legacy = evaluatePullRequestWatch(
      { ...first.next, awaitingApproval: [run(1)] },
      detail({ checks: [test, staging] }),
      noRemarks,
    );
    assert.deepEqual(legacy.changes, []);
    assert.deepEqual(legacy.next.awaitingApproval, first.next.awaitingApproval);

    const missed = evaluatePullRequestWatch(first.next, detail({ checks: [test] }), noRemarks);
    assert.deepEqual(missed.changes, []);
    assert.isFalse(missed.next.passed);

    const deployed = job("deploy-staging", "success", 2);
    const production = job("deploy-production", "action-required", 3);
    // Approving the first hold early keeps the wake owed for the checks still running.
    const lint = (status: PullRequestCheck["status"]) => ({ ...job("lint", status, 9), url: null });
    let early = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [lint("pending"), staging] }),
      noRemarks,
    );
    early = evaluatePullRequestWatch(
      early.next,
      detail({ checks: [lint("pending"), deployed] }),
      noRemarks,
    );
    assert.deepEqual(early.changes, []);
    early = evaluatePullRequestWatch(
      early.next,
      detail({ checks: [lint("success"), deployed, production] }),
      noRemarks,
    );
    assert.deepEqual(early.changes, [
      { kind: "checks-passed", count: 2, required: false },
      { kind: "checks-awaiting-approval", checks: [production] },
    ]);
    const second = detail({ checks: [test, deployed, production] });
    const next = evaluatePullRequestWatch(missed.next, second, noRemarks);
    assert.deepEqual(next.changes, [
      { kind: "checks-passed", count: 2, required: false },
      { kind: "checks-awaiting-approval", checks: [production] },
    ]);
    const done = detail({ checks: [test, deployed, { ...production, status: "success" }] });
    assert.deepEqual(evaluatePullRequestWatch(next.next, done, noRemarks).changes, [
      { kind: "checks-passed", count: 3, required: false },
    ]);
  });

  it("reports each workflow awaiting approval once, even across incomplete reads", () => {
    const bot = check("bot", "success");
    const approval = { ...check("CI", "action-required"), url: run(1) };
    const gated = detail({ checks: [bot, approval] });
    const first = evaluatePullRequestWatch(watch(), gated, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "checks-awaiting-approval", checks: [approval] }]);

    // GitHub's approval read can answer empty while the rest of the checks read fine.
    const missing = evaluatePullRequestWatch(first.next, detail({ checks: [bot] }), noRemarks);
    assert.deepEqual(missing.changes, []);
    assert.isFalse(missing.next.passed);
    assert.deepEqual(evaluatePullRequestWatch(missing.next, gated, noRemarks).changes, []);
    const later = { ...check("Preview", "action-required"), url: run(2) };
    const another = { ...approval, url: run(3) };
    const batch = detail({ checks: [approval, later, another, later] });
    const more = evaluatePullRequestWatch(missing.next, batch, noRemarks);
    assert.deepEqual(more.changes, [
      { kind: "checks-awaiting-approval", checks: [later, another] },
    ]);
    assert.deepEqual(evaluatePullRequestWatch(more.next, batch, noRemarks).changes, []);

    const unnamed = { ...check("Docs", "action-required"), url: null };
    const named = detail({ checks: [bot, unnamed] });
    const alone = evaluatePullRequestWatch(watch(), named, noRemarks);
    assert.deepEqual(alone.changes, [{ kind: "checks-awaiting-approval", checks: [unnamed] }]);
    const placeholder = { ...unnamed, name: "Workflow approval status", placeholder: true };
    const unlisted = evaluatePullRequestWatch(
      alone.next,
      detail({ checks: [bot, placeholder] }),
      noRemarks,
    );
    assert.deepEqual(unlisted.changes, []);
    assert.isFalse(unlisted.next.passed);
    assert.deepEqual(evaluatePullRequestWatch(unlisted.next, named, noRemarks).changes, []);
    const dropped = evaluatePullRequestWatch(alone.next, detail({ checks: [bot] }), noRemarks);
    assert.deepEqual(dropped.changes, []);
    assert.isFalse(dropped.next.passed);
    assert.deepEqual(dropped.next.awaitingApproval, [unnamed.name]);
    assert.deepEqual(evaluatePullRequestWatch(dropped.next, named, noRemarks).changes, []);
    const namedPending = evaluatePullRequestWatch(
      dropped.next,
      detail({
        checks: [
          { ...bot, required: true },
          { ...unnamed, status: "pending" },
        ],
      }),
      noRemarks,
    );
    assert.deepEqual(namedPending.changes, []);
    assert.isFalse(namedPending.next.passed);
    const namedDone = detail({ checks: [bot, { ...unnamed, status: "success" }] });
    const namedFinished = evaluatePullRequestWatch(namedPending.next, namedDone, noRemarks);
    assert.deepEqual(namedFinished.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(namedFinished.next.awaitingApproval, []);
    assert.deepEqual(
      evaluatePullRequestWatch(namedFinished.next, namedDone, noRemarks).changes,
      [],
    );
    const pushed = detail({ headSha: "bbbbbbbbbb", checks: [bot] });
    assert.deepEqual(evaluatePullRequestWatch(missing.next, pushed, noRemarks).changes, [
      { kind: "checks-passed", count: 1, required: false },
    ]);

    // Approved, the run's jobs carry their own names under the run's URL.
    const job = { ...check("lint", "success"), url: `${run(1)}/job/7` };
    const pending = { ...check("test", "pending"), url: `${run(1)}/job/8` };
    const required = { ...bot, required: true };
    const gatedRequired = detail({ checks: [required, approval] });
    const running = evaluatePullRequestWatch(
      evaluatePullRequestWatch(watch(), gatedRequired, noRemarks).next,
      detail({ checks: [required, job, pending] }),
      noRemarks,
    );
    assert.deepEqual(running.changes, []);
    assert.isFalse(running.next.passed);
    assert.deepEqual(running.next.awaitingApproval, [`${run(1)}/`]);
    const overlap = evaluatePullRequestWatch(
      running.next,
      detail({ checks: [required, job, { ...pending, url: `${run(2)}/job/9` }] }),
      noRemarks,
    );
    assert.deepEqual(overlap.changes, []);
    assert.isFalse(overlap.next.passed);
    assert.deepEqual(overlap.next.awaitingApproval, [`${run(1)}/`]);
    const unlinked = evaluatePullRequestWatch(
      overlap.next,
      detail({ checks: [required, job, { ...pending, url: null }] }),
      noRemarks,
    );
    assert.deepEqual(unlinked.changes, []);
    assert.isFalse(unlinked.next.passed);
    assert.deepEqual(unlinked.next.awaitingApproval, [`${run(1)}/`]);
    const advisory = evaluatePullRequestWatch(
      unlinked.next,
      detail({ checks: [required, job, { ...pending, url: "https://ci.example/test" }] }),
      noRemarks,
    );
    assert.deepEqual(advisory.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(advisory.next.awaitingApproval, []);
    const completed = detail({ checks: [required, job, { ...pending, status: "success" }] });
    const finished = evaluatePullRequestWatch(unlinked.next, completed, noRemarks);
    assert.deepEqual(finished.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(finished.next.awaitingApproval, []);
    assert.deepEqual(evaluatePullRequestWatch(finished.next, completed, noRemarks).changes, []);

    const done = evaluatePullRequestWatch(missing.next, detail({ checks: [bot, job] }), noRemarks);
    assert.deepEqual(done.changes, [{ kind: "checks-passed", count: 2, required: false }]);
  });

  it("wakes when remaining CI finishes after an earlier failure", () => {
    const running = detail({
      checks: [check("android (31, shard 8/8)", "failure"), check("android (36)", "pending")],
    });
    const early = evaluatePullRequestWatch(watch(), running, noRemarks);
    assert.deepEqual(early.changes, [{ kind: "checks-failed", failed: [running.checks[0]!] }]);
    const finished = detail({
      checks: [running.checks[0]!, check("android (36)", "success")],
    });
    const report = evaluatePullRequestWatch(early.next, finished, noRemarks);
    assert.deepEqual(report.changes, [
      { kind: "checks-finished", passed: 1, failing: [running.checks[0]!] },
    ]);
    assert.deepEqual(evaluatePullRequestWatch(report.next, finished, noRemarks).changes, []);
  });

  it("deduplicates failed completion across empty reads, reruns, later checks, and pushes", () => {
    const failed = check("lint", "failure");
    const finished = detail({ checks: [failed, check("test", "success")] });
    const reported = evaluatePullRequestWatch(watch(), finished, noRemarks);
    assert.deepEqual(reported.changes, [
      { kind: "checks-failed", failed: [failed] },
      { kind: "checks-finished", passed: 1, failing: [failed] },
    ]);
    const unreadable = evaluatePullRequestWatch(reported.next, detail({ checks: [] }), noRemarks);
    assert.deepEqual(
      evaluatePullRequestWatch(
        unreadable.next,
        { ...finished, checks: finished.checks.toReversed() },
        noRemarks,
      ).changes,
      [],
    );
    const pending = evaluatePullRequestWatch(
      reported.next,
      detail({ checks: [failed, check("test", "pending")] }),
      noRemarks,
    );
    assert.deepEqual(pending.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(pending.next, finished, noRemarks).changes, [
      { kind: "checks-finished", passed: 1, failing: [failed] },
    ]);
    const late = evaluatePullRequestWatch(
      reported.next,
      detail({ checks: [...finished.checks, check("package", "success")] }),
      noRemarks,
    );
    assert.deepEqual(late.changes, [{ kind: "checks-finished", passed: 2, failing: [failed] }]);
    const pushed = evaluatePullRequestWatch(
      reported.next,
      { ...finished, headSha: "bbbbbbbbbb" },
      noRemarks,
    );
    assert.deepEqual(pushed.changes, [
      { kind: "checks-failed", failed: [failed] },
      { kind: "checks-finished", passed: 1, failing: [failed] },
    ]);
    assert.deepEqual(
      evaluatePullRequestWatch(pushed.next, { ...finished, headSha: "bbbbbbbbbb" }, noRemarks)
        .changes,
      [],
    );
  });

  it("wakes when remaining CI finishes after required checks passed", () => {
    const green = detail({
      checks: [{ ...check("lint", "success"), required: true }, check("iOS", "pending")],
    });
    const early = evaluatePullRequestWatch(watch(), green, noRemarks);
    const finished = evaluatePullRequestWatch(
      early.next,
      {
        ...green,
        checks: green.checks.map((check) => ({ ...check, status: "success" })),
      },
      noRemarks,
    );
    assert.deepEqual(finished.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(
      evaluatePullRequestWatch(
        finished.next,
        {
          ...green,
          checks: green.checks.map((check) => ({ ...check, status: "success" })),
        },
        noRemarks,
      ).changes,
      [],
    );
    const pushed = evaluatePullRequestWatch(
      finished.next,
      { ...green, headSha: "bbbbbbbbbb" },
      noRemarks,
    );
    assert.equal(pushed.changes.length, 1);
    assert.deepEqual(
      evaluatePullRequestWatch(
        pushed.next,
        {
          ...green,
          headSha: "bbbbbbbbbb",
          checks: green.checks.map((check) => ({ ...check, status: "success" })),
        },
        noRemarks,
      ).changes,
      [{ kind: "checks-passed", count: 2, required: false }],
    );
  });

  it("reports a fifth required aggregate even when it starts and finishes between sweeps", () => {
    const checks = [
      "Analyze (actions)",
      "Analyze (javascript-typescript)",
      "Release Note",
      "lint",
    ].map((name) => ({ ...check(name, "success"), required: true }));
    const early = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [...checks, check("iOS", "pending")] }),
      noRemarks,
    );
    const late = detail({
      checks: [...checks, { ...check("e2e", "success"), required: true }, check("iOS", "pending")],
    });
    const aggregate = evaluatePullRequestWatch(early.next, late, noRemarks);
    assert.deepEqual(aggregate.changes, [{ kind: "checks-passed", count: 5, required: true }]);
    assert.deepEqual(evaluatePullRequestWatch(aggregate.next, late, noRemarks).changes, []);
  });

  it("keeps a missing required aggregate pending and wakes once it finishes", () => {
    const checks = [
      "Analyze (actions)",
      "Analyze (javascript-typescript)",
      "Release Note",
      "lint",
    ].map((name) => ({ ...check(name, "success"), required: true }));
    const pending = detail({ checks: [...checks, { ...check("e2e", "pending"), required: true }] });
    const waiting = evaluatePullRequestWatch(watch(), pending, noRemarks);
    assert.deepEqual(waiting.changes, []);
    const finished = evaluatePullRequestWatch(
      waiting.next,
      {
        ...pending,
        checks: pending.checks.map((check) => ({ ...check, status: "success" })),
      },
      noRemarks,
    );
    assert.deepEqual(finished.changes, [{ kind: "checks-passed", count: 5, required: true }]);
  });

  it("deduplicates reordered checks and reports a rerun or later completed check", () => {
    const green = detail({
      checks: [{ ...check("lint", "success"), required: true }, check("iOS", "success")],
    });
    const first = evaluatePullRequestWatch(watch(), green, noRemarks);
    assert.equal(first.changes.length, 1);
    assert.deepEqual(
      evaluatePullRequestWatch(
        first.next,
        { ...green, checks: green.checks.toReversed() },
        noRemarks,
      ).changes,
      [],
    );
    const unreadable = evaluatePullRequestWatch(first.next, detail({ checks: [] }), noRemarks);
    assert.deepEqual(evaluatePullRequestWatch(unreadable.next, green, noRemarks).changes, []);
    const rerun = evaluatePullRequestWatch(
      first.next,
      { ...green, checks: [green.checks[0]!, check("iOS", "pending")] },
      noRemarks,
    );
    assert.deepEqual(rerun.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(rerun.next, green, noRemarks).changes, [
      { kind: "checks-passed", count: 2, required: false },
    ]);
    const late = evaluatePullRequestWatch(
      first.next,
      { ...green, checks: [...green.checks, check("performance", "success")] },
      noRemarks,
    );
    assert.deepEqual(late.changes, [{ kind: "checks-passed", count: 3, required: false }]);
  });

  it("reports each failure at once, even while another check never finishes", () => {
    const bot = check("CodeRabbit", "pending");
    const first = detail({ checks: [check("lint", "failure"), check("test", "pending"), bot] });
    const lint = evaluatePullRequestWatch(watch(), first, noRemarks);
    assert.deepEqual(lint.changes, [{ kind: "checks-failed", failed: [check("lint", "failure")] }]);
    assert.deepEqual(evaluatePullRequestWatch(lint.next, first, noRemarks).changes, []);

    const second = detail({ checks: [check("lint", "failure"), check("test", "failure"), bot] });
    const test = evaluatePullRequestWatch(lint.next, second, noRemarks);
    assert.deepEqual(test.changes, [{ kind: "checks-failed", failed: [check("test", "failure")] }]);

    const rerun = evaluatePullRequestWatch(test.next, first, noRemarks);
    assert.equal(evaluatePullRequestWatch(rerun.next, second, noRemarks).changes.length, 1);

    const pushed = detail({ ...second, headSha: "bbbbbbbbbb" });
    assert.equal(evaluatePullRequestWatch(test.next, pushed, noRemarks).changes.length, 1);

    const approval = { ...check("CI", "action-required"), url: run(1) };
    const gated = detail({ checks: [approval, check("lint", "failure")] });
    assert.deepEqual(evaluatePullRequestWatch(watch(), gated, noRemarks).changes, [
      { kind: "checks-failed", failed: [check("lint", "failure")] },
      { kind: "checks-awaiting-approval", checks: [approval] },
    ]);
  });

  it("reports passed once the required checks pass, whatever the others do", () => {
    const required = (name: string, status: PullRequestCheck["status"]) => ({
      ...check(name, status),
      required: true,
    });
    const green = detail({
      checks: [required("test", "success"), required("lint", "success"), check("bot", "pending")],
    });
    const passed = evaluatePullRequestWatch(watch(), green, noRemarks);
    assert.deepEqual(passed.changes, [{ kind: "checks-passed", count: 2, required: true }]);
    assert.deepEqual(evaluatePullRequestWatch(passed.next, green, noRemarks).changes, []);

    const plain = detail({ checks: [check("test", "success"), check("bot", "pending")] });
    assert.deepEqual(evaluatePullRequestWatch(watch(), plain, noRemarks).changes, []);
  });

  // A check that started and finished between reads left the agent waiting on a watch that never woke.
  it("reports passed once more for a check that shows up already passed where none is required", () => {
    const first = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [check("test", "success")] }),
      noRemarks,
    );
    assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required: false }]);
    const both = detail({ checks: [check("test", "success"), check("e2e", "success")] });
    const second = evaluatePullRequestWatch(first.next, both, noRemarks);
    assert.deepEqual(second.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    // regression: #16208 a check list that varies between reads must not wake again and again
    const flipped = evaluatePullRequestWatch(
      second.next,
      detail({ checks: [check("test", "success")] }),
      noRemarks,
    );
    assert.deepEqual(flipped.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(flipped.next, both, noRemarks).changes, []);

    // Advisory names told earlier do not hide a check that later turns required.
    const required = (name: string) => ({ ...check(name, "success"), required: true });
    const promoted = evaluatePullRequestWatch(
      second.next,
      detail({ checks: [required("test"), check("e2e", "success")] }),
      noRemarks,
    );
    assert.deepEqual(promoted.changes, []);
    const gated = detail({
      checks: [required("test"), required("e2e"), check("deploy", "pending")],
    });
    assert.deepEqual(evaluatePullRequestWatch(promoted.next, gated, noRemarks).changes, [
      { kind: "checks-passed", count: 2, required: true },
    ]);
  });

  it("reports all CI once for a watch saved before completion sets were recorded", () => {
    const green = detail({ checks: [{ ...check("test", "success"), required: true }] });
    const told = watch({ headSha: "aaaaaaaaaa", passed: true });
    const saved = evaluatePullRequestWatch(told, green, noRemarks);
    assert.deepEqual(saved.changes, [{ kind: "checks-passed", count: 1, required: false }]);
    assert.deepEqual(evaluatePullRequestWatch(saved.next, green, noRemarks).changes, []);
    assert.deepEqual(saved.next.passedChecks, ["test"]);
  });

  it("ignores edits after the watermark without spending the wake limit", () => {
    const old = remark("greptile[bot]", "2026-10-02T11:00:00Z");
    const watching = watch({
      headSha: "aaaaaaaaaa",
      remarkIds: [old.id],
      wakes: PULL_REQUEST_WATCH_WAKE_LIMIT - 1,
    });
    assert.deepEqual(evaluatePullRequestWatch(watching, detail(), [old]).changes, []);
    const edited = { ...old, editedAt: "2026-10-02T12:06:00Z" };
    const report = evaluatePullRequestWatch(watching, detail(), [edited]);
    assert.deepEqual(report.changes, []);
    assert.equal(report.next.remarksThrough, watching.remarksThrough);
    assert.deepEqual(report.next.remarkIds, [old.id]);
    assert.equal(report.next.wakes, watching.wakes);
    assert.isFalse(report.exhausted);
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), [edited]).changes, []);
    const late = { ...remark("reviewer", "2026-10-02T12:06:00Z"), id: "late" };
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), [edited, late]).changes, [
      { kind: "remarks", remarks: [late] },
    ]);
  });

  it("ignores repeated edits at the watermark and still reports newly posted remarks", () => {
    const seen = remark("ci-bot", "2026-10-10T19:52:40.000Z");
    const watching = watch({
      headSha: "aaaaaaaaaa",
      remarksThrough: seen.createdAt,
      remarkIds: [seen.id],
      wakes: 2,
    });
    assert.deepEqual(evaluatePullRequestWatch(watching, detail(), [seen]).changes, []);
    const edited = { ...seen, editedAt: "2026-10-10T20:04:50.000Z" };
    const first = evaluatePullRequestWatch(watching, detail(), [edited]);
    assert.deepEqual(first.changes, []);
    assert.strictEqual(first.next.remarksThrough, seen.createdAt);
    assert.deepEqual(evaluatePullRequestWatch(first.next, detail(), [edited]).changes, []);
    const again = { ...seen, editedAt: "2026-10-10T20:05:50.000Z" };
    const second = evaluatePullRequestWatch(first.next, detail(), [again]);
    assert.deepEqual(second.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(second.next, detail(), [again]).changes, []);
    const own = { ...edited, author: { login: "agent-user", name: null, avatarUrl: null } };
    assert.deepEqual(evaluatePullRequestWatch(watching, detail(), [own]).changes, []);
    const posted = remark("reviewer", "2026-10-10T20:05:00.000Z");
    assert.deepEqual(evaluatePullRequestWatch(second.next, detail(), [again, posted]).changes, [
      { kind: "remarks", remarks: [posted] },
    ]);
  });

  it("ignores bot status chatter while retaining human comments and review findings", () => {
    const at = "2026-10-02T12:06:00Z";
    const limitMarker = "<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->";
    const limitNotice = `${limitMarker}\n\n> [!WARNING]\n> ## Review limit reached\n> \n> Wait.`;
    const statusBodies = [
      '<a href="https://app.coderabbit.ai/change-stack/123">View changes</a>',
      "## Codex Review Summary\nThis comment shows the latest Codex review activity.",
      "<details>\n<summary>Action performed</summary>Review requested.</details>",
      "<details><summary>Action not completed</summary>Try again later.</details>",
      "✅ Action performed\nReview requested.",
      "<details>\n<summary>✅ Actions performed</summary>\n\nReview triggered.\n\n</details>",
      "Your [plan](https://docs.coderabbit.ai/plans) has reached its rate limit.",
      "## Greptile Summary\nThis PR updates the sidebar.",
      "## Performance comparison\nResults for the latest commit.",
      "Review skipped: only documentation changed.",
      "[![Revix](https://revix.ai/badge/123)](https://revix.ai/reviews/123)",
      "![Revix](https://revix.ai/badge/123)",
      "**Actionable comments posted: 0**",
      "**Rate limit exceeded**\nTry again later.",
      "LGTM.",
      limitNotice,
    ] as const;
    const bot = { login: "review-bot", name: null, avatarUrl: null, isBot: true };
    const chatter = [
      ...statusBodies.map((body, index) => ({
        ...remark(bot.login, at, body),
        id: `status-${index}`,
        kind: "issue-comment" as const,
        path: null,
        author: bot,
      })),
      {
        ...remark("coderabbitai[bot]", at, statusBodies[5]),
        id: "suffix-status",
        kind: "issue-comment" as const,
        path: null,
      },
    ];
    const quiet = evaluatePullRequestWatch(
      watch({ headSha: "aaaaaaaaaa", wakes: 2 }),
      detail(),
      chatter,
    );
    assert.deepEqual(quiet.changes, []);
    assert.equal(quiet.next.remarksThrough, at);
    assert.equal(quiet.next.wakes, 2);
    assert.isFalse(quiet.exhausted);
    assert.deepEqual(
      evaluatePullRequestWatch(
        quiet.next,
        detail(),
        chatter.map((comment) => ({ ...comment, editedAt: "2026-10-02T12:07:00Z" })),
      ).changes,
      [],
    );

    const findings = [
      remark("reviewer", at, statusBodies[1]),
      {
        ...remark(bot.login, at, "**Actionable comments posted: 2**\nFix the null check."),
        author: bot,
        kind: "review" as const,
        path: null,
      },
      {
        ...remark(
          "chatgpt-codex-connector[bot]",
          at,
          "### 💡 Codex Review\nHere are some automated review suggestions.",
        ),
        kind: "issue-comment" as const,
        path: null,
      },
      {
        ...remark("reviewer", at, ""),
        id: "human-review",
        kind: "review" as const,
        path: null,
        reviewState: "APPROVED",
      },
      {
        ...remark("coderabbitai[bot]", at, ""),
        id: "bot-approval",
        kind: "review" as const,
        path: null,
        reviewState: "APPROVED",
      },
      {
        ...remark(bot.login, at, `${limitNotice}\n<summary>❌ Failed checks (1 warning)</summary>`),
        id: "limit-with-failed-checks",
        author: bot,
      },
      {
        ...remark(
          bot.login,
          at,
          `${limitMarker}\n\n> [!IMPORTANT]\n> ## Review skipped\n> \n> Too many files!`,
        ),
        id: "too-many-files",
        author: bot,
      },
      {
        ...remark(bot.login, at, "This dereferences a nullable value."),
        id: "inline-finding",
        author: bot,
      },
      {
        ...remark(
          bot.login,
          at,
          "[![Annotated bug](https://review.example/finding.png)](https://review.example/finding)",
        ),
        id: "image-finding",
        author: bot,
      },
      {
        ...remark(
          bot.login,
          at,
          "**Actionable comments posted: 0**\n<details><summary>Nitpick comments (1)</summary>Guard the null value.</details>",
        ),
        id: "non-inline-finding",
        kind: "review" as const,
        path: null,
        author: bot,
      },
    ];
    const report = evaluatePullRequestWatch(quiet.next, detail(), [...chatter, ...findings]);
    assert.deepEqual(report.changes, [{ kind: "remarks", remarks: findings }]);
    assert.deepEqual(
      evaluatePullRequestWatch(report.next, detail(), [...chatter, ...findings]).changes,
      [],
    );
  });

  it("does not treat a failed check read as a rerun", () => {
    const failed = detail({ checks: [check("lint", "failure")] });
    const reported = evaluatePullRequestWatch(watch(), failed, noRemarks);
    assert.equal(reported.changes.length, 1);
    const unreadable = evaluatePullRequestWatch(reported.next, detail({ checks: [] }), noRemarks);
    assert.deepEqual(evaluatePullRequestWatch(unreadable.next, failed, noRemarks).changes, []);
  });

  it("reports remarks from others once and never the agent's own", () => {
    const comments = [
      remark("agent-user", "2026-10-02T12:05:00Z", "Fixed in the latest push."),
      remark("macroscope-app[bot]", "2026-10-02T12:06:00Z"),
      remark("reviewer", "2026-10-02T11:00:00Z", "Older than the watch."),
    ];
    const report = evaluatePullRequestWatch(watch(), detail(), comments);
    assert.deepEqual(report.changes, [{ kind: "remarks", remarks: [comments[1]!] }]);
    assert.equal(report.next.remarksThrough, "2026-10-02T12:06:00Z");
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), comments).changes, []);
  });

  it("reports a new reaction on the description once, but not a review starting", () => {
    const react = (
      content: "eyes" | "thumbs-up",
      actors: ReadonlyArray<string>,
    ): PullRequestReaction => ({ content, count: actors.length, actors, viewerHasReacted: false });
    const read = (from: ThreadPullRequestWatch, reactions: ReadonlyArray<PullRequestReaction>) =>
      evaluatePullRequestWatch(from, detail(), noRemarks, reactions);

    // The first read records what is already there.
    const first = read(watch(), [react("thumbs-up", ["reviewer"])]);
    assert.deepEqual(first.changes, []);
    const started = read(first.next, [
      react("thumbs-up", ["reviewer"]),
      react("eyes", ["chatgpt-codex-connector"]),
    ]);
    assert.deepEqual(started.changes, []);
    const done = read(started.next, [
      react("thumbs-up", ["reviewer", "chatgpt-codex-connector", "agent-user"]),
    ]);
    assert.deepEqual(done.changes, [
      { kind: "reactions", reactions: ["thumbs-up:chatgpt-codex-connector"] },
    ]);
    assert.deepEqual(
      read(done.next, [react("thumbs-up", ["chatgpt-codex-connector"])]).changes,
      [],
    );
    // A pass that did not read the activity keeps what the agent was told.
    assert.deepEqual(
      evaluatePullRequestWatch(done.next, detail(), noRemarks).next.descriptionReactions,
      done.next.descriptionReactions,
    );
  });

  it("records Codex progress without waking the agent and reports findings", () => {
    const codexSummary = (
      status: "running" | "completed",
      findings: boolean | null,
      heading: string,
    ): PullRequestComment => {
      const state = JSON.stringify({
        code_review: {
          commit_sha: "aaaaaaaaaa",
          has_any_findings: findings,
          has_unresolved_findings: findings,
          status,
        },
        security_review: {
          commit_sha: null,
          has_any_findings: null,
          has_unresolved_findings: null,
          status: null,
        },
      });
      return {
        ...remark(
          "chatgpt-codex-connector[bot]",
          "2026-10-02T12:05:00Z",
          `<!-- codex-pull-request-review-summary -->
<!-- codex-review-state:v1 ${state} -->

<details>
<summary><strong>Codex Review Summary</strong>: ${heading}</summary>`,
        ),
        kind: "issue-comment",
        path: null,
      };
    };
    const first = evaluatePullRequestWatch(watch(), detail(), [
      codexSummary("running", null, "🔄 Running"),
    ]);
    assert.deepEqual(first.changes, []);
    assert.equal(first.next.wakes, 0);

    const finding = codexSummary("running", true, "🔄 Running");
    assert.deepEqual(evaluatePullRequestWatch(watch(), detail(), [finding]).changes, [
      { kind: "remarks", remarks: [finding] },
    ]);
  });

  it.each([
    [
      "a bot's leading badge",
      '<a href="https://app.coderabbit.ai/change-stack/o/r/pull/1?cs_source=review_comment"><picture><source media="(prefers-color-scheme: dark)" srcset="https://coderabbit.ai/badge-dark.svg"><img alt="Severity > `Minor`" src="https://coderabbit.ai/badge.svg"></picture></a>\r\n\r\n_⚠️ Potential issue_ | _🟠 Major_\r\n\r\n**Guard the empty list.**',
      "_⚠️ Potential issue_ | _🟠 Major_ **Guard the empty list.**",
    ],
  ])("quotes a remark's text without its HTML tags: %s", (_name, body, quoted) => {
    const report = evaluatePullRequestWatch(watch(), detail(), [
      remark("reviewer", "2026-10-02T12:06:00Z", body),
    ]);
    const { text } = pullRequestWatchMessage({
      host: "github.com",
      repository: "o/r",
      number: 1,
      url: "https://github.com/o/r/pull/1",
      baseBranch: "main",
      headSha: null,
      report,
    });
    assert.include(text, `: "${quoted}" `);
  });

  it("reports a conflict once, until the branch is clean again", () => {
    const conflicting = detail({ mergeability: "conflicting" });
    const first = evaluatePullRequestWatch(watch(), conflicting, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "conflicting" }]);
    const { headSha: _unreadHead, ...headUnread } = conflicting;
    const unread = evaluatePullRequestWatch(first.next, headUnread, noRemarks);
    assert.deepEqual(unread.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(unread.next, conflicting, noRemarks).changes, []);
    const recomputing = evaluatePullRequestWatch(
      first.next,
      detail({ mergeability: "unknown" }),
      noRemarks,
    );
    assert.deepEqual(
      evaluatePullRequestWatch(recomputing.next, conflicting, noRemarks).changes,
      [],
    );
    const clean = evaluatePullRequestWatch(first.next, detail(), noRemarks);
    assert.deepEqual(evaluatePullRequestWatch(clean.next, conflicting, noRemarks).changes, [
      { kind: "conflicting" },
    ]);
    const pushed = { headSha: "bbbbbbbbbb" };
    const recomputed = evaluatePullRequestWatch(
      first.next,
      detail({ ...pushed, mergeability: "unknown" }),
      noRemarks,
    );
    assert.deepEqual(
      evaluatePullRequestWatch(
        recomputed.next,
        detail({ ...pushed, mergeability: "conflicting" }),
        noRemarks,
      ).changes,
      [{ kind: "conflicting" }],
    );
  });

  it("reports each merge queue removal once while the head checks stay green", () => {
    const green = detail({ checks: [check("test", "success")] });
    const watching = evaluatePullRequestWatch(watch(), green, noRemarks).next;
    const removed = (id: string, removedAt: string) =>
      detail({ ...green, mergeQueueRemoval: { id, removedAt, reason: "Merge conflict" } });

    const dropped = removed("first", "2026-10-02T12:10:00Z");
    const first = evaluatePullRequestWatch(watching, dropped, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "merge-queue-removed", reason: "Merge conflict" }]);
    const wake = pullRequestWatchMessage({
      host: "github.com",
      repository: "o/r",
      number: 1,
      url: "https://github.com/o/r/pull/1",
      baseBranch: "main",
      headSha: first.next.headSha,
      report: first,
    });
    assert.deepEqual(wake.notification, {
      source: {
        kind: "monitor",
        pullRequest: {
          host: "github.com",
          repository: "o/r",
          number: 1,
          headSha: first.next.headSha,
          watchStartedAt: first.next.startedAt,
        },
      },
      outcome: "failed",
      summary: "#1: removed from merge queue",
    });
    assert.deepEqual(evaluatePullRequestWatch(first.next, dropped, noRemarks).changes, []);
    // A read without queue news keeps the removal already told.
    const quiet = evaluatePullRequestWatch(first.next, green, noRemarks);
    assert.deepEqual(evaluatePullRequestWatch(quiet.next, dropped, noRemarks).changes, []);

    const again = removed("second", "2026-10-02T12:20:00Z");
    assert.equal(evaluatePullRequestWatch(first.next, again, noRemarks).changes.length, 1);
    const before = removed("before", "2026-10-02T11:00:00Z");
    const baseline = evaluatePullRequestWatch(
      watch({
        headSha: watching.headSha,
        passed: true,
        passedChecks: watching.passedChecks,
        allPassedChecks: watching.allPassedChecks,
      }),
      before,
      noRemarks,
    );
    assert.deepEqual(baseline.changes, []);
    for (const prior of [watching, baseline.next]) {
      const skewed = evaluatePullRequestWatch(
        prior,
        removed("new", "2026-10-02T11:59:58Z"),
        noRemarks,
      );
      assert.deepEqual(skewed.changes, [{ kind: "merge-queue-removed", reason: "Merge conflict" }]);
      assert.deepEqual(
        evaluatePullRequestWatch(skewed.next, removed("new", "2026-10-02T11:59:58Z"), noRemarks)
          .changes,
        [],
      );
    }
  });

  it("stays quiet when the queue lets go of a pull request by merging it", () => {
    const watching = evaluatePullRequestWatch(watch(), detail(), noRemarks).next;
    const merging = detail({
      mergeQueueRemoval: { id: "landed", removedAt: "2026-10-02T12:10:00Z", reason: "merged" },
    });
    const read = evaluatePullRequestWatch(watching, merging, noRemarks);
    assert.deepEqual(read.changes, []);
    assert.equal(read.next.mergeQueueRemovalId, "landed");
  });

  it("stops after the wake limit unless the head moves", () => {
    const comments = [remark("reviewer", "2026-10-02T12:10:00Z")];
    const tired = watch({ headSha: "aaaaaaaaaa", wakes: PULL_REQUEST_WATCH_WAKE_LIMIT - 1 });
    assert.isTrue(evaluatePullRequestWatch(tired, detail(), comments).exhausted);
    const pushed = evaluatePullRequestWatch(tired, detail({ headSha: "cccccccccc" }), comments);
    assert.isFalse(pushed.exhausted);
    assert.equal(pushed.next.wakes, 1);
  });

  const anHourLater = (
    first: ThreadPullRequestWatch,
    read: Detail,
  ): ReadonlyArray<ReadonlyArray<string>> => {
    const kinds: Array<ReadonlyArray<string>> = [];
    let current = first;
    for (let minute = 0; minute <= 60; minute += 10) {
      const { changes, next } = evaluate(current, read, noRemarks, minute * 60_000);
      kinds.push(changes.map((change) => change.kind));
      current = next;
    }
    return kinds;
  };

  it("starts the no-checks clock while a fresh watch awaits its baseline", () => {
    assert.deepEqual(
      anHourLater(watch({ awaitingBaseline: "all" }), detail({ checks: [] })).flat(),
      ["no-checks"],
    );
  });

  it("tells the agent once per head that a review bot finished, even without a review", () => {
    const ci = { ...check("test", "success"), required: true };
    const bot = (name: string, status: PullRequestCheck["status"]) => ({
      ...check(name, status),
      url: "https://coderabbit.ai",
    });
    const job = { ...check("review", "success"), url: `${run(1)}/job/2` };
    const read = (from: ThreadPullRequestWatch, checks: ReadonlyArray<PullRequestCheck>) =>
      evaluatePullRequestWatch(from, detail({ checks }), noRemarks);

    // A review finished while CI runs waits for the next wake instead of adding one.
    const reviewed = read(watch(), [
      { ...ci, status: "pending" },
      bot("CodeRabbit", "skipped"),
      job,
    ]);
    assert.deepEqual(reviewed.changes, []);
    const gate = read(reviewed.next, [ci, bot("CodeRabbit", "skipped"), check("e2e", "pending")]);
    assert.deepEqual(gate.changes, [
      { kind: "checks-passed", count: 1, required: true },
      { kind: "reviews-finished", checks: [bot("CodeRabbit", "skipped")] },
    ]);

    // The review that finishes last is the whole wake's news, and is told once.
    const last = read(gate.next, [
      ci,
      bot("CodeRabbit", "skipped"),
      bot("Greptile Review", "success"),
    ]);
    assert.deepEqual(last.changes, [
      { kind: "checks-passed", count: 3, required: false },
      { kind: "reviews-finished", checks: [bot("Greptile Review", "success")] },
    ]);
    const done = [ci, bot("CodeRabbit", "skipped"), bot("Greptile Review", "success")];
    assert.deepEqual(read(last.next, done).changes, []);
    assert.deepEqual(
      read(watch({ awaitingBaseline: "all" }), [ci, bot("CodeRabbit", "success")]).changes,
      [],
    );
    // A rerun on the same head is news when its outcome changes; a failed one already wakes.
    const rerun = (status: PullRequestCheck["status"]) =>
      read(last.next, [ci, bot("CodeRabbit", status), bot("Greptile Review", "success")]).changes;
    assert.deepEqual(rerun("neutral"), [
      { kind: "reviews-finished", checks: [bot("CodeRabbit", "neutral")] },
    ]);
    assert.deepEqual(
      rerun("cancelled").map((change) => change.kind),
      ["checks-failed"],
    );
  });

  it("tells of a new head without checks on any host when checks ran on the previous one", () => {
    const host = { capabilities: capabilities(false) };
    const running = evaluatePullRequestWatch(watch(), detail(host), noRemarks).next;
    const withoutChecks = detail({ ...host, headSha: "bbbbbbbbbb", checks: [] });
    assert.deepEqual(anHourLater(running, withoutChecks).flat(), ["no-checks"]);
    assert.deepEqual(anHourLater(watch({ headSha: "aaaaaaaaaa" }), withoutChecks).flat(), []);
  });
});

describe("pullRequestWatchMessage", () => {
  it("distinguishes finished CI with outstanding failures from passing CI", () => {
    const report = evaluatePullRequestWatch(
      watch({ headSha: "aaaaaaaaaa", failedChecks: ["lint"] }),
      detail({ checks: [check("lint", "failure"), check("test", "success")] }),
      noRemarks,
    );
    const message = pullRequestWatchMessage({
      host: "github.com",
      repository: "o/r",
      number: 12,
      url: "https://github.com/o/r/pull/12",
      baseBranch: "main",
      headSha: report.next.headSha,
      report,
    });
    assert.include(
      message.text,
      "- Every check has finished on aaaaaaa: 1 passed, 1 still failing:\n  - lint https://ci.example/lint",
    );
    assert.equal(message.notification.outcome, "failed");
    assert.equal(message.notification.summary, "#12: checks finished");
  });

  it("says a finished review check means the reviewer is done", () => {
    const report = evaluatePullRequestWatch(
      watch({ headSha: "aaaaaaaaaa", passed: true, passedChecks: ["test"] }),
      detail({
        checks: [
          { ...check("test", "success"), required: true },
          { ...check("CodeRabbit", "success"), description: "Review completed" },
        ],
      }),
      noRemarks,
    );
    const message = pullRequestWatchMessage({
      host: "github.com",
      repository: "o/r",
      number: 12,
      url: "https://github.com/o/r/pull/12",
      baseBranch: "main",
      headSha: report.next.headSha,
      report,
    });
    assert.include(
      message.text,
      "- Review checks finished on aaaaaaa. A reviewer with nothing to add can finish without posting a review or comment:\n  - CodeRabbit (success): Review completed https://ci.example/CodeRabbit",
    );
    assert.equal(message.notification.outcome, "completed");
    assert.equal(message.notification.summary, "#12: checks passed, reviews finished");
  });

  it("tells the agent what changed and marks failures for the timeline", () => {
    const report = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [check("lint", "failure")] }),
      [remark("reviewer", "2026-10-02T12:10:00Z", "<!-- bot -->Needs a test.")],
    );
    const message = pullRequestWatchMessage({
      host: "github.com",
      repository: "o/r",
      number: 12,
      url: "https://github.com/o/r/pull/12",
      baseBranch: "main",
      headSha: report.next.headSha,
      report,
    });
    assert.include(message.text, "- Checks failed on aaaaaaa:\n  - lint https://ci.example/lint");
    assert.include(message.text, '  - reviewer on src/index.ts: "Needs a test."');
    assert.include(message.text, "unwatch_pull_request");
    assert.deepEqual(message.notification, {
      source: {
        kind: "monitor",
        pullRequest: {
          host: "github.com",
          repository: "o/r",
          number: 12,
          headSha: report.next.headSha,
          watchStartedAt: report.next.startedAt,
        },
      },
      outcome: "failed",
      summary: "#12: checks failed, new comments",
    });
  });
});

it.each(["single", "first", "second"] as const)(
  "strips stale check news but keeps remarks and other PR sections: %s",
  (position) => {
    const link = {
      host: "github.com",
      repository: "o/r",
      number: 1,
      url: "https://github.com/o/r/pull/1",
    };
    const mixed = {
      text: `Update on pull request #1 (${link.url}), which T3 Code is watching for you:\n- Checks failed on aaaaaaa:\n  - lint\n- 1 new comment:\n  - reviewer: Fix this`,
      outcome: "failed" as const,
      summary: "#1: checks failed, new comments",
    };
    const other = {
      text: "Update on pull request #2 (https://github.com/o/r/pull/2), which T3 Code is watching for you:\n- Checks failed on ccccccc:\n  - build",
      outcome: "failed" as const,
      summary: "#2: checks failed",
    };
    const first = {
      host: link.host,
      repository: link.repository,
      number: 1,
      watchStartedAt: STARTED,
      headSha: "aaaaaaaaaa",
      ...(position === "single" ? {} : { section: mixed }),
    };
    const second = { ...first, number: 2, headSha: "cccccccccc", section: other };
    const stamps =
      position === "second" ? [second, first] : position === "first" ? [first, second] : [first];
    const sections = position === "second" ? [other, mixed] : [mixed, other];
    const wake = combinePullRequestWatchWakes(
      sections.map((section) => ({
        text: section.text,
        notification: {
          source: { kind: "monitor" as const },
          outcome: section.outcome,
          summary: section.summary,
        },
      })) as [
        Parameters<typeof combinePullRequestWatchWakes>[0][0],
        ...Array<Parameters<typeof combinePullRequestWatchWakes>[0][0]>,
      ],
    );
    const message: OrchestrationV2ConversationMessage = {
      id: MessageId.make("message:pr-watch:mixed"),
      threadId: ThreadId.make("thread"),
      runId: null,
      nodeId: null,
      role: "user",
      text: position === "single" ? mixed.text : wake.text,
      attachments: [],
      streaming: false,
      createdAt: DateTime.makeUnsafe(STARTED),
      updatedAt: DateTime.makeUnsafe(STARTED),
      createdBy: "agent",
      creationSource: "server",
      notification: {
        source: {
          kind: "monitor",
          pullRequest: stamps[0]!,
          ...(position === "single" ? {} : { otherPullRequests: stamps.slice(1) }),
        },
        outcome: "failed",
        summary: mixed.summary,
      },
    };
    const refreshed = refreshQueuedPullRequestMessage(message, link, "bbbbbbbbbb");
    assert.isNotNull(refreshed);
    assert.notInclude(refreshed!.text, "aaaaaaa");
    assert.include(refreshed!.text, "reviewer: Fix this");
    const source = refreshed!.notification!.source;
    assert.equal(
      source.kind === "monitor"
        ? [source.pullRequest, ...(source.otherPullRequests ?? [])].find(
            (stamp) => stamp?.number === 1,
          )?.headSha
        : undefined,
      null,
    );
    if (position !== "single") {
      assert.include(refreshed!.text, "Checks failed on ccccccc");
      assert.equal(refreshed!.notification?.outcome, "failed");
    } else assert.equal(refreshed!.notification?.outcome, "updated");
  },
);

describe("pullRequestWatchMessage", () => {
  it("is never offered back as a Tab suggestion", () => {
    const { text } = pullRequestWatchMessage({
      host: "github.com",
      repository: "acme/app",
      number: 42,
      url: "https://github.com/acme/app/pull/42",
      baseBranch: "main",
      headSha: "0123456789abcdef",
      report: {
        changes: [{ kind: "checks-passed", count: 8, required: true }],
        next: watch(),
        exhausted: false,
      },
    });
    const turn = {
      message: {
        messageId: MessageId.make("message:watch"),
        text: "watch this pr",
        attachments: [],
        createdBy: "user",
        creationSource: "server",
      },
      inlineContextLength: 0,
      appThread: {
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: ThreadId.make("t"),
        },
      },
    } as const;
    assert.isNull(offerablePromptSuggestion(turn, text));
    assert.equal(
      offerablePromptSuggestion(turn, "Update the PR description too"),
      "Update the PR description too",
    );
  });
});
