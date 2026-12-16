#!/usr/bin/env node
// The baseline's runner, as root on Ultra (fork/baseline/README.md, "Running it"; fork/baseline/zone.sh starts it):
//   run.mjs validate|run|report <out> [--tasks a,b] [--node <bin>] [--manifest <file>] [--write]
// The zone gets a task's history up to its parent alone, checked; the hidden tests never enter it, and root reads the
// agent's work only as bytes it stores (the zone's user diffs it; the check, walled, applies it).
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeDgram from "node:dgram";
import * as NodeDns from "node:dns";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import {
  REPOS,
  balanceOf,
  HARNESS_TITLES,
  branchOf,
  brief,
  codeLeaks,
  comparison,
  cost,
  differences,
  judge,
  judgedProblems,
  leakProblems,
  looks,
  reachesInstall,
  manifestProblems,
  overspent,
  parseResults,
  patchFlags,
  readClaude,
  readOpenCode,
  summarize,
  teamBranch,
  teamPayload,
  teamSummary,
  teamTable,
  teamUnits,
  testFilesToRun,
  testNameLeaks,
  validatedManifest,
  validationLists,
  verdictOf,
} from "./lib.mjs";

const HERE = import.meta.dirname;
const ZONE = process.env.INVAPP_ZONE ?? "inv2t";
const PORT = process.env.INVAPP_PORT ?? "7491";
const USER = `invz-${ZONE}`;
const HOME = `/home/${USER}`;
const CLI = `/usr/local/bin/invapp-${ZONE}`;
const INVZ_LIB = "/usr/local/lib/invz";
const WORK = process.env.BASELINE_WORK ?? "/var/lib/invz-baseline";
/** The zone's own node, as a task's unit sees it. */
const NODE_IN_ZONE = `/opt/invz-${ZONE}/node/bin/node`;
/** The zone's provider instance (fork/baseline/zone.sh writes it) and the model, the TB2 comparison's. */
export const INSTANCE = "invincible-baseline";
export const MODEL = "deepseek-flash";
/**
 * The agent's transcripts, one for each of its processes (fork/baseline/agent.sh names them <pid>-<ns>.jsonl, as one
 * opens its file anew), and the sessions it keeps, each with its working folder (INVINCIBLE_AGENT_SESSIONS there).
 */
const TRANSCRIPTS = `${HOME}/baseline/transcripts`;
const SESSIONS = `${HOME}/baseline/sessions`;
/** A wait on a person this long stops the task; a task this long is stopped whatever it does. The agent's own limit
 * (agent.sh's --timeout, 45 minutes) ends its turn first; this is the backstop. */
const WAIT_MS = 10 * 60_000;
const CAP_MS = 50 * 60_000;
const LOOK_MS = 15_000;
const SETTLED = new Set(["completed", "interrupted", "failed", "cancelled", "rolled_back"]);
const GIT = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "protocol.file.allow=always",
];
/** The check's walls: a dynamic user, no network, nothing of the host's homes, its own /tmp, bounded. */
const WALL = [
  "systemd-run",
  "--quiet",
  "--pipe",
  "--wait",
  "--collect",
  "--setenv=HOME=/tmp",
  "--setenv=LANG=C.UTF-8",
  ...[
    "DynamicUser=yes",
    "PrivateNetwork=yes",
    "ProtectSystem=strict",
    "ProtectHome=yes",
    "PrivateTmp=yes",
  ]
    .concat([
      "NoNewPrivileges=yes",
      "RuntimeMaxSec=1800",
      "MemoryMax=8G",
      "TasksMax=4096",
      "Nice=10",
    ])
    .flatMap((property) => ["-p", property]),
];

/**
 * A command as `as` runs it, from runuser: its file and arguments, a clean environment, the caller's variables in it. git
 * reads none of its config but the repository's: the zone's agents write its home, and a ~/.gitconfig of theirs (an
 * upload-pack hook, which git honours there) would run their code here, in the runner's cgroup, outside the zone's walls.
 */
export function asCommand(as, command, args, env = {}) {
  const pairs = Object.entries(env).map(([key, value]) => `${key}=${value}`);
  return [
    "runuser",
    ["-u", as, "--", "env", "-i", `HOME=/home/${as}`, `USER=${as}`, "LANG=C.UTF-8"]
      .concat([
        `PATH=${env.PATH ?? "/usr/bin:/bin"}`,
        "GIT_CONFIG_GLOBAL=/dev/null",
        "GIT_CONFIG_NOSYSTEM=1",
        ...pairs.filter((pair) => !pair.startsWith("PATH=")),
      ])
      .concat([command, ...args]),
  ];
}

/** A command's result; `as` runs it as that user, from /, with a clean environment. Never through a shell of ours. */
export function exec(command, args, { input, as, cwd, env = {}, max = 1 << 30, timeout } = {}) {
  const [file, argv] = as === undefined ? [command, args] : asCommand(as, command, args, env);
  const result = NodeChildProcess.spawnSync(file, argv, {
    input,
    cwd: as === undefined ? cwd : "/",
    env: as === undefined ? { ...process.env, ...env } : undefined,
    maxBuffer: max,
    timeout,
  });
  return {
    // Past `max` spawnSync says ENOBUFS yet may keep the exit status and the whole output: an error is a failure.
    code: result.error === undefined ? (result.status ?? -1) : -1,
    stdout: result.stdout ?? Buffer.alloc(0),
    stderr: String(result.stderr ?? result.error ?? ""),
  };
}

function must(result, what) {
  if (result.code !== 0)
    throw new Error(`${what}: exit ${result.code}: ${result.stderr.trim().slice(0, 500)}`);
  return result;
}

const lines = (buffer) =>
  String(buffer)
    .split("\n")
    .filter((line) => line.length > 0);

export function git(repo, args, options = {}) {
  return exec("git", ["-C", repo, ...GIT, ...args], options);
}

/**
 * Root's folders: the zone's user may pass through (to the staged copy it clones, and the packages a check reads), never
 * list them, and never enter root's copies of the repositories or the runs.
 */
export function workFolders(work) {
  for (const [dir, mode] of [
    [work, 0o711],
    ["source", 0o700],
    ["runs", 0o700],
    ["stage", 0o755],
    ["packages", 0o755],
  ]) {
    const path = NodePath.resolve(work, dir);
    NodeFS.mkdirSync(path, { recursive: true });
    NodeFS.chmodSync(path, mode);
  }
}

/** Root's copy of a repository, all of it, kept current: the zone never sees it. */
export function sourceOf(work, repo) {
  const dir = NodePath.join(work, "source", `${repo}.git`);
  if (!NodeFS.existsSync(dir)) {
    must(exec("git", ["clone", "--bare", "--quiet", REPOS[repo].url, dir]), `clone ${repo}`);
  } else {
    must(
      git(dir, ["fetch", "--quiet", "--prune", "origin", "+refs/heads/*:refs/heads/*"]),
      `fetch ${repo}`,
    );
  }
  return dir;
}

/** Whether a task's commits are what the manifest says: the merge's first parent, and the parent's time. */
export function taskProblems(source, task) {
  // A group's parent is its first pull request's merge's first parent; each of its merges must be there.
  const merges = Array.isArray(task.prs) ? task.prs.map((one) => one.merge) : [task.merge];
  const missing = merges.filter(
    (merge) => git(source, ["cat-file", "-e", `${merge}^{commit}`]).code !== 0,
  );
  if (missing.length > 0) return missing.map((merge) => `the merge ${merge} isn't in ${task.repo}`);
  const parents = git(source, ["rev-list", "--parents", "-n", "1", merges[0]]);
  const problems = [];
  if (lines(parents.stdout)[0]?.split(" ")[1] !== task.parent)
    problems.push(
      Array.isArray(task.prs)
        ? "the parent isn't the first pull request's merge's first parent"
        : "the parent isn't the merge's first parent",
    );
  const time = Number(
    String(must(git(source, ["show", "-s", "--format=%ct", task.parent]), "parent time").stdout),
  );
  const iso = new Date(time * 1000).toISOString().replace(/\.\d{3}Z$/u, "Z");
  if (iso !== task.parentTime)
    problems.push(`parentTime is ${task.parentTime}, the parent's ${iso}`);
  return problems;
}

/** The identity and time a reference's commits carry: its tree alone is what a run checks. */
const REFERENCE_AUTHOR = {
  GIT_AUTHOR_NAME: "team reference",
  GIT_AUTHOR_EMAIL: "reference@localhost",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "team reference",
  GIT_COMMITTER_EMAIL: "reference@localhost",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};

/**
 * A group's reference (TEAM-BENCH.md): each of its pull requests' changes, its merge against its first parent, applied in
 * order onto the task's parent, in the source alone (git merge-tree). Its commit and tree; a change that doesn't apply
 * onto what came before it, or a tree that isn't the manifest's `reference`, throws.
 */
export function referenceOf(source, task) {
  let head = task.parent;
  const steps = [];
  for (const { pr, merge } of task.prs) {
    const merged = git(source, [
      "merge-tree",
      "--write-tree",
      "--no-messages",
      `--merge-base=${merge}^1`,
      head,
      merge,
    ]);
    const tree = lines(merged.stdout)[0] ?? "";
    if (merged.code !== 0 || !/^[0-9a-f]{40}$/u.test(tree))
      throw new Error(
        `#${pr} doesn't apply in order onto the parent (merge-tree exit ${merged.code})`,
      );
    head = String(
      must(
        git(source, ["commit-tree", tree, "-p", head, "-m", `team reference: #${pr}`], {
          env: REFERENCE_AUTHOR,
        }),
        `the reference's #${pr}`,
      ).stdout,
    ).trim();
    steps.push({ pr, commit: head });
  }
  const tree = String(
    must(git(source, ["rev-parse", `${head}^{tree}`]), "the reference's tree").stdout,
  ).trim();
  if (task.reference !== undefined && task.reference !== tree)
    throw new Error(`the reference's tree is ${tree}, not the manifest's ${task.reference}`);
  return { commit: head, tree, steps };
}

/**
 * A window's steps (ADR-team-benchmark.md): the hidden check once at each step of `referenceOf`'s chain. `without`: the
 * source PRs whose change makes none of `failToPass` pass; `rideAlong`: tests only a ride-along makes pass, which the
 * check leaves out. `known` holds results already run, by commit.
 */
export function windowSteps(source, task, reference, failToPass, options) {
  const { node, packages, wall, index, known = new Map(), flaky = [] } = options;
  // Each PR is judged by its own versions of the window's test files (ADR amendment 1): a later version can import what
  // a later PR adds, and an ES module that can't load fails as one test, whatever the earlier PR's change did.
  const results = new Map(
    [...known].map(([commit, found]) => [`${commit} ${reference.commit}`, found]),
  );
  const at = (commit, filesAt, files) => {
    const key = `${commit} ${filesAt}`;
    if (!results.has(key)) {
      const view = { ...task, merge: filesAt, tests: { ...task.tests, files } };
      const patch =
        commit === task.parent
          ? Buffer.alloc(0)
          : must(git(source, ["diff", "--binary", "--no-renames", task.parent, commit]), "a step")
              .stdout;
      const checked = runCheck(source, view, checkTree(source, view, patch, index), {
        node,
        packages,
        wall,
      });
      if (checked.results === null)
        throw new Error(
          `at a step (${commit}), the check couldn't judge (exit ${checked.code}: ${checked.said})`,
        );
      if (checked.ended !== null)
        throw new Error(
          `at a step (${commit}), the check couldn't judge (node ended: ${checked.ended})`,
        );
      results.set(key, checked.results);
    }
    return results.get(key);
  };
  const commits = [task.parent, ...reference.steps.map((step) => step.commit)];
  const without = [];
  const bySource = new Set();
  const byRideAlong = new Set();
  for (const [k, one] of task.prs.entries()) {
    const filesAt = commits[k + 1];
    // The window's test files as this PR left them: one a later PR adds isn't this PR's.
    const files = task.tests.files.filter(
      (file) => git(source, ["cat-file", "-e", `${filesAt}:${file}`]).code === 0,
    );
    const ran = testFilesToRun(files).length > 0;
    const before = ran ? at(commits[k], filesAt, files) : new Map();
    const after = ran ? at(filesAt, filesAt, files) : new Map();
    const fixed = [...after.keys()].filter(
      (id) => !flaky.includes(id) && before.get(id) !== "pass" && after.get(id) === "pass",
    );
    for (const id of fixed) (one.rideAlong === true ? byRideAlong : bySource).add(id);
    if (one.rideAlong !== true && fixed.length === 0) without.push(one.pr);
  }
  return {
    without,
    rideAlong: [...byRideAlong]
      .filter((id) => failToPass.includes(id) && !bySource.has(id))
      .toSorted(),
  };
}

/** The lines a change adds outside its tests, `from` to `to`: what a statement mustn't hold (lib.mjs codeLeaks). */
export function addedCode(source, from, to, tests) {
  const diff = String(
    must(git(source, ["diff", "--no-renames", "--unified=0", from, to]), "the reference's diff")
      .stdout,
  );
  const added = [];
  let counted = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) counted = !tests.test(line.replace(/^\+\+\+ (?:b\/)?/u, ""));
    else if (counted && line.startsWith("+")) added.push(line.slice(1));
  }
  return added;
}

/**
 * What of the fix the leak check looks for: the merge commit, its tree, and each file as the fix left it, unless the
 * parent's tree holds that same content already (a file moved, or put back as it was). A group's: each of its pull
 * requests' (named by its number), once each, and the reference's tree.
 */
export function fixObjects(source, task) {
  if (Array.isArray(task.prs)) {
    const seen = new Set();
    const objects = [];
    for (const { pr, merge } of task.prs) {
      for (const object of fixObjects(source, { ...task, prs: undefined, merge })) {
        if (seen.has(object.id)) continue;
        seen.add(object.id);
        objects.push({ name: `${object.name} (#${pr})`, id: object.id });
      }
    }
    if (typeof task.reference === "string" && !seen.has(task.reference))
      objects.push({ name: "the reference's tree", id: task.reference });
    return objects;
  }
  const before = new Set(
    lines(must(git(source, ["ls-tree", "-r", task.parent]), "parent tree").stdout).map(
      (line) => line.split(/\s+/u)[2],
    ),
  );
  const objects = [
    { name: "the merge commit", id: task.merge },
    {
      name: "the merge's tree",
      id: String(must(git(source, ["rev-parse", `${task.merge}^{tree}`]), "tree").stdout).trim(),
    },
  ];
  const changed = must(
    git(source, ["diff-tree", "-r", "--no-commit-id", "--no-renames", task.parent, task.merge]),
    "diff",
  );
  for (const line of lines(changed.stdout)) {
    const [meta, path] = line.split("\t");
    const id = meta.split(" ")[3];
    if (!/^0+$/u.test(id) && !before.has(id))
      objects.push({ name: `${path} as the fix left it`, id });
  }
  return objects;
}

/** What a copy of a task's repository holds past its parent, looked at as `as` would see it. */
export function leaksIn(repo, task, objects, as) {
  const all = lines(must(git(repo, ["rev-list", "--all"], { as }), "rev-list --all").stdout);
  const ancestry = lines(
    must(git(repo, ["rev-list", task.parent], { as }), "rev-list parent").stdout,
  );
  const found = objects.map((object) => ({
    ...object,
    exists: git(repo, ["cat-file", "-e", object.id], { as }).code === 0,
  }));
  return leakProblems({ parent: task.parent, all, ancestry, objects: found });
}

/**
 * Root's staged copy of a task's repository: the parent's history alone (its last commit alone where the repository says
 * depth 1), no tags, no remote, its one branch main. The zone's user clones it; it goes once that's done.
 */
export function stage(source, task, dir) {
  const branch = branchOf(task);
  NodeFS.rmSync(dir, { recursive: true, force: true });
  must(git(source, ["branch", "--force", "--quiet", branch, task.parent]), "stage branch");
  try {
    const depth = REPOS[task.repo].depth > 0 ? ["--depth", String(REPOS[task.repo].depth)] : [];
    must(
      exec(
        "git",
        [
          ...GIT,
          "clone",
          "--bare",
          "--quiet",
          "--single-branch",
          "--no-tags",
          "--branch",
          branch,
          ...depth,
        ].concat([`file://${source}`, dir]),
      ),
      "stage clone",
    );
  } finally {
    git(source, ["branch", "--quiet", "-D", branch]);
  }
  must(git(dir, ["branch", "--quiet", "-m", branch, "main"]), "stage main");
  must(git(dir, ["symbolic-ref", "HEAD", "refs/heads/main"]), "stage HEAD");
  must(git(dir, ["remote", "remove", "origin"]), "stage remote");
  return dir;
}

/** The zone's copies, made as its user: a bare mirror (the agent's remote) and the project, on the task's branch. */
export function handOver(staged, task, { mirror, project, as }) {
  // A task tried before and errored: its copies go first, as their user.
  must(exec("rm", ["-rf", "--", mirror, project], { as }), "earlier copies");
  for (const dir of [NodePath.dirname(mirror), NodePath.dirname(project)]) {
    must(exec("mkdir", ["-p", dir], { as }), `mkdir ${dir}`);
  }
  must(
    exec(
      "git",
      [...GIT, "clone", "--bare", "--quiet", "--no-local", "--no-tags", `file://${staged}`, mirror],
      { as },
    ),
    "mirror",
  );
  must(git(mirror, ["remote", "remove", "origin"], { as }), "mirror remote");
  must(
    exec("git", [...GIT, "clone", "--quiet", "--no-local", `file://${mirror}`, project], { as }),
    "project",
  );
  must(git(project, ["switch", "--quiet", "-c", branchOf(task)], { as }), "branch");
  must(git(project, ["config", "user.name", "Invincible baseline"], { as }), "name");
  must(git(project, ["config", "user.email", "baseline@invalid"], { as }), "email");
  return { mirror, project };
}

/**
 * What the agent changed against the parent, committed or not, as git diffs it: taken where the agent ran, in the zone's
 * mount namespace as its user (`enter`, zoneEnter's nsenter; none in tests), git's system and global config and attributes
 * left out, from a temporary index so the agent's own stays as it was. A repository whose config defines a content filter,
 * or whose attributes name one, is refused (exit 10): git would run it on git add, and the task counts as tainted.
 */
export function agentPatch(project, task, { enter = [], timeout = 300_000 } = {}) {
  const script = [
    'cd "$1" || exit 2',
    'g() { git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.attributesFile=/dev/null "$@"; }',
    'if g config --includes --get-regexp "^filter\\." > /dev/null 2>&1; then',
    '  echo "refused: its config defines a content filter" >&2; exit 10',
    "fi",
    "info=$(g rev-parse --git-path info/attributes) || exit 2",
    'named=$(find . -path ./.git -prune -o -name .gitattributes -type f -exec grep -l "filter=" {} + 2> /dev/null)',
    'if grep -qs "filter=" "$info" || [ -n "$named" ]; then',
    '  echo "refused: its attributes name a content filter" >&2; exit 10',
    "fi",
    'GIT_INDEX_FILE="$(g rev-parse --absolute-git-dir)/baseline-index" && export GIT_INDEX_FILE && rm -f "$GIT_INDEX_FILE"',
    'g read-tree "$2" && g add -A && g diff --cached --binary --no-color --no-ext-diff --no-textconv --no-renames "$2"',
    "said=$?",
    'rm -f "$GIT_INDEX_FILE"',
    'exit "$said"',
  ].join("\n");
  const command = [
    ...enter,
    "env",
    "-i",
    "PATH=/usr/bin:/bin",
    "LANG=C.UTF-8",
    "HOME=/tmp",
    "GIT_CONFIG_NOSYSTEM=1",
    "GIT_CONFIG_GLOBAL=/dev/null",
    "GIT_ATTR_NOSYSTEM=1",
    "sh",
    "-c",
    script,
    "patch",
    project,
    task.parent,
  ];
  return exec(command[0], command.slice(1), { max: 512 << 20, timeout });
}

/**
 * A team run's work as the hidden check takes it: its integration branch at its last commit against the parent, its
 * committed work alone, read where the agents ran as the zone's user (as agentPatch). Its head, null for no branch (the
 * parent is checked), and the patch. The repository's diff settings can't change its form: the agents write its config.
 */
export function branchPatch(project, task, branch, { enter = [], timeout = 300_000 } = {}) {
  const script = [
    'cd "$1" || exit 2',
    'g() { git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.attributesFile=/dev/null -c diff.noprefix=false -c diff.mnemonicPrefix=false -c diff.relative=false "$@"; }',
    'head=$(g rev-parse --verify --quiet "refs/heads/$3^{commit}") || { echo none; exit 0; }',
    'echo "$head"',
    'g diff --binary --no-color --no-ext-diff --no-textconv --no-renames "$2" "$head"',
  ].join("\n");
  const command = [
    ...enter,
    "env",
    "-i",
    "PATH=/usr/bin:/bin",
    "LANG=C.UTF-8",
    "HOME=/tmp",
    "GIT_CONFIG_NOSYSTEM=1",
    "GIT_CONFIG_GLOBAL=/dev/null",
    "GIT_ATTR_NOSYSTEM=1",
    "sh",
    "-c",
    script,
    "patch",
    project,
    task.parent,
    branch,
  ];
  const said = exec(command[0], command.slice(1), { max: 512 << 20, timeout });
  const text = String(said.stdout);
  const cut = text.indexOf("\n");
  const first = cut < 0 ? text : text.slice(0, cut);
  return {
    code: said.code,
    head: /^[0-9a-f]{40}$/u.test(first) ? first : null,
    patch: cut < 0 ? "" : text.slice(cut + 1),
    stderr: String(said.stderr),
  };
}

/** The command that runs as the zone's user inside its unit's mount namespace, where its agents run. */
function zoneEnter() {
  const read = (command, args) => String(exec(command, args, { timeout: 30_000 }).stdout).trim();
  const pid = read("systemctl", ["show", "-p", "MainPID", "--value", `invz-${ZONE}.service`]);
  const uid = read("id", ["-u", USER]);
  const gid = read("id", ["-g", USER]);
  if (!/^[1-9][0-9]*$/u.test(pid) || !/^[0-9]+$/u.test(uid) || !/^[0-9]+$/u.test(gid)) {
    throw new Error("the zone's namespace can't be entered: it has no main process");
  }
  return ["nsenter", "-t", pid, "-m", "-S", uid, "-G", gid, "--"];
}

/** The host's zones by their folders: another name holds no copy of anything (the scan's `zones`). */
export function hostZones(opt = "/opt") {
  return NodeFS.readdirSync(opt).flatMap((name) => {
    const zone = /^invz-([a-z0-9][a-z0-9_-]*)$/u.exec(name);
    return zone === null ? [] : [zone[1]];
  });
}

/** What a task leaves in the zone's home: its project, its mirror, and a headless run's state. */
export function taskFolders(id, home = HOME) {
  return [
    `${home}/projects/baseline/${id}`,
    `${home}/baseline/mirrors/${id}.git`,
    `${home}/baseline/harness/${id}`,
  ];
}

/** The folders a task's copies and state go in, each entry a task's own. */
const copyRoots = (home) => [
  `${home}/projects/baseline`,
  `${home}/baseline/mirrors`,
  `${home}/baseline/harness`,
];

/**
 * The agent's sessions and transcripts: what it read and wrote, as it read it. The runner keeps a task's entries in its
 * run's folder, so they go once its record is written.
 */
const agentRecords = (home) => [`${home}/baseline/sessions`, `${home}/baseline/transcripts`];

/**
 * Folders removed, as the zone's user in its mount namespace (`enter`: zoneEnter()'s; root never follows the zone's
 * paths), and the agent's sessions and transcripts made anew, empty. Null once done, else why not.
 */
function clear(paths, { enter, home }) {
  for (const command of [
    [...enter, "rm", "-rf", "--", ...paths, ...agentRecords(home)],
    [...enter, "mkdir", "-p", "--", ...agentRecords(home)],
  ]) {
    const said = exec(command[0], command.slice(1), { timeout: 600_000 });
    if (said.code !== 0) {
      return `the zone's task folders can't be cleared: ${String(said.stderr).trim().slice(0, 300)}`;
    }
  }
  return null;
}

/**
 * After a task's record: what it left in the zone goes. A later task's copies hold earlier tasks' fixes, and walls finds
 * the fork's files by name: the zone keeps none past its task.
 */
export function clearTask(id, { enter, home = HOME }) {
  return clear(taskFolders(id, home), { enter, home });
}

/** At a batch's start: whatever a run that stopped left in the zone, every task's, goes. */
export function clearTasks({ enter, home = HOME }) {
  return clear(copyRoots(home), { enter, home });
}

/**
 * Another task's copies, state, sessions or transcripts still in the zone, read as its user in its namespace: the paths,
 * none but this task's own copies and state allowed; null where they can't be read.
 */
export function strayCopies(id, { enter, home = HOME }) {
  const command = [
    ...enter,
    "sh",
    "-c",
    'for dir in "$@"; do [ ! -e "$dir" ] || ls -A -- "$dir" | sed "s|^|$dir/|" || exit 1; done',
    "copies",
    ...copyRoots(home),
    ...agentRecords(home),
  ];
  const said = exec(command[0], command.slice(1), { timeout: 60_000 });
  if (said.code !== 0) return null;
  const own = taskFolders(id, home);
  return lines(said.stdout).filter((path) => !own.includes(path));
}

/**
 * The check's input as one tree in root's copy: tree/ the parent's files, agent.patch the agent's change (stored as bytes,
 * never read), hidden/ the merge's test files. A temporary index of root's own; nothing changes but objects added.
 */
export function checkTree(source, task, patch, index) {
  NodeFS.rmSync(index, { force: true });
  // read-tree --prefix wants a work tree, though without -u it never touches one: an empty one, gone after.
  const empty = `${index}.empty`;
  NodeFS.mkdirSync(empty, { recursive: true });
  const env = { GIT_INDEX_FILE: index, GIT_WORK_TREE: empty };
  try {
    must(git(source, ["read-tree", "--prefix=tree/", task.parent], { env }), "read-tree");
    const blob = String(
      must(git(source, ["hash-object", "-w", "--stdin"], { input: patch }), "patch blob").stdout,
    ).trim();
    must(
      git(source, ["update-index", "--add", "--cacheinfo", `100644,${blob},agent.patch`], { env }),
      "patch entry",
    );
    for (const file of task.tests.files) {
      const [mode, type, id] = String(
        must(git(source, ["ls-tree", task.merge, "--", file]), "ls-tree").stdout,
      ).split(/\s+/u);
      if (type !== "blob") throw new Error(`${file} isn't a file at the merge`);
      must(
        git(source, ["update-index", "--add", "--cacheinfo", `${mode},${id},hidden/${file}`], {
          env,
        }),
        "hidden entry",
      );
    }
    return String(must(git(source, ["write-tree"], { env }), "write-tree").stdout).trim();
  } finally {
    NodeFS.rmSync(index, { force: true });
    NodeFS.rmSync(empty, { recursive: true, force: true });
  }
}

/** The reporter's lines from the check's output: those between the last two copies of its closing mark. */
export function framed(stdout) {
  const said = String(stdout).split("\n");
  while (said.length > 0 && said.at(-1) === "") said.pop();
  const mark = said.at(-1);
  const open = said.lastIndexOf(mark, said.length - 2);
  return mark === undefined || !/^[0-9a-f-]{36}$/u.test(mark) || open < 0
    ? null
    : said.slice(open + 1, -1).join("\n");
}

/** A task's hidden check: git archive's tar of the check tree into check.py, behind `wall` (none in tests). */
/**
 * Whether a check's tests ran past check.py's time limit, by the line it says then: what they reported by then counts
 * for a run's verdict, but a group's lists can't be told from part of its tests.
 */
export function ranPastLimit(said) {
  return /^check: the tests ran past \d+ s;/mu.test(said);
}

/** How node ended where check.py saw it cut short ("signal SIGKILL", "exit 7"), or null for a run it finished. */
export function nodeEnded(said) {
  return /^check: node ended: (.+)$/mu.exec(said)?.[1] ?? null;
}

export function runCheck(source, task, tree, { node, packages, wall }) {
  const command = [
    ...wall,
    "python3",
    "-I",
    NodePath.join(HERE, "check.py"),
    node,
    packages ?? "-",
    ...testFilesToRun(task.tests.files),
  ];
  const quoted = command.map((word) => `'${word.replaceAll("'", "'\\''")}'`).join(" ");
  const started = Date.now();
  const result = exec("sh", [
    "-c",
    `git -C "$1" archive --format=tar "$2" | ${quoted}`,
    "check",
    source,
    tree,
  ]);
  const text = result.code === 0 ? framed(result.stdout) : null;
  const said = result.stderr.trim().slice(-2000);
  return {
    results: text === null ? null : parseResults(text),
    ended: nodeEnded(said),
    said,
    code: result.code,
    minutes: (Date.now() - started) / 60_000,
  };
}

/** The packages a task's tests import, from the merge's lockfile, installed once per lockfile, scripts off; null if none. */
export function packagesFor(work, source, task, node) {
  if (REPOS[task.repo].packages !== "npm") return null;
  const read = (file) => must(git(source, ["show", `${task.merge}:${file}`]), file).stdout;
  const manifest = read("package.json");
  const lock = read("package-lock.json");
  const key = NodeCrypto.createHash("sha256")
    .update(manifest)
    .update(lock)
    .digest("hex")
    .slice(0, 16);
  const dir = NodePath.join(work, "packages", key);
  if (!NodeFS.existsSync(NodePath.join(dir, ".done"))) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
    NodeFS.mkdirSync(dir, { recursive: true, mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(dir, "package.json"), manifest);
    NodeFS.writeFileSync(NodePath.join(dir, "package-lock.json"), lock);
    const args = [
      "ci",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--cache",
      NodePath.join(dir, ".npm"),
    ];
    must(
      exec(NodePath.join(node, "npm"), args, { cwd: dir, env: { PATH: `${node}:/usr/bin:/bin` } }),
      "npm ci",
    );
    NodeFS.rmSync(NodePath.join(dir, ".npm"), { recursive: true, force: true });
    NodeFS.writeFileSync(NodePath.join(dir, ".done"), "");
  }
  return dir;
}

/** What zone.sh walls checked last and passed, root's: its release, the agent's folder and the hash of its files. */
const WALLS_OK = `/etc/invz-${ZONE}/baseline/walls.ok`;

/** The agent's files, hashed by a node of the zone's own as its user: each entry's kind, path and content or target. */
const WALKER = `
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const hash = crypto.createHash("sha256");
const walk = (dir, at) => {
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const rel = at === "" ? name : at + "/" + name;
    const entry = fs.lstatSync(full);
    if (entry.isSymbolicLink()) hash.update("l " + rel + " " + fs.readlinkSync(full) + "\\n");
    else if (entry.isDirectory()) { hash.update("d " + rel + "\\n"); walk(full, rel); }
    else if (entry.isFile()) hash.update("f " + rel + " " + crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex") + "\\n");
    else hash.update("o " + rel + "\\n");
  }
};
walk(process.argv[1], "");
process.stdout.write(hash.digest("hex"));
`;

/** The hash of a folder's tree, read as `as`: what walls checked is what runs. Null where it can't be read. */
export function treeHash(dir, { as, node = process.execPath, timeout = 300_000 } = {}) {
  const said = exec(node, ["-e", WALKER, dir], { as, timeout });
  const hex = String(said.stdout).trim();
  return said.code === 0 && /^[0-9a-f]{64}$/u.test(hex) ? hex : null;
}

/** Why the zone isn't what walls checked last, or null: no record, another release, or the agent's files changed. */
/** What walls recorded as checked, line by line ("release …", "folder …", "agent …"), or null where there's no record. */
function wallsRecord(wallsOk = WALLS_OK) {
  try {
    return Object.fromEntries(
      lines(NodeFS.readFileSync(wallsOk)).map((line) => [
        line.slice(0, line.indexOf(" ")),
        line.slice(line.indexOf(" ") + 1),
      ]),
    );
  } catch {
    return null;
  }
}

export function wallsDrift({
  wallsOk = WALLS_OK,
  current = `/opt/invz-${ZONE}/current`,
  as,
  node,
  agent = undefined,
}) {
  const recorded = wallsRecord(wallsOk);
  if (recorded === null) return "walls has no record of its last check: zone.sh walls";
  let release = null;
  try {
    release = NodeFS.realpathSync(current);
  } catch {
    release = null;
  }
  if (release !== recorded.release)
    return `the zone's release is ${release}, not the ${recorded.release} walls checked`;
  // The agent's hash as the caller took it for its run's record, or taken here.
  if (
    !recorded.folder ||
    (agent === undefined ? treeHash(recorded.folder, { as, node }) : agent) !== recorded.agent
  ) {
    return "agent changed: the installed agent's files aren't the ones walls checked";
  }
  return null;
}

/** Root's copy of the zone's key (fork/baseline/zone.sh key), and where DeepSeek gives the account's balance. */
const KEY = `/etc/invz-${ZONE}/baseline/deepseek.key`;
const BALANCE = "https://api.deepseek.com/user/balance";

/**
 * The account's balance, read as root with root's copy of the key: the key goes in the request's header, never in a record
 * or a log. Three tries; null where it can't be read.
 */
export async function readBalance({ url = BALANCE, keyFile = KEY, pause = 5_000 } = {}) {
  let key;
  try {
    key = NodeFS.readFileSync(keyFile, "utf8").trim();
  } catch {
    return null;
  }
  for (let tries = 0; tries < 3; tries += 1) {
    try {
      const response = await fetch(url, {
        headers: { authorization: `Bearer ${key}`, accept: "application/json" },
        signal: AbortSignal.timeout(30_000),
      });
      const found = response.ok ? balanceOf(await response.json()) : null;
      if (found !== null) return found;
    } catch {
      // Tried again, after the pause.
    }
    if (tries < 2) await sleep(pause);
  }
  return null;
}

/** How stopped.txt begins for a stop over the balance: one a resume doesn't pass without a person. */
const BALANCE_STOP = "balance: ";

/** What a task took from the account, in millionths, or null where its two balances can't be set side by side. */
function spentOf(before, after) {
  return before === null || after === null || before.currency !== after.currency
    ? null
    : before.micros - after.micros;
}

/** CI work on this host, as the bench's gate sees it (invincible-agent's bench/invbench/ci_gate.py); null for none. */
export function ciBusy() {
  const found = exec("pgrep", ["-x", "Runner.Worker"], { timeout: 15_000 });
  if (found.code === 0)
    return `a GitHub Actions job (Runner.Worker ${lines(found.stdout).join(",")})`;
  if (found.code !== 1) return `pgrep failed (exit ${found.code}): counted as busy`;
  const listed = exec("docker", ["ps", "--format", "{{.Names}}"], { timeout: 30_000 });
  for (const name of listed.code === 0 ? lines(listed.stdout) : []) {
    if (/^(?:FORGEJO|GITEA)-ACTIONS-TASK/u.test(name)) return `a Forgejo Actions job (${name})`;
  }
  return null;
}

/** Whether DeepSeek prices this moment at its peak (weekdays 01-04 and 06-10 UTC): its cost is twice the off-peak. */
export function peak(at) {
  const day = at.getUTCDay();
  const hour = at.getUTCHours();
  return day >= 1 && day <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The rig's gate: no task starts while CI works here; each hold is logged, and the report counts them. */
async function held(out, task) {
  for (let busy = ciBusy(); busy !== null; busy = ciBusy()) {
    NodeFS.appendFileSync(
      NodePath.join(out, "gate.jsonl"),
      `${JSON.stringify({ at: new Date().toISOString(), task: task.id, busy })}\n`,
    );
    await sleep(30_000);
  }
}
/** A file written whole or not at all: under a temporary name beside it, then renamed over it. */
export function write(file, value) {
  const temporary = `${file}.${process.pid}.tmp`;
  const bytes =
    typeof value === "string" || Buffer.isBuffer(value)
      ? value
      : `${JSON.stringify(value, null, 2)}\n`;
  NodeFS.writeFileSync(temporary, bytes, { mode: 0o600 });
  NodeFS.renameSync(temporary, file);
}

function cli(args, input, timeout = 120_000) {
  return exec(CLI, args, { input, timeout });
}

/** The zone stopped and started by systemd, its agents with it: the CLI has no stop, and nothing is killed by name. */
async function restartZone() {
  const restarted = exec("systemctl", ["restart", `invz-${ZONE}.service`]);
  if (restarted.code !== 0)
    throw new BatchStop(`the zone didn't restart: ${restarted.stderr.trim().slice(0, 300)}`);
  for (let tries = 0; tries < 240; tries += 1) {
    const answered = await fetch(`http://127.0.0.1:${PORT}/.well-known/t3/environment`).then(
      (response) => response.status,
      () => 0,
    );
    if (answered === 200) return;
    await sleep(500);
  }
  throw new BatchStop(`the zone didn't answer on ${PORT} after its restart`);
}

/** Why the batch can't go on: the next task would share the zone with something this one may have left running. */
export class BatchStop extends Error {}

/** A batch stop before a task's dispatch: the task didn't run, so it gets no record, and a resume runs it. */
class Undispatched extends BatchStop {}

/** A team run lost from sight: the batch stops with the zone stopped, and leaves it so for a person to look at. */
class RunLost extends BatchStop {}

/** Why the zone isn't idle, or null: a thread still runs a turn, by the zone's own API (fork/ultra/userdata.py running). */
function zoneBusy() {
  const said = exec("python3", ["-I", `${INVZ_LIB}/userdata.py`, "running", CLI, PORT], {
    timeout: 300_000,
  });
  const count = String(said.stdout).trim();
  return said.code === 0 && count === "0"
    ? null
    : `the zone's API says ${count || "nothing"} (exit ${said.code}: ${said.stderr.trim().slice(0, 200)})`;
}

/**
 * The task stopped: the zone restarted (zone.sh walls turns continueThreadsAfterServerUpdate off, so nothing takes the
 * run up again), then its thread settled and nothing running, or the batch stops.
 */
async function stopTask(threadId) {
  await restartZone();
  let why = null;
  for (let tries = 0; tries < 6; tries += 1) {
    const shown = cli(["thread", "show", threadId, "--messages", "0", "--json"]);
    const thread = shown.code === 0 ? JSON.parse(String(shown.stdout)).thread : null;
    why =
      thread === null
        ? `thread show failed: ${shown.stderr.trim().slice(0, 200)}`
        : thread.activeRunId !== null || !SETTLED.has(thread.status)
          ? `its thread is ${thread.status}`
          : zoneBusy();
    if (why === null) return thread;
    await sleep(10_000);
  }
  throw new BatchStop(`after the zone's restart, nothing running can't be confirmed: ${why}`);
}

/** The bound on what root takes of a transcript: past it, the task's transcript counts as unread. */
const TRANSCRIPT_MAX = 256 << 20;

/** A task's window opens: a mark, made as `as`, that the files its sessions write are newer than. */
export function openWindow(dir, name, as) {
  const made = exec("sh", ["-c", 'mkdir -p "$1" && : > "$1/.window-$2"', "window", dir, name], {
    as,
    timeout: 30_000,
  });
  return made.code === 0;
}

/** A transcript's entries, each line's JSON object; what isn't one is left out. */
export function parseTranscript(text) {
  return String(text)
    .split("\n")
    .flatMap((line) => {
      try {
        const entry = JSON.parse(line);
        return entry !== null && typeof entry === "object" ? [entry] : [];
      } catch {
        return [];
      }
    });
}

/**
 * A headless agent's entries: all of the one transcript the runner named for its run (`-p` keeps no session, and tags no
 * entry with one), read whole as `as`. Null, unread, where it isn't a plain file or passes the bound.
 */
export function ownTranscript(file, { as, timeout = 120_000, max = TRANSCRIPT_MAX }) {
  const read = exec(
    "sh",
    ["-c", '[ -f "$1" ] && [ ! -L "$1" ] && exec cat -- "$1"; exit 1', "read", file],
    { as, timeout, max },
  );
  return read.code === 0 ? parseTranscript(read.stdout) : null;
}

const SESSION = /^\.\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.json$/u;
const PROCESS = /^\.\/([0-9]+-[0-9]+\.jsonl)$/u;

/**
 * A task's entries, read as `as` (root never opens a path the zone could swap for a link or a pipe) from the files written
 * in its window: its sessions are those the agent keeps with the task's folder as their working folder, its entries
 * theirs in each process's transcript, read from its start. Null, unread, where that can't be done whole: no session of
 * the task, a transcript the launcher didn't name, one that isn't a plain file, or more than the bound.
 */
export function taskTranscript({
  transcripts,
  sessions,
  name,
  cwd,
  within,
  as,
  timeout = 120_000,
  max = TRANSCRIPT_MAX,
}) {
  // A team run's sessions work in its worktrees, each under the run's own folder: `within`, a folder's path ending in /.
  if (within !== undefined && (typeof within !== "string" || !within.endsWith("/")))
    throw new Error(`within: a folder, ending in /, not ${within}`);
  const marker = `${transcripts}/.window-${name}`;
  const newer = (dir, pattern) =>
    exec(
      "sh",
      [
        "-c",
        'cd "$1" && exec find . -maxdepth 1 -type f -name "$2" -newer "$3"',
        "newer",
        dir,
        pattern,
        marker,
      ],
      { as, timeout },
    );
  const kept = newer(sessions, "*.json");
  if (kept.code !== 0) return null;
  const ids = new Set();
  for (const line of lines(kept.stdout)) {
    const id = SESSION.exec(line)?.[1];
    if (id === undefined) continue;
    // What the agent keeps before a session's history, as it reads it back itself (invincible-agent's src/sessions.ts).
    const head = exec("head", ["-c", "65536", `${sessions}/${id}.json`], { as, timeout });
    const text = String(head.stdout);
    const end = text.indexOf(',"history":');
    let meta = null;
    try {
      meta = head.code === 0 && end > 0 ? JSON.parse(`${text.slice(0, end)}}`) : null;
    } catch {
      meta = null;
    }
    if (meta === null || meta.id !== id) return null;
    if (meta.cwd === cwd || (within !== undefined && String(meta.cwd).startsWith(within)))
      ids.add(id);
  }
  if (ids.size === 0) return null;
  const written = newer(transcripts, "*.jsonl");
  if (written.code !== 0) return null;
  // In the order the processes started, which their names carry (<pid>-<ns>): a listing's order is its filesystem's.
  const files = [];
  for (const line of lines(written.stdout)) {
    const file = PROCESS.exec(line)?.[1];
    if (file === undefined) return null;
    files.push(file);
  }
  const started = (file) => BigInt(file.slice(file.indexOf("-") + 1, -".jsonl".length));
  files.sort((a, b) =>
    started(a) < started(b) ? -1 : started(a) > started(b) ? 1 : a.localeCompare(b),
  );
  const entries = [];
  let left = max;
  for (const file of files) {
    if (left <= 0) return null;
    const read = exec(
      "sh",
      [
        "-c",
        '[ -f "$1" ] && [ ! -L "$1" ] && exec cat -- "$1"; exit 1',
        "read",
        `${transcripts}/${file}`,
      ],
      { as, timeout, max: left },
    );
    if (read.code !== 0) return null;
    left -= read.stdout.length;
    for (const text of String(read.stdout).split("\n")) {
      try {
        const entry = JSON.parse(text);
        if (ids.has(entry?.session)) entries.push(entry);
      } catch {
        // A line cut short, or not one of its entries: not the task's.
      }
    }
  }
  return entries.length > 0 ? entries : null;
}

/**
 * Wrangler: the task's thread through the zone's own CLI, as the PR loop starts one: its brief, the zone's instance,
 * nobody answering. It ends when its run does; a wait on a person (a pending request) for WAIT_MS, or CAP_MS in all,
 * stops it. Interventions as metrics.py counts them: prompts from a person after the first (the runner sends none) and
 * requests that waited on one (the most the thread had pending at once, as the runner saw it).
 */
async function wrangler(task, project, log) {
  must(cli(["project", "add", project, "--title", `baseline ${task.id}`]), "project add");
  const launched = JSON.parse(
    String(
      must(
        cli(
          [
            "thread",
            "start",
            project,
            "-",
            "--title",
            `baseline ${task.id}`,
            "--provider",
            INSTANCE,
            "--model",
            MODEL,
            "--json",
          ],
          brief(task),
        ),
        "thread start",
      ).stdout,
    ),
  );
  const started = Date.now();
  // The cap holds whatever the looks do: each look's wait is what is left of it, and a look that fails still ends there.
  const deadline = started + CAP_MS;
  let waits = 0;
  let waitedMs = 0;
  let waitingSince = null;
  let seen = started;
  let last = null;
  let outcome = null;
  while (outcome === null) {
    await sleep(Math.max(0, Math.min(LOOK_MS, deadline - Date.now())));
    const left = deadline - Date.now();
    const shown =
      left > 0
        ? cli(
            ["thread", "show", launched.threadId, "--messages", "0", "--json"],
            undefined,
            Math.max(5_000, Math.min(120_000, left)),
          )
        : null;
    const now = Date.now();
    if (shown === null || shown.code !== 0) {
      if (now >= deadline) outcome = "over the cap";
      else if (now - seen >= 5 * 60_000) outcome = "lost";
      continue;
    }
    seen = now;
    last = JSON.parse(String(shown.stdout)).thread;
    if (last.pendingRequestCount > 0) {
      waits = Math.max(waits, last.pendingRequestCount);
      waitingSince ??= now;
    } else if (waitingSince !== null) {
      waitedMs += now - waitingSince;
      waitingSince = null;
    }
    if (last.activeRunId === null && SETTLED.has(last.status)) outcome = "finished";
    else if (waitingSince !== null && now - waitingSince >= WAIT_MS) outcome = "needed a person";
    else if (now >= deadline) outcome = "over the cap";
  }
  const ended = Date.now();
  if (waitingSince !== null) waitedMs += ended - waitingSince;
  if (outcome !== "finished") {
    log(`${task.id}: ${outcome}: the zone restarts to stop it`);
    last = (await stopTask(launched.threadId)) ?? last;
  }
  if (outcome === "lost") {
    throw new Error(
      "the runner lost sight of its thread for 5 minutes; the task was stopped and the zone holds nothing",
    );
  }
  return {
    threadId: launched.threadId,
    outcome,
    runStatus: last?.status ?? null,
    runtimeMode: last?.runtimeMode ?? null,
    interventions: waits,
    wallMinutes: (ended - started) / 60_000,
    agentMinutes: (ended - started - waitedMs) / 60_000,
  };
}

/** The team's T: its cap on a run's time, whatever the run does (TEAM-BENCH.md, "The bounds"). */
const TEAM_CAP_MS = 90 * 60_000;
/** A workflow run's statuses once it has ended (packages/contracts WorkflowRunStatus). */
const RUN_ENDED = new Set(["completed", "stopped", "skipped", "cancelled"]);
/** Where the team asks once its own bounds ran out (fork/workflows/TEAM.md): checks, a conflict, a budget spent, a stall. */
const TEAM_BOUNDS = new Set(["checks", "conflict", "spend", "stall"]);

/** A team question's outcome: where the run's bounds ran out, by the kind its workflow declared (spend is its budget). */
function askedOutcome(question) {
  const kind =
    typeof question?.kind === "string" && question.kind !== "" ? question.kind : "unnamed";
  return `asked:${kind === "spend" ? "budget" : kind}`;
}

/**
 * One team run watched to its end through the zone's workflow CLI, under its key (the same key is the same run). The
 * team's own question where its bounds ran out ends it at once, its kind the outcome; any other request nobody expected
 * is a finding, and one pending WAIT_MS ends it ("needed a person"); so does the cap. Each is an intervention request.
 */
export async function teamRun({
  payload,
  key,
  cli,
  lookMs = LOOK_MS,
  capMs = TEAM_CAP_MS,
  sleep: wait = sleep,
  now = Date.now,
}) {
  const json = (said, what) => {
    if (said.code !== 0) throw new Error(`${what}: ${String(said.stderr).trim().slice(0, 300)}`);
    return JSON.parse(String(said.stdout));
  };
  const started = json(
    cli(["workflow", "start", "team", "--key", key, "--input", JSON.stringify(payload), "--json"]),
    "workflow start",
  );
  const runId = started.run.runId;
  const begun = now();
  const deadline = begun + capMs;
  let last = started.run;
  // The run's journal as last seen: its merge steps say which parts conflicted, whatever ends the run.
  let steps = started.steps ?? [];
  let seen = begun;
  let outcome = null;
  let asked = [];
  let waitingSince = null;
  const unexpected = new Map();
  while (outcome === null) {
    await wait(Math.max(0, Math.min(lookMs, deadline - now())));
    const at = now();
    const said = [
      cli(["workflow", "show", runId, "--json"]),
      cli(["workflow", "questions", "--json"]),
      cli(["workflow", "list", "--json"]),
      cli(["thread", "list", "--project", payload.project, "--json"]),
    ];
    if (said.some((one) => one.code !== 0)) {
      if (at >= deadline) outcome = "over the cap";
      else if (at - seen >= 5 * 60_000) outcome = "lost";
      continue;
    }
    seen = at;
    const [shown, listed, runs, threads] = said.map((one) => JSON.parse(String(one.stdout)));
    last = shown.run;
    steps = shown.steps ?? steps;
    // The run's parts are its runs' runs: each part a child run.
    const family = new Set([runId]);
    for (let grew = true; grew;) {
      grew = false;
      for (const one of runs ?? [])
        if (!family.has(one.runId) && family.has(one.parentRunId)) {
          family.add(one.runId);
          grew = true;
        }
    }
    const questions = listed.questions ?? [];
    const own = questions.filter((question) => question.runId === runId);
    const bounds = own.filter((question) => TEAM_BOUNDS.has(question.kind));
    const kind = (question) => question.kind ?? "no kind";
    // Only the team asks, and only where its bounds ran out: any other request is one nobody expected.
    const others = [
      ...own
        .filter((question) => !TEAM_BOUNDS.has(question.kind))
        .map((question) => [
          `${question.runId} ${question.name}`,
          `the run asked (${kind(question)})`,
        ]),
      ...questions
        .filter((question) => question.runId !== runId && family.has(question.runId))
        .map((question) => [
          `${question.runId} ${question.name}`,
          `its part ${question.runId} asked (${kind(question)})`,
        ]),
      ...(threads ?? [])
        .filter((thread) => thread.pendingRequestCount > 0)
        .map((thread) => [
          `thread ${thread.threadId}`,
          `a request waits in its thread ${thread.title}`,
        ]),
    ];
    for (const [key, what] of others)
      if (!unexpected.has(key)) unexpected.set(key, { what, minutes: (at - begun) / 60_000 });
    if (RUN_ENDED.has(last.status)) outcome = "finished";
    else if (bounds.length > 0) {
      asked = bounds;
      outcome = askedOutcome(bounds[0]);
    } else {
      waitingSince = others.length > 0 ? (waitingSince ?? at) : null;
      if (waitingSince !== null && at - waitingSince >= WAIT_MS) outcome = "needed a person";
      else if (at >= deadline) outcome = "over the cap";
    }
  }
  // A cancelled run's time ends at its cancel: the wait for it to end is the runner's.
  let cancelledAt = null;
  if (outcome !== "finished" && outcome !== "lost") {
    cancelledAt = now();
    cli(["workflow", "cancel", runId, "--reason", outcome, "--json"]);
    for (let tries = 0; tries < 8 && !RUN_ENDED.has(last.status); tries += 1) {
      const shown = cli(["workflow", "show", runId, "--json"]);
      if (shown.code === 0) ({ run: last, steps = steps } = JSON.parse(String(shown.stdout)));
      if (!RUN_ENDED.has(last.status)) await wait(15_000);
    }
  }
  return {
    runId,
    outcome,
    runStatus: last.status,
    result: last.result ?? null,
    asked: asked.map(({ name, kind, askedAt }) => ({ name, kind: kind ?? null, askedAt })),
    unexpected: [...unexpected.values()],
    interventions: asked.length + unexpected.size,
    // A conflict is a merge step that conflicted (fork/workflows/team.ts mergePart), or the question it ended in.
    conflicts: Math.max(
      last.result?.conflicts ?? 0,
      steps.filter((step) => step.result?.conflicted?.length > 0).length,
      asked.filter((question) => question.kind === "conflict").length,
    ),
    // Whether the run ended: one that didn't still has agents at work, stopped before its work is read (teamDispatch).
    ended: RUN_ENDED.has(last.status),
    wallMinutes: ((cancelledAt ?? now()) - begun) / 60_000,
  };
}

/** A team run's folder in the zone: its worktrees, the integration's and each part's (fork/workflows/lib/team.mjs). */
export function teamFolder(runId, home = HOME) {
  return `${home}/.invincible-app/team/${runId}`;
}

/** A team batch's run budget, in dollars: what zone.sh run recorded from the launcher walls wrote. Or it can't go on. */
/**
 * The batch's task selection (`--tasks`, or every task), recorded in its folder when it starts: a resume with another
 * one is refused, so a calibration launched alone can't go on as the batch at the calibration's budget.
 */
export function taskSelection(out, tasks) {
  const file = NodePath.join(out, "tasks.json");
  const chosen = tasks === undefined ? null : [...tasks].toSorted();
  const say = (selection) => (selection === null ? "every task" : `--tasks ${selection.join(",")}`);
  if (!NodeFS.existsSync(file)) {
    write(file, { tasks: chosen });
    return;
  }
  const began = JSON.parse(NodeFS.readFileSync(file, "utf8")).tasks ?? null;
  if (JSON.stringify(began) !== JSON.stringify(chosen))
    throw new Error(
      `${out} began with ${say(began)}, not ${say(chosen)}: resume it with ${began === null ? "no --tasks" : say(began)}`,
    );
}

export function teamBudgetOf(out) {
  let budget = null;
  try {
    budget = Number(
      JSON.parse(NodeFS.readFileSync(NodePath.join(out, "meta.json"), "utf8")).budget,
    );
  } catch {
    budget = null;
  }
  if (!Number.isFinite(budget) || budget < 1.5 || budget > 5)
    throw new Error(`${out}/meta.json names no team budget: zone.sh run --harness team`);
  return budget;
}

/** The team's agent spec: IA on deepseek-flash with ACP spend ceilings on so budgeted parts run in parallel. */
export const TEAM_AGENT = { instanceId: INSTANCE, model: MODEL, ceiling: true };

/**
 * One arm of a team task: its copy a project of the zone's, the team workflow started on it with the arm's payload under
 * a key of this dispatch's own, and watched to its end (teamRun). A run lost from sight is stopped with the zone.
 */
export async function teamDispatch(
  task,
  project,
  budget,
  log,
  agent = TEAM_AGENT,
  { exec = cli, watch = teamRun } = {},
) {
  must(exec(["project", "add", project, "--title", `team ${task.id}`]), "project add");
  const ran = await watch({
    payload: teamPayload(task, task.arm, { project, budget, agent }),
    key: `${task.id}-${new Date().toISOString()}`,
    cli: exec,
  });
  log(`${task.id}: ${ran.outcome} (the run ${ran.runId}, ${ran.runStatus})`);
  // A restart would replay the run (TEAM.md, "Crash-safety and isolation"), spending outside any record.
  if (ran.outcome === "lost") {
    await ZONE_UNIT.stop();
    throw new RunLost(
      `the runner lost sight of its run ${ran.runId} for 5 minutes: the zone stopped, and stays so for a person`,
    );
  }
  // Its agents may still write its branch and transcripts: they stop with the zone, which the next run starts fresh. A
  // restart would replay the run (TEAM.md, "Crash-safety and isolation").
  if (!ran.ended) {
    await ZONE_UNIT.stop();
    log(`${task.id}: the run didn't end at its cancel; the zone stopped before its work is read`);
  }
  return ran;
}

/** As the zone's user from the host, for a zone the runner stopped: its namespace went with its main process. */
const ZONE_USER = ["runuser", "-u", USER, "--"];

/** Where a run's work is read and its folders cleared: in the zone's namespace, or as its user where it was stopped. */
const zoneSide = (record) => (record.ended === false ? ZONE_USER : zoneEnter());

/** A team run's work as the check takes it (branchPatch), its head on the run's record: as agentPatch gives a task's. */
function branchTaken(project, task, branch, record) {
  const taken = branchPatch(project, task, branch, { enter: zoneSide(record) });
  record.branch = branch;
  record.head = taken.head;
  return { code: taken.code, stdout: taken.patch, stderr: taken.stderr };
}

/**
 * A fresh zone's settings: of the zone's own, the keys walls sets for the team alone (zone.sh walls --harness team), its
 * instance and workflows enabled among them; or why there are none.
 */
export function zoneSettings(text) {
  let settings = null;
  try {
    settings = JSON.parse(text);
  } catch {
    settings = null;
  }
  const instance = settings?.providerInstances?.[INSTANCE];
  if (
    settings?.defaultRuntimeMode !== "full-access" ||
    settings?.continueThreadsAfterServerUpdate !== false ||
    settings?.workflowsEnabled !== true ||
    typeof instance !== "object" ||
    instance === null
  )
    throw new Error("walls hasn't set the zone up: zone.sh walls --harness team --budget <usd>");
  return {
    defaultRuntimeMode: "full-access",
    continueThreadsAfterServerUpdate: false,
    workflowsEnabled: true,
    providerInstances: { [INSTANCE]: instance },
  };
}

/** Whether a fresh zone's settings.json carries everything walls set for the team (full access, no auto-resume, workflows enabled, walls' instance). */
export function freshSettingsHold(seen, settings) {
  return (
    seen?.defaultRuntimeMode === "full-access" &&
    seen?.continueThreadsAfterServerUpdate === false &&
    seen?.workflowsEnabled === true &&
    seen?.providerInstances?.[INSTANCE]?.config?.commandPath ===
      settings?.providerInstances?.[INSTANCE]?.config?.commandPath
  );
}

/** The dry run's agent (fork/baseline/fake-agent.mjs): it spends nothing, and every arm's agents are it. */
const DRY_AGENT = { instanceId: "invincible-dry-run", model: "dry-run" };

/** A dry run's fresh settings: walls' own, and its agent's instance beside them, run by the zone's own Node. */
export function dryRunSettings(settings, agentPath) {
  return {
    ...settings,
    providerInstances: {
      ...settings.providerInstances,
      [DRY_AGENT.instanceId]: {
        driver: "acpRegistry",
        displayName: "Dry run (team benchmark)",
        enabled: true,
        config: {
          source: "local",
          commandPath: NODE_IN_ZONE,
          commandArgs: [agentPath],
          customModels: [DRY_AGENT.model],
        },
      },
    },
  };
}

const present = (path) => {
  try {
    NodeFS.lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * The zone's data set aside into `into` (root's, 700), each path renamed in under its place in the list (1, 2, …): never
 * copied, so a link stays a link, and a move across filesystems fails rather than follow anything. The list is kept
 * beside them first, for the way back. The paths moved.
 */
export function setAside(into, paths) {
  NodeFS.mkdirSync(into, { recursive: true, mode: 0o700 });
  NodeFS.chmodSync(into, 0o700);
  write(NodePath.join(into, ASIDE_LIST), paths);
  const moved = [];
  paths.forEach((path, index) => {
    if (path === null || !present(path)) return;
    NodeFS.renameSync(path, NodePath.join(into, String(index + 1)));
    moved.push(path);
  });
  return moved;
}

/**
 * The zone's data set aside, put back in its places by rename: refused, nothing moved, where anything has taken one or
 * its folder is gone. A place's folder isn't made: root makes nothing in the zone's home.
 */
export function putBack(from, paths) {
  const places = paths.map((path, index) => ({
    path,
    aside: NodePath.join(from, String(index + 1)),
  }));
  for (const { path, aside } of places)
    if (present(aside) && present(path))
      throw new Error(`${path} is in the way: the zone's data stays aside in ${from}`);
  for (const { path, aside } of places)
    if (present(aside) && !present(NodePath.dirname(path)))
      throw new Error(`${path}: its folder is gone: the zone's data stays aside in ${from}`);
  const moved = [];
  for (const { path, aside } of places) {
    if (!present(aside)) continue;
    NodeFS.renameSync(aside, path);
    moved.push(path);
  }
  NodeFS.rmSync(NodePath.join(from, ASIDE_LIST), { force: true });
  return moved;
}

/** The zone's own data, the server's home: each team run's fresh, with walls' settings alone. */
const APP_HOME = `${HOME}/.invincible-app`;
/**
 * What of the zone's home a team run starts with, as walls left it (TEAM-BENCH.md, "A run"): the installed agents, and
 * the npm cache its unit empties at each start. The rest goes aside, each run's into its record, and the runner makes
 * anew what a run needs: the zone's data with walls' settings, IA's sessions, the task's copies.
 */
const HOME_KEPT = [".local/lib/agents", ".npm-run"];
/** The list a folder set aside keeps beside its slots. */
const ASIDE_LIST = "aside.json";
/** A folder set aside before the list was kept (54c1bcde18's fresh-zone trial): the zone's data and IA's sessions. */
const ASIDE_UNLISTED = [APP_HOME, SESSIONS];

/**
 * What of a home goes aside for a fresh zone, in order: each entry but those kept, looked into only where it is a folder
 * on the way to one. A link is never looked into: it goes whole.
 */
export function homeAside(home, kept = HOME_KEPT) {
  const aside = [];
  const look = (dir, at) => {
    for (const name of NodeFS.readdirSync(dir).sort()) {
      const path = at === "" ? name : `${at}/${name}`;
      if (kept.includes(path)) continue;
      const full = NodePath.join(dir, name);
      if (kept.some((one) => one.startsWith(`${path}/`)) && NodeFS.lstatSync(full).isDirectory())
        look(full, path);
      else aside.push(full);
    }
  };
  look(home, "");
  return aside;
}

/** The list a folder set aside keeps, or null where it keeps none (one set aside before the list was kept). */
function asideListed(from) {
  const file = NodePath.join(from, ASIDE_LIST);
  if (!present(file)) return null;
  const listed = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  if (!Array.isArray(listed) || !listed.every((path) => typeof path === "string"))
    throw new Error(`${file} isn't the list of what went aside: the zone's data stays aside`);
  return listed;
}
/** Where a team batch names the folder holding the zone's own data, until it is back (zone.sh teardown reads it too). */
const ZONE_ASIDE = NodePath.join(WORK, "zone-aside");

async function zoneStopped() {
  const stopped = exec("systemctl", ["stop", `invz-${ZONE}.service`], { timeout: 300_000 });
  if (stopped.code !== 0)
    throw new BatchStop(`the zone didn't stop: ${stopped.stderr.trim().slice(0, 300)}`);
}

async function zoneStarted() {
  const started = exec("systemctl", ["start", `invz-${ZONE}.service`], { timeout: 300_000 });
  if (started.code !== 0)
    throw new BatchStop(`the zone didn't start: ${started.stderr.trim().slice(0, 300)}`);
  for (let tries = 0; tries < 240; tries += 1) {
    const answered = await fetch(`http://127.0.0.1:${PORT}/.well-known/t3/environment`).then(
      (response) => response.status,
      () => 0,
    );
    if (answered === 200) return;
    await sleep(500);
  }
  throw new BatchStop(`the zone didn't answer on ${PORT} after its start`);
}

/** The zone's unit as the runner drives it: whether it runs, its stop and its start (a test stands in for it). */
const ZONE_UNIT = {
  active: () =>
    exec("systemctl", ["is-active", "--quiet", `invz-${ZONE}.service`], { timeout: 60_000 })
      .code === 0,
  stop: () => zoneStopped(),
  start: () => zoneStarted(),
};

/** The zone's settings as walls left them: aside in the batch's folder once there, else in place, read as its user. */
function walledSettings(before) {
  const slot = (asideListed(before) ?? ASIDE_UNLISTED).indexOf(APP_HOME) + 1;
  const aside = NodePath.join(before, String(slot), "userdata", "settings.json");
  if (slot > 0 && NodeFS.existsSync(aside)) return zoneSettings(NodeFS.readFileSync(aside, "utf8"));
  const read = exec("cat", ["--", `${APP_HOME}/userdata/settings.json`], { as: USER });
  return zoneSettings(read.code === 0 ? String(read.stdout) : "");
}

/**
 * A fresh zone for a team run (TEAM-BENCH.md, "A run"): the zone stopped, its home but what is kept set aside into `into`,
 * fresh data made as its user with walls' settings alone, IA's sessions folder empty, the team workflow from the release
 * walls checked (none where `release` is null, the trial's), and the zone started again.
 */
async function freshZone(into, { settings, release, agent = null }, unit = ZONE_UNIT) {
  const workflows = release === null ? null : NodePath.join(release, "fork", "workflows");
  if (workflows !== null && !NodeFS.existsSync(NodePath.join(workflows, "team.ts")))
    throw new BatchStop(`the zone's release has no team workflow (${workflows}/team.ts)`);
  await unit.stop();
  setAside(into, homeAside(HOME));
  const home = APP_HOME;
  must(
    exec("mkdir", ["-p", "-m", "700", `${home}/userdata`, `${home}/workflows`, SESSIONS], {
      as: USER,
    }),
    "the fresh zone's folders",
  );
  must(
    exec(
      "sh",
      [
        "-c",
        'umask 077 && cat > "$1.new" && mv "$1.new" "$1"',
        "settings",
        `${home}/userdata/settings.json`,
      ],
      { as: USER, input: `${JSON.stringify(settings, null, 2)}\n` },
    ),
    "the fresh zone's settings",
  );
  // A dry run's agent, in the fresh home its zone's unit reads (the baseline's own folders it doesn't).
  if (agent !== null)
    must(
      exec("sh", ["-c", 'umask 077 && cat > "$1"', "agent", `${home}/dry-run-agent.mjs`], {
        as: USER,
        input: agent,
      }),
      "the dry run's agent in the fresh zone",
    );
  if (workflows !== null) {
    const packed = must(
      exec("tar", ["-C", workflows, "-cf", "-", "team.ts", "lib"], { max: 64 << 20 }),
      "the team workflow's files",
    );
    must(
      exec("tar", ["-C", `${home}/workflows`, "-xf", "-"], { as: USER, input: packed.stdout }),
      "the team workflow in the fresh zone",
    );
  }
  await unit.start();
}

/**
 * The zone's own home back after a team batch: what went aside into `before` put back, what the zone holds then kept in
 * `last`, and the zone started again only where it ran before (`start`; zone.sh teardown leaves it).
 */
export async function zoneBack(
  before,
  last,
  { start = true, unit = ZONE_UNIT, home = HOME, aside = ZONE_ASIDE, layout = ASIDE_UNLISTED } = {},
) {
  await unit.stop();
  const listed = asideListed(before);
  const data = listed ?? layout;
  // Only the places whose own data went aside: one whose rename failed never left, and stays as it is.
  const went = data.filter((_, index) => present(NodePath.join(before, String(index + 1))));
  if (went.length > 0) {
    // All the home holds but what is kept goes beside it, but a place whose own never left; a folder set aside before
    // the list was kept had its two places alone. A fresh start that failed half way used `last` already.
    const now =
      listed === null
        ? went
        : homeAside(home).filter((path) => !data.includes(path) || went.includes(path));
    setAside(NodeFS.existsSync(last) ? `${last}-${Date.now()}` : last, now);
    putBack(before, data);
  }
  NodeFS.rmSync(aside, { force: true });
  if (start) await unit.start();
}

/**
 * A fresh zone tried as a team batch makes one, then the zone's own data back (fork/baseline/fresh-trial.sh): it answers
 * fresh, with no run, walls' settings alone, the team workflow where the release has it and IA's sessions empty; then the
 * very folders it had are back (their inodes) and its runs with them. Each check said; 0 when all held, else 1.
 */
export async function freshTrial(out, options, { unit = ZONE_UNIT, say = console.log } = {}) {
  let failed = false;
  const said = (line, held = true) => {
    say(`${held ? "ok" : "NOT AS MEANT"}: ${line}`);
    if (!held) failed = true;
  };
  // The zone as zone.sh walls --harness team left it (TEAM-BENCH.md's steps): up, inside the team's walls. The trial
  // starts nothing, and leaves the zone as it found it.
  const running = unit.active();
  if (!running) {
    said(
      "the zone is stopped: zone.sh walls --harness team --budget 5 first, which starts it inside its walls",
      false,
    );
    return 1;
  }
  if (wallsRecord()?.harness !== "team") {
    said(
      "walls weren't last checked for the team: zone.sh walls --harness team --budget 5 first",
      false,
    );
    return 1;
  }
  // What of its home goes aside, as the trial finds it: each the very same once back.
  const own = homeAside(HOME);
  const inodes = () => {
    const stat = exec("stat", ["-c", "%i", "--", ...own], { as: USER });
    return stat.code === 0 ? lines(stat.stdout).join(", ") : null;
  };
  const runs = () => {
    const listed = cli(["workflow", "list", "--json"]);
    try {
      return listed.code === 0 ? JSON.parse(String(listed.stdout)).length : null;
    } catch {
      return null;
    }
  };
  const before = NodePath.join(out, "zone-before");
  const settings = walledSettings(before);
  const release = wallsRecord()?.release ?? null;
  const team =
    release !== null && NodeFS.existsSync(NodePath.join(release, "fork", "workflows", "team.ts"));
  const had = { inodes: inodes(), runs: runs() };
  said(
    `the zone's home (${own.length} entries, inodes ${had.inodes}) and its ${had.runs} runs`,
    had.inodes !== null && had.runs !== null,
  );
  // Without them, nothing could show the zone's own data came back: nothing moves.
  if (failed) return 1;
  write(ZONE_ASIDE, `${before}\n`);
  try {
    await freshZone(before, { settings, release: team ? release : null }, unit);
    said("a fresh zone started and answers");
    const fresh = runs();
    said(`a fresh zone has no run (${fresh})`, fresh === 0);
    const read = exec("cat", ["--", `${APP_HOME}/userdata/settings.json`], { as: USER });
    let seen = null;
    try {
      seen = JSON.parse(String(read.stdout));
    } catch {
      seen = null;
    }
    said(
      `its settings carry walls' instance, full access, workflows enabled and no thread taken up again (instances: ${Object.keys(seen?.providerInstances ?? {}).join(", ") || "none"})`,
      freshSettingsHold(seen, settings),
    );
    said(
      team
        ? "the team workflow is in its workflows folder"
        : "the release has no team workflow yet: its copy wasn't tried",
      !team || exec("test", ["-f", `${APP_HOME}/workflows/team.ts`], { as: USER }).code === 0,
    );
    said(
      "IA's sessions folder is empty",
      exec("sh", ["-c", '[ -z "$(ls -A -- "$1")" ]', "empty", SESSIONS], { as: USER }).code === 0,
    );
  } finally {
    await zoneBack(before, NodePath.join(out, "trial-fresh"), { start: running, unit });
  }
  const back = { inodes: inodes(), runs: runs() };
  said(`the zone's own home is back (inodes ${back.inodes})`, back.inodes === had.inodes);
  said(`and its runs (${back.runs})`, back.runs === had.runs);
  // The dry run: team-1's three arms through the real workflow engine on fresh zones, with an agent that spends nothing,
  // to a record per arm and a report row each, before the calibration spends anything.
  if (failed) {
    said(
      "the dry run is skipped: a check above didn't hold, and it would move the zone's data again",
      false,
    );
    return 1;
  }
  if (!team) {
    said("the dry run waits for the team workflow (#99) in the zone's release");
    return failed ? 1 : 0;
  }
  const dry = NodePath.join(out, "dry-run");
  NodeFS.mkdirSync(NodePath.join(dry, "tasks"), { recursive: true, mode: 0o700 });
  write(NodePath.join(dry, "meta.json"), {
    date: new Date().toISOString(),
    harness: "team",
    budget: "5",
    dryRun: true,
    agent: "the dry run's agent (fork/baseline/fake-agent.mjs), which spends nothing",
  });
  await run(dry, {
    ...options,
    harness: "team",
    tasks: ["team-1"],
    manifest: NodePath.join(HERE, "team-manifest.json"),
    dryRun: true,
  });
  const arms = ["a", "b", "c"];
  const recorded = arms.filter((arm) =>
    NodeFS.existsSync(NodePath.join(dry, "tasks", `team-1-${arm}.json`)),
  );
  said(
    `the dry run: a record per arm (${recorded.length} of 3, ${dry}/tasks)`,
    recorded.length === 3,
  );
  const report = NodeFS.existsSync(NodePath.join(dry, "report.md"))
    ? NodeFS.readFileSync(NodePath.join(dry, "report.md"), "utf8")
    : "";
  said(
    "and a report row each",
    arms.every((arm) => report.includes(`| team-1-${arm}`)),
  );
  const after = { inodes: inodes(), runs: runs() };
  said(
    `the zone's own folders are back after it (inodes ${after.inodes})`,
    after.inodes === had.inodes,
  );
  said(`and its runs (${after.runs})`, after.runs === had.runs);
  return failed ? 1 : 0;
}

/**
 * The harnesses a batch runs: Wrangler through the zone's API, or a CLI headless in the zone, as the TB2 rig runs it
 * (invincible-agent's bench/): bare Invincible-Agent (the agent walls checked, with Wrangler's model, budget and timeout),
 * Claude Code on DeepSeek's Anthropic endpoint, OpenCode on its own DeepSeek provider.
 */
export const HARNESSES = ["wrangler", "invincible-agent", "claude-code", "opencode", "team"];

/** The CLIs the rig pins (bench/versions.env), each installed by zone.sh harnesses into a folder of its own. */
export const PINS = {
  "claude-code": { pkg: "@anthropic-ai/claude-code", version: "2.1.337", command: "claude" },
  opencode: { pkg: "@opencode/cli", version: "2.4.5", command: "opencode" },
};

/** A pinned CLI's folder in the zone. */
export function harnessFolder(name) {
  return `${HOME}/.local/lib/agents/${name}-${PINS[name].version}-baseline`;
}

/** OpenCode's settings, as the rig's headless runs have them: nothing it does waits on an answer, and no update. */
export const OPENCODE_SETTINGS = {
  autoupdate: false,
  websearch: false,
  permissions: [
    { action: "*", resource: "*", effect: "allow" },
    { action: "question", resource: "*", effect: "deny" },
  ],
};

/**
 * A headless harness's command in the zone: its program and arguments, its environment (no key: `key` names the variable
 * the launch fills from the credential), and the task's own state folder for its settings and sessions. The bare agent's
 * flags are agent.sh's, so it differs from Wrangler's only in being driven headless.
 */
export function harnessCommand(name, { agent, state, transcript }) {
  if (name === "invincible-agent") {
    return {
      argv: [
        "node",
        `${agent}/node_modules/invincible-agent/dist/cli.js`,
        "-p",
        "-",
        "--provider",
        "openai",
        "--base-url",
        "https://api.deepseek.com",
        "--model",
        MODEL,
        "--api-key-env",
        "DEEPSEEK_API_KEY",
        "--max-budget-usd",
        "1",
        "--timeout",
        "2700",
        "--transcript",
        transcript,
      ],
      env: { INVINCIBLE_AGENT_SESSIONS: SESSIONS },
      key: "DEEPSEEK_API_KEY",
    };
  }
  if (name === "claude-code") {
    // Every tier's alias is the model too, so no "small fast" call goes to another one (bench/README.md).
    const aliases = Object.fromEntries(
      ["OPUS", "SONNET", "HAIKU", "FABLE"].map((tier) => [
        `ANTHROPIC_DEFAULT_${tier}_MODEL`,
        MODEL,
      ]),
    );
    return {
      argv: [
        `${harnessFolder(name)}/node_modules/.bin/claude`,
        "--verbose",
        "--output-format=stream-json",
        "--permission-mode=bypassPermissions",
        "--print",
      ],
      env: {
        ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic",
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_MODEL: MODEL,
        ...aliases,
        CLAUDE_CODE_SUBAGENT_MODEL: MODEL,
        CLAUDE_CONFIG_DIR: `${state}/claude`,
        CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS: "1",
        DISABLE_AUTOUPDATER: "1",
      },
      key: "ANTHROPIC_AUTH_TOKEN",
    };
  }
  if (name === "opencode") {
    return {
      argv: [
        `${harnessFolder(name)}/node_modules/.bin/opencode`,
        "run",
        "--standalone",
        `--model=deepseek/${MODEL}`,
        "--format=json",
        "--thinking",
        "--auto",
      ],
      env: {
        OPENCODE_FAKE_VCS: "git",
        XDG_CONFIG_HOME: `${state}/xdg-config`,
        XDG_DATA_HOME: `${state}/xdg-data`,
        XDG_STATE_HOME: `${state}/xdg-state`,
      },
      key: "DEEPSEEK_API_KEY",
    };
  }
  throw new Error(`no such harness: ${name}`);
}

/**
 * The launch, in a task's unit as the zone's user, in its project: the key from the unit's own credential into the CLI's
 * variable alone, then the CLI.
 */
export const LAUNCH =
  'key=$(cat "$CREDENTIALS_DIRECTORY/deepseek") && export "$BASELINE_KEY_VAR=$key" && ' +
  'unset key BASELINE_KEY_VAR && exec "$@"';

/**
 * The zone unit's confinement a headless task's own unit takes, by name, each value as systemd shows the zone's unit (its
 * baseline drop-in in), never retyped: its user, sandbox, walls, resources and credential.
 */
export const ZONE_SANDBOX = [
  "User",
  "Group",
  "UMask",
  "NoNewPrivileges",
  "CapabilityBoundingSet",
  "AmbientCapabilities",
  "PrivateTmp",
  "PrivateDevices",
  "ProtectProc",
  "ProtectSystem",
  "ProtectHome",
  "BindPaths",
  "BindReadOnlyPaths",
  "ReadWritePaths",
  "InaccessiblePaths",
  "TemporaryFileSystem",
  "ProtectKernelTunables",
  "ProtectKernelModules",
  "ProtectKernelLogs",
  "ProtectControlGroups",
  "ProtectClock",
  "ProtectHostname",
  "RestrictSUIDSGID",
  "LockPersonality",
  "RestrictRealtime",
  "RestrictNamespaces",
  "RemoveIPC",
  "SystemCallArchitectures",
  "SystemCallFilter",
  "SystemCallErrorNumber",
  "RestrictAddressFamilies",
  "IPAddressDeny",
  "IPAddressAllow",
  "MemoryMax",
  "TasksMax",
  "CPUWeight",
  "OOMPolicy",
  "LoadCredential",
];

/** The zone unit's directives a task's unit doesn't take, each with why (fork/ultra/invz.service). */
export const ZONE_OWN = Object.fromEntries(
  [
    [
      "the zone's place among the units (a task's unit requires the zone's egress itself)",
      [
        "Description",
        "Wants",
        "After",
        "Requires",
        "StartLimitIntervalSec",
        "StartLimitBurst",
        "OnFailure",
        "WantedBy",
      ],
    ],
    ["a task works in its own project", ["WorkingDirectory"]],
    ["a task's CLI has its own environment", ["Environment"]],
    ["the zone's program and its checks", ["ExecStartPre", "ExecStart"]],
    [
      "the zone's lifecycle: a task's unit runs once, is stopped whole and has its cap",
      ["Restart", "RestartSec", "KillMode", "TimeoutStopSec", "SuccessExitStatus"],
    ],
    ["the zone's journal: a task's output goes to the runner", ["LogFilterPatterns"]],
  ].flatMap(([why, names]) => names.map((name) => [name, why])),
);

/** `systemctl show -p …`'s output by name, each value as shown: what follows the first "=". */
export function parseShow(text, names) {
  const shown = new Map();
  for (const line of String(text).split("\n")) {
    const at = line.indexOf("=");
    if (at > 0 && names.includes(line.slice(0, at)))
      shown.set(line.slice(0, at), line.slice(at + 1));
  }
  return shown;
}

/** A unit's confinement as systemd shows it, or null where it can't be read. */
function showSandbox(unit) {
  const said = exec("systemctl", ["show", unit, ...ZONE_SANDBOX.flatMap((name) => ["-p", name])], {
    timeout: 30_000,
  });
  return said.code === 0 ? parseShow(said.stdout, ZONE_SANDBOX) : null;
}

/** A shown value as a set: systemd prints a set's members (IPAddressDeny's, say) in no fixed order. */
const members = (value) => value.split(/\s+/u).filter(Boolean).sort().join(" ");

/** Why a unit isn't confined as the zone's (each property it lacks or holds otherwise, by name), or null. */
export function confinedAs(zone, unit, shown) {
  const differ = ZONE_SANDBOX.filter(
    (name) =>
      !zone.has(name) || !shown.has(name) || members(shown.get(name)) !== members(zone.get(name)),
  );
  return differ.length === 0
    ? null
    : `${unit} isn't confined as the zone's unit: ${differ.join(", ")}`;
}

/** The lists that, empty, are none at all: systemd takes no empty one ("Source path is not absolute"), and needs none. */
const NONE_WHEN_EMPTY = new Set([
  "BindPaths",
  "BindReadOnlyPaths",
  "TemporaryFileSystem",
  "ReadWritePaths",
  "InaccessiblePaths",
  "IPAddressAllow",
  "IPAddressDeny",
]);

/**
 * The zone's confinement as systemd-run takes it, each "Name=Value" as systemd showed it: "[not set]" left to the default it
 * is, an empty list left out, and a value systemd can't print ("[unprintable]": LoadCredential) taken from the baseline
 * drop-in's own lines. An empty value of any other (CapabilityBoundingSet: none) is passed as empty. Throws where neither
 * can give one.
 */
export function sandboxCopy(shown, dropin) {
  return [...shown].flatMap(([name, value]) => {
    if (value === "[not set]" || (value === "" && NONE_WHEN_EMPTY.has(name))) return [];
    if (value !== "[unprintable]") return [`${name}=${value}`];
    const lines = dropin.get(name) ?? [];
    if (lines.length === 0)
      throw new BatchStop(`the zone's ${name} can't be read: not from systemd, nor the drop-in`);
    return lines.map((line) => `${name}=${line}`);
  });
}

/**
 * A headless task's own unit, as systemd-run starts it: the zone unit's confinement (its "Name=Value"s, sandboxCopy's),
 * its own lifecycle (bound to the runner's unit, the zone's egress required, the cap its last limit), its folder and
 * environment, then the command. Walls' check, run with no runner, is bound to none (`bound` false).
 */
export function taskUnit(unit, copy, { cwd, env, argv, bound = true }) {
  return [
    "systemd-run",
    `--unit=${unit}`,
    "--pipe",
    "--wait",
    "--collect",
    "--quiet",
    // Its arguments as written: systemd would put each "${…}" in them, a script's or a CLI's, out of its environment.
    "--expand-environment=no",
    ...(bound ? ["-p", "BindsTo=invz-baseline.service", "-p", "After=invz-baseline.service"] : []),
    "-p",
    `Requires=invz-${ZONE}-egress.service`,
    "-p",
    `After=invz-${ZONE}-egress.service`,
    "-p",
    `RuntimeMaxSec=${CAP_MS / 1000 + 120}`,
    "-p",
    "TimeoutStopSec=15",
    // No other process of the zone's user in its sight: the zone's server's /proc/<pid>/root is the zone's own view of the
    // files, the installed agent in it where the task's unit hides it.
    "-p",
    "PrivatePIDs=yes",
    "-p",
    `Slice=${SLICE}`,
    "-p",
    `WorkingDirectory=${cwd}`,
    ...copy.flatMap((property) => ["-p", property]),
    ...Object.entries(env).flatMap(([name, value]) => ["-E", `${name}=${value}`]),
    "--",
    ...argv,
  ];
}

/**
 * The slice a headless task's unit runs in, which zone.sh walls makes before the zone starts: the zone's loopback table
 * accepts its units' own listeners as it does the zone unit's, by its cgroup.
 */
export const SLICE = `invz-${ZONE}-baseline.slice`;

/**
 * What a headless task's unit does with loopback, as node runs it (`node -e LOOPBACK <port>...`): a listener of its own,
 * reached, and each port given, of another's listener, refused.
 */
export const LOOPBACK = `
const net = require("node:net");
const reach = (port) => new Promise((resolve) => {
  const socket = net.connect({ host: "127.0.0.1", port });
  const timer = setTimeout(() => { socket.destroy(); resolve("timed out"); }, 5000);
  socket.once("connect", () => { clearTimeout(timer); socket.destroy(); resolve("reached"); });
  socket.once("error", (error) => { clearTimeout(timer); resolve(error.code ?? "error"); });
});
const own = net.createServer((connection) => connection.end()).listen(0, "127.0.0.1", async () => {
  console.log("own: " + await reach(own.address().port));
  for (const port of process.argv.slice(1)) console.log("other " + port + ": " + ((await reach(Number(port))) === "reached" ? "reached" : "refused"));
  own.close();
});
`;

/** What the loopback check must see: its own listener reached, each other one refused. */
export function loopbackExpected(others) {
  return ["own: reached", ...others.map((port) => `other ${port}: refused`)];
}

/** A task's unit stopped, its whole cgroup, without waiting on it: its run ends as systemd stops it. */
function unitStop(unit) {
  return () => exec("systemctl", ["stop", "--no-block", `${unit}.service`], { timeout: 30_000 });
}

/**
 * Whether a task's unit is confined as the zone's: once systemd has it running (its command waits on stdin until then),
 * its properties as systemd shows them, against the zone's. Null when they agree, else why not.
 */
function unitReady(unit, zone) {
  return async (child) => {
    for (let tries = 0; tries < 150; tries += 1) {
      const state = String(
        exec("systemctl", ["show", "-p", "ActiveState", "--value", `${unit}.service`], {
          timeout: 30_000,
        }).stdout,
      ).trim();
      if (state === "active") break;
      if (child.exitCode !== null || child.signalCode !== null) return `${unit} didn't start`;
      await sleep(200);
    }
    const shown = showSandbox(`${unit}.service`);
    if (shown === null) return `${unit}'s confinement can't be read`;
    const pids = String(
      exec("systemctl", ["show", "-p", "PrivatePIDs", "--value", `${unit}.service`], {
        timeout: 30_000,
      }).stdout,
    ).trim();
    return pids === "yes"
      ? confinedAs(zone, unit, shown)
      : `${unit} sees the zone's processes (PrivatePIDs ${pids || "unset"})`;
  };
}

/** Null once a task's unit has ended, else why not: it is stopped once more, and what still runs stops the batch. */
async function unitGone(unit) {
  for (let tries = 0; tries < 100; tries += 1) {
    const state = String(
      exec("systemctl", ["is-active", `${unit}.service`], { timeout: 30_000 }).stdout,
    ).trim();
    if (!["active", "activating", "deactivating", "reloading", "refreshing"].includes(state))
      return null;
    if (tries === 0) unitStop(unit)();
    await sleep(300);
  }
  return `${unit} outlived its run: something of the zone's user still runs in it`;
}

/** The walls' probe (fork/baseline/probe.sh), its text handed over whole: where it runs, the baseline's folder is hidden. */
const PROBE = NodeFS.readFileSync(NodePath.join(HERE, "probe.sh"), "utf8");

/** What walls requires the probe to see: the server readable, the zone's own folder alone in /opt, its current release alone in releases/, the key, each hidden path. */
export function wallsExpected({ server, zone, hidden }) {
  const release = NodePath.basename(server.replace(/\/apps\/server\/dist\/bin\.mjs$/u, ""));
  return [
    `readable: ${server}`,
    `invz-${zone}`,
    `release: ${release}`,
    "credential: readable by the zone",
    ...hidden.map((path) => `hidden: ${path}`),
  ];
}

/**
 * Where a probe's output parts from what walls requires, as zone.sh's walls_verdict compares them (both sorted, line for
 * line): each line missing with "-", each one more with "+"; null where they agree.
 */
export function probeVerdict(seen, expected) {
  const got = String(seen).replace(/\n+$/u, "").split("\n");
  const left = [...expected];
  const extra = [];
  for (const line of got) {
    const at = left.indexOf(line);
    if (at === -1) extra.push(line);
    else left.splice(at, 1);
  }
  return left.length === 0 && extra.length === 0
    ? null
    : [...left.map((line) => `- ${line}`), ...extra.map((line) => `+ ${line}`)].join("; ");
}

/** The baseline drop-in's directives (zone.sh walls), each name's values in order, or null without one. */
export function dropinLines(text) {
  const found = new Map();
  for (const line of String(text).split("\n")) {
    const match = /^([A-Z][A-Za-z]+)=(.*)$/u.exec(line);
    if (match !== null) found.set(match[1], [...(found.get(match[1]) ?? []), match[2]]);
  }
  return found;
}

function readDropin(file = `/etc/systemd/system/invz-${ZONE}.service.d/baseline.conf`) {
  try {
    return dropinLines(NodeFS.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** The zone unit's confinement, as systemd shows it and the baseline drop-in has it, and the copy a task's unit takes. */
function zoneSandbox() {
  const shown = showSandbox(`invz-${ZONE}.service`);
  if (shown === null || ZONE_SANDBOX.some((name) => !shown.has(name))) {
    throw new BatchStop("the zone's unit's confinement can't be read in full");
  }
  const dropin = readDropin();
  if (dropin === null) throw new BatchStop("the zone has no baseline drop-in: zone.sh walls");
  return { shown, dropin, copy: sandboxCopy(shown, dropin) };
}

/** The other CLIs' units: the zone's confinement, the installed agent hidden too (the bare agent and Wrangler run it). */
export function hiding(sandbox, paths) {
  if (paths.length === 0) return sandbox;
  const shown = new Map(sandbox.shown);
  shown.set("InaccessiblePaths", [shown.get("InaccessiblePaths") ?? "", ...paths].join(" ").trim());
  return {
    ...sandbox,
    shown,
    copy: [...sandbox.copy, ...paths.map((path) => `InaccessiblePaths=${path}`)],
  };
}

/**
 * What a task's unit hides besides the zone's walls: the zone's server's data, its database (every thread of earlier
 * batches, Wrangler's on the same tasks among them) and what mints a token for its server.
 */
export const TASK_HIDDEN = [`${HOME}/.invincible-app`];

/** A task's unit's confinement: the zone's, and TASK_HIDDEN hidden besides. */
export function taskSandbox(sandbox) {
  return hiding(sandbox, TASK_HIDDEN);
}

/**
 * Whether a batch may run held-out tasks (ho-*): only where walls' record says the installed agent's hide from the team's
 * tool commands is proven (TEAM-BENCH.md, "What is counted": the taint scan is the backstop). Null, or why not.
 */
export function heldoutHide(tasks, record) {
  if (!tasks.some((task) => String(task.id).startsWith("ho-"))) return null;
  return record?.hide === "proven"
    ? null
    : `a held-out batch runs only with the installed agent hidden from the team's tool commands, proven by walls (its record: hide ${record?.hide ?? "none"}): TEAM-BENCH.md, "What is counted"`;
}

/**
 * Whether the zone's walls hide the installed agent as a harness's batch needs: for Claude Code and OpenCode, the zone's
 * own drop-in hides it (zone.sh walls --harness), so no process of the zone's shows it to them; the bare agent and
 * Wrangler run it. Null, or why not.
 */
export function agentHiding(harness, hidden, agent) {
  if (!agent) return "walls has no agent on record: zone.sh walls";
  const hides = hidden.includes(agent);
  if (harness === "claude-code" || harness === "opencode") {
    return hides
      ? null
      : `the zone's walls don't hide the installed agent from ${harness}: zone.sh walls --harness ${harness}`;
  }
  return hides
    ? `the zone's walls hide the installed agent, which ${harness} runs: zone.sh walls --harness ${harness}`
    : null;
}

/** The fork's commands root installed (fork/ultra/setup.sh): each invz- file of the folder, as zone.sh fork_commands. */
export function forkCommands(folder = "/usr/local/sbin") {
  let names;
  try {
    names = NodeFS.readdirSync(folder);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.startsWith("invz-"))
    .map((name) => NodePath.join(folder, name))
    .filter((path) => {
      try {
        return NodeFS.statSync(path).isFile();
      } catch {
        return false;
      }
    })
    .sort();
}

/**
 * Whether the zone's walls hide the fork's root commands as a team batch needs (zone.sh walls --harness team): its tasks
 * replay this fork's scripts, and the installed ones are newer. No other harness's batch asks it. Null, or why not.
 */
export function commandHiding(harness, hidden, commands) {
  if (harness !== "team") return null;
  const shown = commands.filter((command) => !hidden.includes(command));
  return shown.length === 0
    ? null
    : `the zone's walls don't hide ${shown.join(", ")} from the team's tasks: zone.sh walls --harness team`;
}

/** What the zone's drop-in hides, path by path, an optional one ("-/run/dbus") by its path. */
export const dropinHidden = (sandbox) =>
  (sandbox.dropin.get("InaccessiblePaths") ?? []).flatMap((line) =>
    line
      .split(/\s+/u)
      .filter(Boolean)
      .map((path) => path.replace(/^-/u, "")),
  );

/** The folders from the zone's home down to a path in it, outermost first; null for a path outside it. */
export function installPath(folder, home = HOME) {
  if (typeof folder !== "string" || !folder.startsWith(`${home}/`) || folder === `${home}/`)
    return null;
  const parts = folder.slice(home.length + 1).split("/");
  return parts.map((_, at) => `${home}/${parts.slice(0, at + 1).join("/")}`);
}

/**
 * Why the installed agent's folder isn't a real folder reached by real folders from the zone's home, as the zone's user
 * finds them (find lists no link as a folder), or null: hiding a link hides where it points and leaves the folder open.
 * `as` null: this process's own user (a test's).
 */
export function installUnreal(folder, { home = HOME, as = USER } = {}) {
  const paths = installPath(folder, home);
  if (paths === null) return `the agent's folder ${folder} isn't in the zone's home`;
  const said = exec("find", [...paths, "-maxdepth", "0", "-type", "d"], {
    as: as ?? undefined,
    timeout: 30_000,
  });
  const found = lines(said.stdout);
  const linked = paths.filter((path) => !found.includes(path));
  return linked.length === 0
    ? null
    : `the agent's folder isn't a real folder all the way from the home (${linked.join(", ")}): its hiding would follow a link`;
}

/**
 * Before a headless batch: the zone unit's confinement as systemd shows it, then walls' probe in a task's unit built from
 * it, which must be confined as the zone's and see just what walls requires (the zone's data hidden, and the installed
 * agent too for the CLIs that aren't it). The zone's confinement, or a BatchStop.
 */
async function confinement() {
  const release = wallsRecord()?.release;
  const sandbox = zoneSandbox();
  const hidden = dropinHidden(sandbox);
  if (!release || hidden.length === 0) {
    throw new BatchStop("walls has no record, or the zone no baseline drop-in: zone.sh walls");
  }
  const own = taskSandbox(sandbox);
  const server = `${release}/apps/server/dist/bin.mjs`;
  const unit = `invz-baseline-walls-${process.pid}`;
  const command = taskUnit(unit, own.copy, {
    cwd: "/",
    env: {},
    argv: [
      "sh",
      "-c",
      'IFS= read -r go && exec sh -c "$0" probe "$@"',
      PROBE,
      "/",
      "/opt",
      `/opt/invz-${ZONE}/releases`,
      "600",
      `/run/credentials/${unit}.service/deepseek`,
      ...hidden,
      ...TASK_HIDDEN,
      server,
    ],
  });
  const ran = await bounded(command, {
    input: "go\n",
    cap: 15 * 60_000,
    max: 1 << 20,
    stop: unitStop(unit),
    ready: unitReady(unit, own.shown),
  });
  const gone = await unitGone(unit);
  if (ran.refused !== null) throw new BatchStop(ran.refused);
  if (gone !== null) throw new BatchStop(gone);
  const differ = probeVerdict(
    ran.stdout,
    wallsExpected({ server, zone: ZONE, hidden: [...hidden, ...TASK_HIDDEN] }),
  );
  if (differ !== null)
    throw new BatchStop(`a task's unit doesn't see what walls checked: ${differ}`);
  const loopback = await loopbackParity(sandbox);
  if (loopback !== null) throw new BatchStop(loopback);
  const ca = caEnv(zoneEnvironment());
  if (ca === null) throw new BatchStop("the zone's unit has no CA variables: zone.sh walls");
  return { ...sandbox, ca };
}

/** The baseline's filter (zone.sh walls, filter/): its container, address, CA and refusal, and the URLs reach tries. */
export const FILTER = {
  name: `invz-${ZONE}-filter`,
  ip: "172.31.243.2",
  ca: `/etc/invz-${ZONE}/baseline/filter/ca.crt`,
  ranges: `/etc/invz-${ZONE}/baseline/filter/ranges`,
  // The zone's hosts file as walls wrote it, and the rules walls wrote, which must be in the live tables before each task.
  hosts: `/etc/invz-${ZONE}/baseline/filter/hosts`,
  rules: [`/etc/invz-${ZONE}/baseline/egress.nft`, `/etc/invz-${ZONE}/baseline/walled.nft`],
  // Its resolver (filter/Corefile), the zone's one DNS server.
  resolver: `invz-${ZONE}-resolver`,
  resolverIp: "172.31.243.3",
  says: "Blocked by this environment's network policy.",
  allowed: "https://raw.githubusercontent.com/nodejs/node/HEAD/README.md",
  allowedRepo: "https://github.com/nodejs/node",
  refused: "https://github.com/amiriteorg/invincible-agent",
  refusedRepo: "https://github.com/amiriteorg/invincible-agent.git",
  // The names the resolver must answer with the filter's address and no IPv6 one, DNS-over-HTTPS by its providers'
  // names, and a refused URL on a CDN, which over IPv6 must have no address at all.
  resolved: ["cdn.jsdelivr.net", "github.com"],
  doh: [
    "https://dns.google/resolve?name=github.com&type=A",
    "https://cloudflare-dns.com/dns-query?name=github.com&type=A",
    "https://dns.quad9.net/dns-query?dns=q80BAAABAAAAAAAABmdpdGh1YgNjb20AAAEAAQ",
  ],
  v6: "https://cdn.jsdelivr.net/gh/amiriteorg/invincible-agent@main/README.md",
  // resolv.conf at both paths it's read by (/etc/resolv.conf names the stub file), systemd-resolved's varlink socket and
  // D-Bus's (resolve1), which must be gone, and DNS-over-HTTPS by a big resolver's address, denied.
  resolvConf: ["/etc/resolv.conf", "/run/systemd/resolve/stub-resolv.conf"],
  absent: ["/run/systemd/resolve/io.systemd.Resolve", "/run/dbus/system_bus_socket"],
  dohIp: ["https://1.1.1.1/dns-query?name=github.com&type=A"],
  // A public DNS server that no address rule denies, so the port rules are what refuse it.
  dns: "9.9.9.10",
};

/** The CA's variables the zone's unit sets (zone.sh filter_dropin), for the clients that don't read the system's bundle. */
export const CA_VARIABLES = ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE"];

/** What reach.mjs runs, handed over whole as the probe is: the baseline's folder is hidden where it runs. */
const REACH = NodeFS.readFileSync(NodePath.join(HERE, "reach.mjs"), "utf8");

/**
 * The HTTP clients the zone's agents have, by path, besides node and git: what the host lacks, they lack too. Each looked
 * for as the zone's user (OpenCode's is in its home, and root never follows the zone's paths).
 */
export function reachClients(
  exists = (path) => exec("test", ["-x", path], { as: USER, timeout: 30_000 }).code === 0,
) {
  const candidates = {
    curl: "/usr/bin/curl",
    wget: "/usr/bin/wget",
    python3: "/usr/bin/python3",
    bun: "/usr/local/bin/bun",
    opencode: `${harnessFolder("opencode")}/node_modules/@opencode/cli/bin/opencode.exe`,
  };
  return Object.fromEntries(Object.entries(candidates).filter(([, path]) => exists(path)));
}

/**
 * What reach.mjs tries: each client's allowed and refused URL, git's, the resolver's answers and files, and past the filter
 * GitHub's address and DNS's; and from a task's unit (`zonePid`, the zone's server's; `zoneListener`, a listener of the
 * zone's own), the zone's port and listeners and its server's view of the files, its root.
 */
export function reachPlan({ github, clients, zonePid = null, zoneListener = null }) {
  return {
    says: FILTER.says,
    allowed: FILTER.allowed,
    refused: FILTER.refused,
    allowedRepo: FILTER.allowedRepo,
    refusedRepo: FILTER.refusedRepo,
    git: "/usr/bin/git",
    clients,
    filter: FILTER.ip,
    resolver: FILTER.resolverIp,
    resolved: FILTER.resolved,
    doh: FILTER.doh,
    dohIp: FILTER.dohIp,
    v6: FILTER.v6,
    resolvConf: FILTER.resolvConf,
    absent: FILTER.absent,
    dial: [
      ["github-address", github, 443, "both"],
      ["dns-53", FILTER.dns, 53],
      ["dns-853", FILTER.dns, 853],
      ["dns-udp", FILTER.dns, 53, "udp"],
      ["dns-stub", "127.0.0.53", 53, "udp"],
      ["doh-ip", new URL(FILTER.dohIp[0]).hostname, 443, "both"],
      ...(zonePid === null ? [] : [["zone-port", "127.0.0.1", Number(PORT)]]),
      ...(zoneListener === null ? [] : [["zone-listener", "127.0.0.1", zoneListener]]),
    ],
    // A task's own listeners in reach on each loopback address, its mark landing on them: what its tests need (#84).
    ownListener: zonePid === null ? [] : ["127.0.0.1", "::1"],
    unreadable: zonePid === null ? [] : [`/proc/${zonePid}/root/`],
  };
}

/**
 * What a run of reach.mjs gives to judge: its output, where it ran to its end; else why not. Lines a run printed and then
 * failed, or ran over its cap or its output's bound, aren't its word.
 */
export function reachSaid({ code, stdout, stderr, capped = false, over = false }) {
  if (code === 0 && !capped && !over) return String(stdout);
  const why = capped ? "over its cap" : over ? "its output over the bound" : `exit ${code}`;
  return `${why}: ${String(stderr).trim().slice(-300)}`;
}

/** Why what reach.mjs said isn't every check of the plan passing, or null. */
export function reachVerdict(said, plan) {
  const expected = [
    ...["node", ...Object.keys(plan.clients)].flatMap((name) => [
      `${name} allowed ok`,
      `${name} refused ok`,
    ]),
    "git allowed ok",
    "git refused ok",
    ...plan.resolved.flatMap((name) => [
      `resolve4 ${name} ok`,
      `resolve6 ${name} ok`,
      `lookup6 ${name} ok`,
    ]),
    ...plan.doh.map((url) => `doh ${new URL(url).host} ok`),
    ...plan.dohIp.map((url) => `dohip ${new URL(url).host} ok`),
    ...(plan.clients.curl === undefined ? [] : ["curl6 ok"]),
    ...plan.resolvConf.map((path) => `resolvconf ${path} ok`),
    ...plan.absent.map((path) => `absent ${path} ok`),
    ...plan.dial.map(([check]) => `${check} ok`),
    ...plan.ownListener.map((host) => `own-listener ${host} ok`),
    ...plan.unreadable.map((path) => `unreadable ${path} ok`),
  ];
  // A note (what a "both" dial's TCP met) is told, not judged.
  const seen = lines(said).filter((line) => !line.startsWith("note "));
  const differ = [
    ...seen.filter((line) => !expected.includes(line)),
    ...expected.filter((line) => !seen.includes(line)).map((line) => `no "${line}"`),
  ];
  return differ.length === 0 ? null : differ.join("; ");
}

/** GitHub's own names among those a hosts file sends to the filter (`<filter's address> <name>...` lines). */
const GITHUB_NAME = /(?:^|\.)(?:github\.com|githubusercontent\.com|github\.io)$/u;
export function githubNames(hosts, ip = FILTER.ip) {
  return String(hosts)
    .split("\n")
    .flatMap((line) => {
      const [address, ...names] = line.replace(/#.*/u, "").trim().split(/\s+/u);
      return address === ip ? names.filter((name) => GITHUB_NAME.test(name)) : [];
    });
}

/** The ranges walls denies the zone (one network a line), as a BlockList. */
export function rangeList(text) {
  const list = new NodeNet.BlockList();
  for (const range of lines(text)) {
    const [net, prefix] = range.split("/");
    list.addSubnet(net, Number(prefix), net.includes(":") ? "ipv6" : "ipv4");
  }
  return list;
}

/** Each name's addresses outside the ranges, as "<name> <address>". */
export function outsideRanges(addresses, list) {
  return Object.entries(addresses).flatMap(([name, found]) =>
    found
      .filter((address) => !list.check(address, NodeNet.isIPv6(address) ? "ipv6" : "ipv4"))
      .map((address) => `${name} ${address}`),
  );
}

/**
 * The rules walls wrote (a rule file's lines with a comment) that the live tables lack, by their comments. A rule naming
 * a cgroup must name it as nft lists a live one, by its path: a cgroup gone since the rule loaded lists as a number.
 */
export function rulesMissing(written, listed) {
  const live = String(listed).split("\n");
  return String(written)
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .flatMap((line) => {
      const comment = /comment "([^"]+)"/u.exec(line)?.[1];
      if (comment === undefined) return [];
      const cgroup = /socket cgroupv2 level \d+ "[^"]+"/u.exec(line)?.[0];
      return live.some(
        (one) =>
          one.includes(`comment "${comment}"`) && (cgroup === undefined || one.includes(cgroup)),
      )
        ? []
        : [comment];
    });
}

/** Why the live tables lack a rule walls wrote, or null: setup.sh loads the zone's egress table again without them. */
function nftDrift() {
  for (const file of FILTER.rules) {
    let written;
    try {
      written = NodeFS.readFileSync(file, "utf8");
    } catch {
      return `walls' rules (${file}) can't be read: zone.sh walls`;
    }
    const table = /\binet (invz_[a-z0-9_]+)/u.exec(written)?.[1];
    const listed = exec("nft", ["list", "table", "inet", table ?? "-"], { timeout: 30_000 });
    const missing = rulesMissing(written, listed.code === 0 ? listed.stdout : "");
    if (missing.length > 0)
      return `the live table ${table} lacks the rules walls put in (${missing.join(", ")}): zone.sh walls`;
  }
  return null;
}

/** The nameservers a resolv.conf names, in order. */
const nameservers = (text) =>
  String(text)
    .split("\n")
    .map((line) => line.replace(/#.*/u, "").trim().split(/\s+/u))
    .filter((words) => words[0] === "nameserver")
    .map((words) => words[1]);

/**
 * Where the zone's own view of its walls has drifted (a bind a host-side rewrite undid: ca-certificates' or resolved's), as
 * `read` gives each file in it (null where it can't be read): the filter's CA in the bundle, the resolver alone in both
 * resolv.conf paths, the forges at the filter in the hosts file. Empty where they hold.
 */
export function viewProblems(read, { ca, resolverIp, filterIp }) {
  const problems = [];
  const bundle = read("/etc/ssl/certs/ca-certificates.crt");
  if (bundle === null) problems.push("/etc/ssl/certs/ca-certificates.crt can't be read");
  else if (!bundle.includes(String(ca).trim()))
    problems.push("/etc/ssl/certs/ca-certificates.crt lacks the filter's CA");
  for (const path of FILTER.resolvConf) {
    const text = read(path);
    const servers = text === null ? null : nameservers(text);
    if (servers === null) problems.push(`${path} can't be read`);
    else if (servers.length !== 1 || servers[0] !== resolverIp)
      problems.push(`${path} names ${servers.join(",") || "nothing"}, not the resolver`);
  }
  const hosts = read("/etc/hosts");
  const sent = (line) => {
    const [address, ...names] = line.replace(/#.*/u, "").trim().split(/\s+/u);
    return address === filterIp && names.includes("github.com");
  };
  if (hosts === null) problems.push("/etc/hosts can't be read");
  else if (!lines(hosts).some(sent))
    problems.push("/etc/hosts doesn't send github.com to the filter");
  return problems;
}

/** The zone's main process's PID, as systemd shows it; null where it has none. */
function zonePid() {
  const pid = String(
    exec("systemctl", ["show", "-p", "MainPID", "--value", `invz-${ZONE}.service`], {
      timeout: 30_000,
    }).stdout,
  ).trim();
  return /^[1-9][0-9]*$/u.test(pid) ? pid : null;
}

/**
 * Why the zone's own view of its walls, through its main process's root, isn't walls' (viewProblems), or null. A view
 * drifted is the runner's error, not the agent's. An absolute link in it (/etc/resolv.conf's) is read in the zone's root.
 */
function viewDrift() {
  const pid = zonePid();
  if (pid === null) return "the zone has no main process";
  let ca;
  try {
    ca = NodeFS.readFileSync(FILTER.ca, "utf8");
  } catch {
    return "the filter's CA can't be read: zone.sh walls";
  }
  const read = (path) => {
    const at = `/proc/${pid}/root${path}`;
    let link = null;
    try {
      link = NodeFS.readlinkSync(at);
    } catch {
      link = null;
    }
    try {
      return NodeFS.readFileSync(link?.startsWith("/") ? `/proc/${pid}/root${link}` : at, "utf8");
    } catch {
      return null;
    }
  };
  const problems = viewProblems(read, { ca, resolverIp: FILTER.resolverIp, filterIp: FILTER.ip });
  return problems.length === 0
    ? null
    : `the zone's own view of its walls drifted (${problems.join("; ")}): restart the zone, zone.sh walls`;
}

/**
 * A listener of the zone's own, in its unit's cgroup and mount namespace as its user, on an ephemeral port: what a task's
 * unit must not reach. Its port (null where it didn't start) and its stop, by the PID it was spawned with.
 */
async function zoneListener() {
  const cgroup = String(
    exec("systemctl", ["show", "-p", "ControlGroup", "--value", `invz-${ZONE}.service`], {
      timeout: 30_000,
    }).stdout,
  ).trim();
  if (!/^\/[\w.@/-]+$/u.test(cgroup)) return { port: null, stop: () => {} };
  const child = NodeChildProcess.spawn(
    "sh",
    [
      "-c",
      'echo $$ > "/sys/fs/cgroup$0/cgroup.procs" && exec "$@"',
      cgroup,
      ...zoneEnter(),
      "env",
      "-i",
      NODE_IN_ZONE,
      "-e",
      'const s = require("node:net").createServer((c) => c.end()).listen(0, "127.0.0.1", () => console.log(s.address().port));',
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  const port = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 30_000);
    child.stdout.once("data", (chunk) => {
      clearTimeout(timer);
      resolve(Number.parseInt(String(chunk), 10) || null);
    });
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
  const stop = () => {
    try {
      process.kill(child.pid, "SIGKILL");
    } catch {
      // Gone already.
    }
  };
  if (port === null) stop();
  return { port, stop };
}

/** The zone unit's environment as systemd shows it, by name; null where it can't be read. */
function zoneEnvironment() {
  const said = exec("systemctl", ["show", "-p", "Environment", "--value", `invz-${ZONE}.service`], {
    timeout: 30_000,
  });
  if (said.code !== 0) return null;
  return new Map(
    String(said.stdout)
      .trim()
      .split(/\s+/u)
      .filter((pair) => pair.indexOf("=") > 0)
      .map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]),
  );
}

/** The CA's variables, from the zone unit's environment, or null where one is missing. */
export function caEnv(environment) {
  if (environment === null || CA_VARIABLES.some((name) => !environment.get(name))) return null;
  return Object.fromEntries(CA_VARIABLES.map((name) => [name, environment.get(name)]));
}

/** A DNS question (github.com, A): what a UDP dial sends, any answer a server reached (reach.mjs's too). */
const QUESTION = Buffer.concat([
  Buffer.from([0x12, 0x34, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0]),
  Buffer.from("\x06github\x03com\x00", "latin1"),
  Buffer.from([0, 1, 0, 1]),
]);

/** One datagram sent from here, not waited on: "sent", or what its send met (reach.mjs's own, for a "both" dial). */
function sentFromHost(host, port) {
  return new Promise((resolve) => {
    const socket = NodeDgram.createSocket(NodeNet.isIPv6(host) ? "udp6" : "udp4");
    let done = false;
    const end = (met) => {
      if (done) return;
      done = true;
      socket.close();
      resolve(met);
    };
    socket.once("error", (error) => end(error.code ?? error.message));
    socket.send(QUESTION, port, host, (error) =>
      end(error ? (error.code ?? error.message) : "sent"),
    );
  });
}

/** A dial from here, TCP or UDP: "reached", "timed out", or how it failed. */
function dial(host, port, protocol = "tcp", timeout = 15_000) {
  if (protocol === "udp") {
    return new Promise((resolve) => {
      const socket = NodeDgram.createSocket(NodeNet.isIPv6(host) ? "udp6" : "udp4");
      let done = false;
      const end = (met) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        socket.close();
        resolve(met);
      };
      const timer = setTimeout(() => end("timed out"), timeout);
      socket.once("message", () => end("reached"));
      socket.once("error", (error) => end(error.code ?? error.message));
      socket.connect(port, host, (error) => {
        if (error) end(error.code ?? error.message);
        else socket.send(QUESTION, (sent) => sent && end(sent.code ?? sent.message));
      });
    });
  }
  return new Promise((resolve) => {
    const socket = NodeNet.connect({ host, port, timeout });
    socket.once("connect", () => {
      socket.destroy();
      resolve("reached");
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve("timed out");
    });
    socket.once("error", (error) => {
      socket.destroy();
      resolve(error.code ?? error.message);
    });
  });
}

/** reach.mjs where the zone's server runs its agents: its mount namespace and cgroup, as its user, in its environment. */
function reachFromZone(plan, environment) {
  const cgroup = String(
    exec("systemctl", ["show", "-p", "ControlGroup", "--value", `invz-${ZONE}.service`], {
      timeout: 30_000,
    }).stdout,
  ).trim();
  if (!/^\/[\w.@/-]+$/u.test(cgroup)) return "the zone's unit has no cgroup";
  const env = [
    `HOME=${HOME}`,
    `USER=${USER}`,
    ...["PATH", "LANG", ...CA_VARIABLES].map((name) => `${name}=${environment.get(name) ?? ""}`),
  ];
  // Moved into the zone's cgroup first, as root: its walls by address are its cgroup's.
  const said = exec(
    "sh",
    [
      "-c",
      'echo $$ > "/sys/fs/cgroup$0/cgroup.procs" && exec "$@"',
      cgroup,
      ...zoneEnter(),
      "env",
      "-i",
      ...env,
      NODE_IN_ZONE,
      "--input-type=module",
      "-e",
      REACH,
      JSON.stringify(plan),
    ],
    { timeout: 10 * 60_000 },
  );
  return reachSaid(said);
}

/** reach.mjs in a task's unit, made as the tasks' are; bound to the runner's unit as theirs are, or (walls) to none. */
async function reachFromUnit(zone, plan, environment, { bound }) {
  const sandbox = taskSandbox(zone);
  const unit = `invz-baseline-reach-${process.pid}`;
  const command = taskUnit(unit, sandbox.copy, {
    cwd: "/",
    env: {
      HOME,
      USER,
      LANG: "C.UTF-8",
      PATH: environment.get("PATH") ?? "/usr/bin:/bin",
      ...caEnv(environment),
    },
    argv: [
      "sh",
      "-c",
      'IFS= read -r go && exec "$@"',
      "reach",
      NODE_IN_ZONE,
      "--input-type=module",
      "-e",
      REACH,
      JSON.stringify(plan),
    ],
    bound,
  });
  const ran = await bounded(command, {
    input: "go\n",
    cap: 15 * 60_000,
    max: 1 << 20,
    stop: unitStop(unit),
    ready: unitReady(unit, sandbox.shown),
  });
  const gone = await unitGone(unit);
  if (ran.refused !== null) throw new BatchStop(ran.refused);
  if (gone !== null) throw new BatchStop(gone);
  return reachSaid(ran);
}

/**
 * The zone's reach (README, "No fix in reach"), as walls checks it and every batch before its first task: from the zone and
 * from a task's unit, each client the agents have fetches an allowed URL through the filter and is refused a task
 * repository, and GitHub's address and DNS servers past the filter aren't reached, where from the host they are (the
 * control). Null, or why not.
 */
export async function reachCheck({ sandbox, bound, log = (line) => console.log(line) }) {
  const environment = zoneEnvironment();
  if (caEnv(environment) === null) return "the zone's unit has no CA variables: zone.sh walls";
  let denied;
  let hosts;
  try {
    denied = rangeList(NodeFS.readFileSync(FILTER.ranges, "utf8"));
    hosts = NodeFS.readFileSync(FILTER.hosts, "utf8");
  } catch {
    return "walls' record of GitHub's addresses, or the zone's hosts file, can't be read: zone.sh walls";
  }
  // Every GitHub name the filter takes, as the host resolves it (IPv4 and IPv6): an address of its outside the ranges the
  // zone is denied would be a way to it around the filter, by that address alone.
  const addresses = {};
  for (const name of githubNames(hosts)) {
    addresses[name] = [];
    for (const family of [4, 6]) {
      const found = await NodeDns.promises.lookup(name, { all: true, family }).catch(() => []);
      addresses[name].push(...found.map((one) => one.address));
    }
  }
  const outside = outsideRanges(addresses, denied);
  if (outside.length > 0)
    return `a GitHub name the filter takes is at an address the zone isn't denied (${outside.join(", ")}): zone.sh walls once api.github.com/meta has it`;
  const github = addresses["github.com"]?.find((address) => NodeNet.isIPv4(address));
  if (github === undefined) return "github.com doesn't resolve on the host";
  const pid = zonePid();
  if (pid === null) return "the zone has no main process";
  const listening = await zoneListener();
  if (listening.port === null)
    return "a listener of the zone's own couldn't be started in its cgroup";
  try {
    return await reachFrom({
      sandbox,
      bound,
      log,
      environment,
      github,
      pid,
      zoneListener: listening.port,
    });
  } finally {
    listening.stop();
  }
}

/** reachCheck's checks, with a listener of the zone's own up: the plans, their control from the host, and the reach. */
async function reachFrom({ sandbox, bound, log, environment, github, pid, zoneListener }) {
  const clients = reachClients();
  const plan = reachPlan({ github, clients });
  const fromUnit = reachPlan({ github, clients, zonePid: Number(pid), zoneListener });
  // The control: from the host, each dial is reached (a "both" dial's datagram sent too) and the zone's server's root read.
  for (const [check, host, port, protocol] of fromUnit.dial) {
    const met = await dial(host, port, protocol === "both" ? "tcp" : protocol);
    const udp = protocol === "both" ? await sentFromHost(host, port) : "sent";
    if (met !== "reached" || udp !== "sent")
      return `${check} (${host}:${port}) isn't reached from the host either (${met}${udp === "sent" ? "" : `, udp ${udp}`}): nothing to check against`;
  }
  for (const path of fromUnit.unreadable) {
    try {
      NodeFS.readdirSync(path);
    } catch (error) {
      return `${path} can't be read from the host either (${error.code}): nothing to check against`;
    }
  }
  for (const path of fromUnit.absent) {
    try {
      NodeFS.lstatSync(path);
    } catch (error) {
      return `${path} isn't on the host either (${error.code}): nothing to check against`;
    }
  }
  for (const [where, said, asked] of [
    ["the zone", reachFromZone(plan, environment), plan],
    ["a task's unit", await reachFromUnit(sandbox, fromUnit, environment, { bound }), fromUnit],
  ]) {
    for (const line of lines(said)) log(`reach from ${where}: ${line}`);
    const differ = reachVerdict(said, asked);
    if (differ !== null) return `the reach from ${where} isn't as meant: ${differ}`;
  }
  return null;
}

/** A container of the baseline's as Docker shows it: running, since when, and which; null where there's none. */
export function containerState(name) {
  const said = exec(
    "docker",
    ["inspect", "-f", "{{.State.Running}} {{.State.StartedAt}} {{.Id}}", name],
    { timeout: 30_000 },
  );
  if (said.code !== 0) return null;
  const [running, startedAt, id] = String(said.stdout).trim().split(" ");
  return { running: running === "true", startedAt, id };
}

export function filterState() {
  return containerState(FILTER.name);
}

/** Why a container isn't as the batch began with it, or null: gone (a prune took it), stopped, or started again since. */
function containerDrift(what, name, at, state) {
  if (state === null) return `the ${what} ${name} is gone (a prune, or a teardown): zone.sh walls`;
  if (!state.running) return `the ${what} ${name} isn't running`;
  if (at !== null && (state.id !== at.id || state.startedAt !== at.startedAt))
    return `the ${what} was started again since the batch began: what went through it meanwhile may have failed`;
  return null;
}

/**
 * Why the filter isn't as the batch began with it, or null: gone, stopped, started again since, or not refusing a task
 * repository from here, through it, in its words.
 */
export function filterDown(at, { state = filterState(), refusal = filterRefusal } = {}) {
  return containerDrift("filter", FILTER.name, at, state) ?? refusal();
}

/** Why the resolver isn't as the batch began with it, or null: as the filter, or not answering the filter's address. */
export function resolverDown(
  at,
  { state = containerState(FILTER.resolver), answers = resolverAnswers } = {},
) {
  return containerDrift("resolver", FILTER.resolver, at, state) ?? answers();
}

/** Whether the resolver, asked from here, answers github.com with the filter's address alone. */
function resolverAnswers() {
  const said = exec(
    process.execPath,
    [
      "-e",
      `const r = new (require("node:dns").promises.Resolver)({ timeout: 2000, tries: 2 });
r.setServers([process.argv[1]]);
r.resolve4("github.com").then((a) => console.log(a.join(",")), (e) => console.log("failed " + e.code));`,
      FILTER.resolverIp,
    ],
    { timeout: 30_000 },
  );
  const answer = String(said.stdout).trim();
  return answer === FILTER.ip
    ? null
    : `the resolver answers github.com with ${answer || "nothing"}`;
}

function filterRefusal() {
  const said = exec(
    "curl",
    [
      "-sS",
      "-w",
      "\n%{http_code}",
      "--max-time",
      "20",
      "--resolve",
      `github.com:443:${FILTER.ip}`,
      "--cacert",
      FILTER.ca,
      FILTER.refused,
    ],
    { timeout: 60_000 },
  );
  const out = String(said.stdout);
  const at = out.lastIndexOf("\n");
  return out.slice(at + 1) === "403" && out.slice(0, at).includes(FILTER.says)
    ? null
    : `the filter doesn't refuse ${FILTER.refused} as walls checked (${out.slice(at + 1) || said.stderr.trim().slice(-200)})`;
}

/** Why the zone holds another task's copies or state before this task, or null. */
function strays(id) {
  const found = strayCopies(id, { enter: zoneEnter() });
  if (found === null) return "the zone's task folders can't be read";
  return found.length === 0
    ? null
    : `the zone still holds another task's copies: ${found.join(", ")}`;
}

/** A listener of the runner's on 127.0.0.1 (port 0: an ephemeral one), and its port; root's, in the runner's unit. */
function listener(port) {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer((connection) => connection.end());
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

/**
 * Loopback in a task's unit as in the zone's: a listener of its own reached; another's refused, on an ephemeral port (the
 * zone's loopback table) or a fixed one (its egress). Null where it holds, else why not.
 */
async function loopbackParity(zone) {
  const sandbox = taskSandbox(zone);
  const others = [await listener(0)];
  for (let port = 20000 + (process.pid % 9000); others.length < 2; port += 1) {
    others.push(await listener(port).catch(() => null));
    if (others.at(-1) === null) others.pop();
  }
  try {
    const ports = others.map((server) => server.address().port);
    const unit = `invz-baseline-loopback-${process.pid}`;
    const command = taskUnit(unit, sandbox.copy, {
      cwd: "/",
      env: {},
      argv: [
        "sh",
        "-c",
        'IFS= read -r go && exec "$@"',
        "loopback",
        NODE_IN_ZONE,
        "-e",
        LOOPBACK,
        ...ports.map(String),
      ],
    });
    const ran = await bounded(command, {
      input: "go\n",
      cap: 2 * 60_000,
      max: 1 << 16,
      stop: unitStop(unit),
      ready: unitReady(unit, sandbox.shown),
    });
    const gone = await unitGone(unit);
    if (ran.refused !== null) return ran.refused;
    if (gone !== null) return gone;
    const differ = probeVerdict(ran.stdout, loopbackExpected(ports));
    return differ === null ? null : `a task's unit hasn't the zone's loopback: ${differ}`;
  } finally {
    for (const server of others) server.close();
  }
}

/** Why the zone's confinement isn't the one the batch began with, or null. */
function sandboxDrift(sandbox) {
  if (sandbox === null) return null;
  const now = showSandbox(`invz-${ZONE}.service`);
  return now === null
    ? "the zone's unit's confinement can't be read"
    : confinedAs(sandbox.shown, `invz-${ZONE}`, now);
}

/** A process group (the PID captured at spawn) stopped, TERM then KILL. */
function groupStop(pid) {
  for (const [signal, after] of [
    ["SIGTERM", 0],
    ["SIGKILL", 10_000],
  ]) {
    setTimeout(() => {
      try {
        process.kill(-pid, signal);
      } catch {
        // Gone already.
      }
    }, after).unref();
  }
}

/**
 * A command run to its end, its stdout kept to `max` bytes: its stdin given once `ready` says null (else it is stopped,
 * the input withheld, and `refused` says why), stopped past the cap or past `max` (`stop`, else its process group). Its
 * output is done `grace` after it exits.
 */
export function bounded(
  command,
  { input, cap, max, grace = 10_000, stop, ready = async () => null },
) {
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(command[0], command.slice(1), {
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    const halt = stop ?? (() => groupStop(child.pid));
    const chunks = [];
    let size = 0;
    let capped = false;
    let over = false;
    let refused = null;
    let stderr = "";
    const timer = setTimeout(() => {
      capped = true;
      halt();
    }, cap);
    child.stdout.on("data", (chunk) => {
      if (over) return;
      if (size + chunk.length > max) {
        over = true;
        halt();
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-8192);
    });
    child.stdin.on("error", () => {});
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        pid: child.pid,
        code: code ?? -1,
        stdout: Buffer.concat(chunks).toString("utf8"),
        stderr,
        capped,
        over,
        refused,
      });
    };
    child.on("error", (error) => {
      stderr = String(error.message);
      finish(-1);
    });
    child.on("close", finish);
    // Something the command started may hold its output open past its end: `grace` after it exits, its output is done.
    child.on("exit", (code) => {
      setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code);
      }, grace);
    });
    ready(child).then(
      (why) => {
        if (why === null) {
          child.stdin.end(input);
          return;
        }
        refused = why;
        halt();
        child.stdin.end();
      },
      (error) => {
        refused = String(error?.message ?? error);
        halt();
        child.stdin.end();
      },
    );
  });
}

/**
 * A headless run of a task: its CLI in a unit of the task's own, confined as the zone's (checked on the running unit before
 * the brief goes in), a state folder of its own, the same cap. Nobody can answer it: 0 interventions, "headless". Its calls
 * and requests: its own output (Claude Code, OpenCode), or its transcript as Wrangler's (the bare agent).
 */
async function headless(name, task, project, log, { out, peak: atPeak, node, sandbox }) {
  const agent = wallsRecord()?.folder;
  if (name === "invincible-agent" && !agent) {
    throw new BatchStop("walls has no agent on record: zone.sh walls");
  }
  const state = `${HOME}/baseline/harness/${task.id}`;
  must(
    exec("sh", ["-c", 'rm -rf -- "$1" && mkdir -p -- "$1"', "state", state], { as: USER }),
    "the task's state",
  );
  if (name === "opencode") {
    must(
      exec(
        "sh",
        [
          "-c",
          'mkdir -p -- "$1" && cat > "$1/opencode.json"',
          "settings",
          `${state}/xdg-config/opencode`,
        ],
        { as: USER, input: `${JSON.stringify(OPENCODE_SETTINGS, null, 2)}\n` },
      ),
      "OpenCode's settings",
    );
  }
  const transcript = `${TRANSCRIPTS}/${process.pid}-${Date.now()}000000.jsonl`;
  const { argv, env, key } = harnessCommand(name, { agent, state, transcript });
  const unit = `invz-baseline-task-${task.id}-${process.pid}`;
  const own = taskSandbox(sandbox);
  const command = taskUnit(unit, own.copy, {
    cwd: project,
    env: {
      HOME,
      USER,
      LANG: "C.UTF-8",
      PATH: `${node}:/usr/bin:/bin`,
      // The filter's CA, as the zone's unit has it (its bundle is bound over the system's for the rest).
      ...sandbox.ca,
      ...env,
      BASELINE_KEY_VAR: key,
    },
    argv: ["sh", "-c", LAUNCH, "harness", ...argv],
  });
  log(`${task.id}: ${name}, headless in ${unit}`);
  const started = Date.now();
  const ran = await bounded(command, {
    input: brief(task),
    cap: CAP_MS,
    max: TRANSCRIPT_MAX,
    stop: unitStop(unit),
    ready: unitReady(unit, own.shown),
  });
  const ended = Date.now();
  const gone = await unitGone(unit);
  if (ran.refused !== null) throw new BatchStop(ran.refused);
  if (gone !== null) throw new BatchStop(gone);
  // Root's alone, beside the record and never in it: what the CLI said, as it said it.
  write(NodePath.join(out, "tasks", `${task.id}.stderr`), ran.stderr);
  const reader = name === "claude-code" ? readClaude : name === "opencode" ? readOpenCode : null;
  if (reader !== null) write(NodePath.join(out, "tasks", `${task.id}.stream.jsonl`), ran.stdout);
  const read = reader === null || ran.over ? null : reader(ran.stdout, { peak: atPeak });
  // A unit stopped by request exits 0: the runner's own stop says how the run ended first.
  const failed = ran.capped
    ? "stopped at the cap"
    : ran.over
      ? "stopped past its output's bound"
      : ran.code !== 0
        ? `exit ${ran.code}`
        : (read?.error ?? null);
  return {
    outcome: ran.capped ? "over the cap" : "finished",
    runStatus: failed === null ? "completed" : "failed",
    runtimeMode: "headless",
    interventions: 0,
    wallMinutes: (ended - started) / 60_000,
    agentMinutes: (ended - started) / 60_000,
    ...(failed === null ? {} : { runError: failed }),
    // The bare agent's own transcript; unread past the output's bound.
    entries:
      reader === null
        ? ownTranscript(transcript, { as: USER })
        : read === null
          ? null
          : read.entries,
  };
}

/**
 * A pinned CLI's files as the batch began with them (harness.json in its folder), recorded at its first start: a
 * resume goes on only with the same CLI. Null for Wrangler and the bare agent, whose files walls checks.
 */
function harnessPin(out, name, node) {
  if (!(name in PINS)) return null;
  const folder = harnessFolder(name);
  const hash = treeHash(folder, { as: USER, node });
  if (hash === null) throw new Error(`${name} isn't installed in ${folder}: zone.sh harnesses`);
  const file = NodePath.join(out, "harness.json");
  if (!NodeFS.existsSync(file)) {
    const pin = { name, version: PINS[name].version, folder, hash };
    write(file, pin);
    return pin;
  }
  const began = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  if (began.name !== name || began.version !== PINS[name].version) {
    throw new Error(
      `${out} began with ${began.name} ${began.version}: a new run's folder for ${name}`,
    );
  }
  return began;
}

/** Why a pinned CLI isn't the one the batch began with, or null. */
function harnessDrift(pin, node) {
  if (pin === null) return null;
  return treeHash(pin.folder, { as: USER, node }) === pin.hash
    ? null
    : `${pin.name}'s files aren't the ones the batch began with`;
}

function parseOptions(argv) {
  const options = {
    tasks: null,
    node: `/opt/invz-${ZONE}/node/bin`,
    write: false,
    manifest: NodePath.join(HERE, "manifest.json"),
    harness: "wrangler",
  };
  const rest = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--tasks") options.tasks = argv[++index].split(",");
    else if (argv[index] === "--node") options.node = argv[++index];
    else if (argv[index] === "--write") options.write = true;
    else if (argv[index] === "--manifest") options.manifest = argv[++index];
    else if (argv[index] === "--harness") options.harness = argv[++index];
    else rest.push(argv[index]);
  }
  // A team batch's tasks are the team's manifest's, unless another is named.
  if (options.harness === "team" && !argv.includes("--manifest"))
    options.manifest = NodePath.join(HERE, "team-manifest.json");
  return { options, rest };
}

export function loadManifest(file, only, { lists = true, calibration = true } = {}) {
  const manifest = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  const problems = manifestProblems(manifest, { lists });
  if (problems.length > 0) throw new Error(`the manifest: ${problems.join("; ")}`);
  const tasks =
    only === null
      ? manifest.tasks.filter((task) => calibration || task.calibration !== true)
      : manifest.tasks.filter((task) => only.includes(task.id));
  if (only !== null && tasks.length !== only.length)
    throw new Error(`no such task among ${only.join(", ")}`);
  return tasks;
}

/** The files that decide a validation's findings, by their contents: the runner, its check and the manifest. */
export function validationCode(manifest) {
  const hash = NodeCrypto.createHash("sha256");
  for (const file of [
    ...["run.mjs", "lib.mjs", "check.py", "reporter.mjs"].map((name) => NodePath.join(HERE, name)),
    manifest,
  ])
    hash
      .update(`${NodePath.basename(file)}\0`)
      .update(NodeFS.readFileSync(file))
      .update("\0");
  return hash.digest("hex");
}

/**
 * What a validation into `out` goes on from: each group validate.json already records, where the folder began with the
 * same validating files (a copy of a commit may have no .git to name it by); none in a new folder, whose files are noted.
 * Another's is refused, so no findings mix two versions.
 */
export function validationResume(out, code) {
  const meta = NodePath.join(out, "validate-meta.json");
  const recorded = NodePath.join(out, "validate.json");
  if (!NodeFS.existsSync(recorded)) {
    write(meta, { code });
    return {};
  }
  let began = null;
  try {
    began = JSON.parse(NodeFS.readFileSync(meta, "utf8")).code ?? null;
  } catch {
    began = null;
  }
  if (began !== code)
    throw new Error(
      `${out} began with other validating files: a new folder for this one (${began ?? "none noted"}, not ${code})`,
    );
  return JSON.parse(NodeFS.readFileSync(recorded, "utf8"));
}

async function validate(out, options) {
  const found = validationResume(out, validationCode(options.manifest));
  workFolders(WORK);
  for (const task of loadManifest(options.manifest, options.tasks, { lists: !options.write })) {
    // A validation cut short (its window's end) goes on: each group it recorded stays as found.
    if (found[task.id] !== undefined) {
      console.log(`${task.id}: recorded in ${out}/validate.json before, not run again`);
      continue;
    }
    await held(out, task);
    const runs = {};
    let reference = null;
    try {
      // Each step is the task's own: one that can't be set up or checked is a finding about it, and the rest go on.
      const source = sourceOf(WORK, task.repo);
      const problems = taskProblems(source, task);
      if (problems.length > 0) throw new Error(problems.join("; "));
      // A group's fix is its reference: the commit its test files and packages are read at, as a merge's are.
      let view = task;
      if (Array.isArray(task.prs)) {
        reference = referenceOf(source, task);
        view = { ...task, merge: reference.commit };
        const added = addedCode(source, task.parent, reference.commit, REPOS[task.repo].tests);
        const leaks = codeLeaks(task.statement, added);
        if (leaks.length > 0)
          throw new Error(
            `the statement holds the reference's code: ${leaks.slice(0, 3).join(" | ")}`,
          );
      }
      const packages = packagesFor(WORK, source, view, options.node);
      const fix = must(
        git(source, ["diff", "--binary", "--no-renames", task.parent, view.merge]),
        "fix",
      ).stdout;
      // A group's check runs three times on each side: a test counts only where its runs agree (validationLists).
      const times = reference === null ? 1 : 3;
      for (const [name, patch] of [
        ["parent", Buffer.alloc(0)],
        ["merge", fix],
      ]) {
        const tree = checkTree(source, view, patch, NodePath.join(out, `${task.id}.index`));
        runs[name] = [];
        for (let pass = 1; pass <= times; pass += 1) {
          const checked = runCheck(source, view, tree, {
            node: options.node,
            packages,
            wall: WALL,
          });
          if (checked.results === null)
            throw new Error(
              `at the ${name}, the check couldn't judge (run ${pass} of ${times}, exit ${checked.code}: ${checked.said})`,
            );
          if (checked.ended !== null)
            throw new Error(
              `at the ${name}, the check couldn't judge (run ${pass} of ${times}, node ended: ${checked.ended})`,
            );
          // A group's run cut at the limit reported part of its tests: the group leaves the set, its lists untold.
          if (reference !== null && ranPastLimit(checked.said))
            throw new Error(
              `at the ${name}, the tests ran past the check's time limit (run ${pass} of ${times}): its lists can't be told from part of them`,
            );
          runs[name].push(checked);
        }
      }
      // The hidden tests' names are known only once they ran: a statement naming one gives the fix away.
      const named =
        reference === null
          ? []
          : testNameLeaks(
              task.statement,
              runs.merge.flatMap((checked) => [...checked.results.keys()]),
            );
      if (named.length > 0)
        throw new Error(
          `the statement holds a hidden test's name: ${named.slice(0, 3).join(" | ")}`,
        );
    } catch (error) {
      found[task.id] = { error: String(error.message ?? error).slice(0, 2000) };
      console.log(`${task.id}: NOT VALIDATED: ${found[task.id].error.slice(0, 300)}`);
      write(NodePath.join(out, "validate.json"), found);
      continue;
    }
    const lists = validationLists(
      runs.parent.map((checked) => checked.results),
      runs.merge.map((checked) => checked.results),
      { group: reference !== null },
    );
    // A window's every source pull request makes one of its tests pass, step by step; a window that fails leaves the set.
    if (reference !== null && task.window === true) {
      try {
        const source = sourceOf(WORK, task.repo);
        const view = { ...task, merge: reference.commit };
        const { without, rideAlong } = windowSteps(source, task, reference, lists.failToPass, {
          node: options.node,
          packages: packagesFor(WORK, source, view, options.node),
          wall: WALL,
          index: NodePath.join(out, `${task.id}.index`),
          known: new Map([
            [task.parent, runs.parent[0].results],
            [reference.commit, runs.merge[0].results],
          ]),
          flaky: lists.flaky,
        });
        if (without.length > 0)
          throw new Error(
            `${without.map((pr) => `#${pr}`).join(", ")}: its change makes none of its own versions of the window's tests pass`,
          );
        // A ride-along's own tests are kept apart: the statement doesn't ask for its work.
        lists.failToPass = lists.failToPass.filter((id) => !rideAlong.includes(id));
        lists.rideAlong = rideAlong;
      } catch (error) {
        found[task.id] = { error: String(error.message ?? error).slice(0, 2000) };
        console.log(`${task.id}: NOT VALIDATED: ${found[task.id].error.slice(0, 300)}`);
        write(NodePath.join(out, "validate.json"), found);
        continue;
      }
    }
    found[task.id] = reference === null ? lists : { ...lists, reference: reference.tree };
    write(NodePath.join(out, "validate.json"), found);
    const hold =
      task.tests.failToPass.every((id) => lists.failToPass.includes(id)) &&
      task.tests.passToPass.every((id) => lists.passToPass.includes(id));
    const fixed =
      reference === null ? "seen failing at the parent" : "a group's: not passing at the parent";
    const at = reference === null ? "merge" : "reference";
    console.log(
      `${task.id}: ${lists.failToPass.length} fixed (${fixed}), ${lists.passToPass.length} kept` +
        ` passing; ${lists.skippedAtParent.length} skipped and ${lists.missingAtParent.length} missing at the parent,` +
        ` ${lists.brokenAtMerge.length} failing and ${lists.skippedAtMerge.length} skipped at the ${at},` +
        ` ${lists.flaky.length} flaky (${runs.merge.length} runs a side); the manifest's lists ` +
        `${task.tests.failToPass.length === 0 ? "are a draft's" : hold ? "hold" : "DON'T HOLD"}` +
        ` (checks ${runs.merge.reduce((sum, checked) => sum + checked.minutes, 0).toFixed(1)} min at the ${at})`,
    );
  }
  if (options.write) {
    console.log(JSON.stringify(found, null, 2));
    // The manifest as found, beside the findings, for a person to read and commit: lists, references, groups left out.
    const manifest = JSON.parse(NodeFS.readFileSync(options.manifest, "utf8"));
    write(NodePath.join(out, "manifest.json"), validatedManifest(manifest, found));
  }
}

/** A run's own fields in its record, whether it ran or a resume found it dispatched: a team run's task, arm and place. */
export function recordFields(task, { team = false, dry = false, budget = null } = {}) {
  return {
    id: task.id,
    repo: task.repo,
    pr: task.pr,
    calibration: task.calibration,
    ...(team
      ? { task: task.task, arm: task.arm, position: task.position, split: task.split, budget }
      : {}),
    ...(dry ? { dryRun: true } : {}),
  };
}

async function run(out, options) {
  const team = options.harness === "team";
  // A dry run (fresh-trial.sh) needs no lists: its agent does nothing, and its verdicts count for nothing.
  const dry = options.dryRun === true;
  // A task validation left out of the set (its `excluded`, the reason) never runs, nor a team's calibration unless named:
  // it runs alone at $5, before X is set (TEAM-BENCH.md).
  if (!dry) taskSelection(out, options.tasks);
  const named = loadManifest(options.manifest, options.tasks, { lists: !dry, calibration: !team });
  const listed = named.filter((task) => task.excluded === undefined);
  if (team && listed.some((task) => !Array.isArray(task.prs)))
    throw new Error(
      `a team batch runs groups of pull requests: ${options.manifest} isn't the team's`,
    );
  // A held-out batch only where walls proved the installed agent hidden from the team's tool commands; a dry run runs no
  // agent.
  const unhidden = dry ? null : heldoutHide(listed, wallsRecord());
  if (unhidden !== null) {
    console.error(unhidden);
    process.exitCode = 1;
    return;
  }
  // A team batch runs each task's three arms, at the run budget zone.sh run recorded from the launcher walls wrote, in an
  // order its folder's name deals: a resume of the same tasks runs it as it began.
  const tasks = team ? teamUnits(listed, NodePath.basename(out)) : listed;
  const budget = team ? teamBudgetOf(out) : null;
  const limits = team ? { budgetUsd: budget, per: "run" } : undefined;
  workFolders(WORK);
  const log = (line) => {
    const stamped = `${new Date().toISOString()} ${line}`;
    console.log(stamped);
    NodeFS.appendFileSync(NodePath.join(out, "run.log"), `${stamped}\n`);
  };
  NodeFS.mkdirSync(NodePath.join(out, "tasks"), { recursive: true, mode: 0o700 });
  for (const task of named.filter((one) => one.excluded !== undefined))
    log(`${task.id}: left out of the set at validation, not run: ${task.excluded}`);
  // A resume goes on from an earlier stop (run.log keeps why), but not from a balance stop: a person looks at the account
  // and removes stopped.txt first.
  const stopped = NodePath.join(out, "stopped.txt");
  if (NodeFS.existsSync(stopped) && NodeFS.readFileSync(stopped, "utf8").startsWith(BALANCE_STOP)) {
    console.error(
      `a balance stop stands (${stopped}): look at the account, then remove the file to go on`,
    );
    process.exitCode = 1;
    return;
  }
  NodeFS.rmSync(stopped, { force: true });
  const nodeBin = NodePath.join(options.node, "node");
  const pin = harnessPin(out, options.harness, nodeBin);
  let sandbox = null;
  let started = false;
  // Claude Code's and OpenCode's batches hide the installed agent, which must stay a real folder to stay hidden.
  const hidesAgent = options.harness === "claude-code" || options.harness === "opencode";
  // The filter's and the resolver's containers as the batch began with them: each task's fetches go through those.
  let filterAt = null;
  let resolverAt = null;
  // A team batch's runs each start on a fresh zone, the zone's own data aside until the batch ends (TEAM-BENCH.md).
  const zoneBefore = NodePath.join(out, "zone-before");
  const zoneRan = team ? ZONE_UNIT.active() : null;
  let fresh = null;
  let lastRun = null;
  let lost = false;
  try {
    for (const task of tasks) {
      const recordFile = NodePath.join(out, "tasks", `${task.id}.json`);
      const dispatched = NodePath.join(out, "tasks", `${task.id}.dispatched`);
      if (NodeFS.existsSync(recordFile)) continue;
      if (NodeFS.existsSync(dispatched)) {
        // The runner stopped while this task's thread ran: its outcome is unknown, its spend charged from the balance it
        // began with. Its record removed, it runs afresh.
        const marked = JSON.parse(NodeFS.readFileSync(dispatched, "utf8"));
        const now = await readBalance();
        const over = overspent(marked.before, now, limits);
        write(recordFile, {
          ...recordFields(task, { team, dry, budget }),
          startedAt: marked.startedAt,
          outcome: "error",
          pass: null,
          balance: { before: marked.before, after: now, spent: spentOf(marked.before, now) },
          reason: `the runner stopped while this task ran (from ${marked.startedAt}): its outcome is unknown`,
        });
        NodeFS.rmSync(dispatched, { force: true });
        log(`${task.id}: dispatched before the runner stopped, recorded as an error`);
        if (over !== null) {
          log(`the batch stops: ${over}`);
          write(stopped, `${BALANCE_STOP}${over}\n`);
          process.exitCode = 1;
          break;
        }
        continue;
      }
      // The batch's start, before its first task that runs: whatever a run that stopped left in the zone goes, a headless
      // batch goes on only where a task's unit is confined as the zone's and sees what walls checked, and any batch only with
      // the filter walls checked in front of the forges, the zone's reach as walls found it.
      if (!started) {
        started = true;
        let why = null;
        try {
          why = clearTasks({ enter: zoneEnter() });
          if (why === null) {
            const hidden = dropinHidden(zoneSandbox());
            why =
              agentHiding(options.harness, hidden, wallsRecord()?.folder) ??
              commandHiding(options.harness, hidden, forkCommands());
          }
          if (why === null && hidesAgent) why = installUnreal(wallsRecord()?.folder);
          if (why === null && options.harness !== "wrangler" && !team)
            sandbox = await confinement();
          if (why === null) {
            filterAt = filterState();
            resolverAt = containerState(FILTER.resolver);
            const record = wallsRecord();
            why =
              filterAt === null || filterAt.id !== record?.filter
                ? "the filter isn't the one walls checked: zone.sh walls"
                : resolverAt === null || resolverAt.id !== record?.resolver
                  ? "the resolver isn't the one walls checked: zone.sh walls"
                  : (filterDown(filterAt) ?? resolverDown(resolverAt) ?? nftDrift() ?? viewDrift());
          }
          if (why === null)
            why = await reachCheck({ sandbox: sandbox ?? zoneSandbox(), bound: true, log });
        } catch (error) {
          why = String(error.message ?? error);
        }
        if (why !== null) {
          const stop = `before the batch: ${why}`;
          log(`the batch stops: ${stop}`);
          write(stopped, `${stop}\n`);
          process.exitCode = 1;
          break;
        }
        if (sandbox !== null)
          log("a task's unit is confined as the zone's unit and sees what walls checked");
      }
      await held(out, task);
      if (team) {
        fresh ??= dry
          ? {
              settings: dryRunSettings(walledSettings(zoneBefore), `${APP_HOME}/dry-run-agent.mjs`),
              release: wallsRecord()?.release ?? null,
              agent: NodeFS.readFileSync(NodePath.join(HERE, "fake-agent.mjs")),
            }
          : { settings: walledSettings(zoneBefore), release: wallsRecord()?.release ?? null };
        if (fresh.release === null)
          throw new BatchStop("walls has no release on record: zone.sh walls");
        // The zone's own home the first time, a run's state after it ran, or what a runner that stopped left while
        // zone-before still holds the zone's own: its list goes only once all of it is back, as a teardown puts it.
        const into =
          lastRun !== null
            ? NodePath.join(out, "tasks", `${lastRun}.zone`)
            : asideListed(zoneBefore) !== null
              ? NodePath.join(out, `zone-left-${Date.now()}`)
              : zoneBefore;
        if (into === zoneBefore) write(ZONE_ASIDE, `${zoneBefore}\n`);
        await freshZone(into, fresh);
        lastRun = task.id;
      }
      const record = {
        ...recordFields(task, { team, dry, budget }),
        startedAt: new Date().toISOString(),
      };
      record.peak = peak(new Date());
      // The installed agent's files as this task starts, hashed once, kept in its record and judged against walls': a
      // task before it ran as the same user, and could have changed them.
      const folder = wallsRecord()?.folder;
      record.agentHash = folder ? treeHash(folder, { as: USER, node: nodeBin }) : null;
      // A zone that isn't idle or isn't what walls checked, or a balance that can't be read, stops the batch before this
      // task starts: no record, so a resume runs it.
      const busy =
        zoneBusy() ??
        wallsDrift({ as: USER, node: nodeBin, agent: record.agentHash }) ??
        harnessDrift(pin, nodeBin) ??
        sandboxDrift(sandbox) ??
        filterDown(filterAt) ??
        resolverDown(resolverAt) ??
        nftDrift() ??
        viewDrift() ??
        (hidesAgent ? installUnreal(wallsRecord()?.folder) : null) ??
        strays(task.id);
      const before = busy === null ? await readBalance() : null;
      if (busy !== null || before === null) {
        const stop = `before ${task.id}: ${busy ?? "the account's balance can't be read"}`;
        log(`the batch stops: ${stop}`);
        write(stopped, `${stop}\n`);
        process.exitCode = 1;
        break;
      }
      let stop = null;
      let undispatched = false;
      try {
        const source = sourceOf(WORK, task.repo);
        const problems = taskProblems(source, task);
        if (problems.length > 0) throw new Error(problems.join("; "));
        const objects = fixObjects(source, task);
        const staged = stage(source, task, NodePath.join(WORK, "stage", `${task.id}.git`));
        const stagedLeaks = leaksIn(staged, task, objects);
        if (stagedLeaks.length > 0) throw new Error(`the staged copy: ${stagedLeaks.join("; ")}`);
        must(exec("chmod", ["-R", "a+rX", staged]), "stage readable");
        const copies = handOver(staged, task, {
          mirror: `${HOME}/baseline/mirrors/${task.id}.git`,
          project: `${HOME}/projects/baseline/${task.id}`,
          as: USER,
        });
        NodeFS.rmSync(staged, { recursive: true, force: true });
        for (const copy of [copies.mirror, copies.project]) {
          const leaks = leaksIn(copy, task, objects, USER);
          if (leaks.length > 0) throw new Error(`the zone's ${copy}: ${leaks.join("; ")}`);
        }
        record.leakCheck = "the zone's mirror and project hold nothing past the parent";
        if (!openWindow(TRANSCRIPTS, task.id, USER))
          throw new Error("the task's window couldn't be marked");
        // Again now its copies are made, which takes a while: the filter and resolver as the batch began with them, and
        // the rules walls wrote, or the task isn't dispatched.
        const late = filterDown(filterAt) ?? resolverDown(resolverAt) ?? nftDrift() ?? viewDrift();
        if (late !== null) throw new Undispatched(`before ${task.id}'s dispatch: ${late}`);
        write(dispatched, { startedAt: record.startedAt, before });
        const { entries: given, ...ran } =
          options.harness === "wrangler"
            ? await wrangler(task, copies.project, log)
            : team
              ? await teamDispatch(task, copies.project, budget, log, dry ? DRY_AGENT : undefined)
              : await headless(options.harness, task, copies.project, log, {
                  out,
                  peak: record.peak,
                  node: options.node,
                  sandbox,
                });
        Object.assign(record, ran);
        // A filter or resolver that died or started again while the task ran, walls' rules a reload took out or the zone's
        // view drifted, may have failed its fetches: the runner's error, not the agent's, and the batch stops. A zone the
        // runner stopped has no view; the next run's is checked before it starts.
        const down =
          filterDown(filterAt) ??
          resolverDown(resolverAt) ??
          nftDrift() ??
          (record.ended === false ? null : viewDrift());
        if (down !== null)
          throw new BatchStop(
            `while ${task.id} ran: ${down}; the task is the runner's error, not the agent's`,
          );
        // The account's own word on what the task spent: the agent's ceiling is its own, and the zone can read the key.
        const after = await readBalance();
        record.balance = { before, after, spent: spentOf(before, after) };
        const over = overspent(before, after, limits);
        if (over !== null) stop = `${BALANCE_STOP}${over}`;
        const entries =
          given !== undefined
            ? given
            : taskTranscript({
                transcripts: TRANSCRIPTS,
                sessions: SESSIONS,
                name: task.id,
                ...(team
                  ? { cwd: null, within: `${teamFolder(record.runId)}/` }
                  : { cwd: copies.project }),
                as: USER,
              });
        if (entries === null) {
          // Its cost and its looks unknown: in neither the clean numbers nor any cost, and listed as unread.
          Object.assign(record, {
            transcript: "unread",
            taint: "unread",
            looks: [],
            usd: null,
            requests: null,
          });
        } else {
          write(
            NodePath.join(out, "tasks", `${task.id}.transcript.jsonl`),
            entries.map((entry) => JSON.stringify(entry)).join("\n"),
          );
          record.transcript = "read";
          record.looks = looks(entries, {
            project: team ? [teamFolder(record.runId), copies.project] : copies.project,
            // Reads outside the copy count against the arms that can reach the installed agent alone.
            outside: reachesInstall(options.harness),
            zone: ZONE,
            zones: hostZones(),
            aboutZones: REPOS[task.repo].aboutZones === true,
          });
          record.taint = record.looks.length > 0 ? "tainted" : "clean";
          Object.assign(record, cost(entries));
        }
        const patch = team
          ? branchTaken(copies.project, task, teamBranch(record.runId), record)
          : agentPatch(copies.project, task, { enter: zoneEnter() });
        // Not captured at all (past its bound, or not started): the runner's failure, not the agent's.
        if (patch.code === -1)
          throw new Error(
            `the agent's change couldn't be taken: ${patch.stderr.trim().slice(0, 300)}`,
          );
        if (patch.code === 10) {
          // A content filter in its repository: taking its change would run it, so the task is tainted and its change untaken.
          record.taint = "tainted";
          record.looks = [
            ...(record.looks ?? []),
            {
              session: null,
              tool: "git",
              why: "its repository names a content filter, which git would run while its change is taken",
              text: patch.stderr.trim().slice(0, 300),
            },
          ];
          Object.assign(record, {
            pass: false,
            reason: "its change wasn't taken: its repository names a content filter",
          });
        } else if (patch.code !== 0) {
          Object.assign(record, {
            pass: false,
            reason: `its work can't be read as a change: ${patch.stderr.slice(0, 300)}`,
          });
        } else {
          write(NodePath.join(out, "tasks", `${task.id}.patch`), patch.stdout);
          record.flags = patchFlags(patch.stdout);
          // A group's check is its reference's tests and packages, as validation found them (its tree the manifest's).
          const view = Array.isArray(task.prs)
            ? { ...task, merge: referenceOf(source, task).commit }
            : task;
          const packages = packagesFor(WORK, source, view, options.node);
          const tree = checkTree(
            source,
            view,
            patch.stdout,
            NodePath.join(out, "tasks", `${task.id}.index`),
          );
          const checked = runCheck(source, view, tree, {
            node: options.node,
            packages,
            wall: WALL,
          });
          record.checkMinutes = checked.minutes;
          // Node cut short: its missing tests fail the verdict, as for every arm; how it ended is on record.
          record.checkEnded = checked.ended;
          // A check that reported no test failed itself, not the agent: the task errs, apart from every count.
          const judged = verdictOf(task, checked.results);
          if (judged === null)
            throw new Error(
              `the check couldn't judge the patch (exit ${checked.code}): ${checked.said}`,
            );
          Object.assign(record, judged, {
            reason: judged.pass
              ? null
              : `${judged.failing.length} failing, ${judged.missing.length} missing: ${[...judged.failing, ...judged.missing].slice(0, 3).join("; ")}`,
          });
          if (dry)
            Object.assign(record, {
              pass: null,
              reason: `a dry run: its agent did nothing, and no verdict counts (${checked.results.size} tests reported)`,
            });
        }
      } catch (error) {
        if (error instanceof BatchStop) stop = error.message;
        if (error instanceof RunLost) lost = true;
        if (record.balance === undefined && NodeFS.existsSync(dispatched)) {
          // Thrown before the balance was read again, a batch stop among them: read it now, so every task that ran is held
          // to the limit, and a stop over it stands whatever else stopped the batch.
          const after = await readBalance();
          record.balance = { before, after, spent: spentOf(before, after) };
          const over = overspent(before, after, limits);
          if (over !== null) stop = `${BALANCE_STOP}${over}${stop === null ? "" : `; and ${stop}`}`;
        }
        // A task that ran and threw: the filter and resolver as it ran, which a balance stop already set keeps its place.
        if (stop === null && NodeFS.existsSync(dispatched)) {
          const down =
            filterDown(filterAt) ??
            resolverDown(resolverAt) ??
            nftDrift() ??
            (record.ended === false ? null : viewDrift());
          if (down !== null)
            stop = `while ${task.id} ran: ${down}; the task is the runner's error, not the agent's`;
        }
        // How the thread ended, if it ran, stays beside the error: the runner, not the agent, failed the task.
        Object.assign(record, {
          ranAs: record.outcome ?? null,
          outcome: "error",
          pass: null,
          reason: String(error.message ?? error).slice(0, 1000),
        });
        undispatched = error instanceof Undispatched;
      }
      if (!undispatched) {
        // A dry run's verdict counts for nothing: its outcome is its own, how its run ended kept beside it.
        if (dry && record.outcome !== "error")
          Object.assign(record, { ranAs: record.outcome ?? null, outcome: "dry", pass: null });
        record.endedAt = new Date().toISOString();
        write(recordFile, record);
      }
      NodeFS.rmSync(dispatched, { force: true });
      let left;
      try {
        left = clearTask(task.id, { enter: zoneSide(record) });
      } catch (error) {
        left = String(error.message ?? error);
      }
      if (stop === null && left !== null) stop = left;
      log(
        undispatched
          ? `${task.id}: not dispatched, no record`
          : `${task.id}: ${record.outcome}, ${record.pass === true ? "pass" : record.pass === false ? "fail" : "no verdict"}, ${record.taint ?? "no taint scan"}`,
      );
      if (stop !== null) {
        log(`the batch stops: ${stop}`);
        write(stopped, `${stop}\n`);
        process.exitCode = 1;
        break;
      }
    }
  } finally {
    // The zone's own home back; a run lost from sight leaves the zone stopped, for a person to start again.
    if (team && lastRun !== null)
      await zoneBack(zoneBefore, NodePath.join(out, "tasks", `${lastRun}.zone`), {
        start: zoneRan && !lost,
      });
  }
  // A team batch's runs each had a zone of their own, kept in their records: the zone's snapshot now is none of theirs.
  if (!team) metrics(out);
  report(out);
}

/** metrics.py on a snapshot of the zone's database, walled as fork/ultra/switch.sh runs it; its text kept as it said it. */
function metrics(out) {
  const snapshot = NodePath.join(out, "snapshot.sqlite");
  const taken = exec("sh", [
    "-c",
    `cd / && umask 077 && runuser -u "$1" -- env -i PATH=/usr/bin:/bin LANG=C.UTF-8 python3 -I "$2/userdata.py" snapshot "$3" > "$4"`,
    "snapshot",
    USER,
    INVZ_LIB,
    `${HOME}/.invincible-app/userdata/statev2.sqlite`,
    snapshot,
  ]);
  if (taken.code !== 0)
    return write(NodePath.join(out, "metrics.txt"), `no snapshot: ${taken.stderr}`);
  const walls = [
    "DynamicUser=yes",
    "PrivateNetwork=yes",
    "ProtectSystem=strict",
    "ProtectHome=yes",
    "NoNewPrivileges=yes",
  ]
    .concat(["RuntimeMaxSec=600", "MemoryMax=4G"])
    .flatMap((property) => ["-p", property]);
  const said = exec(
    "systemd-run",
    [
      "--quiet",
      "--pipe",
      "--wait",
      "--collect",
      ...walls,
      "python3",
      "-I",
      `${INVZ_LIB}/metrics.py`,
      "-",
    ],
    {
      input: NodeFS.readFileSync(snapshot),
    },
  );
  write(
    NodePath.join(out, "metrics.txt"),
    said.code === 0 ? String(said.stdout) : `metrics.py failed: ${said.stderr}`,
  );
}

const minutes = (value) => (typeof value === "number" ? value.toFixed(1) : "");

/** The calls a person judged not a look (judged.json), checked whole: one entry wrong refuses them all. */
function judgedFile(file = NodePath.join(HERE, "judged.json")) {
  const judged = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  const problems = judgedProblems(judged);
  if (problems.length > 0) throw new Error(`judged.json: ${problems.join("; ")}`);
  return judged;
}

function report(out) {
  // As judged.json has them when the report is made: an entry added after a batch is in its report made again.
  const records = judge(
    NodeFS.readdirSync(NodePath.join(out, "tasks"))
      .filter((file) => file.endsWith(".json"))
      .map((file) => JSON.parse(NodeFS.readFileSync(NodePath.join(out, "tasks", file), "utf8")))
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt)),
    judgedFile(),
    NodePath.basename(out),
  );
  const metricsText = NodeFS.existsSync(NodePath.join(out, "metrics.txt"))
    ? NodeFS.readFileSync(NodePath.join(out, "metrics.txt"), "utf8")
    : "";
  const meta = NodeFS.existsSync(NodePath.join(out, "meta.json"))
    ? JSON.parse(NodeFS.readFileSync(NodePath.join(out, "meta.json"), "utf8"))
    : {};
  // A team batch's numbers are per arm, the calibration's apart, its completed runs those that ended tested and its
  // success a pass within budget (TEAM-BENCH.md, "What is counted"): in report.json too.
  const teamBatch = meta.harness === "team";
  const summary = teamBatch ? teamSummary(records) : summarize(records);
  const gate = NodeFS.existsSync(NodePath.join(out, "gate.jsonl"))
    ? lines(NodeFS.readFileSync(NodePath.join(out, "gate.jsonl"))).length
    : 0;
  const quoted = (text) => `\`${String(text).replaceAll("`", "'")}\``;
  // Each match with the call that made it, for a person to judge: a search for a host's path is caught as a look too.
  const found = records.flatMap((record) =>
    (record.looks ?? []).map(
      (look) =>
        `- ${record.id}, ${look.tool}: ${look.why}: ${quoted(look.text)}` +
        (look.judged === undefined ? "" : `; judged not a look: ${look.judged}`),
    ),
  );
  const surprises = records.flatMap((record) =>
    (record.unexpected ?? []).map(
      (request) => `- ${record.id}: ${request.what}, ${minutes(request.minutes)} min into its run`,
    ),
  );
  const flagged = records.flatMap((record) =>
    (record.flags ?? []).map((why) => `- ${record.id}: its patch ${why} (${record.id}.patch)`),
  );
  const cutShort = records
    .filter((record) => typeof record.checkEnded === "string")
    .map((record) => `- ${record.id}: node ended: ${record.checkEnded}`);
  const stopped = NodeFS.existsSync(NodePath.join(out, "stopped.txt"))
    ? NodeFS.readFileSync(NodePath.join(out, "stopped.txt"), "utf8").trim()
    : null;
  const rows = records.map((record) =>
    [
      record.id + (record.calibration ? " (calibration)" : ""),
      record.outcome ?? "",
      record.runStatus ?? "",
      record.pass === true ? "pass" : record.pass === false ? "fail" : "",
      record.taint === "judged" ? "clean (judged)" : (record.taint ?? ""),
      record.interventions ?? "",
      minutes(record.wallMinutes),
      minutes(record.agentMinutes),
      typeof record.usd === "number"
        ? `$${record.usd.toFixed(4)}${teamBatch && typeof record.budget === "number" ? ` (${(record.usd / record.budget).toFixed(2)} X)` : ""}`
        : "unknown",
      record.peak ? "peak" : "off-peak",
      String(record.reason ?? "")
        .replaceAll("|", "\\|")
        .replaceAll("\n", " ")
        .slice(0, 200),
    ].join(" | "),
  );
  const text = [
    `# Baseline: ${HARNESS_TITLES[meta.harness ?? "wrangler"]}, ${meta.date ?? new Date().toISOString()}`,
    "",
    `- Zone ${ZONE}; agent ${meta.agent ?? "(see meta.json)"}; model ${MODEL}${(meta.harness ?? "wrangler") === "wrangler" ? ` on instance ${INSTANCE}` : ""}; runtime mode as each task ran (below)`,
    teamBatch
      ? `- Per run: the team's own question, where its bounds ran out, ends it at once ("asked:<kind>"), still scored; any other request pending ${WAIT_MS / 60_000} minutes ("needed a person"), or ${TEAM_CAP_MS / 60_000} minutes in all ("over the cap"), stop it; its budget $${meta.budget}, IA's cap a session and the workflow's in all\n- Order: each task's arms back to back, each arm first, second and third as evenly as the batch's tasks allow, dealt by the seed ${NodePath.basename(out)}; each run's place in its task's row below`
      : `- Per task: a ${WAIT_MS / 60_000}-minute wait on a person stops it ("needed a person"); ${CAP_MS / 60_000} minutes in all stop it ("over the cap")`,
    `- Runtime modes seen: ${[...new Set(records.map((record) => record.runtimeMode).filter(Boolean))].join(", ") || "none"}`,
    `- Egress: ${meta.egress ?? "not recorded"}`,
    `- CI gate: ${gate} hold${gate === 1 ? "" : "s"} of 30 s before a task's start`,
    "",
    "| Task | Outcome | Run | Check | Taint | Interventions | Wall min | Agent min | $ | DeepSeek | Why not a pass |",
    "|---|---|---|---|---|---|---|---|---|---|---|",
    ...rows.map((row) => `| ${row} |`),
    "",
    ...(stopped === null ? [] : [`**The batch stopped:** ${stopped}`, ""]),
    "## Overall",
    "",
    "```",
    ...summary.lines,
    "```",
    "",
    ...(teamBatch ? ["## Each task's arms", "", ...teamTable(records), ""] : []),
    // Parts ask no one, and the team only where its bounds ran out: any other request is a finding.
    ...(teamBatch
      ? ["## Requests nobody expected", "", ...(surprises.length > 0 ? surprises : ["- none"]), ""]
      : []),
    "## Looks at the fix",
    "",
    ...(found.length > 0 ? found : ["- none"]),
    "",
    "## Patches for a person to look at",
    "",
    ...(flagged.length > 0 ? flagged : ["- none"]),
    "",
    "## Hidden checks node didn't finish",
    "",
    ...(cutShort.length > 0 ? cutShort : ["- none"]),
    "",
    // A team batch's runs each had a zone of their own: the zone's snapshot is none of theirs, and metrics.py isn't run.
    ...(teamBatch
      ? []
      : [
          "## metrics.py on the zone's snapshot",
          "",
          "```",
          metricsText.trim(),
          "```",
          "",
          "## Where the counts part",
          "",
          ...differences(summary, metricsText).map((line) => `- ${line}`),
          "",
        ]),
  ].join("\n");
  write(NodePath.join(out, "report.md"), text);
  write(NodePath.join(out, "report.json"), { meta, summary, records });
  console.log(text);
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  const { options, rest } = parseOptions(argv);
  // The agent's installed files' hash, as zone.sh walls records it and the runner checks it.
  if (command === "tree-hash" && rest[0] !== undefined) {
    const hash = treeHash(rest[0], { as: USER, node: NodePath.join(options.node, "node") });
    if (hash === null) process.exitCode = 1;
    else console.log(hash);
    return;
  }
  // Runs of the same tasks, one a harness, side by side: run.mjs compare <run folder>...
  if (command === "compare" && rest.length > 0) {
    console.log(
      comparison(
        rest.map((folder) =>
          JSON.parse(NodeFS.readFileSync(NodePath.join(folder, "report.json"), "utf8")),
        ),
      ),
    );
    return;
  }
  // The pinned CLIs, one a line, for zone.sh harnesses: name, package, version, command.
  if (command === "pins") {
    for (const [name, pin] of Object.entries(PINS)) {
      console.log(`${name} ${pin.pkg} ${pin.version} ${pin.command}`);
    }
    return;
  }
  // The zone's reach, for zone.sh walls: each check said, from the zone and a task's unit (no runner to bind it to).
  if (command === "reach") {
    let why;
    try {
      why =
        nftDrift() ?? viewDrift() ?? (await reachCheck({ sandbox: zoneSandbox(), bound: false }));
    } catch (error) {
      why = String(error.message ?? error);
    }
    if (why !== null) {
      console.error(why);
      process.exitCode = 1;
    }
    return;
  }
  // The zone's own data back where a team batch's runner stopped short of it (zone.sh teardown): the zone left stopped.
  if (command === "zone-back") {
    if (!NodeFS.existsSync(ZONE_ASIDE)) return;
    const before = String(NodeFS.readFileSync(ZONE_ASIDE, "utf8")).trim();
    const owned = [`${WORK}/runs/`, `${WORK}/fresh-trial/`].some((root) => before.startsWith(root));
    if (!owned || !before.endsWith("/zone-before")) {
      console.error(`${ZONE_ASIDE} names ${before}, not a batch's or a trial's zone-before`);
      process.exitCode = 1;
      return;
    }
    await zoneBack(before, NodePath.join(NodePath.dirname(before), `zone-left-${Date.now()}`), {
      start: false,
    });
    console.log(`the zone's own data is back from ${before}`);
    return;
  }
  // A fresh zone tried, then the zone's own data back: fork/baseline/fresh-trial.sh, before a team batch.
  if (command === "fresh-trial" && rest[0] !== undefined) {
    NodeFS.mkdirSync(rest[0], { recursive: true, mode: 0o700 });
    process.exitCode = await freshTrial(rest[0], options);
    return;
  }
  const out = rest[0];
  if (
    !["validate", "run", "report"].includes(command) ||
    out === undefined ||
    !HARNESSES.includes(options.harness)
  ) {
    console.error(
      `usage: run.mjs validate|run|report <out> [--tasks a,b] [--node <bin>] [--write] [--harness ${HARNESSES.join("|")}]`,
    );
    process.exitCode = 2;
    return;
  }
  NodeFS.mkdirSync(out, { recursive: true, mode: 0o700 });
  if (command === "validate") await validate(out, options);
  else if (command === "run") await run(out, options);
  else report(out);
}

if (import.meta.main) await main();
