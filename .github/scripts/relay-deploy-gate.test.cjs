const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const { test } = require("node:test");

const { readWorkspace } = require("./ci-changes.cjs");
const { inputsChanged, productionCommit, relayInputs } = require("./relay-deploy-gate.cjs");

const RELAY = ".github/workflows/deploy-relay.yml";
const A = "a".repeat(40);
const B = "b".repeat(40);

// Deployments newest first, each made by a job of one run, as GitHub lists them.
function history(runs, deployments) {
  return {
    listDeployments: async () => deployments.map((runId, index) => ({ id: index, runId })),
    listStatuses: async (id) => [
      { log_url: `https://github.com/example/app/actions/runs/${deployments[id]}/job/1` },
    ],
    getRun: async (id) => ({
      id,
      path: RELAY,
      status: "completed",
      conclusion: "success",
      run_attempt: 1,
      ...runs[id],
    }),
  };
}

test("production runs the commit of the run that last touched it", async () => {
  const runs = { 101: { head_sha: A }, 102: { head_sha: B } };
  assert.deepEqual(await productionCommit(history(runs, [102, 102, 101, 101])), { sha: B });
});

test("a release deploying to the same environment does not hide the relay's last run", async () => {
  const runs = { 102: { head_sha: B }, 900: { path: ".github/workflows/release.yml" } };
  assert.deepEqual(await productionCommit(history(runs, [900, 900, 102])), { sha: B });
});

test("a rerun of an older run that redeployed its commit is not trusted", async () => {
  const runs = { 101: { head_sha: A, run_attempt: 2 }, 102: { head_sha: B } };
  assert.equal((await productionCommit(history(runs, [101, 102, 101]))).sha, undefined);
});

// The older run restored A, then the newer run's deploy job alone was rerun
// and passed on its first attempt's "no changes" plan without checking it.
test("a rerun that reused an earlier attempt's plan is not trusted", async () => {
  const runs = { 101: { head_sha: A, run_attempt: 2 }, 103: { head_sha: B, run_attempt: 2 } };
  assert.equal((await productionCommit(history(runs, [103, 101, 103, 103]))).sha, undefined);
});

test("a run that failed or was cancelled after reaching production is not trusted", async () => {
  for (const conclusion of ["failure", "cancelled"]) {
    const runs = { 101: { head_sha: A }, 102: { head_sha: B, conclusion } };
    assert.equal((await productionCommit(history(runs, [102, 101]))).sha, undefined, conclusion);
  }
  const running = { 102: { head_sha: B, status: "in_progress", conclusion: null } };
  assert.equal((await productionCommit(history(running, [102]))).sha, undefined);
});

test("a deployment that cannot be traced to a run is not skipped over", async () => {
  const api = history({ 101: { head_sha: A } }, [0, 101]);
  api.listStatuses = async (id) => (id === 0 ? [] : [{ log_url: "/actions/runs/101/job/1" }]);
  assert.equal((await productionCommit(api)).sha, undefined);
  assert.equal((await productionCommit(history({}, []))).sha, undefined);
});

test("the relay's inputs include what its dependencies depend on", () => {
  const packages = [
    { name: "t3code-relay", dir: "infra/relay", deps: ["@t3tools/runtime"] },
    { name: "@t3tools/runtime", dir: "packages/runtime", deps: ["@t3tools/core", "t3code-relay"] },
    { name: "@t3tools/core", dir: "packages/core", deps: [] },
    { name: "@t3tools/web", dir: "apps/web", deps: ["@t3tools/core"] },
  ];
  const inputs = relayInputs(packages);
  assert.deepEqual(inputs.slice(0, 3), ["infra/relay", "packages/runtime", "packages/core"]);
  assert.ok(!inputs.includes("apps/web"));
  for (const shared of ["pnpm-lock.yaml", "pnpm-workspace.yaml", "patches", RELAY]) {
    assert.ok(inputs.includes(shared), shared);
  }
  assert.throws(() => relayInputs(packages.slice(1)));
  assert.ok(relayInputs(readWorkspace()).includes("infra/relay"));
});

test("only a change under the relay's inputs counts as changed", () => {
  const temp = mkdtempSync(join(tmpdir(), "t3-relay-gate-test-"));
  try {
    const origin = join(temp, "origin");
    const clone = join(temp, "clone");
    mkdirSync(origin);
    const git = (...args) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@example.invalid",
          "-c",
          "commit.gpgsign=false",
        ].concat(args),
        { cwd: origin, encoding: "utf8" },
      ).trim();
    const commit = (file) => {
      mkdirSync(dirname(join(origin, file)), { recursive: true });
      writeFileSync(join(origin, file), String(Math.random()));
      git("add", "-A");
      git("commit", "--quiet", "-m", file);
      return git("rev-parse", "HEAD");
    };
    git("init", "--quiet");
    git("config", "uploadpack.allowFilter", "true");
    git("config", "uploadpack.allowAnySHA1InWant", "true");
    const first = commit("infra/relay/src/worker.ts");
    const relay = commit("infra/relay/src/worker.ts");
    const patch = commit("patches/effect.patch");
    const web = commit("apps/web/src/main.tsx");
    const head = commit("README.md");
    // The workflow's checkout: the pushed commit only, without file contents.
    git("clone", "--quiet", "--depth=1", "--filter=blob:none", `file://${origin}`, clone);
    const inputs = ["infra/relay", "patches"];

    assert.equal(inputsChanged(web, head, inputs, clone), false);
    assert.equal(inputsChanged(patch, head, inputs, clone), false);
    assert.equal(inputsChanged(relay, head, inputs, clone), true);
    assert.equal(inputsChanged(first, head, inputs, clone), true);
    assert.equal(inputsChanged("c".repeat(40), head, inputs, clone), true);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
