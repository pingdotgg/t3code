// Run: node --test fork/ultra/gate.test.ts
// A release is refused unless a whole gate of its exact commit exists (fork/ultra/gate.sh), and that is asked before
// anything is built or put in place (fork/release-ultra.sh). The build machine is stood in for by a fake `ssh` that runs
// the gate's script on a folder here and stops at anything else.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

const FORK = NodePath.resolve(import.meta.dirname, "..");
const SHA = "0123456789abcdef0123456789abcdef01234567";
const SUITES = [
  "ready",
  ...Array.from({ length: 24 }, (_, index) => `pkg-packages-p${index}`),
  "web",
  "server1",
  "server2",
  "server3",
  "server4",
  "types",
  "fork",
  "verdict",
];

function temp(): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "inv2-gate-"));
}

/** A gate folder as fork/sync-ultra.sh --gate and fork/ultra/tests.sh --release leave it, then changed as asked. */
function gate(
  dir: string,
  sha: string,
  change: {
    readonly tree?: string;
    readonly exits?: Readonly<Record<string, string>>;
    readonly without?: string;
    readonly known?: string;
    readonly complete?: boolean;
    /** What tests.sh listed as to run before it ran anything: every suite, unless changed; null for no list. */
    readonly expected?: ReadonlyArray<string> | null;
  } = {},
): void {
  const out = NodePath.join(dir, "gate-out", sha);
  NodeFS.mkdirSync(out, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(dir, ".fork-tree"), `${change.tree ?? sha}\n`);
  const suites = SUITES.filter((suite) => suite !== change.without);
  for (const suite of suites)
    NodeFS.writeFileSync(NodePath.join(out, `${suite}.exit`), `${change.exits?.[suite] ?? "0"}\n`);
  NodeFS.writeFileSync(NodePath.join(out, "known.txt"), change.known ?? "");
  if (change.expected !== null)
    NodeFS.writeFileSync(
      NodePath.join(out, "expected"),
      `${(change.expected ?? SUITES).join("\n")}\n`,
    );
  if (change.complete !== false)
    NodeFS.writeFileSync(NodePath.join(out, "complete"), `${suites.join("\n")}\n`);
}

function askGate(dir: string, sha = SHA) {
  return NodeChildProcess.spawnSync("bash", [NodePath.join(FORK, "ultra", "gate.sh"), dir, sha], {
    encoding: "utf8",
  });
}

NodeTest.test("a whole gate of the commit passes", () => {
  const dir = temp();
  gate(dir, SHA);
  const asked = askGate(dir);
  NodeAssert.equal(asked.status, 0, asked.stdout);
  NodeAssert.match(
    asked.stdout,
    new RegExp(`^gate passed: ${SHA} \\(${SUITES.length} suites\\)$`, "m"),
  );
});

for (const [why, change, sha] of [
  ["there is no folder", null, SHA],
  ["the folder is of another commit", { tree: "f".repeat(40) }, SHA],
  ["the folder wasn't made new from a clean tree", { tree: "changed" }, SHA],
  ["it never finished", { complete: false }, SHA],
  ["a suite failed", { exits: { server2: "1" } }, SHA],
  ["the typecheck failed", { exits: { types: "2" } }, SHA],
  ["the typecheck never ran", { without: "types" }, SHA],
  ["the fork's own tests never ran", { without: "fork" }, SHA],
  ["a test failed that upstream's commit passes", { exits: { verdict: "1" } }, SHA],
  ["the commit isn't a full one", {}, SHA.slice(0, 12)],
  // A shard that died before writing its exit is missing from `complete`: only the list of what was to run shows it.
  ["a server shard never finished", { without: "server3" }, SHA],
  ["a workspace's tests never finished", { without: "pkg-packages-p7" }, SHA],
  ["there is no list of what was to run", { expected: null }, SHA],
  // A list cut short (a write that failed partway) names fewer suites than ran.
  ["the list of what was to run is cut short", { expected: SUITES.slice(0, -3) }, SHA],
] as const)
  NodeTest.test(`no gate where ${why}`, () => {
    const dir = temp();
    if (change !== null) gate(dir, SHA, change);
    const asked = askGate(change === null ? NodePath.join(dir, "missing") : dir, sha);
    NodeAssert.notEqual(asked.status, 0);
    NodeAssert.match(asked.stdout, /^no gate: /m);
    NodeAssert.doesNotMatch(asked.stdout, /gate passed/);
  });

NodeTest.test(
  "a suite whose failures are all upstream's own passes, where the verdict says so",
  () => {
    const dir = temp();
    gate(dir, SHA, {
      exits: { "pkg-packages-p3": "1" },
      known: "pkg-packages-p3\tpackages/p3/a.test.ts\tneeds libsecret\n",
    });
    NodeAssert.equal(askGate(dir).status, 0);
  },
);

/** fork/release-ultra.sh in a clean repository of its own, with `ssh` standing in for the build machine. */
function release(gateFor: string | null, env: Readonly<Record<string, string>> = {}) {
  const repo = temp();
  for (const file of [
    "release-ultra.sh",
    "sync-ultra.sh",
    "ultra/zone.sh",
    "ultra/gate.sh",
    "ultra/release.sh",
    "ultra/invz.service",
  ]) {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(repo, "fork", file)), { recursive: true });
    NodeFS.copyFileSync(NodePath.join(FORK, file), NodePath.join(repo, "fork", file));
  }
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
      },
    }).trim();
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "x");
  const sha = git("rev-parse", "HEAD");
  const machine = temp();
  if (gateFor !== null)
    gate(NodePath.join(machine, `inv2-${sha.slice(0, 12)}`), gateFor === "self" ? sha : gateFor);
  const bin = temp();
  const log = NodePath.join(bin, "ssh.log");
  NodeFS.writeFileSync(
    NodePath.join(bin, "ssh"),
    [
      "#!/usr/bin/env bash",
      'command="${*: -1}"',
      'printf \'%s\\n\' "$command" >> "$SSH_LOG"',
      'if [[ $command == *"runuser -u invbuild -- env -i PATH=/usr/bin:/bin bash -s -- /home/invbuild/src/"* ]]; then',
      "  set -- $command",
      '  exec bash -s -- "$MACHINE/$(basename "${@: -2:1}")" "${@: -1}"',
      "fi",
      "# Is the zone set up with its guard and loopback rule? Yes, unless ZONE_SET_UP says otherwise.",
      'if [[ $command == "test -x /usr/local/sbin/invz-nft-load && test -f /etc/invz-"*/loopback.nft ]]; then',
      '  [ "${ZONE_SET_UP:-1}" = 1 ]; exit',
      "fi",
      "exit 97",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const run = NodeChildProcess.spawnSync(
    "bash",
    [NodePath.join(repo, "fork", "release-ultra.sh")],
    {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: process.env.HOME ?? "/",
        SSH_LOG: log,
        MACHINE: machine,
        INVAPP_BUILD_HOST: "root@build.invalid",
        INVAPP_ZONE: "trial",
        INVAPP_PORT: "7600",
        ...env,
      },
    },
  );
  const calls = NodeFS.existsSync(log)
    ? NodeFS.readFileSync(log, "utf8").trim().split("\n").filter(Boolean)
    : [];
  return { run, calls, sha };
}

NodeTest.test("a commit with no gate is refused, and nothing is built or put in place", () => {
  const { run, calls } = release(null);
  NodeAssert.notEqual(run.status, 0);
  NodeAssert.match(run.stderr, /no release of [0-9a-f]{40}: it has no whole gate/);
  NodeAssert.equal(calls.length, 1, calls.join("\n"));
  NodeAssert.match(calls[0]!, /runuser -u invbuild -- env -i PATH=\/usr\/bin:\/bin bash -s -- /);
});

NodeTest.test("a gate of another commit is no gate of this one", () => {
  const { run, calls } = release("a".repeat(40));
  NodeAssert.notEqual(run.status, 0);
  NodeAssert.match(run.stderr, /no release of/);
  NodeAssert.equal(calls.length, 1);
});

NodeTest.test("with a whole gate of the commit, it goes on to build as invrelease", () => {
  const { run, calls } = release("self");
  // The stand-in stops at the first thing after the gate: the release build's folder.
  NodeAssert.notEqual(run.status, 0);
  NodeAssert.match(run.stdout, /^gate passed: /m);
  NodeAssert.equal(
    calls[1],
    "test -x /usr/local/sbin/invz-nft-load && test -f /etc/invz-trial/loopback.nft",
  );
  NodeAssert.match(
    calls[2]!,
    /runuser -u invrelease .* test -e \/home\/invrelease\/src\/rel-[0-9a-f]{12}$/,
  );
  for (const call of calls.slice(2)) NodeAssert.match(call, /runuser -u invrelease /);
});

NodeTest.test(
  "a zone set up before its loopback rule is refused before anything is built or written",
  () => {
    const { run, calls } = release("self", { ZONE_SET_UP: "0" });
    NodeAssert.equal(run.status, 1);
    NodeAssert.match(
      run.stderr,
      /set up before its loopback rule; run fork\/ultra\/setup\.sh for it first/,
    );
    NodeAssert.equal(calls.length, 2, "the gate and the zone's set-up are asked, nothing more");
  },
);

for (const [why, env] of [
  ["no zone is named", { INVAPP_ZONE: "" }],
  ["the port is the old fork's live server's", { INVAPP_PORT: "7480" }],
] as const)
  NodeTest.test(`nothing is asked of the build machine where ${why}`, () => {
    const { run, calls } = release("self", env);
    NodeAssert.notEqual(run.status, 0);
    NodeAssert.equal(calls.length, 0);
  });

// Upstream's web build takes GITHUB_REPOSITORY as the desktop app's update feed (apps/web/vite.config.ts), and every
// GitHub Actions job sets it. A build checked by fork/check-dist.mjs clears it first, or a CI build carries a feed that a
// hand build doesn't, and the check fails it (Ultra's first gate on main, 3 Dec).
NodeTest.test("every build that runs check-dist clears the update feed first", () => {
  // The folder itself, not git: a gate runs in an exported tree with no .git (.github/workflows/ultra.yml).
  const scripts = NodeFS.readdirSync(FORK, { recursive: true, encoding: "utf8" }).filter(
    (file) => file.endsWith(".sh") && !file.split(NodePath.sep).includes("node_modules"),
  );
  const builds = scripts.filter((file) =>
    /^\s*node fork\/check-dist\.mjs\b/m.test(
      NodeFS.readFileSync(NodePath.join(FORK, file), "utf8"),
    ),
  );
  NodeAssert.ok(
    builds.length >= 3,
    `expected the Ultra and Mac builds, found ${builds.join(", ")}`,
  );
  for (const file of builds) {
    const lines = NodeFS.readFileSync(NodePath.join(FORK, file), "utf8").split("\n");
    const check = lines.findIndex((line) => /^\s*node fork\/check-dist\.mjs\b/.test(line));
    const unset = lines.findIndex((line) => /^\s*unset\b/.test(line));
    NodeAssert.ok(
      unset !== -1 && unset < check,
      `${file} must unset the update feed before it builds`,
    );
    for (const name of [
      "GITHUB_REPOSITORY",
      "INVAPP_DESKTOP_UPDATE_REPOSITORY",
      "T3CODE_DESKTOP_UPDATE_REPOSITORY",
    ])
      NodeAssert.match(lines[unset], new RegExp(`\\b${name}\\b`), `${file} must unset ${name}`);
  }
});
