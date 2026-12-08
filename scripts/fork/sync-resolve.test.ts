import { describe, expect, it } from "vite-plus/test";

import {
  ATTEMPT_CAP,
  cancelInheritedRuns,
  chooseAction,
  countAttempts,
  decide,
  findSyncPull,
  isSyncPull,
  mergeSyncPull,
} from "./sync-resolve.cjs";

const REPOSITORY = "owner/fork";
const TAG = "v0.0.1-nightly.20260101.1";
const OTHER_TAG = "v0.0.1-nightly.20260102.1";
const HEAD_SHA = "a".repeat(40);

const basePull = (overrides: Record<string, unknown> = {}) => ({
  number: 7,
  state: "open",
  draft: false,
  mergeable: true,
  labels: [{ name: "fork-sync" }],
  head: { ref: `fork-sync/${TAG}`, sha: HEAD_SHA, repo: { full_name: REPOSITORY } },
  ...overrides,
});

const botComment = (body: string) => ({ user: { login: "github-actions[bot]" }, body });
const attemptComment = (tag: string) => botComment(`<!-- fork-sync-resolve:attempt tag=${tag} -->`);
const cappedComment = (tag: string) => botComment(`<!-- fork-sync-resolve:capped tag=${tag} -->`);

interface FakeOptions {
  readonly pulls?: ReadonlyArray<Record<string, unknown>>;
  readonly openPulls?: ReadonlyArray<Record<string, unknown>>;
  readonly runs?: ReadonlyArray<Record<string, unknown>>;
  readonly comments?: ReadonlyArray<Record<string, unknown>>;
  readonly allRuns?: ReadonlyArray<Record<string, unknown>>;
}

function fake(options: FakeOptions = {}) {
  const pulls = options.pulls ?? [basePull()];
  let reads = 0;
  const created: Array<{ body: string }> = [];
  const merges: Array<Record<string, unknown>> = [];
  const cancelled: Array<number> = [];
  const github = {
    paginate: async (
      fn: (params: Record<string, unknown>) => Promise<{ data: unknown }>,
      p: Record<string, unknown>,
    ) => (await fn(p)).data,
    rest: {
      pulls: {
        get: async () => ({ data: pulls[Math.min(reads++, pulls.length - 1)] }),
        list: async () => ({ data: options.openPulls ?? [] }),
        merge: async (params: Record<string, unknown>) => {
          merges.push(params);
          return { data: { sha: "m".repeat(40) } };
        },
      },
      actions: {
        listWorkflowRuns: async () => ({ data: { workflow_runs: options.runs ?? [] } }),
        listWorkflowRunsForRepo: async () => ({ data: options.allRuns ?? [] }),
        cancelWorkflowRun: async (params: { run_id: number }) => {
          cancelled.push(params.run_id);
        },
      },
      issues: {
        listComments: async () => ({ data: options.comments ?? [] }),
        createComment: async (params: { body: string }) => {
          created.push({ body: params.body });
        },
      },
    },
  };
  const outputs: Record<string, string> = {};
  const core = {
    info: () => {},
    setOutput: (name: string, value: string) => {
      outputs[name] = value;
    },
  };
  const sleeps: Array<number> = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };
  const context = {
    repo: { owner: "owner", repo: "fork" },
    payload: {} as Record<string, unknown>,
    serverUrl: "https://github.com",
    runId: 99,
  };
  return { github, core, context, outputs, sleeps, sleep, created, merges, cancelled };
}

const run = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  status: "completed",
  conclusion: "success",
  created_at: "2026-01-01T00:00:00Z",
  ...overrides,
});

describe("isSyncPull", () => {
  it("accepts an open, non-draft, same-repo sync PR", () => {
    expect(isSyncPull(basePull(), REPOSITORY)).toBe(true);
  });

  it.each([
    [
      "another head repo",
      { head: { ref: `fork-sync/${TAG}`, sha: HEAD_SHA, repo: { full_name: "stranger/fork" } } },
    ],
    ["no label", { labels: [] }],
    [
      "a feature head",
      { head: { ref: "feature/x", sha: HEAD_SHA, repo: { full_name: REPOSITORY } } },
    ],
    ["closed state", { state: "closed" }],
    ["draft", { draft: true }],
  ])("rejects %s", (_name, overrides) => {
    expect(isSyncPull(basePull(overrides), REPOSITORY)).toBe(false);
  });
});

describe("chooseAction", () => {
  const checks = (conclusion: string | null, status = "completed") => ({ status, conclusion });

  it("sends a conflicting PR to resolve-conflict even with a green run", () => {
    expect(chooseAction({ mergeable: false, checks: checks("success") })).toBe("resolve-conflict");
  });

  it("merges on success", () => {
    expect(chooseAction({ mergeable: true, checks: checks("success") })).toBe("merge");
  });

  it.each(["failure", "timed_out", "startup_failure"])("resolves checks on %s", (conclusion) => {
    expect(chooseAction({ mergeable: true, checks: checks(conclusion) })).toBe("resolve-checks");
  });

  it("does nothing for cancelled, in-progress, missing runs, or unknown mergeability", () => {
    expect(chooseAction({ mergeable: true, checks: checks("cancelled") })).toBe("none");
    expect(chooseAction({ mergeable: true, checks: checks(null, "in_progress") })).toBe("none");
    expect(chooseAction({ mergeable: true })).toBe("none");
    expect(chooseAction({ mergeable: null, checks: checks("success") })).toBe("none");
  });
});

describe("countAttempts", () => {
  it("counts bot attempt comments per tag", () => {
    const comments = [attemptComment(TAG), attemptComment(TAG)];
    expect(countAttempts(comments, TAG)).toBe(2);
    expect(countAttempts(comments, OTHER_TAG)).toBe(0);
  });

  it("ignores the marker from a user", () => {
    const comments = [{ user: { login: "someone" }, body: attemptComment(TAG).body }];
    expect(countAttempts(comments, TAG)).toBe(0);
  });
});

describe("decide", () => {
  const input = (f: ReturnType<typeof fake>, manual = false) => ({
    github: f.github as never,
    context: f.context,
    core: f.core,
    pr: 7,
    tag: TAG,
    manual,
    sleep: f.sleep,
  });

  it("waits out a null mergeable, then resolves the conflict and records attempt 1", async () => {
    const f = fake({
      pulls: [
        basePull({ mergeable: null }),
        basePull({ mergeable: null }),
        basePull({ mergeable: false }),
      ],
    });
    await decide(input(f));
    expect(f.outputs.action).toBe("resolve-conflict");
    expect(f.outputs.attempt).toBe("1");
    expect(f.sleeps).toHaveLength(2);
    expect(f.created).toHaveLength(1);
    expect(f.created[0]?.body).toContain(`<!-- fork-sync-resolve:attempt tag=${TAG} -->`);
    expect(f.created[0]?.body).toContain("attempt 1 of 2");
  });

  it("gives up with none when mergeable stays null", async () => {
    const f = fake({
      pulls: [basePull({ mergeable: null })],
      runs: [run({ conclusion: "failure" })],
    });
    await decide(input(f));
    expect(f.outputs.action).toBe("none");
    expect(f.created).toHaveLength(0);
  });

  it("caps at two attempts and posts the cap comment once", async () => {
    const attempts = Array.from({ length: ATTEMPT_CAP }, () => attemptComment(TAG));
    const first = fake({ pulls: [basePull({ mergeable: false })], comments: attempts });
    await decide(input(first));
    expect(first.outputs.action).toBe("none");
    expect(first.created).toHaveLength(1);
    expect(first.created[0]?.body).toContain(`<!-- fork-sync-resolve:capped tag=${TAG} -->`);

    const second = fake({
      pulls: [basePull({ mergeable: false })],
      comments: [...attempts, cappedComment(TAG)],
    });
    await decide(input(second));
    expect(second.outputs.action).toBe("none");
    expect(second.created).toHaveLength(0);
  });

  it("lets a manual dispatch past the cap as attempt 3", async () => {
    const attempts = Array.from({ length: ATTEMPT_CAP }, () => attemptComment(TAG));
    const f = fake({ pulls: [basePull({ mergeable: false })], comments: attempts });
    await decide(input(f, true));
    expect(f.outputs.action).toBe("resolve-conflict");
    expect(f.created).toHaveLength(1);
    expect(f.created[0]?.body).toContain("attempt 3");
  });

  it("merges a green run without commenting", async () => {
    const f = fake({ runs: [run()] });
    await decide(input(f));
    expect(f.outputs.action).toBe("merge");
    expect(f.created).toHaveLength(0);
  });

  it("judges by the newest run and passes its id for a failure", async () => {
    const older = run({ id: 1, conclusion: "failure", created_at: "2026-01-01T00:00:00Z" });
    const newer = run({ id: 2, conclusion: "success", created_at: "2026-01-02T00:00:00Z" });
    const green = fake({ runs: [older, newer] });
    await decide(input(green));
    expect(green.outputs.action).toBe("merge");

    const red = fake({
      runs: [
        run({ id: 1, conclusion: "success", created_at: "2026-01-01T00:00:00Z" }),
        run({ id: 2, conclusion: "failure", created_at: "2026-01-02T00:00:00Z" }),
      ],
    });
    await decide(input(red));
    expect(red.outputs.action).toBe("resolve-checks");
    expect(red.outputs.failed_run_id).toBe("2");
  });
});

describe("findSyncPull", () => {
  const runContext = (f: ReturnType<typeof fake>, overrides: Record<string, unknown> = {}) => ({
    ...f.context,
    payload: {
      workflow_run: {
        event: "pull_request",
        head_branch: `fork-sync/${TAG}`,
        head_sha: HEAD_SHA,
        ...overrides,
      },
    },
  });
  const find = (f: ReturnType<typeof fake>, context: ReturnType<typeof runContext>) =>
    findSyncPull({ github: f.github as never, context });

  it("returns the one open PR matching the run's branch, repo, and sha", async () => {
    const f = fake({ openPulls: [basePull()] });
    expect(await find(f, runContext(f))).toEqual({
      number: 7,
      sha: HEAD_SHA,
      branch: `fork-sync/${TAG}`,
    });
  });

  it("returns nothing for zero matches or a run on an old head", async () => {
    const none = fake({ openPulls: [] });
    expect(await find(none, runContext(none))).toBeUndefined();
    const old = fake({ openPulls: [basePull()] });
    expect(await find(old, runContext(old, { head_sha: "b".repeat(40) }))).toBeUndefined();
  });

  it("returns nothing for two matches", async () => {
    const f = fake({ openPulls: [basePull(), basePull({ number: 8 })] });
    expect(await find(f, runContext(f))).toBeUndefined();
  });

  it("returns nothing when the run is not a pull_request run", async () => {
    const f = fake({ openPulls: [basePull()] });
    expect(await find(f, runContext(f, { event: "push" }))).toBeUndefined();
  });

  it("reads the PR directly for a pull_request_target payload or a dispatched number", async () => {
    const target = fake();
    const context = { ...target.context, payload: { pull_request: { number: 7 } } };
    expect((await find(target, context as never))?.number).toBe(7);

    const manual = fake({ pulls: [basePull({ number: 9 })] });
    const found = await findSyncPull({
      github: manual.github as never,
      context: manual.context,
      prNumber: 9,
    });
    expect(found?.number).toBe(9);
  });
});

describe("mergeSyncPull", () => {
  const input = (f: ReturnType<typeof fake>, sha = HEAD_SHA) => ({
    github: f.github as never,
    context: f.context,
    core: f.core,
    pr: 7,
    sha,
    tag: TAG,
  });

  it("merges once with a merge commit pinned to the decided sha", async () => {
    const f = fake();
    await mergeSyncPull(input(f));
    expect(f.merges).toHaveLength(1);
    expect(f.merges[0]).toMatchObject({ merge_method: "merge", sha: HEAD_SHA, pull_number: 7 });
    expect(f.outputs.merged).toBe("true");
  });

  it("does not merge when the head moved or the label is gone", async () => {
    const moved = fake();
    await mergeSyncPull(input(moved, "c".repeat(40)));
    expect(moved.merges).toHaveLength(0);
    expect(moved.outputs.merged).toBe("false");

    const unlabeled = fake({ pulls: [basePull({ labels: [] })] });
    await mergeSyncPull(input(unlabeled));
    expect(unlabeled.merges).toHaveLength(0);
  });
});

describe("cancelInheritedRuns", () => {
  it("cancels active runs of non-fork workflows only", async () => {
    const f = fake({
      allRuns: [
        { id: 1, path: ".github/workflows/ci.yml", status: "queued" },
        { id: 2, path: ".github/workflows/fork-release.yml", status: "queued" },
        { id: 3, path: ".github/workflows/release.yml", status: "in_progress" },
        { id: 4, path: ".github/workflows/ci.yml", status: "completed" },
      ],
    });
    await cancelInheritedRuns({
      github: f.github as never,
      context: f.context,
      core: f.core,
      sha: "m".repeat(40),
      sleep: f.sleep,
    });
    expect(f.cancelled).toEqual([1, 3]);
    expect(f.sleeps).toHaveLength(1);
  });
});
