import {
  MessageId,
  type PullRequestCheck,
  PullRequestComment,
  type PullRequestDetail,
  ThreadId,
  ThreadPullRequestWatch,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import { offerablePromptSuggestion } from "@t3tools/provider-core/server/promptSuggestion";

import {
  PULL_REQUEST_WATCH_WAKE_LIMIT,
  evaluatePullRequestWatch as evaluate,
  PULL_REQUEST_ENDED_CLOSING,
  pullRequestWatchEndMessage,
  pullRequestWatchMessage,
} from "./pullRequestWatch.ts";

// These cases read the head once or at one moment, so the no-checks notice never comes due.
const evaluatePullRequestWatch = (
  ...args: Parameters<typeof evaluate> extends [...infer Head, number] ? Head : never
) => evaluate(...args, 0);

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

const codeRabbitReply = (status: string, action = "Action performed") =>
  `<!-- coderabbit-ai-generated:v1 -->

<!-- This is an auto-generated reply by CodeRabbit -->
<!-- CodeRabbit review command invocation: test -->
<details>
<summary>${action}</summary>
<dl>
<dd>
<br>

${status}

> Note: CodeRabbit is an incremental review system and does not re-review already reviewed commits.

</dd>
</dl>
</details>`;

describe("evaluatePullRequestWatch", () => {
  it.each(["pending", "success"] as const)(
    "reports a required rebase once with %s CI",
    (status) => {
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
      assert.deepEqual(
        pushedChecking.changes,
        status === "success" ? [{ kind: "checks-passed", count: 1, required: false }] : [],
      );
      assert.isUndefined(pushedChecking.next.rebaseRequired);
      assert.include(
        evaluatePullRequestWatch(
          pushedChecking.next,
          { ...blocked, headSha: "bbbbbbbbbb", rebaseRequired: true },
          noRemarks,
        ).changes.map((change) => change.kind),
        "needs-rebase",
      );
    },
  );

  it.each([false, true])("baselines already-passed checks (required: %s)", (required) => {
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

  it.each([false, true])(
    "reports CI that passes during registration once (required: %s)",
    (required) => {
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
    },
  );

  it("does not announce an unchanged required gate while optional CI still runs", () => {
    const pending = detail({
      checks: [{ ...check("test", "success"), required: true }, check("advisory", "pending")],
    });
    const first = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all", checksPending: true }),
      pending,
      noRemarks,
    );
    assert.deepEqual(first.changes, []);
    const green = {
      ...pending,
      checks: pending.checks.map((check) => ({ ...check, status: "success" as const })),
    };
    const finished = evaluatePullRequestWatch(first.next, green, noRemarks);
    assert.deepEqual(finished.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(evaluatePullRequestWatch(finished.next, green, noRemarks).changes, []);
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
      {
        kind: "checks-finished",
        passed: 0,
        failing: [check("lint", "failure"), check("test", "failure")],
      },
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

  it("reports checks already awaiting approval on the first read, once", () => {
    const approval = { ...check("CI", "action-required"), url: run(1) };
    const gated = detail({ checks: [approval] });
    const baseline = evaluatePullRequestWatch(watch({ awaitingBaseline: "all" }), gated, noRemarks);
    assert.deepEqual(baseline.changes, [{ kind: "checks-awaiting-approval", checks: [approval] }]);
    assert.deepEqual(evaluatePullRequestWatch(baseline.next, gated, noRemarks).changes, []);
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

  it("reports a failure once the head SHA appears after a baseline without one", () => {
    const waiting = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      detail({ headSha: undefined, checks: [check("test", "pending")] }),
      noRemarks,
    );
    assert.deepEqual(waiting.changes, []);
    const failed = evaluatePullRequestWatch(
      waiting.next,
      detail({ checks: [check("test", "failure")] }),
      noRemarks,
    );
    assert.deepEqual(failed.changes, [
      { kind: "checks-failed", failed: [check("test", "failure")] },
    ]);
  });

  it("keeps a baseline taken without a head SHA once the SHA appears", () => {
    const green = detail({ checks: [check("test", "success")] });
    const baseline = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      { ...green, headSha: undefined },
      noRemarks,
    );
    const known = evaluatePullRequestWatch(baseline.next, green, noRemarks);
    assert.deepEqual(known.changes, []);
    assert.equal(known.next.headSha, green.headSha);
    const unknown = evaluatePullRequestWatch(
      known.next,
      { ...green, headSha: undefined },
      noRemarks,
    );
    assert.equal(unknown.next.headSha, green.headSha);
    assert.deepEqual(
      evaluatePullRequestWatch(unknown.next, { ...green, headSha: "bbbbbbbbbb" }, noRemarks)
        .changes,
      [{ kind: "checks-passed", count: 1, required: false }],
    );
  });

  it.each(["success", "failure"] as const)(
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

  it("keeps the check baseline through a read whose approval lookup failed", () => {
    const bot = check("bot", "success");
    const unavailable = { ...check("Workflow approval status", "pending"), placeholder: true };
    const partial = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      detail({ checks: [bot, unavailable] }),
      noRemarks,
    );
    assert.deepEqual(partial.changes, []);
    assert.equal(partial.next.awaitingBaseline, "checks");
    const approval = { ...check("CI", "action-required"), url: run(1) };
    const next = (checks: PullRequestDetail["checks"]) =>
      evaluatePullRequestWatch(partial.next, detail({ checks }), noRemarks).changes;
    assert.deepEqual(next([bot]), []);
    assert.deepEqual(next([bot, approval]), [
      { kind: "checks-awaiting-approval", checks: [approval] },
    ]);
  });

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
      // A rerun during the same hold is not more news.
      const rerun = evaluatePullRequestWatch(
        settled.next,
        detail({ checks: [check("test", "pending"), deploy] }),
        noRemarks,
      );
      assert.deepEqual(evaluatePullRequestWatch(rerun.next, held, noRemarks).changes, []);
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

  it("does not pass or fail while the host cannot tell whether workflows await approval", () => {
    const bot = check("bot", "success");
    const unknown = {
      ...check("Workflow approval status", "action-required"),
      url: null,
      placeholder: true,
    };
    const unread = evaluatePullRequestWatch(watch(), detail({ checks: [bot, unknown] }), noRemarks);
    assert.deepEqual(unread.changes, []);
    assert.isFalse(unread.next.passed);
    const read = evaluatePullRequestWatch(unread.next, detail({ checks: [bot] }), noRemarks);
    assert.deepEqual(read.changes, [{ kind: "checks-passed", count: 1, required: false }]);
    const blocked = evaluatePullRequestWatch(
      read.next,
      detail({ checks: [{ ...bot, status: "pending" }, unknown] }),
      noRemarks,
    );
    assert.isFalse(blocked.next.passed);
    const readAgain = evaluatePullRequestWatch(blocked.next, detail({ checks: [bot] }), noRemarks);
    assert.deepEqual(readAgain.changes, []);
    assert.isTrue(readAgain.next.passed);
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

  it("reports passed again when a required check shows up already passed", () => {
    const required = (name: string, status: PullRequestCheck["status"]) => ({
      ...check(name, status),
      required: true,
    });
    const tests = detail({
      checks: [required("Tests", "success"), check("Smoke Tests", "pending")],
    });
    const first = evaluatePullRequestWatch(watch(), tests, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required: true }]);

    const gated = detail({
      checks: [
        required("Tests", "success"),
        check("Smoke Tests", "success"),
        required("Smoke Tests Gate", "success"),
      ],
    });
    const second = evaluatePullRequestWatch(first.next, gated, noRemarks);
    assert.deepEqual(second.changes, [{ kind: "checks-passed", count: 2, required: true }]);
    assert.deepEqual(evaluatePullRequestWatch(second.next, gated, noRemarks).changes, []);

    const pending = detail({
      checks: [required("Tests", "success"), required("Smoke Tests Gate", "pending")],
    });
    const waiting = evaluatePullRequestWatch(first.next, pending, noRemarks);
    assert.deepEqual(waiting.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(waiting.next, gated, noRemarks).changes, [
      { kind: "checks-passed", count: 2, required: true },
    ]);
  });

  // regression: #32276 a pending read on the same head forgot the pass already told
  it.each([false, true])(
    "checks passing again after a pending read is not news (required: %s)",
    (required) => {
      const at = (status: PullRequestCheck["status"]) =>
        detail({ checks: [{ ...check("test", status), required }] });
      const passed = evaluatePullRequestWatch(watch(), at("success"), noRemarks);
      assert.deepEqual(passed.changes, [{ kind: "checks-passed", count: 1, required }]);
      const rerun = evaluatePullRequestWatch(passed.next, at("pending"), noRemarks);
      assert.deepEqual(rerun.changes, []);
      assert.deepEqual(evaluatePullRequestWatch(rerun.next, at("success"), noRemarks).changes, []);
    },
  );

  // regression: #23712 required checks woke the agent early and the rest finishing never did
  it("wakes again when the other checks finish after the required ones passed", () => {
    const required = (name: string, status: PullRequestCheck["status"]) => ({
      ...check(name, status),
      required: true,
    });
    const early = detail({
      checks: [required("test", "success"), check("e2e", "pending")],
    });
    const first = evaluatePullRequestWatch(watch(), early, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required: true }]);

    const done = detail({
      checks: [required("test", "success"), check("e2e", "success")],
    });
    const final = evaluatePullRequestWatch(first.next, done, noRemarks);
    assert.deepEqual(
      final.changes.map((change) => change.kind),
      ["checks-passed"],
    );
    assert.deepEqual(evaluatePullRequestWatch(final.next, done, noRemarks).changes, []);
    // A later advisory job running and passing is not more news.
    const botPending = detail({ checks: [...done.checks, check("bot", "pending")] });
    const churn = evaluatePullRequestWatch(final.next, botPending, noRemarks);
    assert.deepEqual(churn.changes, []);
    const botDone = detail({ checks: [...done.checks, check("bot", "success")] });
    assert.deepEqual(evaluatePullRequestWatch(churn.next, botDone, noRemarks).changes, []);

    // A pending check that turns required on the next read still finishes with one wake.
    const promoted = detail({
      checks: [required("test", "success"), required("e2e", "success")],
    });
    const gated = evaluatePullRequestWatch(first.next, promoted, noRemarks);
    assert.deepEqual(gated.changes, [{ kind: "checks-passed", count: 2, required: true }]);
    assert.deepEqual(evaluatePullRequestWatch(gated.next, promoted, noRemarks).changes, []);

    // Nothing else was pending when the required ones passed, so nothing more is owed.
    const green = evaluatePullRequestWatch(watch(), done, noRemarks);
    assert.deepEqual(green.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(evaluatePullRequestWatch(green.next, botDone, noRemarks).changes, []);
  });

  it("reports an owed non-required failure once after the required notice", () => {
    const required = { ...check("test", "success"), required: true };
    const early = detail({ checks: [required, check("e2e", "pending")] });
    const first = evaluatePullRequestWatch(watch(), early, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    const failed = detail({ checks: [required, check("e2e", "failure")] });
    const failure = evaluatePullRequestWatch(first.next, failed, noRemarks);
    assert.deepEqual(failure.changes, [
      { kind: "checks-failed", failed: [check("e2e", "failure")] },
    ]);
    const repeated = evaluatePullRequestWatch(failure.next, failed, noRemarks);
    assert.deepEqual(repeated.changes, []);
    const recovered = detail({ checks: [required, check("e2e", "success")] });
    const final = evaluatePullRequestWatch(repeated.next, recovered, noRemarks);
    assert.deepEqual(final.changes, [{ kind: "checks-passed", count: 2, required: false }]);
    assert.deepEqual(evaluatePullRequestWatch(final.next, recovered, noRemarks).changes, []);
  });

  it("clears old-head owed checks when a new head is pushed", () => {
    const required = { ...check("test", "success"), required: true };
    const early = detail({ checks: [required, check("e2e", "pending")] });
    const first = evaluatePullRequestWatch(watch(), early, noRemarks);
    assert.deepEqual(first.next.owedChecks, ["e2e"]);
    const unreadHead = detail({ headSha: "bbbbbbbbbb", checks: [] });
    const unread = evaluatePullRequestWatch(first.next, unreadHead, noRemarks);
    assert.deepEqual(unread.changes, []);
    assert.deepEqual(unread.next.owedChecks, []);
    const pushed = detail({ ...unreadHead, checks: [required] });
    const newHead = evaluatePullRequestWatch(unread.next, pushed, noRemarks);
    assert.deepEqual(newHead.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(newHead.next.owedChecks, []);
    const lateResult = detail({ ...pushed, checks: [required, check("e2e", "success")] });
    const final = evaluatePullRequestWatch(newHead.next, lateResult, noRemarks);
    assert.deepEqual(final.changes, []);
    assert.deepEqual(evaluatePullRequestWatch(final.next, lateResult, noRemarks).changes, []);
  });

  // regression: #30530 a failure told while other checks ran left the agent waiting for them forever
  it.each([true, false])(
    "wakes once when the other checks finish after one failed (required: %s)",
    (required) => {
      const gated = (name: string, status: PullRequestCheck["status"]) => ({
        ...check(name, status),
        required,
      });
      const labels = gated("labels", "failure");
      const running = detail({
        checks: [labels, gated("test", "pending"), gated("docs", "pending")],
      });
      const failure = evaluatePullRequestWatch(watch(), running, noRemarks);
      assert.deepEqual(failure.changes, [{ kind: "checks-failed", failed: [labels] }]);
      assert.deepEqual(evaluatePullRequestWatch(failure.next, running, noRemarks).changes, []);

      const done = detail({ checks: [labels, gated("test", "success"), gated("docs", "skipped")] });
      const finished = evaluatePullRequestWatch(failure.next, done, noRemarks);
      assert.deepEqual(finished.changes, [
        { kind: "checks-finished", passed: 1, failing: [labels] },
      ]);
      assert.equal(
        pullRequestWatchMessage({
          number: 1,
          url: "https://github.com/o/r/pull/1",
          baseBranch: "main",
          headSha: finished.next.headSha,
          report: finished,
        }).notification.outcome,
        "failed",
      );
      assert.deepEqual(evaluatePullRequestWatch(finished.next, done, noRemarks).changes, []);

      // A later job running and passing is not more news.
      const botPending = detail({ checks: [...done.checks, check("bot", "pending")] });
      const churn = evaluatePullRequestWatch(finished.next, botPending, noRemarks);
      assert.deepEqual(churn.changes, []);
      const botDone = detail({ checks: [...done.checks, check("bot", "success")] });
      assert.deepEqual(evaluatePullRequestWatch(churn.next, botDone, noRemarks).changes, []);

      // A watch started after the failure is still owed the news that the rest finished.
      const late = evaluatePullRequestWatch(watch({ awaitingBaseline: "all" }), running, noRemarks);
      assert.deepEqual(late.changes, []);
      assert.deepEqual(
        evaluatePullRequestWatch(late.next, done, noRemarks).changes,
        finished.changes,
      );
    },
  );

  // regression: #46387 a failure first seen after every check finished never said CI was done
  it.each([true, false])(
    "says the checks finished when a failure is first seen with nothing running (required: %s)",
    (required) => {
      const gated = (name: string, status: PullRequestCheck["status"]) => ({
        ...check(name, status),
        required,
      });
      const macos = gated("macos", "failure");
      const running = evaluatePullRequestWatch(
        watch(),
        detail({ checks: [gated("macos", "pending"), gated("windows", "pending")] }),
        noRemarks,
      );
      assert.deepEqual(running.changes, []);

      const done = detail({ checks: [macos, gated("windows", "success")] });
      const finished = evaluatePullRequestWatch(running.next, done, noRemarks);
      assert.deepEqual(finished.changes, [
        { kind: "checks-failed", failed: [macos] },
        { kind: "checks-finished", passed: 1, failing: [macos] },
      ]);
    },
  );

  it("says the checks finished only once every check has, a maintainer's approval included", () => {
    const required = (name: string, status: PullRequestCheck["status"]) => ({
      ...check(name, status),
      required: true,
    });
    const lint = required("lint", "failure");
    const unit = required("unit", "success");
    const failure = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [lint, required("unit", "pending"), check("e2e", "pending")] }),
      noRemarks,
    );
    assert.deepEqual(failure.changes, [{ kind: "checks-failed", failed: [lint] }]);

    const advisory = detail({ checks: [lint, unit, check("e2e", "pending")] });
    const waiting = evaluatePullRequestWatch(failure.next, advisory, noRemarks);
    assert.deepEqual(waiting.changes, []);

    const approval = { ...check("deploy", "action-required"), url: run(1) };
    const held = detail({ checks: [lint, unit, check("e2e", "success"), approval] });
    const holding = evaluatePullRequestWatch(waiting.next, held, noRemarks);
    assert.deepEqual(holding.changes, [{ kind: "checks-awaiting-approval", checks: [approval] }]);

    const unknown = {
      ...check("Workflow approval status", "action-required"),
      url: null,
      placeholder: true,
    };
    const deployed = { ...approval, status: "success" as const };
    const e2e = check("e2e", "failure");
    const unread = evaluatePullRequestWatch(
      holding.next,
      detail({ checks: [lint, unit, check("e2e", "success"), deployed, unknown] }),
      noRemarks,
    );
    assert.deepEqual(unread.changes, []);

    // A failure that arrives with the last result shares its wake.
    const done = detail({ checks: [lint, unit, e2e, deployed] });
    const finished = evaluatePullRequestWatch(unread.next, done, noRemarks);
    assert.deepEqual(finished.changes, [
      { kind: "checks-failed", failed: [e2e] },
      { kind: "checks-finished", passed: 2, failing: [lint, e2e] },
    ]);
    assert.deepEqual(evaluatePullRequestWatch(finished.next, done, noRemarks).changes, []);

    // The wake is owed just the same when only an approval the read omits is outstanding.
    const gated = { ...check("deploy", "action-required"), url: run(2) };
    const asked = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [required("lint", "pending"), gated] }),
      noRemarks,
    );
    const omitted = evaluatePullRequestWatch(asked.next, detail({ checks: [lint] }), noRemarks);
    assert.deepEqual(omitted.changes, [{ kind: "checks-failed", failed: [lint] }]);
    const job = { ...check("deploy-job", "success"), url: `${run(2)}/job/1` };
    assert.deepEqual(
      evaluatePullRequestWatch(omitted.next, detail({ checks: [lint, job] }), noRemarks).changes,
      [{ kind: "checks-finished", passed: 1, failing: [lint] }],
    );
  });

  it("wakes when a rerun finishes while another failure still blocks the checks", () => {
    const labels = check("labels", "failure");
    const test = check("test", "failure");
    const both = detail({ checks: [labels, test] });
    // Nothing else ran when these failed, so their own wake is the last word.
    const failed = evaluatePullRequestWatch(watch(), both, noRemarks);
    assert.deepEqual(failed.changes, [{ kind: "checks-failed", failed: [labels, test] }]);
    assert.deepEqual(evaluatePullRequestWatch(failed.next, both, noRemarks).changes, []);

    const rerun = evaluatePullRequestWatch(
      failed.next,
      detail({ checks: [labels, check("test", "pending")] }),
      noRemarks,
    );
    assert.deepEqual(rerun.changes, []);
    const recovered = detail({ checks: [labels, check("test", "success")] });
    assert.deepEqual(evaluatePullRequestWatch(rerun.next, recovered, noRemarks).changes, [
      { kind: "checks-finished", passed: 1, failing: [labels] },
    ]);

    // A rerun that starts and ends between two reads is the same news.
    assert.deepEqual(evaluatePullRequestWatch(failed.next, recovered, noRemarks).changes, [
      { kind: "checks-finished", passed: 1, failing: [labels] },
    ]);

    const pushed = detail({ ...recovered, headSha: "bbbbbbbbbb" });
    assert.deepEqual(evaluatePullRequestWatch(rerun.next, pushed, noRemarks).changes, [
      { kind: "checks-failed", failed: [labels] },
      { kind: "checks-finished", passed: 1, failing: [labels] },
    ]);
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

  it("does not wake a watch saved before passed checks were recorded", () => {
    const green = detail({ checks: [{ ...check("test", "success"), required: true }] });
    const told = watch({ headSha: "aaaaaaaaaa", passed: true });
    const saved = evaluatePullRequestWatch(told, green, noRemarks);
    assert.deepEqual(saved.changes, []);
    assert.deepEqual(saved.next.passedChecks, ["test"]);
  });

  it("keeps remarks for a later pass when the conversation was not read whole", () => {
    const comments = [remark("reviewer", "2026-10-02T12:06:00Z")];
    const partial = evaluatePullRequestWatch(watch(), detail(), null);
    assert.deepEqual(partial.changes, []);
    assert.equal(
      evaluatePullRequestWatch(partial.next, detail(), comments).changes[0]?.kind,
      "remarks",
    );
  });

  it("reports a remark that shows up late with the same time as a reported one", () => {
    const first = remark("reviewer", "2026-10-02T12:06:00Z");
    const late = { ...remark("bot", "2026-10-02T12:06:00Z"), id: "late" };
    const reported = evaluatePullRequestWatch(watch(), detail(), [first]);
    const again = evaluatePullRequestWatch(reported.next, detail(), [first, late]);
    assert.deepEqual(again.changes, [{ kind: "remarks", remarks: [late] }]);
    assert.deepEqual(again.next.remarkIds, [first.id, "late"]);
  });

  it("reports edits after the watermark once and counts them toward the wake limit", () => {
    const old = remark("greptile[bot]", "2026-10-02T11:00:00Z");
    const watching = watch({
      headSha: "aaaaaaaaaa",
      remarkIds: [old.id],
      wakes: PULL_REQUEST_WATCH_WAKE_LIMIT - 1,
    });
    assert.deepEqual(evaluatePullRequestWatch(watching, detail(), [old]).changes, []);
    const edited = { ...old, editedAt: "2026-10-02T12:06:00Z" };
    const report = evaluatePullRequestWatch(watching, detail(), [edited]);
    assert.deepEqual(report.changes, [{ kind: "remarks", remarks: [edited] }]);
    assert.equal(report.next.remarksThrough, edited.editedAt);
    assert.deepEqual(report.next.remarkIds, [old.id]);
    assert.isTrue(report.exhausted);
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), [edited]).changes, []);
    const late = { ...edited, id: "late" };
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), [edited, late]).changes, [
      { kind: "remarks", remarks: [late] },
    ]);
  });

  it("wakes once per edit of a remark seen at the watermark, never for the agent's own", () => {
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
    assert.deepEqual(first.changes, [{ kind: "remarks", remarks: [edited] }]);
    assert.strictEqual(first.next.remarksThrough, edited.editedAt);
    assert.deepEqual(evaluatePullRequestWatch(first.next, detail(), [edited]).changes, []);
    const again = { ...seen, editedAt: "2026-10-10T20:05:50.000Z" };
    const second = evaluatePullRequestWatch(first.next, detail(), [again]);
    assert.deepEqual(second.changes, [{ kind: "remarks", remarks: [again] }]);
    assert.deepEqual(evaluatePullRequestWatch(second.next, detail(), [again]).changes, []);
    const own = { ...edited, author: { login: "agent-user", name: null, avatarUrl: null } };
    assert.deepEqual(evaluatePullRequestWatch(watching, detail(), [own]).changes, []);
  });

  it("does not treat a failed check read as a rerun", () => {
    const failed = detail({ checks: [check("lint", "failure")] });
    const reported = evaluatePullRequestWatch(watch(), failed, noRemarks);
    assert.equal(reported.changes.length, 1);
    const unreadable = evaluatePullRequestWatch(reported.next, detail({ checks: [] }), noRemarks);
    assert.deepEqual(evaluatePullRequestWatch(unreadable.next, failed, noRemarks).changes, []);
  });

  it("wakes for the pull request's author when the agent is someone else", () => {
    const contributor = detail({ author: { login: "contributor", name: null, avatarUrl: null } });
    const reply = remark("contributor", "2026-10-02T12:06:00Z");
    assert.deepEqual(evaluatePullRequestWatch(watch(), contributor, [reply]).changes, [
      { kind: "remarks", remarks: [reply] },
    ]);
    const noViewer = detail({ viewer: undefined, author: contributor.author });
    assert.deepEqual(evaluatePullRequestWatch(watch(), noViewer, [reply]).changes, []);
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

  it("skips CodeRabbit review acknowledgements and wakes once for their outcome edits", () => {
    const current = `<!-- This is an auto-generated reply by CodeRabbit -->
<details>
<summary>✅ Actions performed</summary>

Review triggered.

</details>`;
    // GitHub's GraphQL API names bots without the "[bot]" suffix that its REST API adds.
    for (const [login, acknowledgement] of [
      ["coderabbitai[bot]", codeRabbitReply("Review triggered.")],
      ["coderabbitai[bot]", codeRabbitReply("Full review triggered.")],
      ["coderabbitai[bot]", current],
      ["coderabbitai", current],
    ] as const) {
      const queued = {
        ...remark(login, "2026-10-02T12:06:00Z", acknowledgement),
        kind: "issue-comment" as const,
        path: null,
      };
      const watching = watch({ headSha: "aaaaaaaaaa", wakes: 2 });
      const progress = evaluatePullRequestWatch(watching, detail(), [queued]);
      assert.deepEqual(progress.changes, []);
      assert.equal(progress.next.remarksThrough, queued.createdAt);
      assert.deepEqual(progress.next.remarkIds, [queued.id]);
      assert.equal(progress.next.wakes, 2);
      assert.isFalse(progress.exhausted);
      assert.deepEqual(evaluatePullRequestWatch(progress.next, detail(), [queued]).changes, []);

      const outcome = {
        ...queued,
        body: codeRabbitReply("Review finished."),
        editedAt: "2026-10-02T12:07:00Z",
      };
      const finished = evaluatePullRequestWatch(progress.next, detail(), [outcome]);
      assert.deepEqual(finished.changes, [{ kind: "remarks", remarks: [outcome] }]);
      assert.equal(finished.next.wakes, 3);
      assert.deepEqual(evaluatePullRequestWatch(finished.next, detail(), [outcome]).changes, []);

      const late = remark("reviewer", queued.createdAt);
      const mixed = evaluatePullRequestWatch(watching, detail(), [queued, late]);
      assert.deepEqual(mixed.changes, [{ kind: "remarks", remarks: [late] }]);
      assert.deepEqual(mixed.next.remarkIds, [queued.id, late.id]);
    }
  });

  it("records Codex progress without waking the agent and reports findings and the edited result", () => {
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

    const completed = {
      ...codexSummary("completed", false, "✅ Completed"),
      editedAt: "2026-10-02T12:06:00Z",
    };
    const result = evaluatePullRequestWatch(first.next, detail(), [completed]);
    assert.deepEqual(result.changes, [{ kind: "remarks", remarks: [completed] }]);
    assert.deepEqual(evaluatePullRequestWatch(result.next, detail(), [completed]).changes, []);
  });

  it("reports a CodeRabbit limit notice only when its failed checks are news", () => {
    const limit =
      "<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n\n> [!WARNING]\n> ## Review limit reached\n";
    const docs = "Failed checks (1 warning)\n| Docstring Coverage |";
    const title = "Failed checks (1 warning)\n| Title check |";
    let watching = watch();
    const wakes = [
      docs,
      limit + docs,
      limit + title,
      limit + title,
      "All passed",
      limit + title,
    ].map((body, minute) => {
      const report = evaluatePullRequestWatch(watching, detail(), [
        {
          ...remark("coderabbitai[bot]", "2026-10-02T12:05:00Z", body),
          id: "summary",
          kind: "issue-comment",
          editedAt: `2026-10-02T12:1${minute}:00Z`,
        },
      ]);
      watching = report.next;
      return report.changes.length;
    });
    assert.deepEqual(wakes, [1, 0, 1, 0, 1, 1]);
  });

  it("keeps other replies and outcomes actionable beside CodeRabbit progress and limit notices", () => {
    const limitMarker = "<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->";
    const limitNotice = `${limitMarker}\n\n> [!WARNING]\n> ## Review limit reached\n> \n> Wait.`;
    const bodies = [
      codeRabbitReply("Full review triggered.", "Actions performed"),
      limitNotice,
      `${limitNotice.padEnd(2_500)}\n<summary>❌ Failed checks (1 warning)</summary>`,
      `${limitMarker}\n\n> [!IMPORTANT]\n> ## Review skipped\n> \n> Too many files!`,
      codeRabbitReply("Unable to review.", "Action not completed"),
      codeRabbitReply("Here is the answer to your question."),
      "Review triggered.",
      codeRabbitReply("Review triggered.").replace(
        "<!-- This is an auto-generated reply by CodeRabbit -->",
        "",
      ),
    ];
    const comments = [
      ...bodies.map((body, index) => ({
        ...remark("coderabbitai[bot]", "2026-10-02T12:06:00Z", body),
        id: `coderabbit-${index}`,
      })),
      remark("other-bot[bot]", "2026-10-02T12:06:00Z", bodies[0]),
      remark("reviewer", "2026-10-02T12:06:00Z", bodies[0]),
    ];
    const report = evaluatePullRequestWatch(watch(), detail(), comments);
    assert.deepEqual(report.changes, [{ kind: "remarks", remarks: comments.slice(2) }]);
    assert.deepEqual(evaluatePullRequestWatch(report.next, detail(), comments).changes, []);
  });

  it("cuts a long remark in the wake message without splitting an emoji", () => {
    const body = `${"x".repeat(196)}🚀 and more`;
    const report = evaluatePullRequestWatch(watch(), detail(), [
      remark("reviewer", "2026-10-02T12:06:00Z", body),
    ]);
    const { text } = pullRequestWatchMessage({
      number: 1,
      url: "https://github.com/o/r/pull/1",
      baseBranch: "main",
      headSha: null,
      report,
    });
    assert.isTrue(text.isWellFormed());
    assert.include(text, `"${"x".repeat(196)}..."`);
  });

  it.each([
    [
      "a bot's leading badge",
      '<a href="https://app.coderabbit.ai/change-stack/o/r/pull/1?cs_source=review_comment"><picture><source media="(prefers-color-scheme: dark)" srcset="https://coderabbit.ai/badge-dark.svg"><img alt="Severity > `Minor`" src="https://coderabbit.ai/badge.svg"></picture></a>\r\n\r\n_⚠️ Potential issue_ | _🟠 Major_\r\n\r\n**Guard the empty list.**',
      "_⚠️ Potential issue_ | _🟠 Major_ **Guard the empty list.**",
    ],
    [
      "tags in prose and a hidden comment",
      "<!-- state -->\n<details>\n<summary>Why</summary>\n\n<p>Guard this</p>, then <br/>retry.\n</details>",
      "Why Guard this , then retry.",
    ],
    [
      "type arguments",
      "Return Promise<void>, not Promise<A> or Vec<code>.",
      "Return Promise<void>, not Promise<A> or Vec<code>.",
    ],
    [
      "code spans and fences",
      "Replace `<div>` with ``<span>``:\n~~~html\n<p>Done</p>\n~~~\r\nor\r\n```html\r\n<b>Done</b>\r\n    ```\r\n<div>KEEP</div>\r\n   ```\r\n<i>after</i>",
      "Replace `<div>` with ``<span>``: ~~~html <p>Done</p> ~~~ or ```html <b>Done</b> ``` <div>KEEP</div> ``` after",
    ],
    [
      "indented code",
      "Use this replacement:\n\n    <div>\n      <span>Ready</span>\n    </div>\n\nKeep the <b>wrapper</b>.",
      "Use this replacement: <div> <span>Ready</span> </div> Keep the wrapper .",
    ],
    ["an indented continuation of an HTML block", "<div>\n    <span>Ready</span>\n</div>", "Ready"],
  ])("quotes a remark's text without its HTML tags: %s", (_name, body, quoted) => {
    const report = evaluatePullRequestWatch(watch(), detail(), [
      remark("reviewer", "2026-10-02T12:06:00Z", body),
    ]);
    const { text } = pullRequestWatchMessage({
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
      number: 1,
      url: "https://github.com/o/r/pull/1",
      baseBranch: "main",
      headSha: first.next.headSha,
      report: first,
    });
    assert.deepEqual(wake.notification, {
      source: { kind: "monitor" },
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
      watch({ headSha: watching.headSha, passed: true, passedChecks: watching.passedChecks }),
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

  it("reports a merge queue removal stamped in the second the watch started", () => {
    const watching = watch({ startedAt: "2026-10-02T12:00:00.500Z" });
    const removed = (removedAt: string) =>
      detail({ mergeQueueRemoval: { id: "first", removedAt, reason: "CI failed" } });
    assert.deepEqual(
      evaluatePullRequestWatch(watching, removed("2026-10-02T12:00:00Z"), noRemarks).changes,
      [{ kind: "merge-queue-removed", reason: "CI failed" }],
    );
    assert.deepEqual(
      evaluatePullRequestWatch(watching, removed("2026-10-02T11:59:59Z"), noRemarks).changes,
      [],
    );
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

  it("does not spend the comment wake limit on check results", () => {
    const tired = watch({ headSha: "aaaaaaaaaa", wakes: PULL_REQUEST_WATCH_WAKE_LIMIT - 1 });
    const result = evaluatePullRequestWatch(
      tired,
      detail({ checks: [check("lint", "failure")] }),
      noRemarks,
    );
    assert.isFalse(result.exhausted);
    assert.equal(result.next.wakes, 0);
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

  it("does not tell a watch saved before the no-checks clock that its seen head has none", () => {
    // Such a watch may have seen this head's checks pending, which records nothing.
    const legacy = watch({ headSha: "aaaaaaaaaa" });
    assert.isTrue(anHourLater(legacy, detail({ checks: [] })).every((kinds) => kinds.length === 0));
    const pushed = anHourLater(legacy, detail({ headSha: "bbbbbbbbbb", checks: [] }));
    assert.deepEqual(pushed.flat(), ["no-checks"]);
    const unknown = detail({
      checks: [{ ...check("Workflow approval status", "action-required"), placeholder: true }],
    });
    const fresh = watch({ awaitingBaseline: "all" });
    assert.deepEqual(anHourLater(fresh, unknown).flat(), []);
    const unread = evaluate(fresh, unknown, noRemarks, 0);
    assert.deepEqual(
      evaluate(unread.next, detail({ checks: [] }), noRemarks, 60 * 60_000).changes,
      [{ kind: "no-checks", minutes: 60 }],
    );
  });

  it("starts the no-checks clock while a fresh watch awaits its baseline", () => {
    assert.deepEqual(
      anHourLater(watch({ awaitingBaseline: "all" }), detail({ checks: [] })).flat(),
      ["no-checks"],
    );
  });

  it("never reports missing checks on a host where an empty list says nothing", () => {
    const silent = detail({ capabilities: capabilities(false), checks: [] });
    assert.isTrue(anHourLater(watch(), silent).every((kinds) => kinds.length === 0));
  });

  it("tells of a new head without checks on any host when checks ran on the previous one", () => {
    const host = { capabilities: capabilities(false) };
    const running = evaluatePullRequestWatch(watch(), detail(host), noRemarks).next;
    const withoutChecks = detail({ ...host, headSha: "bbbbbbbbbb", checks: [] });
    assert.deepEqual(anHourLater(running, withoutChecks).flat(), ["no-checks"]);
    assert.deepEqual(anHourLater(watch({ headSha: "aaaaaaaaaa" }), withoutChecks).flat(), []);
  });

  it("counts checks as pending until every one, a review bot's included, has finished", () => {
    const pending = (checks: ReadonlyArray<PullRequestCheck>, from = watch()) =>
      evaluatePullRequestWatch(from, detail({ checks }), noRemarks).next.checksPending;
    const ci = { ...check("test", "success"), required: true };
    assert.isTrue(pending([ci, check("CodeRabbit", "pending")]));
    assert.isFalse(pending([ci, check("CodeRabbit", "success")]));
    assert.isFalse(pending([ci, check("CodeRabbit", "failure")]));
    assert.isFalse(pending([ci, check("deploy", "action-required")]));
    // A failed read keeps the last answer, as does one with only an unreadable approval check.
    assert.isFalse(pending([], watch({ headSha: "aaaaaaaaaa", checksPending: false })));
    const unreadable = { ...check("approvals", "action-required"), placeholder: true };
    assert.isTrue(pending([unreadable], watch({ headSha: "aaaaaaaaaa", checksPending: true })));
  });

  it("waits a while for a new head's checks on every host", () => {
    const pushed = (checksAlwaysReport: boolean) =>
      evaluatePullRequestWatch(
        watch({ headSha: "aaaaaaaaaa", checksPending: false }),
        detail({
          headSha: "bbbbbbbbbb",
          capabilities: capabilities(checksAlwaysReport),
          checks: [],
        }),
        noRemarks,
      ).next.checksPending;
    assert.isTrue(pushed(true));
    assert.isTrue(pushed(false));

    // Once the no-checks window passes, the watch stops waiting for them.
    for (const checksAlwaysReport of [true, false]) {
      let current = watch({ headSha: "aaaaaaaaaa" });
      for (const minute of [0, 20]) {
        current = evaluate(
          current,
          detail({
            headSha: "bbbbbbbbbb",
            capabilities: capabilities(checksAlwaysReport),
            checks: [],
          }),
          noRemarks,
          minute * 60_000,
        ).next;
      }
      assert.isFalse(current.checksPending);
    }

    // A watch with no answer waits on an empty list only while the no-checks clock runs.
    const unanswered = (checksAwaitedSince: string | null) =>
      evaluatePullRequestWatch(
        watch({ headSha: "bbbbbbbbbb", checksAwaitedSince }),
        detail({ headSha: "bbbbbbbbbb", checks: [] }),
        noRemarks,
      ).next.checksPending;
    assert.isFalse(unanswered(null));
    assert.isTrue(unanswered(STARTED));
  });
});

describe("pullRequestWatchEndMessage", () => {
  const url = "https://git.cafe/pingdotgg/t3code/pull/7";
  const end = (overrides: Partial<Parameters<typeof pullRequestWatchEndMessage>[0]["detail"]>) =>
    pullRequestWatchEndMessage({
      number: 7,
      url,
      detail: { state: "merged", baseBranch: "main", ...overrides },
    });
  const mergeCommitSha = "3b2f958603a51d8c42c4ede02eee7b8cb310b2d9";

  it("says how the pull request ended, with the merge commit and merger the host reports", () => {
    const merged = end({
      mergeCommitSha,
      mergedBy: { login: "juliusmarminge", name: null, avatarUrl: null },
    });
    assert.equal(
      merged.text,
      `Pull request #7 (${url}) was merged into main by juliusmarminge as 3b2f958, so AgentVela stopped watching it.\n\n${PULL_REQUEST_ENDED_CLOSING}`,
    );
    assert.deepEqual(merged.notification, {
      source: { kind: "monitor" },
      outcome: "completed",
      summary: "#7: merged, stopped watching",
    });
    // GitCafe reports a merge made on GitHub without who made it.
    assert.equal(
      end({ mergeCommitSha }).text,
      `Pull request #7 (${url}) was merged into main as 3b2f958, so AgentVela stopped watching it.\n\n${PULL_REQUEST_ENDED_CLOSING}`,
    );

    const closed = end({ state: "closed" });
    assert.equal(
      closed.text,
      `Pull request #7 (${url}) was closed without merging, so AgentVela stopped watching it. If it is reopened, call watch_pull_request to watch it again.\n\n${PULL_REQUEST_ENDED_CLOSING}`,
    );
    assert.equal(closed.notification.summary, "#7: closed, stopped watching");
  });
});

describe("pullRequestWatchMessage", () => {
  it("is never offered back as a Tab suggestion", () => {
    const { text } = pullRequestWatchMessage({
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
