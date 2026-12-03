// Run: node --test fork/mac/runner.test.ts
// The release runner takes a v* tag of amiriteorg/invincible running its Mac release workflow, and refuses everything else
// before any step runs (fork/mac/runner-job-started.sh, its job-started hook).
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

const HOOK = NodePath.join(import.meta.dirname, "runner-job-started.sh");
const REPO = "amiriteorg/invincible";
const RELEASE = `${REPO}/.github/workflows/release-mac.yml`;

function hook(repository: string, event: string, ref: string, workflowRef: string) {
  return NodeChildProcess.spawnSync("bash", [HOOK], {
    encoding: "utf8",
    env: {
      PATH: "/usr/bin:/bin",
      GITHUB_REPOSITORY: repository,
      GITHUB_EVENT_NAME: event,
      GITHUB_REF: ref,
      GITHUB_WORKFLOW_REF: workflowRef,
    },
  });
}

NodeTest.test("a v* tag pushed to the repository, running its Mac release, is taken", () => {
  const run = hook(REPO, "push", "refs/tags/v0.2.0", `${RELEASE}@refs/tags/v0.2.0`);
  NodeAssert.equal(run.status, 0, run.stderr);
});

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
  ["nothing said", ["", "", "", ""]],
] as const)
  NodeTest.test(`${why} is refused`, () => {
    const run = hook(...(args as unknown as [string, string, string, string]));
    NodeAssert.equal(run.status, 1);
    NodeAssert.match(run.stderr, /release runner: refused/);
  });
