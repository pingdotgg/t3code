// Run: node --test fork/mac/runner.test.ts
// The release runner takes a v* tag of amiriteorg/invincible, of a commit on its main, running its Mac release workflow,
// and refuses everything else before any step runs (fork/mac/runner-job-started.sh, its job-started hook). Here the
// repository is a local one standing in for GitHub's.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

const HOOK = NodePath.join(import.meta.dirname, "runner-job-started.sh");
const REPO = "amiriteorg/invincible";
const RELEASE = `${REPO}/.github/workflows/release-mac.yml`;

const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "inv-runner-"));
NodeTest.after(() => NodeFS.rmSync(home, { recursive: true, force: true }));
const origin = NodePath.join(home, "origin");
const gitEnv = {
  PATH: "/usr/bin:/bin",
  HOME: home,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};
function git(...args: string[]) {
  return NodeChildProcess.execFileSync("git", ["-C", origin, ...args], {
    encoding: "utf8",
    env: gitEnv,
  }).trim();
}
NodeFS.mkdirSync(origin);
git("init", "-q", "-b", "main");
git("commit", "-q", "--allow-empty", "-m", "on main");
const ON_MAIN = git("rev-parse", "HEAD");
git("switch", "-q", "-c", "side");
git("commit", "-q", "--allow-empty", "-m", "on a branch");
const OFF_MAIN = git("rev-parse", "HEAD");

function hook(
  repository: string,
  event: string,
  ref: string,
  workflowRef: string,
  sha: string = ON_MAIN,
  from: string = origin,
) {
  return NodeChildProcess.spawnSync("bash", [HOOK], {
    encoding: "utf8",
    env: {
      ...gitEnv,
      // GitHub's repository, read from the local one.
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.file://${from}.insteadOf`,
      GIT_CONFIG_VALUE_0: `https://github.com/${REPO}`,
      GITHUB_REPOSITORY: repository,
      GITHUB_EVENT_NAME: event,
      GITHUB_REF: ref,
      GITHUB_WORKFLOW_REF: workflowRef,
      GITHUB_SHA: sha,
    },
  });
}

NodeTest.test("a v* tag of a commit on main, running the Mac release, is taken", () => {
  const run = hook(REPO, "push", "refs/tags/v0.2.0", `${RELEASE}@refs/tags/v0.2.0`);
  NodeAssert.equal(run.status, 0, run.stderr);
  NodeAssert.match(run.stdout, /on main/);
});

const TAG = [REPO, "push", "refs/tags/v0.2.0", `${RELEASE}@refs/tags/v0.2.0`] as const;
for (const [why, args] of [
  ["a pull request", [REPO, "pull_request", "refs/pull/5/merge", `${RELEASE}@refs/pull/5/merge`]],
  [
    "a pull request from a fork",
    [REPO, "pull_request_target", "refs/heads/main", `${RELEASE}@refs/heads/main`],
  ],
  ["a push to a branch", [REPO, "push", "refs/heads/main", `${RELEASE}@refs/heads/main`]],
  ["a dispatch", [REPO, "workflow_dispatch", "refs/tags/v0.2.0", `${RELEASE}@refs/tags/v0.2.0`]],
  ["a tag that isn't a version", [REPO, "push", "refs/tags/test", `${RELEASE}@refs/tags/test`]],
  [
    "another workflow on a tag",
    [REPO, "push", "refs/tags/v0.2.0", `${REPO}/.github/workflows/ci.yml@refs/tags/v0.2.0`],
  ],
  [
    "the release workflow of a branch",
    [REPO, "push", "refs/tags/v0.2.0", `${RELEASE}@refs/heads/main`],
  ],
  [
    "another repository",
    [
      "someone/invincible",
      "push",
      "refs/tags/v0.2.0",
      `someone/invincible/.github/workflows/release-mac.yml@refs/tags/v0.2.0`,
    ],
  ],
  ["nothing said", ["", "", "", "", ""]],
] as const)
  NodeTest.test(`${why} is refused`, () => {
    const run = hook(...(args as unknown as Parameters<typeof hook>));
    NodeAssert.equal(run.status, 1);
    NodeAssert.match(run.stderr, /release runner: refused/);
  });

for (const [why, args, said] of [
  ["a tag of a commit that isn't on main", [...TAG, OFF_MAIN], /isn't on main/],
  ["a commit that isn't named in full", [...TAG, ON_MAIN.slice(0, 12)], /refused commit/],
  [
    "a main that can't be read",
    [...TAG, ON_MAIN, NodePath.join(home, "missing")],
    /main couldn't be fetched/,
  ],
] as const)
  NodeTest.test(`${why} is refused`, () => {
    const run = hook(...(args as unknown as Parameters<typeof hook>));
    NodeAssert.equal(run.status, 1);
    NodeAssert.match(run.stderr, said);
  });
