// Run: node --test fork/ultra/runner.test.ts
// Ultra's CI runner takes only main of amiriteorg/invincible (a push, a schedule or a dispatch, of a workflow as main has it,
// of a commit on main), and only while its egress rule holds (fork/ultra/runner/job-started.sh). A local repository stands
// in for GitHub's, and stub ss and timeout for the machine's.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

const HOOK = NodePath.join(import.meta.dirname, "runner/job-started.sh");
const REPO = "amiriteorg/invincible";
const WORKFLOW = `${REPO}/.github/workflows/ultra.yml`;

const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "inv-ultra-runner-"));
NodeTest.after(() => NodeFS.rmSync(home, { recursive: true, force: true }));
const origin = NodePath.join(home, "origin");
const stubs = NodePath.join(home, "bin");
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

// ss lists what LISTENING says; timeout stands for the hook's one probe, and answers when ANSWERS says so: no test leans on
// this machine's own network or walls.
NodeFS.mkdirSync(stubs);
NodeFS.writeFileSync(
  NodePath.join(stubs, "ss"),
  '#!/bin/bash\n[ -z "${LISTENING:-}" ] || echo "LISTEN 0 4096 $LISTENING 0.0.0.0:*"\n',
  { mode: 0o755 },
);
NodeFS.writeFileSync(NodePath.join(stubs, "timeout"), '#!/bin/bash\n[ "${ANSWERS:-}" = 1 ]\n', {
  mode: 0o755,
});

function hook(
  repository: string,
  event: string,
  ref: string,
  workflowRef: string,
  sha: string = ON_MAIN,
  options: { from?: string; listening?: string; answers?: boolean } = {},
) {
  return NodeChildProcess.spawnSync("bash", [HOOK], {
    encoding: "utf8",
    env: {
      ...gitEnv,
      PATH: `${stubs}:/usr/bin:/bin`,
      LISTENING: options.listening ?? "",
      ANSWERS: options.answers ? "1" : "",
      // GitHub's repository, read from the local one.
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.file://${options.from ?? origin}.insteadOf`,
      GIT_CONFIG_VALUE_0: `https://github.com/${REPO}`,
      GITHUB_REPOSITORY: repository,
      GITHUB_EVENT_NAME: event,
      GITHUB_REF: ref,
      GITHUB_WORKFLOW_REF: workflowRef,
      GITHUB_SHA: sha,
    },
  });
}

const MAIN = `${WORKFLOW}@refs/heads/main`;
for (const event of ["push", "schedule", "workflow_dispatch"])
  NodeTest.test(`a ${event} of a commit on main is taken`, () => {
    const run = hook(REPO, event, "refs/heads/main", MAIN);
    NodeAssert.equal(run.status, 0, run.stderr);
    NodeAssert.match(run.stdout, /on main of amiriteorg\/invincible/);
  });

for (const [why, args, said] of [
  [
    "a pull request",
    [REPO, "pull_request", "refs/pull/5/merge", `${WORKFLOW}@refs/pull/5/merge`],
    /event pull_request/,
  ],
  [
    "a pull_request_target",
    [REPO, "pull_request_target", "refs/heads/main", MAIN],
    /event pull_request_target/,
  ],
  [
    "a push to a branch",
    [REPO, "push", "refs/heads/side", `${WORKFLOW}@refs/heads/side`],
    /ref refs\/heads\/side/,
  ],
  ["a tag", [REPO, "push", "refs/tags/v1.0.0", `${WORKFLOW}@refs/tags/v1.0.0`], /ref refs\/tags/],
  [
    "a dispatch on a branch",
    [REPO, "workflow_dispatch", "refs/heads/side", `${WORKFLOW}@refs/heads/side`],
    /ref/,
  ],
  [
    "main running a branch's workflow",
    [REPO, "push", "refs/heads/main", `${WORKFLOW}@refs/heads/side`],
    /workflow/,
  ],
  [
    "another repository",
    [
      "someone/invincible",
      "push",
      "refs/heads/main",
      `someone/invincible/.github/workflows/ultra.yml@refs/heads/main`,
    ],
    /repository/,
  ],
  ["nothing said", ["", "", "", ""], /repository/],
  [
    "a commit that isn't on main",
    [REPO, "push", "refs/heads/main", MAIN, OFF_MAIN],
    /isn't on main/,
  ],
  [
    "a commit that isn't named in full",
    [REPO, "push", "refs/heads/main", MAIN, ON_MAIN.slice(0, 12)],
    /commit/,
  ],
] as const)
  NodeTest.test(`${why} is refused`, () => {
    const run = hook(...(args as unknown as [string, string, string, string, string?]));
    NodeAssert.equal(run.status, 1);
    NodeAssert.match(run.stderr, /invincible-ultra: refused/);
    NodeAssert.match(run.stderr, said);
  });

NodeTest.test("a main that can't be read refuses the job", () => {
  const run = hook(REPO, "push", "refs/heads/main", MAIN, ON_MAIN, {
    from: NodePath.join(home, "missing"),
  });
  NodeAssert.equal(run.status, 1);
  NodeAssert.match(run.stderr, /main couldn't be fetched/);
});

NodeTest.test(
  "a port below the ephemeral range that answers (the egress rule is gone) refuses the job",
  () => {
    const open = hook(REPO, "push", "refs/heads/main", MAIN, ON_MAIN, {
      listening: "127.0.0.1:7480",
      answers: true,
    });
    NodeAssert.equal(open.status, 1);
    NodeAssert.match(open.stderr, /egress rule doesn't hold: 127\.0\.0\.1:7480 answered/);
    // The same port shut, as the rule makes it: taken.
    const shut = hook(REPO, "push", "refs/heads/main", MAIN, ON_MAIN, {
      listening: "127.0.0.1:7480",
    });
    NodeAssert.equal(shut.status, 0, shut.stderr);
    // Only ports below loopback's ephemeral range are tried: an answering one above it is a job's own.
    const ephemeral = hook(REPO, "push", "refs/heads/main", MAIN, ON_MAIN, {
      listening: "127.0.0.1:40000",
      answers: true,
    });
    NodeAssert.equal(ephemeral.status, 0, ephemeral.stderr);
  },
);

NodeTest.test("the runner's egress rule loads through the guard alone", () => {
  const setup = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "runner/setup.sh"), "utf8");
  NodeAssert.match(
    setup,
    /^ExecStartPre=\+\/usr\/local\/sbin\/invz-nft-load \/etc\/\$U\/egress\.nft$/m,
  );
  NodeAssert.match(setup, /invz-nft-load --validate "\/etc\/\$U\/egress\.nft"/);
  NodeAssert.doesNotMatch(setup, /nft (-f|--file)/);
});
