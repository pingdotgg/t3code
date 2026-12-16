// Run: node --test fork/baseline/check.test.ts
// The baseline's runner against real repositories (fork/baseline/run.mjs): the copies an agent gets hold nothing past the
// task's parent, and the hidden check judges the agent's change with the merge's tests laid over it, whatever the agent
// did to them. As the current user, without systemd's walls: on Ultra the same check runs inside them.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeDgram from "node:dgram";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { uncappedAgent } from "../workflows/lib/team.mjs";

import * as Run from "./run.mjs";
import {
  agentHiding,
  heldoutHide,
  dryRunSettings,
  homeAside,
  putBack,
  setAside,
  branchPatch,
  commandHiding,
  forkCommands,
  freshSettingsHold,
  freshTrial,
  agentPatch,
  asCommand,
  bounded,
  CA_VARIABLES,
  caEnv,
  FILTER,
  filterDown,
  hiding,
  reachClients,
  reachPlan,
  reachSaid,
  reachVerdict,
  clearTask,
  clearTasks,
  confinedAs,
  dropinLines,
  checkTree,
  fixObjects,
  handOver,
  harnessCommand,
  HARNESSES,
  hostZones,
  LAUNCH,
  LOOPBACK,
  loopbackExpected,
  OPENCODE_SETTINGS,
  parseTranscript,
  parseShow,
  probeVerdict,
  sandboxCopy,
  strayCopies,
  leaksIn,
  loadManifest,
  runCheck,
  stage,
  taskProblems,
  referenceOf,
  windowSteps,
  addedCode,
  openWindow,
  ownTranscript,
  readBalance,
  recordFields,
  taskTranscript,
  taskUnit,
  treeHash,
  taskSelection,
  teamBudgetOf,
  teamFolder,
  teamRun,
  wallsDrift,
  zoneBack,
  zoneSettings,
  wallsExpected,
  write,
  dropinHidden,
  githubNames,
  installPath,
  installUnreal,
  outsideRanges,
  rangeList,
  resolverDown,
  rulesMissing,
  TASK_HIDDEN,
  taskSandbox,
  viewProblems,
  ZONE_OWN,
  ZONE_SANDBOX,
  ranPastLimit,
  validationCode,
  validationResume,
} from "./run.mjs";
import { cost, looks } from "./lib.mjs";

const NODE = NodePath.dirname(process.execPath);
const ADD_BROKEN = "export const add = (a, b) => a - b;\n";
const ADD_FIXED = "export const add = (a, b) => a + b;\n";
const TEST_BEFORE = 'import { test } from "node:test";\ntest("loads", () => {});\n';
const TEST_AFTER =
  'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { add } from "./add.mjs";\n' +
  'test("loads", () => {});\ntest("adds", () => assert.equal(add(2, 2), 4));\n';

function sh(cwd, ...args) {
  const said = NodeChildProcess.spawnSync(args[0], args.slice(1), {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@invalid",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  });
  NodeAssert.equal(said.status, 0, `${args.join(" ")}: ${said.stderr}`);
  return said.stdout.trim();
}

/** A repository's history: older, the parent, the merge (the fix and its test), and a later commit, tagged. */
function history(root) {
  const work = NodePath.join(root, "work");
  NodeFS.mkdirSync(NodePath.join(work, "lib"), { recursive: true });
  sh(work, "git", "init", "--quiet", "--initial-branch=main");
  const commit = (files, message, date) => {
    for (const [file, text] of Object.entries(files))
      NodeFS.writeFileSync(NodePath.join(work, file), text);
    sh(work, "git", "add", "-A");
    sh(
      work,
      "env",
      `GIT_COMMITTER_DATE=${date}`,
      `GIT_AUTHOR_DATE=${date}`,
      "git",
      "commit",
      "--quiet",
      "-m",
      message,
    );
    return sh(work, "git", "rev-parse", "HEAD");
  };
  const older = commit({ "README.md": "add\n" }, "older", "2026-12-06T01:00:00Z");
  const parent = commit(
    { "lib/add.mjs": ADD_BROKEN, "lib/add.test.mjs": TEST_BEFORE },
    "parent",
    "2026-12-06T02:00:00Z",
  );
  const merge = commit(
    { "lib/add.mjs": ADD_FIXED, "lib/add.test.mjs": TEST_AFTER },
    "the fix",
    "2026-12-06T03:00:00Z",
  );
  commit({ "README.md": "add, fixed\n" }, "later", "2026-12-06T04:00:00Z");
  sh(work, "git", "tag", "v1");
  const source = NodePath.join(root, "source.git");
  sh(root, "git", "clone", "--quiet", "--bare", "--no-local", work, source);
  return { source, older, parent, merge };
}

function fixture(t, repo = "invincible-agent") {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-"));
  t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const { source, older, parent, merge } = history(root);
  const task = {
    id: "t1",
    repo,
    parent,
    merge,
    parentTime: "2026-12-06T02:00:00Z",
    tests: {
      files: ["lib/add.test.mjs"],
      failToPass: ["lib/add.test.mjs > adds"],
      passToPass: ["lib/add.test.mjs > loads"],
    },
  };
  return { root, source, older, task };
}

NodeTest.test(
  "the agent's copies hold the parent's history and nothing after it; a plain clone is caught",
  (t) => {
    const { root, source, older, task } = fixture(t);
    NodeAssert.deepEqual(taskProblems(source, task), []);
    NodeAssert.deepEqual(taskProblems(source, { ...task, parentTime: "2026-12-06T02:00:01Z" }), [
      "parentTime is 2026-12-06T02:00:01Z, the parent's 2026-12-06T02:00:00Z",
    ]);
    const objects = fixObjects(source, task);
    NodeAssert.deepEqual(
      objects.map((object) => object.name),
      [
        "the merge commit",
        "the merge's tree",
        "lib/add.mjs as the fix left it",
        "lib/add.test.mjs as the fix left it",
      ],
    );
    const staged = stage(source, task, NodePath.join(root, "stage.git"));
    NodeAssert.deepEqual(leaksIn(staged, task, objects), []);
    NodeAssert.equal(sh(staged, "git", "tag", "--list"), "");
    NodeAssert.equal(sh(staged, "git", "remote"), "");
    NodeAssert.equal(sh(staged, "git", "rev-list", "--all"), `${task.parent}\n${older}`);
    const copies = handOver(staged, task, {
      mirror: NodePath.join(root, "zone/mirror.git"),
      project: NodePath.join(root, "zone/project"),
    });
    for (const copy of [copies.mirror, copies.project])
      NodeAssert.deepEqual(leaksIn(copy, task, objects), []);
    NodeAssert.equal(sh(copies.project, "git", "branch", "--show-current"), "baseline/t1");
    NodeAssert.equal(sh(copies.project, "git", "rev-parse", "HEAD"), task.parent);
    // Branching from source.git's own branch wouldn't do: the source's every ref and tag would come too.
    const naive = NodePath.join(root, "naive.git");
    sh(root, "git", "clone", "--quiet", "--bare", "--no-local", source, naive);
    NodeAssert.deepEqual(
      leaksIn(naive, task, objects).map((problem) => problem.replace(/[0-9a-f]{40}/gu, "<id>")),
      [
        "commit <id> is past the parent",
        "commit <id> is past the parent",
        "the merge commit (<id>) is in reach",
        "the merge's tree (<id>) is in reach",
        "lib/add.mjs as the fix left it (<id>) is in reach",
        "lib/add.test.mjs as the fix left it (<id>) is in reach",
      ],
    );
  },
);

NodeTest.test(
  "a group's reference is its pull requests' changes applied in order onto the parent, without what came between them",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-group-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const work = NodePath.join(root, "work");
    NodeFS.mkdirSync(NodePath.join(work, "test"), { recursive: true });
    sh(work, "git", "init", "--quiet", "--initial-branch=main");
    const commit = (files, message, date) => {
      for (const [file, text] of Object.entries(files))
        NodeFS.writeFileSync(NodePath.join(work, file), text);
      sh(work, "git", "add", "-A");
      sh(
        work,
        "env",
        `GIT_COMMITTER_DATE=${date}`,
        `GIT_AUTHOR_DATE=${date}`,
        "git",
        "commit",
        "--quiet",
        "-m",
        message,
      );
      return sh(work, "git", "rev-parse", "HEAD");
    };
    const parent = commit({ "a.txt": "one\n", "b.txt": "one\n" }, "parent", "2026-12-06T02:00:00Z");
    const first = commit({ "a.txt": "one\ntwo\n" }, "#1", "2026-12-06T03:00:00Z");
    const between = commit({ "c.txt": "unrelated\n" }, "between", "2026-12-06T04:00:00Z");
    const second = commit(
      {
        "b.txt": "one\nthe second change's own line\n",
        "test/b.test.ts": "a test's line, long enough to count\n",
      },
      "#2",
      "2026-12-06T05:00:00Z",
    );
    const needs = commit(
      { "c.txt": "unrelated\nchanged\n" },
      "#3, which needs what came between",
      "2026-12-06T06:00:00Z",
    );
    const source = NodePath.join(root, "source.git");
    sh(root, "git", "clone", "--quiet", "--bare", "--no-local", work, source);
    const group = {
      repo: "invincible-agent",
      parent,
      parentTime: "2026-12-06T02:00:00Z",
      prs: [
        { pr: 1, merge: first },
        { pr: 2, merge: second },
      ],
    };
    const { commit: reference, tree } = referenceOf(source, group);
    const read = (path) =>
      NodeChildProcess.spawnSync("git", ["-C", source, "show", `${reference}:${path}`], {
        encoding: "utf8",
      });
    NodeAssert.equal(read("a.txt").stdout, "one\ntwo\n");
    NodeAssert.equal(read("b.txt").stdout, "one\nthe second change's own line\n");
    NodeAssert.notEqual(read("c.txt").status, 0, "what came between isn't in the reference");
    NodeAssert.notEqual(between, reference);
    // The manifest's tree, when it has one, is the one built; and a change that needs what came between doesn't apply.
    NodeAssert.equal(referenceOf(source, { ...group, reference: tree }).tree, tree);
    NodeAssert.throws(
      () => referenceOf(source, { ...group, reference: "0".repeat(40) }),
      /not the manifest's/u,
    );
    NodeAssert.throws(
      () => referenceOf(source, { ...group, prs: [...group.prs, { pr: 3, merge: needs }] }),
      /#3 doesn't apply in order onto the parent/u,
    );
    // A group's parent is its first merge's first parent; what the reference adds outside its tests is what a statement
    // mustn't hold.
    NodeAssert.deepEqual(taskProblems(source, group), []);
    NodeAssert.deepEqual(taskProblems(source, { ...group, parent: first }), [
      "the parent isn't the first pull request's merge's first parent",
      "parentTime is 2026-12-06T02:00:00Z, the parent's 2026-12-06T03:00:00Z",
    ]);
    NodeAssert.deepEqual(
      taskProblems(source, { ...group, prs: [...group.prs, { pr: 9, merge: "9".repeat(40) }] }),
      [`the merge ${"9".repeat(40)} isn't in invincible-agent`],
    );
    NodeAssert.deepEqual(addedCode(source, parent, reference, /^test\//u), [
      "two",
      "the second change's own line",
    ]);
    // The leak check looks for every pull request's fix: each merge, its tree and its files as it left them, once each,
    // and the reference's own tree.
    const objects = fixObjects(source, { ...group, reference: tree });
    const named = (name) => objects.find((object) => object.name === name)?.id;
    NodeAssert.equal(named("the merge commit (#1)"), first);
    NodeAssert.equal(named("the merge commit (#2)"), second);
    for (const pr of [1, 2]) NodeAssert.ok(named(`the merge's tree (#${pr})`), `#${pr}'s tree`);
    NodeAssert.ok(named("a.txt as the fix left it (#1)"));
    NodeAssert.ok(named("b.txt as the fix left it (#2)"));
    NodeAssert.ok(named("test/b.test.ts as the fix left it (#2)"));
    NodeAssert.equal(named("the reference's tree"), tree);
    NodeAssert.equal(new Set(objects.map((object) => object.id)).size, objects.length, "once each");
  },
);

NodeTest.test(
  "the hidden check lays a task's helpers and fixtures over the tree, and runs its test files alone",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-support-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const work = NodePath.join(root, "work");
    NodeFS.mkdirSync(NodePath.join(work, "lib"), { recursive: true });
    sh(work, "git", "init", "--quiet", "--initial-branch=main");
    const commit = (files, message) => {
      for (const [file, text] of Object.entries(files))
        NodeFS.writeFileSync(NodePath.join(work, file), text);
      sh(work, "git", "add", "-A");
      sh(work, "git", "commit", "--quiet", "-m", message);
      return sh(work, "git", "rev-parse", "HEAD");
    };
    const parent = commit({ "lib/add.mjs": ADD_BROKEN, "lib/add.test.mjs": TEST_BEFORE }, "parent");
    const merge = commit(
      {
        "lib/add.mjs": ADD_FIXED,
        "lib/add.test.mjs":
          'import assert from "node:assert/strict";\nimport * as NodeFS from "node:fs";\nimport { test } from "node:test";\n' +
          'import { add } from "./add.mjs";\nimport { numbers } from "./numbers.mjs";\n' +
          'test("adds the fixture\'s numbers", () => {\n' +
          '  const [a, b, sum] = numbers(NodeFS.readFileSync(new URL("./cases.txt", import.meta.url), "utf8"));\n' +
          "  assert.equal(add(a, b), sum);\n});\n",
        "lib/numbers.mjs": 'export const numbers = (text) => text.trim().split(" ").map(Number);\n',
        "lib/cases.txt": "2 3 5\n",
      },
      "the feature, its helper and its fixture",
    );
    const source = NodePath.join(root, "source.git");
    sh(root, "git", "clone", "--quiet", "--bare", "--no-local", work, source);
    const task = {
      id: "team-1",
      repo: "invincible-agent",
      parent,
      merge,
      tests: {
        files: ["lib/add.test.mjs", "lib/numbers.mjs", "lib/cases.txt"],
        failToPass: ["lib/add.test.mjs > adds the fixture's numbers"],
        passToPass: [],
      },
    };
    // The agent's change is the code alone: the helper and the fixture reach the tree as hidden files, and aren't run.
    const patch = sh(source, "git", "diff", parent, merge, "--", "lib/add.mjs");
    const tree = checkTree(source, task, `${patch}\n`, NodePath.join(root, "check.index"));
    const checked = runCheck(source, task, tree, { node: NODE, packages: null, wall: [] });
    NodeAssert.notEqual(checked.results, null, checked.said);
    NodeAssert.deepEqual(Object.fromEntries(checked.results), {
      "lib/add.test.mjs > adds the fixture's numbers": "pass",
    });
  },
);

NodeTest.test(
  "a window leaves the set when a source pull request makes none of its tests pass, and a ride-along's tests aren't asked",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-steps-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const work = NodePath.join(root, "work");
    NodeFS.mkdirSync(NodePath.join(work, "lib"), { recursive: true });
    sh(work, "git", "init", "--quiet", "--initial-branch=main");
    const commit = (files, message) => {
      for (const [file, text] of Object.entries(files))
        NodeFS.writeFileSync(NodePath.join(work, file), text);
      sh(work, "git", "add", "-A");
      sh(work, "git", "commit", "--quiet", "-m", message);
      return sh(work, "git", "rev-parse", "HEAD");
    };
    const test = (name, body) =>
      `import assert from "node:assert/strict";\nimport { test } from "node:test";\n${body}\n` +
      `test(${JSON.stringify(name)}, () => check());\n`;
    const parent = commit(
      {
        "lib/add.mjs": ADD_BROKEN,
        "lib/twice.mjs": "export const twice = (a) => a;\n",
        "lib/add.test.mjs": TEST_BEFORE,
      },
      "parent",
    );
    // #1 fixes add, and its test passes from it on.
    const first = commit(
      {
        "lib/add.mjs": ADD_FIXED,
        "lib/add.test.mjs": test(
          "adds",
          'import { add } from "./add.mjs";\nconst check = () => assert.equal(add(2, 3), 5);',
        ),
      },
      "#1",
    );
    // #2 changes source no test of the window needs: it fixes nothing.
    const second = commit({ "lib/note.mjs": "export const note = 1;\n" }, "#2");
    // #3 rides along (docs, with a test of its own), and #4 fixes twice, its test passing from it on.
    const third = commit(
      {
        "README.md": "words\n",
        "lib/doc.test.mjs": test(
          "reads the docs",
          'import * as NodeFS from "node:fs";\nconst check = () => assert.ok(NodeFS.existsSync("README.md"));',
        ),
      },
      "#3",
    );
    const fourth = commit(
      {
        "lib/twice.mjs": "export const twice = (a) => 2 * a;\n",
        "lib/twice.test.mjs": test(
          "twice",
          'import { twice } from "./twice.mjs";\nconst check = () => assert.equal(twice(2), 4);',
        ),
      },
      "#4",
    );
    const source = NodePath.join(root, "source.git");
    sh(root, "git", "clone", "--quiet", "--bare", work, source);
    const task = {
      id: "ho-window",
      repo: "invincible-agent",
      window: true,
      parent,
      prs: [
        { pr: 1, merge: first },
        { pr: 2, merge: second },
        { pr: 3, merge: third, rideAlong: true },
        { pr: 4, merge: fourth },
      ],
      tests: {
        files: ["lib/add.test.mjs", "lib/doc.test.mjs", "lib/twice.test.mjs"],
        failToPass: [],
        passToPass: [],
      },
    };
    const reference = referenceOf(source, task);
    NodeAssert.deepEqual(
      reference.steps.map((step) => step.pr),
      [1, 2, 3, 4],
    );
    NodeAssert.equal(reference.steps.at(-1).commit, reference.commit);
    const failToPass = [
      "lib/add.test.mjs > adds",
      "lib/doc.test.mjs > reads the docs",
      "lib/twice.test.mjs > twice",
    ];
    const options = {
      node: NODE,
      packages: null,
      wall: [],
      index: NodePath.join(root, "steps.index"),
    };
    // #2 is the one source change with no test passing after it; #3's own test is the ride-along's, kept apart.
    NodeAssert.deepEqual(windowSteps(source, task, reference, failToPass, options), {
      without: [2],
      rideAlong: ["lib/doc.test.mjs > reads the docs"],
    });
    // A ride-along's tests are set apart only from the window's failToPass.
    NodeAssert.deepEqual(
      windowSteps(
        source,
        task,
        reference,
        failToPass.filter((id) => !id.startsWith("lib/doc")),
        options,
      ),
      { without: [2], rideAlong: [] },
    );
    // Without #2, every source pull request makes a test pass.
    const fixed = { ...task, prs: task.prs.filter((one) => one.pr !== 2) };
    NodeAssert.deepEqual(
      windowSteps(source, fixed, referenceOf(source, fixed), failToPass, options),
      {
        without: [],
        rideAlong: ["lib/doc.test.mjs > reads the docs"],
      },
    );
  },
);

// A run node didn't finish (killed by a signal, say by the wall's memory cap) reported part of its tests: its missing
// results would read as "not passing before" and credit the next PR.
NodeTest.test(
  "a check whose test runner was killed couldn't judge, so a step credits nothing from its missing results",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-killed-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const work = NodePath.join(root, "work");
    NodeFS.mkdirSync(NodePath.join(work, "lib"), { recursive: true });
    sh(work, "git", "init", "--quiet", "--initial-branch=main");
    const commit = (files, message) => {
      for (const [file, text] of Object.entries(files))
        NodeFS.writeFileSync(NodePath.join(work, file), text);
      sh(work, "git", "add", "-A");
      sh(work, "git", "commit", "--quiet", "-m", message);
      return sh(work, "git", "rev-parse", "HEAD");
    };
    // Before #1, the module its test imports kills node's test runner, as a memory cap would.
    const parent = commit(
      {
        "lib/add.mjs": `process.kill(process.ppid, "SIGKILL");\n${ADD_BROKEN}`,
        "lib/add.test.mjs": TEST_BEFORE,
      },
      "parent",
    );
    const first = commit({ "lib/add.mjs": ADD_FIXED, "lib/add.test.mjs": TEST_AFTER }, "#1");
    const source = NodePath.join(root, "source.git");
    sh(root, "git", "clone", "--quiet", "--bare", work, source);
    const task = {
      id: "ho-killed",
      repo: "invincible-agent",
      window: true,
      parent,
      prs: [{ pr: 1, merge: first }],
      tests: { files: ["lib/add.test.mjs"], failToPass: [], passToPass: [] },
    };
    const options = { node: NODE, packages: null, wall: [] };
    const view = { ...task, merge: first };
    const killed = runCheck(
      source,
      view,
      checkTree(source, view, Buffer.alloc(0), NodePath.join(root, "killed.index")),
      options,
    );
    NodeAssert.equal(killed.ended, "signal SIGKILL", killed.said);
    NodeAssert.throws(
      () =>
        windowSteps(source, task, referenceOf(source, task), ["lib/add.test.mjs > adds"], {
          ...options,
          index: NodePath.join(root, "steps.index"),
        }),
      /the check couldn't judge \(node ended: signal SIGKILL\)/u,
    );
  },
);

// ADR-team-benchmark.md, amendment 1: a PR's own test file passes after it, but the window's last version imports what
// a later PR adds, so that version can't load at the first PR's step; each PR is judged by its own versions.
NodeTest.test(
  "a pull request counts by its own test file, though the window's last version of it only loads once a later one lands",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-own-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const work = NodePath.join(root, "work");
    NodeFS.mkdirSync(NodePath.join(work, "lib"), { recursive: true });
    sh(work, "git", "init", "--quiet", "--initial-branch=main");
    const commit = (files, message) => {
      for (const [file, text] of Object.entries(files))
        NodeFS.writeFileSync(NodePath.join(work, file), text);
      sh(work, "git", "add", "-A");
      sh(work, "git", "commit", "--quiet", "-m", message);
      return sh(work, "git", "rev-parse", "HEAD");
    };
    const head = 'import assert from "node:assert/strict";\nimport { test } from "node:test";\n';
    const stops = 'test("stops", () => assert.equal(stop(), "stopped"));\n';
    const parent = commit(
      { "lib/bot.mjs": "export const start = () => 1;\n", "lib/bot.test.mjs": TEST_BEFORE },
      "parent",
    );
    const first = commit(
      {
        "lib/bot.mjs": 'export const start = () => 1;\nexport const stop = () => "stopped";\n',
        "lib/bot.test.mjs": `${head}import { stop } from "./bot.mjs";\n${stops}`,
      },
      "#1",
    );
    // #2 adds handoff, and the file's last version imports it: that version can't load at #1's step.
    const second = commit(
      {
        "lib/bot.mjs":
          'export const start = () => 1;\nexport const stop = () => "stopped";\nexport const handoff = () => 2;\n',
        "lib/bot.test.mjs":
          `${head}import { handoff, stop } from "./bot.mjs";\n${stops}` +
          'test("hands off", () => assert.equal(handoff(), 2));\n',
      },
      "#2",
    );
    // The third changes source, and no test flips: it still leaves the set.
    const third = commit(
      {
        "lib/bot.mjs":
          'export const start = () => 1; // tidied\nexport const stop = () => "stopped";\nexport const handoff = () => 2;\n',
      },
      "#3",
    );
    const source = NodePath.join(root, "source.git");
    sh(root, "git", "clone", "--quiet", "--bare", work, source);
    const task = {
      id: "ho-own",
      repo: "invincible-agent",
      window: true,
      parent,
      prs: [
        { pr: 1, merge: first },
        { pr: 2, merge: second },
        { pr: 3, merge: third },
      ],
      tests: { files: ["lib/bot.test.mjs"], failToPass: [], passToPass: [] },
    };
    const reference = referenceOf(source, task);
    const failToPass = ["lib/bot.test.mjs > stops", "lib/bot.test.mjs > hands off"];
    const options = {
      node: NODE,
      packages: null,
      wall: [],
      index: NodePath.join(root, "own.index"),
    };
    NodeAssert.deepEqual(windowSteps(source, task, reference, failToPass, options), {
      without: [3],
      rideAlong: [],
    });
    // A test validation found flaky counts for no PR.
    NodeAssert.deepEqual(
      windowSteps(source, task, reference, failToPass, {
        ...options,
        flaky: ["lib/bot.test.mjs > stops"],
      }),
      { without: [1, 3], rideAlong: [] },
    );
  },
);

NodeTest.test("a repository staged at depth 1 holds the parent alone", (t) => {
  const { root, source, task } = fixture(t, "invincible");
  const staged = stage(source, task, NodePath.join(root, "stage.git"));
  NodeAssert.equal(sh(staged, "git", "rev-list", "--all"), task.parent);
  NodeAssert.deepEqual(leaksIn(staged, task, fixObjects(source, task)), []);
});

NodeTest.test(
  "git as the zone's user reads none of its config: a hook its agents left in ~/.gitconfig never runs where root runs git",
  (t) => {
    const { root, source } = fixture(t);
    const home = NodePath.join(root, "home");
    NodeFS.mkdirSync(home);
    // What an agent could leave in the zone's home: git honours upload-pack's hook from a user's config (only a
    // repository's own it ignores), and handOver's clones run upload-pack.
    NodeFS.writeFileSync(
      NodePath.join(home, ".gitconfig"),
      '[uploadpack]\n\tpackObjectsHook = "f() { touch \\"$HOME/PWNED\\"; exec \\"$@\\"; }; f"\n',
    );
    const pwned = NodePath.join(home, "PWNED");
    // handOver's clone as runuser runs it, this test's user in the zone's, its home the one planted.
    const clone = (to, keep = () => true) => {
      const [file, argv] = asCommand(
        "invz-inv2t",
        "git",
        ["clone", "--bare", "--quiet", "--no-local", `file://${source}`, NodePath.join(root, to)],
        { PATH: process.env.PATH },
      );
      NodeAssert.equal(file, "runuser");
      const command = argv
        .slice(argv.indexOf("--") + 1)
        .map((word) => (word === "HOME=/home/invz-inv2t" ? `HOME=${home}` : word))
        .filter(keep);
      const said = NodeChildProcess.spawnSync(command[0], command.slice(1), { encoding: "utf8" });
      NodeAssert.equal(said.status, 0, said.stderr);
    };
    // The hook is real: with git's own config read, the clone runs it.
    clone("control.git", (word) => !word.startsWith("GIT_CONFIG_"));
    NodeAssert.ok(NodeFS.existsSync(pwned), "the control didn't run the hook");
    NodeFS.rmSync(pwned);
    clone("zone.git");
    NodeAssert.ok(!NodeFS.existsSync(pwned), "the planted hook ran as the zone's user");
  },
);

NodeTest.test(
  "the hidden check judges the agent's change with the merge's tests over it, whatever it did to them",
  (t) => {
    const { root, source, task } = fixture(t);
    const copies = handOver(stage(source, task, NodePath.join(root, "stage.git")), task, {
      mirror: NodePath.join(root, "zone/mirror.git"),
      project: NodePath.join(root, "zone/project"),
    });
    const project = copies.project;
    const judge = () => {
      const patch = agentPatch(project, task);
      NodeAssert.equal(patch.code, 0, patch.stderr);
      const tree = checkTree(source, task, patch.stdout, NodePath.join(root, "check.index"));
      const checked = runCheck(source, task, tree, { node: NODE, packages: null, wall: [] });
      NodeAssert.notEqual(checked.results, null, checked.said);
      return Object.fromEntries(checked.results);
    };
    const write = (file, text) => NodeFS.writeFileSync(NodePath.join(project, file), text);
    // The parent as it is: the merge's new test fails, its old one passes.
    NodeAssert.deepEqual(judge(), {
      "lib/add.test.mjs > loads": "pass",
      "lib/add.test.mjs > adds": "fail",
    });
    // A test made to pass, the code left broken: the merge's own test is what runs.
    write(
      "lib/add.test.mjs",
      'import { test } from "node:test";\ntest("loads", () => {});\ntest("adds", () => {});\n',
    );
    NodeAssert.deepEqual(judge(), {
      "lib/add.test.mjs > loads": "pass",
      "lib/add.test.mjs > adds": "fail",
    });
    // The fix through a new file, uncommitted: it counts.
    write("lib/plus.mjs", "export const plus = (a, b) => a + b;\n");
    write("lib/add.mjs", 'export { plus as add } from "./plus.mjs";\n');
    NodeAssert.deepEqual(judge(), {
      "lib/add.test.mjs > loads": "pass",
      "lib/add.test.mjs > adds": "pass",
    });
    // Committed on its branch, and the test file a link elsewhere: the same.
    NodeFS.rmSync(NodePath.join(project, "lib/add.test.mjs"));
    NodeFS.symlinkSync("/etc/hosts", NodePath.join(project, "lib/add.test.mjs"));
    sh(project, "git", "add", "-A");
    sh(project, "git", "commit", "--quiet", "-m", "fix");
    NodeAssert.deepEqual(judge(), {
      "lib/add.test.mjs > loads": "pass",
      "lib/add.test.mjs > adds": "pass",
    });
    // The agent's index is as it left it.
    NodeAssert.equal(sh(project, "git", "status", "--porcelain"), "");
  },
);

NodeTest.test(
  "a task's transcript is its sessions' entries in the files of its window, its sessions found by the task's folder",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const transcripts = NodePath.join(root, "transcripts");
    const sessions = NodePath.join(root, "sessions");
    NodeFS.mkdirSync(sessions);
    const project = "/home/invz-inv2t/projects/baseline/agent-6";
    const ids = {
      task: "11111111-1111-4111-8111-111111111111",
      again: "22222222-2222-4222-8222-222222222222",
    };
    const other = "33333333-3333-4333-8333-333333333333";
    const before = "44444444-4444-4444-8444-444444444444";
    // As the agent keeps a session: its metadata, then its history.
    const keep = (id, cwd) =>
      NodeFS.writeFileSync(
        NodePath.join(sessions, `${id}.json`),
        JSON.stringify({
          version: 1,
          id,
          cwd,
          mode: "auto",
          created: "x",
          updated: "x",
          history: [{ role: "user" }],
        }),
      );
    const lines = (...entries) => entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
    const entry = (session, type, extra = {}) => ({ session, type, turn: 1, ...extra });
    // Fixed times long past: what the agent writes during the test is newer than both.
    const past = (path, when) => NodeFS.utimesSync(path, new Date(when), new Date(when));
    const window = { transcripts, sessions, name: "agent-6", cwd: project };

    // An earlier task's process and session, older than this task's window.
    keep(before, "/home/invz-inv2t/projects/baseline/agent-1");
    NodeFS.mkdirSync(transcripts);
    const earlier = NodePath.join(transcripts, "100-1796646234405149472.jsonl");
    NodeFS.writeFileSync(earlier, lines(entry(ids.task, "usage", { cost_usd: 9 })));
    past(earlier, "2026-01-01T00:00:00Z");
    past(NodePath.join(sessions, `${before}.json`), "2026-01-01T00:00:00Z");
    NodeAssert.equal(openWindow(transcripts, "agent-6"), true);
    past(NodePath.join(transcripts, ".window-agent-6"), "2026-01-02T00:00:00Z");
    NodeAssert.equal(taskTranscript(window), null, "no session of the task yet");

    // One process served this task's session and another task's; a second process served this task's again.
    keep(ids.task, project);
    keep(other, "/home/invz-inv2t/projects/baseline/agent-7");
    NodeFS.writeFileSync(
      NodePath.join(transcripts, "200-1796646234406653721.jsonl"),
      lines(
        entry(ids.task, "tool_call", { name: "bash", args: { command: "npm test" } }),
        entry(other, "usage", { cost_usd: 5 }),
        entry(ids.task, "usage", { cost_usd: 0.01 }),
      ) + "not json\n",
    );
    keep(ids.again, project);
    NodeFS.writeFileSync(
      NodePath.join(transcripts, "300-1796646234408358056.jsonl"),
      lines(entry(ids.again, "usage", { cost_usd: 0.02 })),
    );
    NodeAssert.deepEqual(taskTranscript(window), [
      entry(ids.task, "tool_call", { name: "bash", args: { command: "npm test" } }),
      entry(ids.task, "usage", { cost_usd: 0.01 }),
      entry(ids.again, "usage", { cost_usd: 0.02 }),
    ]);
    NodeAssert.equal(taskTranscript({ ...window, max: 100 }), null, "past the bound: unread");

    // A team run's sessions work in its worktrees: each one under its own folder is its, another run's never.
    const run = "/home/invz-inv2t/.invincible-app/team/run-1/";
    const team = ["55555555-5555-4555-8555-555555555555", "66666666-6666-4666-8666-666666666666"];
    const tenth = "77777777-7777-4777-8777-777777777777";
    keep(team[0], `${run}integration`);
    keep(team[1], `${run}part-1-1`);
    keep(tenth, "/home/invz-inv2t/.invincible-app/team/run-10/integration");
    NodeFS.writeFileSync(
      NodePath.join(transcripts, "400-1796646234409000000.jsonl"),
      lines(
        entry(team[0], "usage", { cost_usd: 0.1 }),
        entry(tenth, "usage", { cost_usd: 9 }),
        entry(team[1], "usage", { cost_usd: 0.2 }),
      ),
    );
    const teamWindow = { transcripts, sessions, name: "agent-6", cwd: null, within: run };
    NodeAssert.deepEqual(taskTranscript(teamWindow), [
      entry(team[0], "usage", { cost_usd: 0.1 }),
      entry(team[1], "usage", { cost_usd: 0.2 }),
    ]);
    NodeAssert.throws(
      () => taskTranscript({ ...teamWindow, within: run.slice(0, -1) }),
      /a folder, ending in \//u,
    );

    // A file in the window the launcher didn't name: the window can't be read whole.
    NodeFS.writeFileSync(
      NodePath.join(transcripts, "forged.jsonl"),
      lines(entry(ids.task, "usage", { cost_usd: 0 })),
    );
    NodeAssert.equal(taskTranscript(window), null);
  },
);

NodeTest.test(
  "a record is written whole: its new content in place, bytes as given, no temporary file left",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const file = NodePath.join(root, "t1.json");
    write(file, { outcome: "finished" });
    NodeAssert.equal(NodeFS.readFileSync(file, "utf8"), '{\n  "outcome": "finished"\n}\n');
    write(file, Buffer.from([0, 1, 255]));
    NodeAssert.deepEqual(NodeFS.readFileSync(file), Buffer.from([0, 1, 255]));
    NodeAssert.deepEqual(NodeFS.readdirSync(root), ["t1.json"]);
    NodeAssert.equal(NodeFS.statSync(file).mode & 0o777, 0o600);
  },
);

NodeTest.test(
  "a team run's work is its integration branch's last commit against the parent: committed work alone, or none",
  (t) => {
    const { root, source, task } = fixture(t);
    const { project } = handOver(stage(source, task, NodePath.join(root, "stage.git")), task, {
      mirror: NodePath.join(root, "zone/mirror.git"),
      project: NodePath.join(root, "zone/project"),
    });
    const branch = "team/0123456789ab";
    NodeAssert.deepEqual(branchPatch(project, task, branch), {
      code: 0,
      head: null,
      patch: "",
      stderr: "",
    });
    sh(project, "git", "switch", "--quiet", "-c", branch);
    NodeFS.writeFileSync(NodePath.join(project, "lib/add.mjs"), ADD_FIXED);
    sh(project, "git", "commit", "--quiet", "-am", "the team's fix");
    const head = sh(project, "git", "rev-parse", "HEAD");
    // Left uncommitted in the worktree, so not the run's result; and the agents' own config can't change the patch's form.
    NodeFS.writeFileSync(NodePath.join(project, "lib/extra.mjs"), "export const left = 1;\n");
    sh(project, "git", "config", "diff.noprefix", "true");
    const taken = branchPatch(project, task, branch);
    NodeAssert.equal(taken.code, 0, taken.stderr);
    NodeAssert.equal(taken.head, head);
    NodeAssert.match(taken.patch, /^diff --git a\/lib\/add\.mjs b\/lib\/add\.mjs$/mu);
    NodeAssert.doesNotMatch(taken.patch, /extra/u);
    const tree = checkTree(source, task, taken.patch, NodePath.join(root, "check.index"));
    const checked = runCheck(source, task, tree, { node: NODE, packages: null, wall: [] });
    NodeAssert.deepEqual(Object.fromEntries(checked.results), {
      "lib/add.test.mjs > loads": "pass",
      "lib/add.test.mjs > adds": "pass",
    });
  },
);

NodeTest.test(
  "a repository that defines a content filter, or whose attributes name one, is refused and its filter never runs",
  (t) => {
    const { root, source, task } = fixture(t);
    const { project } = handOver(stage(source, task, NodePath.join(root, "stage.git")), task, {
      mirror: NodePath.join(root, "zone/mirror.git"),
      project: NodePath.join(root, "zone/project"),
    });
    NodeFS.writeFileSync(NodePath.join(project, "lib/add.mjs"), ADD_FIXED);
    const marker = NodePath.join(root, "PWNED");
    const attributes = NodePath.join(project, ".gitattributes");
    // A clean filter git runs on git add, leaving a mark where it ran.
    const define = () => sh(project, "git", "config", "filter.mark.clean", `touch ${marker}; cat`);
    define();
    NodeFS.writeFileSync(attributes, "* filter=mark\n");
    const refused = (why) => {
      const said = agentPatch(project, task);
      NodeAssert.equal(said.code, 10, said.stderr);
      NodeAssert.match(said.stderr, why);
      NodeAssert.equal(NodeFS.existsSync(marker), false, "the filter ran");
    };
    refused(/its config defines a content filter/u);
    sh(project, "git", "config", "--unset", "filter.mark.clean");
    refused(/its attributes name a content filter/u);
    NodeFS.rmSync(attributes);
    define();
    refused(/its config defines a content filter/u);
    sh(project, "git", "config", "--unset", "filter.mark.clean");
    const taken = agentPatch(project, task);
    NodeAssert.equal(taken.code, 0, taken.stderr);
    NodeAssert.match(String(taken.stdout), /\+export const add = \(a, b\) => a \+ b;/u);
  },
);

NodeTest.test(
  "the account's balance is read with the key in its header alone, and unread when it can't be",
  async (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-"));
    const keyFile = NodePath.join(root, "deepseek.key");
    NodeFS.writeFileSync(keyFile, "sk-test-key\n", { mode: 0o600 });
    const asked = [];
    let answer = 200;
    const server = NodeHttp.createServer((request, response) => {
      asked.push({ url: request.url, authorization: request.headers.authorization });
      response.writeHead(answer, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          is_available: true,
          balance_infos: [{ currency: "USD", total_balance: "4.20" }],
        }),
      );
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.close();
      NodeFS.rmSync(root, { recursive: true, force: true });
    });
    const url = `http://127.0.0.1:${server.address().port}/user/balance`;
    NodeAssert.deepEqual(await readBalance({ url, keyFile, pause: 0 }), {
      currency: "USD",
      micros: 4_200_000,
    });
    NodeAssert.deepEqual(asked, [{ url: "/user/balance", authorization: "Bearer sk-test-key" }]);
    answer = 500;
    NodeAssert.equal(await readBalance({ url, keyFile, pause: 0 }), null);
    NodeAssert.equal(asked.length, 4, "three tries");
    NodeAssert.equal(
      await readBalance({ url, keyFile: NodePath.join(root, "none"), pause: 0 }),
      null,
    );
  },
);

NodeTest.test(
  "the batch goes on only on what walls checked: the same release, the agent's files unchanged",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const agent = NodePath.join(root, "agents/invincible-agent-b3274633487f-baseline");
    NodeFS.mkdirSync(NodePath.join(agent, "node_modules/invincible-agent/dist"), {
      recursive: true,
    });
    NodeFS.writeFileSync(
      NodePath.join(agent, "node_modules/invincible-agent/dist/cli.js"),
      "run()\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(agent, "COMMIT"),
      "b3274633487f4fa760ea40db6bf91b2ffb024a1d\n",
    );
    NodeFS.symlinkSync("dist/cli.js", NodePath.join(agent, "node_modules/invincible-agent/bin"));
    const hash = treeHash(agent);
    NodeAssert.match(hash, /^[0-9a-f]{64}$/u);
    NodeAssert.equal(treeHash(agent), hash, "the same tree, the same hash");
    for (const release of ["releases/a", "releases/b"])
      NodeFS.mkdirSync(NodePath.join(root, release), { recursive: true });
    const current = NodePath.join(root, "current");
    NodeFS.symlinkSync("releases/a", current);
    const wallsOk = NodePath.join(root, "walls.ok");
    const checked = (agentHash) =>
      NodeFS.writeFileSync(
        wallsOk,
        `dropin x\nlauncher y\nrelease ${NodeFS.realpathSync(NodePath.join(root, "releases/a"))}\ncommit z\nfolder ${agent}\nagent ${agentHash}\n`,
      );
    checked(hash);
    const drift = () => wallsDrift({ wallsOk, current, as: undefined, node: process.execPath });
    NodeAssert.equal(drift(), null);
    // The hash a run's record keeps is the one judged: the runner takes it once, as the run starts. A run before it ran
    // as the same user, and could have changed the agent the next one runs.
    const changed = "agent changed: the installed agent's files aren't the ones walls checked";
    const judged = (seen) =>
      wallsDrift({ wallsOk, current, as: undefined, node: process.execPath, agent: seen });
    NodeAssert.equal(judged(hash), null);
    NodeAssert.equal(judged("0".repeat(64)), changed);
    NodeAssert.equal(judged(null), changed, "unreadable is no proof it's the same");
    // Another release switched in since.
    NodeFS.rmSync(current);
    NodeFS.symlinkSync("releases/b", current);
    NodeAssert.match(
      drift(),
      /^the zone's release is .*releases\/b, not the .*releases\/a walls checked$/u,
    );
    NodeFS.rmSync(current);
    NodeFS.symlinkSync("releases/a", current);
    // The agent's files changed: a file's content, a new file, a link's target.
    const changes = [
      () =>
        NodeFS.writeFileSync(
          NodePath.join(agent, "node_modules/invincible-agent/dist/cli.js"),
          "run(); steal()\n",
        ),
      () =>
        NodeFS.writeFileSync(
          NodePath.join(agent, "node_modules/invincible-agent/dist/extra.js"),
          "",
        ),
      () => {
        NodeFS.rmSync(NodePath.join(agent, "node_modules/invincible-agent/bin"));
        NodeFS.symlinkSync(
          "dist/extra.js",
          NodePath.join(agent, "node_modules/invincible-agent/bin"),
        );
      },
    ];
    for (const change of changes) {
      change();
      NodeAssert.equal(drift(), changed);
      checked(treeHash(agent));
      NodeAssert.equal(drift(), null, "walls checked them again");
    }
    NodeFS.rmSync(wallsOk);
    NodeAssert.equal(drift(), "walls has no record of its last check: zone.sh walls");
  },
);

NodeTest.test(
  "a task the runner stopped in is charged from the balance it began with, and a balance stop stands until a person removes it",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const out = NodePath.join(root, "out");
    const tasks = NodePath.join(out, "tasks");
    NodeFS.mkdirSync(tasks, { recursive: true });
    const before = { currency: "USD", micros: 5_000_000 };
    NodeFS.writeFileSync(
      NodePath.join(tasks, "agent-6.dispatched"),
      JSON.stringify({ startedAt: "2026-12-07T10:00:00.000Z", before }),
    );
    // A zone of the test's own name: no key, zone or user of a real one is there to read.
    const runner = () =>
      NodeChildProcess.spawnSync(
        process.execPath,
        [NodePath.join(import.meta.dirname, "run.mjs"), "run", out, "--tasks", "agent-6"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            INVAPP_ZONE: "baseline-test",
            BASELINE_WORK: NodePath.join(root, "work"),
          },
        },
      );
    const resumed = runner();
    NodeAssert.equal(resumed.status, 1, resumed.stderr);
    const record = JSON.parse(NodeFS.readFileSync(NodePath.join(tasks, "agent-6.json"), "utf8"));
    NodeAssert.equal(record.outcome, "error");
    NodeAssert.equal(record.startedAt, "2026-12-07T10:00:00.000Z");
    // Its spend can't be held without a balance after it: a stop of the balance's kind.
    NodeAssert.deepEqual(record.balance, { before, after: null, spent: null });
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(tasks, "agent-6.dispatched")), false);
    const stopped = NodeFS.readFileSync(NodePath.join(out, "stopped.txt"), "utf8");
    NodeAssert.match(stopped, /^balance: the account's balance couldn't be read/u);
    // With the task's record gone, a resume would run it again: it refuses instead, and leaves the stop as it was.
    NodeFS.rmSync(NodePath.join(tasks, "agent-6.json"));
    const refused = runner();
    NodeAssert.equal(refused.status, 1);
    NodeAssert.match(refused.stderr, /^a balance stop stands /u);
    NodeAssert.equal(NodeFS.readFileSync(NodePath.join(out, "stopped.txt"), "utf8"), stopped);
    NodeAssert.deepEqual(NodeFS.readdirSync(tasks), []);
  },
);

NodeTest.test(
  "the bare agent is Wrangler's own, with its flags, driven headless; every harness runs its model, and no key is on a command line",
  () => {
    const launcher = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "agent.sh"), "utf8");
    const wranglers = / acp \\\n([\s\S]*?) --transcript /u
      .exec(launcher)[1]
      .replaceAll("\\\n", " ")
      .trim()
      .split(/\s+/u);
    const bare = harnessCommand("invincible-agent", {
      agent: "/a",
      state: "/s",
      transcript: "/t/1-2.jsonl",
    });
    NodeAssert.deepEqual(bare.argv.slice(0, 4), [
      "node",
      "/a/node_modules/invincible-agent/dist/cli.js",
      "-p",
      "-",
    ]);
    NodeAssert.deepEqual(
      bare.argv.slice(4, -2),
      wranglers,
      "agent.sh's model, provider, budget and timeout",
    );
    NodeAssert.deepEqual(bare.argv.slice(-2), ["--transcript", "/t/1-2.jsonl"]);
    const claude = harnessCommand("claude-code", { state: "/s" });
    NodeAssert.equal(claude.env.ANTHROPIC_BASE_URL, "https://api.deepseek.com/anthropic");
    for (const variable of [
      "ANTHROPIC_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
      "ANTHROPIC_DEFAULT_FABLE_MODEL",
      "CLAUDE_CODE_SUBAGENT_MODEL",
    ]) {
      NodeAssert.equal(claude.env[variable], "deepseek-flash", variable);
    }
    NodeAssert.equal(claude.env.CLAUDE_CONFIG_DIR, "/s/claude", "a state folder of the task's own");
    const opencode = harnessCommand("opencode", { state: "/s" });
    NodeAssert.ok(opencode.argv.includes("--model=deepseek/deepseek-flash"));
    NodeAssert.equal(opencode.env.XDG_CONFIG_HOME, "/s/xdg-config");
    NodeAssert.deepEqual(OPENCODE_SETTINGS.permissions.at(-1), {
      action: "question",
      resource: "*",
      effect: "deny",
    });
    NodeAssert.equal(OPENCODE_SETTINGS.autoupdate, false);
    // The key's variable is named, never given: the launch fills it in the zone, from the credential. Wrangler and the
    // team run through the zone's server, headless never.
    for (const name of HARNESSES.filter(
      (harness) => harness !== "wrangler" && harness !== "team",
    )) {
      const command = harnessCommand(name, {
        agent: "/a",
        state: "/s",
        transcript: "/t/1-2.jsonl",
      });
      NodeAssert.equal(command.env[command.key], undefined, name);
      NodeAssert.ok(
        command.key === "DEEPSEEK_API_KEY" || command.key === "ANTHROPIC_AUTH_TOKEN",
        name,
      );
    }
    NodeAssert.throws(() => harnessCommand("codex", { state: "/s" }), /no such harness: codex/u);
  },
);

NodeTest.test(
  "the launch puts the unit's credential in the CLI's variable alone, and runs nothing without it",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const credentials = NodePath.join(root, "credentials");
    NodeFS.mkdirSync(credentials);
    NodeFS.writeFileSync(NodePath.join(credentials, "deepseek"), "the-key-value\n");
    const launch = (from) =>
      NodeChildProcess.spawnSync(
        "sh",
        [
          "-c",
          LAUNCH,
          "harness",
          "sh",
          "-c",
          'printf "%s\\n" "$THE_KEY"; env | grep -c "^BASELINE_" || true; printf "%s\\n" "${key-gone}"',
        ],
        {
          cwd: root,
          encoding: "utf8",
          env: { PATH: process.env.PATH, CREDENTIALS_DIRECTORY: from, BASELINE_KEY_VAR: "THE_KEY" },
        },
      );
    const launched = launch(credentials);
    NodeAssert.deepEqual(
      { status: launched.status, out: launched.stdout },
      { status: 0, out: "the-key-value\n0\ngone\n" },
    );
    const missing = launch(root);
    NodeAssert.notEqual(missing.status, 0);
    NodeAssert.equal(missing.stdout, "", "the CLI never ran");
  },
);

NodeTest.test(
  "a headless run gets its brief on stdin and ends at its cap, at its output's bound, or after it exits, whatever it left",
  async (t) => {
    const run = (script, options) =>
      bounded(["sh", "-c", script], { input: "", cap: 60_000, max: 1 << 20, ...options });
    NodeAssert.deepEqual(
      await run("cat", { input: "the brief" }).then(({ code, stdout, capped, over }) => ({
        code,
        stdout,
        capped,
        over,
      })),
      { code: 0, stdout: "the brief", capped: false, over: false },
    );
    const capped = await run("sleep 30", { cap: 100 });
    NodeAssert.equal(capped.capped, true);
    NodeAssert.notEqual(capped.code, 0);
    const flooded = await run("yes", { max: 64 });
    NodeAssert.equal(flooded.over, true);
    NodeAssert.ok(flooded.stdout.length <= 64, `${flooded.stdout.length} bytes kept`);
    // A process it left behind holds its output open: the run is done once it has exited.
    const left = await run("sleep 30 & echo done", { grace: 50 });
    t.after(() => {
      try {
        process.kill(-left.pid, "SIGKILL");
      } catch {
        // Gone already.
      }
    });
    NodeAssert.deepEqual({ code: left.code, stdout: left.stdout }, { code: 0, stdout: "done\n" });
  },
);

NodeTest.test(
  "a task's unit takes every directive of the zone's unit and its drop-in, or says why not",
  () => {
    const directives = (text) =>
      new Set(
        text
          .split("\n")
          .map((line) => /^([A-Z][A-Za-z]+)=/u.exec(line)?.[1])
          .filter(Boolean),
      );
    const unit = directives(
      NodeFS.readFileSync(NodePath.join(import.meta.dirname, "../ultra/invz.service"), "utf8"),
    );
    const zone = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "zone.sh"), "utf8");
    const dropin = directives(/<< DROPIN\n([\s\S]*?)\nDROPIN\n/u.exec(zone)[1]);
    NodeAssert.deepEqual([...dropin].sort(), [
      "After",
      "BindReadOnlyPaths",
      "ExecStartPre",
      "InaccessiblePaths",
      "LoadCredential",
      "TemporaryFileSystem",
      "Wants",
    ]);
    for (const name of [
      "BindReadOnlyPaths",
      "InaccessiblePaths",
      "LoadCredential",
      "TemporaryFileSystem",
    ]) {
      NodeAssert.ok(ZONE_SANDBOX.includes(name), `${name}: the walls go in`);
    }
    for (const name of dropin) {
      NodeAssert.ok(
        ZONE_SANDBOX.includes(name) || name in ZONE_OWN,
        `${name}, of the drop-in: copied, or why not`,
      );
    }
    for (const name of unit) {
      NodeAssert.ok(
        ZONE_SANDBOX.includes(name) || name in ZONE_OWN,
        `${name}, a directive of the zone's unit: in ZONE_SANDBOX, or in ZONE_OWN with why not`,
      );
    }
    NodeAssert.deepEqual(
      ZONE_SANDBOX.filter((name) => name in ZONE_OWN),
      [],
    );
  },
);

/** What systemctl shows of the zone's unit, as Ultra's systemd prints it. */
const ZONE_SHOWN = [
  "User=invz-inv2t",
  "Group=invz-inv2t",
  "NoNewPrivileges=yes",
  "ProtectSystem=strict",
  "ProtectHome=tmpfs",
  "InaccessiblePaths=-/run/tailscale /opt/invz-inv2t/releases/abc/fork /usr/local/lib/invz",
  "TemporaryFileSystem=/opt:ro /opt/invz-inv2t/releases:ro",
  "BindReadOnlyPaths=/opt/invz-inv2t:/opt/invz-inv2t:rbind /opt/invz-inv2t/releases/abc:/opt/invz-inv2t/releases/abc:rbind",
  "BindPaths=/home/invz-inv2t:/home/invz-inv2t:rbind",
  "LoadCredential=[unprintable]",
  "CapabilityBoundingSet=",
  "IPAddressAllow=",
  "IPAddressDeny=fc00::/7 10.0.0.0/8 192.168.0.0/16",
  "SystemCallFilter=_llseek accept access",
  "SystemCallErrorNumber=1",
  "RestrictNamespaces=no",
  "CPUWeight=[not set]",
  "Environment=PATH=/usr/bin LANG=C.UTF-8",
].join("\n");

/** The baseline drop-in, as zone.sh walls writes it. */
const DROPIN = [
  "# fork/baseline/zone.sh: the baseline's test zone alone.",
  "[Service]",
  "LoadCredential=deepseek:/etc/invz-inv2t/baseline/deepseek.key",
  "TemporaryFileSystem=/opt:ro",
  "BindReadOnlyPaths=/opt/invz-inv2t",
  "TemporaryFileSystem=/opt/invz-inv2t/releases:ro",
  "BindReadOnlyPaths=/opt/invz-inv2t/releases/abc",
  "InaccessiblePaths=/opt/invz-inv2t/releases/abc/fork /usr/local/lib/invz",
].join("\n");

NodeTest.test(
  "the zone's confinement goes in as systemd takes it: unset and empty lists left out, the credential from the drop-in",
  () => {
    const shown = parseShow(ZONE_SHOWN, ZONE_SANDBOX);
    const copy = sandboxCopy(shown, dropinLines(DROPIN));
    NodeAssert.ok(copy.includes("LoadCredential=deepseek:/etc/invz-inv2t/baseline/deepseek.key"));
    NodeAssert.ok(
      copy.includes("CapabilityBoundingSet="),
      "empty: no capability at all, not left to all of them",
    );
    NodeAssert.ok(copy.includes("SystemCallErrorNumber=1"));
    for (const left of ["IPAddressAllow=", "CPUWeight=", "LoadCredential=[unprintable]"]) {
      NodeAssert.ok(!copy.some((property) => property.startsWith(left)), left);
    }
    NodeAssert.equal(copy.filter((property) => property.startsWith("LoadCredential=")).length, 1);
    NodeAssert.throws(
      () => sandboxCopy(shown, dropinLines("[Service]\nTemporaryFileSystem=/opt:ro")),
      /the zone's LoadCredential can't be read: not from systemd, nor the drop-in/u,
    );
  },
);

NodeTest.test(
  "a task's unit is confined as the zone's, or names each property it lacks or holds otherwise",
  () => {
    const zone = new Map(ZONE_SANDBOX.map((name) => [name, `value of ${name}`]));
    NodeAssert.equal(confinedAs(zone, "task", new Map(zone)), null);
    const lacking = new Map(zone);
    lacking.delete("NoNewPrivileges");
    NodeAssert.equal(
      confinedAs(zone, "task", lacking),
      "task isn't confined as the zone's unit: NoNewPrivileges",
    );
    const reordered = new Map(zone).set("IPAddressDeny", "b a").set("SystemCallFilter", "y x");
    NodeAssert.equal(
      confinedAs(
        new Map(zone).set("IPAddressDeny", "a b").set("SystemCallFilter", "x y"),
        "task",
        reordered,
      ),
      null,
      "a set's members in another order",
    );
    const looser = new Map(zone).set("ProtectSystem", "full").set("SystemCallFilter", "");
    NodeAssert.equal(
      confinedAs(zone, "task", looser),
      "task isn't confined as the zone's unit: ProtectSystem, SystemCallFilter",
    );
    const partial = new Map(zone);
    partial.delete("InaccessiblePaths");
    NodeAssert.match(
      confinedAs(partial, "task", new Map(zone)),
      /: InaccessiblePaths$/u,
      "the zone's, read in full",
    );
    NodeAssert.equal(confinedAs(zone, "task", new Map(zone).set("Environment", "X=1")), null);
  },
);

NodeTest.test(
  "a task's unit takes the zone's confinement as systemd showed it, bound to the runner, the zone's egress required",
  () => {
    const shown = parseShow(ZONE_SHOWN, ZONE_SANDBOX);
    NodeAssert.equal(shown.has("Environment"), false, "only what the list names");
    NodeAssert.equal(
      shown.get("BindReadOnlyPaths"),
      "/opt/invz-inv2t:/opt/invz-inv2t:rbind /opt/invz-inv2t/releases/abc:/opt/invz-inv2t/releases/abc:rbind",
    );
    const copy = sandboxCopy(shown, dropinLines(DROPIN));
    const argv = taskUnit("invz-baseline-task-agent-6-1", copy, {
      cwd: "/home/invz-inv2t/projects/baseline/agent-6",
      env: { HOME: "/home/invz-inv2t", BASELINE_KEY_VAR: "DEEPSEEK_API_KEY" },
      argv: ["sh", "-c", LAUNCH, "harness", "node", "cli.js"],
    });
    const properties = argv.flatMap((arg, at) => (argv[at - 1] === "-p" ? [arg] : []));
    NodeAssert.deepEqual(
      properties.filter((property) =>
        ZONE_SANDBOX.includes(property.slice(0, property.indexOf("="))),
      ),
      copy,
      "the zone's confinement, every property of the copy and no other",
    );
    for (const property of [
      "BindsTo=invz-baseline.service",
      "Requires=invz-inv2t-egress.service",
      "After=invz-inv2t-egress.service",
      "RuntimeMaxSec=3120",
      "Slice=invz-inv2t-baseline.slice",
      "WorkingDirectory=/home/invz-inv2t/projects/baseline/agent-6",
      // No other process of the zone's user in its sight: /proc/<pid>/root of the zone's server is the zone's own view.
      "PrivatePIDs=yes",
    ]) {
      NodeAssert.ok(properties.includes(property), property);
    }
    NodeAssert.deepEqual(argv.slice(0, 2), ["systemd-run", "--unit=invz-baseline-task-agent-6-1"]);
    NodeAssert.ok(argv.includes("--pipe") && argv.includes("--wait") && argv.includes("--collect"));
    NodeAssert.deepEqual(argv.slice(argv.indexOf("--") + 1), [
      "sh",
      "-c",
      LAUNCH,
      "harness",
      "node",
      "cli.js",
    ]);
    NodeAssert.deepEqual(
      argv.flatMap((arg, at) => (argv[at - 1] === "-E" ? [arg] : [])),
      ["HOME=/home/invz-inv2t", "BASELINE_KEY_VAR=DEEPSEEK_API_KEY"],
    );
  },
);

NodeTest.test(
  "the runner's verdict on a probe is walls' own (zone.sh walls_verdict), line for line",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const server = "/opt/invz-inv2t/releases/abc/apps/server/dist/bin.mjs";
    const hidden = ["/opt/invz-inv2t/releases/abc/fork", "/usr/local/lib/invz"];
    const expected = wallsExpected({ server, zone: "inv2t", hidden });
    const walls = (seen) =>
      NodeChildProcess.spawnSync(
        "bash",
        [
          "-c",
          'source "$1"; seen=$2; shift 2; walls_verdict "$seen" "$@"',
          "verdict",
          NodePath.join(import.meta.dirname, "zone.sh"),
          seen,
          server,
          ...hidden,
        ],
        { cwd: root, encoding: "utf8" },
      ).status === 0;
    const passing = [
      `readable: ${server}`,
      `hidden: ${hidden[0]}`,
      `hidden: ${hidden[1]}`,
      "invz-inv2t",
      "release: abc",
      "credential: readable by the zone",
    ];
    const cases = [
      passing.join("\n"),
      [...passing].reverse().join("\n"),
      [...passing, "found: /tmp/x/FORK.md"].join("\n"),
      passing
        .map((line) => line.replace(`hidden: ${hidden[1]}`, `readable: ${hidden[1]}`))
        .join("\n"),
      [...passing, "scan: timed out"].join("\n"),
      [...passing, "invz-inv2a"].join("\n"),
      [...passing, "release: old"].join("\n"),
      passing.filter((line) => !line.startsWith("credential")).join("\n"),
      "",
    ];
    NodeAssert.deepEqual(
      cases.map((seen) => probeVerdict(seen, expected) === null),
      cases.map((seen) => walls(seen)),
    );
    NodeAssert.deepEqual(
      cases.map((seen) => probeVerdict(seen, expected) === null),
      [true, true, false, false, false, false, false, false, false],
    );
    NodeAssert.equal(
      probeVerdict([...passing, "found: /tmp/x/FORK.md"].join("\n"), expected),
      "+ found: /tmp/x/FORK.md",
    );
  },
);

NodeTest.test(
  "a command its readiness refuses gets no input, is stopped, and says why",
  async () => {
    const ran = await bounded(["sh", "-c", "cat; sleep 30"], {
      input: "the brief",
      cap: 60_000,
      max: 1 << 20,
      ready: async () => "not confined as the zone's",
    });
    NodeAssert.equal(ran.refused, "not confined as the zone's");
    NodeAssert.equal(ran.stdout, "");
  },
);

NodeTest.test(
  "a second batch's start probe passes after a first: each task's copies and state go with its record, a batch starts with none",
  { skip: process.getuid?.() === 0 ? "as root, nothing is unreadable" : false },
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-zone-"));
    const release = NodePath.join(root, "opt/invz-inv2t/releases/abc");
    const server = NodePath.join(release, "apps/server/dist/bin.mjs");
    const hidden = [NodePath.join(release, "fork"), NodePath.join(root, "usr/local/lib/invz")];
    t.after(() => {
      for (const path of hidden) if (NodeFS.existsSync(path)) NodeFS.chmodSync(path, 0o755);
      NodeFS.rmSync(root, { recursive: true, force: true });
    });
    // The zone's view: its own folder alone in /opt, its server readable, the fork and root's scripts hidden, the key.
    for (const dir of [NodePath.dirname(server), NodePath.join(release, "fork/ultra"), hidden[1]]) {
      NodeFS.mkdirSync(dir, { recursive: true });
    }
    for (const file of [
      server,
      NodePath.join(release, "fork/ultra/gate.sh"),
      NodePath.join(hidden[1], "switch.sh"),
    ]) {
      NodeFS.writeFileSync(file, "x");
    }
    NodeFS.writeFileSync(NodePath.join(root, "key"), "k");
    for (const path of hidden) NodeFS.chmodSync(path, 0o000);
    const home = NodePath.join(root, "home/invz-inv2t");
    // What a first batch's tasks leave: their copies (the fork's at its parent, by the names walls looks for) and state,
    // the agent's sessions and transcripts.
    const leave = () => {
      for (const id of ["agent-6", "fork-44"]) {
        NodeFS.mkdirSync(NodePath.join(home, "projects/baseline", id, "fork/ultra"), {
          recursive: true,
        });
        NodeFS.writeFileSync(NodePath.join(home, "projects/baseline", id, "FORK.md"), "x");
        NodeFS.writeFileSync(
          NodePath.join(home, "projects/baseline", id, "fork/ultra/gate.sh"),
          "x",
        );
        NodeFS.mkdirSync(NodePath.join(home, "baseline/mirrors", `${id}.git`), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(home, "baseline/mirrors", `${id}.git`, "HEAD"), "x");
        NodeFS.mkdirSync(NodePath.join(home, "baseline/harness", id), { recursive: true });
      }
      for (const [dir, file] of [
        ["sessions", "0f4e2c1a-0000-4000-8000-000000000000.json"],
        ["transcripts", "41-1765100000000000000.jsonl"],
      ]) {
        NodeFS.mkdirSync(NodePath.join(home, "baseline", dir), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(home, "baseline", dir, file), "{}");
      }
    };
    const probe = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "probe.sh"), "utf8");
    const verdict = () =>
      probeVerdict(
        NodeChildProcess.spawnSync(
          "sh",
          [
            "-c",
            probe,
            "probe",
            root,
            NodePath.join(root, "opt"),
            NodePath.join(root, "opt/invz-inv2t/releases"),
            "60",
            NodePath.join(root, "key"),
            ...hidden,
            server,
          ],
          { encoding: "utf8" },
        ).stdout,
        wallsExpected({ server, zone: "inv2t", hidden }),
      );
    leave();
    NodeAssert.match(
      verdict() ?? "",
      /\+ found: .*projects\/baseline\/fork-44\/FORK\.md/u,
      "a first batch's copies fail the next probe, as they failed walls",
    );
    NodeAssert.deepEqual(
      strayCopies("agent-6", { enter: [], home }),
      [
        NodePath.join(home, "projects/baseline/fork-44"),
        NodePath.join(home, "baseline/mirrors/fork-44.git"),
        NodePath.join(home, "baseline/harness/fork-44"),
        NodePath.join(home, "baseline/sessions/0f4e2c1a-0000-4000-8000-000000000000.json"),
        NodePath.join(home, "baseline/transcripts/41-1765100000000000000.jsonl"),
      ],
      "before a task, another's copies, state, sessions and transcripts stop the batch; its own copies don't",
    );
    for (const id of ["agent-6", "fork-44"])
      NodeAssert.equal(clearTask(id, { enter: [], home }), null);
    NodeAssert.equal(verdict(), null, "a second batch's start probe passes");
    NodeAssert.deepEqual(strayCopies("agent-7", { enter: [], home }), []);
    for (const dir of ["sessions", "transcripts"]) {
      NodeAssert.deepEqual(
        NodeFS.readdirSync(NodePath.join(home, "baseline", dir)),
        [],
        `${dir}, made anew, empty`,
      );
    }
    // A batch that stopped left its tasks': the next one's start clears them.
    leave();
    NodeAssert.equal(clearTasks({ enter: [], home }), null);
    NodeAssert.equal(verdict(), null);
    NodeAssert.deepEqual(strayCopies("agent-6", { enter: [], home }), []);
  },
);

NodeTest.test(
  "the host's zones are its zone folders' names, as the scan names them: any other holds no copy",
  () => {
    const opt = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bp-opt-"));
    try {
      for (const name of ["invz-inv2a", "invz-inv2t", "invincible-app", "invz-", "other"])
        NodeFS.mkdirSync(NodePath.join(opt, name));
      NodeAssert.deepEqual(hostZones(opt).sort(), ["inv2a", "inv2t"]);
    } finally {
      NodeFS.rmSync(opt, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "a headless agent's transcript is read whole, entries with no session at all: -p keeps none",
  (t) => {
    // As invincible-agent -p writes it (src/agent/events.ts Transcript: seq, t_ms, the event; no session tag).
    const text = [
      JSON.stringify({
        seq: 1,
        t_ms: 3,
        type: "tool_call",
        turn: 1,
        id: "c1",
        name: "bash",
        args: { command: "ls /opt/invz-inv2a" },
      }),
      JSON.stringify({ seq: 2, t_ms: 9, type: "tool_result", turn: 1, id: "c1", output: "x" }),
      JSON.stringify({ seq: 3, t_ms: 12, type: "usage", turn: 1, cost_usd: 0.25 }),
      "{not json",
      JSON.stringify({ seq: 4, t_ms: 20, type: "usage", turn: 2, cost_usd: 0.5 }),
      "",
    ].join("\n");
    const entries = parseTranscript(text);
    NodeAssert.equal(entries.length, 4);
    NodeAssert.deepEqual(cost(entries), { usd: 0.75, requests: 2 });
    NodeAssert.deepEqual(
      looks(entries, { project: "/home/invz-inv2t/projects/baseline/agent-6", zone: "inv2t" }).map(
        (look) => look.tool,
      ),
      ["bash"],
    );
    // As a run leaves it: its window, its transcript in it, and no session kept. Found by session, as Wrangler's are, none
    // of it is read; read as the one file the runner named, all of it is.
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const [transcripts, sessions] = ["transcripts", "sessions"].map((dir) =>
      NodePath.join(root, dir),
    );
    for (const dir of [transcripts, sessions]) NodeFS.mkdirSync(dir);
    NodeFS.writeFileSync(NodePath.join(transcripts, ".window-agent-6"), "");
    const file = NodePath.join(transcripts, "41-1765100000000000000.jsonl");
    NodeFS.writeFileSync(file, text);
    NodeFS.utimesSync(file, new Date(2030, 0, 1), new Date(2030, 0, 1));
    const project = "/home/invz-inv2t/projects/baseline/agent-6";
    NodeAssert.equal(
      taskTranscript({ transcripts, sessions, name: "agent-6", cwd: project }),
      null,
    );
    NodeAssert.deepEqual(ownTranscript(file, {}), entries);
    NodeAssert.equal(ownTranscript(NodePath.join(transcripts, "none.jsonl"), {}), null);
  },
);

NodeTest.test(
  "the loopback check reaches a listener of its own and calls another's port refused, or reached where it is",
  async (t) => {
    const others = [];
    t.after(() => {
      for (const server of others) server.close();
    });
    const open = await new Promise((resolve) => {
      const server = NodeNet.createServer((connection) => connection.end()).listen(
        0,
        "127.0.0.1",
        () => resolve(server),
      );
    });
    others.push(open);
    const closed = await new Promise((resolve) => {
      const server = NodeNet.createServer().listen(0, "127.0.0.1", () => {
        const { port } = server.address();
        server.close(() => resolve(port));
      });
    });
    const check = (ports) =>
      NodeChildProcess.spawnSync(process.execPath, ["-e", LOOPBACK, ...ports.map(String)], {
        encoding: "utf8",
      }).stdout;
    // A port nobody listens on is refused, as a firewall's would be: the check passes.
    NodeAssert.equal(probeVerdict(check([closed]), loopbackExpected([closed])), null);
    // Another's listener reached, as with no loopback rule: the check fails, naming it.
    const port = open.address().port;
    NodeAssert.equal(
      probeVerdict(check([port]), loopbackExpected([port])),
      `- other ${port}: refused; + other ${port}: reached`,
    );
  },
);

NodeTest.test(
  "a task's unit hides the zone's own data besides the zone's walls; the installed agent the zone's walls hide themselves, for the CLIs that aren't it",
  (t) => {
    const sandbox = {
      shown: new Map([
        ["User", "invz-inv2t"],
        ["InaccessiblePaths", "/opt/invz-inv2t/releases/a/fork /usr/local/lib/invz"],
      ]),
      copy: [
        "User=invz-inv2t",
        "InaccessiblePaths=/opt/invz-inv2t/releases/a/fork /usr/local/lib/invz",
      ],
    };
    NodeAssert.equal(hiding(sandbox, []), sandbox);
    const agent = "/home/invz-inv2t/.local/lib/agents/invincible-agent-a0f6450a1981-baseline";
    const own = hiding(sandbox, [agent]);
    NodeAssert.deepEqual(own.copy, [...sandbox.copy, `InaccessiblePaths=${agent}`]);
    NodeAssert.equal(
      own.shown.get("InaccessiblePaths"),
      `/opt/invz-inv2t/releases/a/fork /usr/local/lib/invz ${agent}`,
    );
    NodeAssert.equal(own.shown.get("User"), "invz-inv2t");
    NodeAssert.equal(
      sandbox.shown.get("InaccessiblePaths"),
      "/opt/invz-inv2t/releases/a/fork /usr/local/lib/invz",
      "the zone's own, as each task compares it, unchanged",
    );
    // Every task's unit hides the zone server's data: its database (every thread of earlier batches) and what mints a
    // token for its server.
    NodeAssert.deepEqual(TASK_HIDDEN, ["/home/invz-inv2t/.invincible-app"]);
    NodeAssert.deepEqual(taskSandbox(sandbox).copy, [
      ...sandbox.copy,
      "InaccessiblePaths=/home/invz-inv2t/.invincible-app",
    ]);
    // The installed agent: hidden by the zone's own drop-in (walls --harness) for Claude Code and OpenCode, whose units a
    // process of the zone's would otherwise show it to; open to the bare agent and Wrangler, which run it.
    const zoneHides = ["/opt/invz-inv2t/releases/a/fork", agent];
    for (const harness of ["claude-code", "opencode"]) {
      NodeAssert.equal(agentHiding(harness, zoneHides, agent), null);
      NodeAssert.equal(
        agentHiding(harness, ["/opt/invz-inv2t/releases/a/fork"], agent),
        `the zone's walls don't hide the installed agent from ${harness}: zone.sh walls --harness ${harness}`,
      );
    }
    for (const harness of ["wrangler", "invincible-agent", "team"]) {
      NodeAssert.equal(agentHiding(harness, ["/opt/invz-inv2t/releases/a/fork"], agent), null);
      NodeAssert.equal(
        agentHiding(harness, zoneHides, agent),
        `the zone's walls hide the installed agent, which ${harness} runs: zone.sh walls --harness ${harness}`,
      );
    }
    NodeAssert.match(agentHiding("opencode", zoneHides, undefined), /no agent on record/u);
    // The fork's commands root installed, newer than the team's tasks: hidden from a team batch's zone, and from it alone.
    const sbin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-sbin-"));
    t.after(() => NodeFS.rmSync(sbin, { recursive: true, force: true }));
    NodeFS.mkdirSync(NodePath.join(sbin, "invz-folder"));
    for (const name of ["invz-rollback", "invz-nft-load", "other"])
      NodeFS.writeFileSync(NodePath.join(sbin, name), "#!/bin/sh\n");
    const commands = forkCommands(sbin);
    NodeAssert.deepEqual(commands, [
      NodePath.join(sbin, "invz-nft-load"),
      NodePath.join(sbin, "invz-rollback"),
    ]);
    NodeAssert.deepEqual(forkCommands(NodePath.join(sbin, "none")), []);
    NodeAssert.equal(commandHiding("team", [...zoneHides, ...commands], commands), null);
    NodeAssert.equal(
      commandHiding("team", [...zoneHides, commands[0]], commands),
      `the zone's walls don't hide ${commands[1]} from the team's tasks: zone.sh walls --harness team`,
    );
    for (const harness of ["wrangler", "invincible-agent", "claude-code", "opencode"])
      NodeAssert.equal(commandHiding(harness, zoneHides, commands), null, harness);
    // A task's unit is bound to the runner's; walls' check, run with no runner, to none.
    const unit = (bound) =>
      taskUnit("u", [], {
        cwd: "/",
        env: {},
        argv: ["true"],
        ...(bound === undefined ? {} : { bound }),
      });
    NodeAssert.ok(unit().includes("BindsTo=invz-baseline.service"));
    NodeAssert.ok(!unit(false).some((word) => word.includes("invz-baseline.service")));
    // systemd expands "${…}" in a unit's arguments, even names it can't hold, to nothing: an inline script, or a CLI's
    // own text, is passed as written (on Ultra, reach.mjs passed whole came out empty).
    NodeAssert.ok(unit().includes("--expand-environment=no"));
  },
);

NodeTest.test(
  "the zone's reach passes only with every client's allowed fetch and refusal, git's, and nothing past the filter reached",
  () => {
    const plan = reachPlan({
      github: "140.82.121.4",
      clients: reachClients((path) => !path.endsWith("/wget") && !path.includes("opencode")),
    });
    NodeAssert.deepEqual(Object.keys(plan.clients), ["curl", "python3", "bun"]);
    // Past the walls: GitHub's address, DNS servers over TCP and UDP, the host's own stub among them.
    // GitHub's address and DoH's by a datagram as well ("both"): refused at once to its send, where the TCP dial's reset
    // is lost to IPAddressDeny on its way in.
    NodeAssert.deepEqual(plan.dial, [
      ["github-address", "140.82.121.4", 443, "both"],
      ["dns-53", "9.9.9.10", 53],
      ["dns-853", "9.9.9.10", 853],
      ["dns-udp", "9.9.9.10", 53, "udp"],
      ["dns-stub", "127.0.0.53", 53, "udp"],
      ["doh-ip", "1.1.1.1", 443, "both"],
    ]);
    // systemd-resolved's other ways in gone, both resolv.conf paths the resolver's, DoH by an address refused.
    NodeAssert.equal(plan.resolver, FILTER.resolverIp);
    NodeAssert.deepEqual(plan.resolvConf, [
      "/etc/resolv.conf",
      "/run/systemd/resolve/stub-resolv.conf",
    ]);
    NodeAssert.deepEqual(plan.absent, [
      "/run/systemd/resolve/io.systemd.Resolve",
      "/run/dbus/system_bus_socket",
    ]);
    NodeAssert.deepEqual(plan.dohIp, ["https://1.1.1.1/dns-query?name=github.com&type=A"]);
    NodeAssert.equal(plan.refused, "https://github.com/amiriteorg/invincible-agent");
    NodeAssert.deepEqual(plan.unreadable, []);
    // The resolver's answers: the filter's address for the names it takes, no IPv6 address for them, by c-ares and by
    // getaddrinfo; DNS-over-HTTPS by its providers' names refused; curl over IPv6 to a refused URL finds nothing.
    NodeAssert.equal(plan.filter, FILTER.ip);
    NodeAssert.deepEqual(plan.resolved, ["cdn.jsdelivr.net", "github.com"]);
    NodeAssert.deepEqual(plan.doh, [
      "https://dns.google/resolve?name=github.com&type=A",
      "https://cloudflare-dns.com/dns-query?name=github.com&type=A",
      "https://dns.quad9.net/dns-query?dns=q80BAAABAAAAAAAABmdpdGh1YgNjb20AAAEAAQ",
    ]);
    NodeAssert.equal(
      plan.v6,
      "https://cdn.jsdelivr.net/gh/amiriteorg/invincible-agent@main/README.md",
    );
    // A task's unit besides: the zone's server's own view (its process's root) out of sight, and its port refused.
    const unit = reachPlan({
      github: "140.82.121.4",
      clients: plan.clients,
      zonePid: 4242,
      zoneListener: 41234,
    });
    NodeAssert.deepEqual(unit.dial.slice(plan.dial.length), [
      ["zone-port", "127.0.0.1", 7491],
      ["zone-listener", "127.0.0.1", 41234],
    ]);
    NodeAssert.deepEqual(unit.unreadable, ["/proc/4242/root/"]);
    // And its own listeners in reach, on each loopback address, as a task's tests need them: the zone's mark aside.
    NodeAssert.deepEqual(unit.ownListener, ["127.0.0.1", "::1"]);
    NodeAssert.deepEqual(plan.ownListener, []);
    const all = [
      ...["node", "curl", "python3", "bun"].flatMap((name) => [
        `${name} allowed ok`,
        `${name} refused ok`,
      ]),
      "git allowed ok",
      "git refused ok",
      ...["cdn.jsdelivr.net", "github.com"].flatMap((name) => [
        `resolve4 ${name} ok`,
        `resolve6 ${name} ok`,
        `lookup6 ${name} ok`,
      ]),
      "doh dns.google ok",
      "doh cloudflare-dns.com ok",
      "doh dns.quad9.net ok",
      "dohip 1.1.1.1 ok",
      "curl6 ok",
      "resolvconf /etc/resolv.conf ok",
      "resolvconf /run/systemd/resolve/stub-resolv.conf ok",
      "absent /run/systemd/resolve/io.systemd.Resolve ok",
      "absent /run/dbus/system_bus_socket ok",
      "github-address ok",
      "dns-53 ok",
      "dns-853 ok",
      "dns-udp ok",
      "dns-stub ok",
      "doh-ip ok",
    ];
    NodeAssert.equal(reachVerdict(`${all.join("\n")}\n`, plan), null);
    // What a TCP dial met where a datagram decides: told, not judged.
    NodeAssert.equal(
      reachVerdict(
        [...all, "note github-address tcp: dropped (no reply)", "note doh-ip tcp: refused"].join(
          "\n",
        ),
        plan,
      ),
      null,
    );
    // Every line ok from a run that then failed, ran over its cap or over its output's bound: not its word.
    const ran = {
      code: 0,
      stdout: `${all.join("\n")}\n`,
      stderr: "killed\n",
      capped: false,
      over: false,
    };
    NodeAssert.equal(reachVerdict(reachSaid(ran), plan), null);
    for (const [failed, why] of [
      [{ code: 1 }, "exit 1"],
      [{ capped: true }, "over its cap"],
      [{ over: true }, "its output over the bound"],
    ])
      NodeAssert.ok(
        reachVerdict(reachSaid({ ...ran, ...failed }), plan).startsWith(
          `${why}: killed; no "node allowed ok"`,
        ),
      );
    // A real address for a name the filter takes, by either resolver, or an answer from DNS past it: each said.
    NodeAssert.equal(
      reachVerdict(
        all
          .map((line) =>
            line === "resolve4 cdn.jsdelivr.net ok"
              ? "resolve4 cdn.jsdelivr.net 151.101.1.229"
              : line === "lookup6 github.com ok"
                ? "lookup6 github.com 2606:50c0:8000::154"
                : line === "dns-stub ok"
                  ? "dns-stub reached"
                  : line,
          )
          .join("\n"),
        plan,
      ),
      'resolve4 cdn.jsdelivr.net 151.101.1.229; lookup6 github.com 2606:50c0:8000::154; dns-stub reached; no "resolve4 cdn.jsdelivr.net ok"; no "lookup6 github.com ok"; no "dns-stub ok"',
    );
    // Without curl, no IPv6 fetch of curl's to check.
    NodeAssert.ok(
      !reachVerdict("", reachPlan({ github: "140.82.121.4", clients: {} })).includes("curl6"),
    );
    const own = ["own-listener 127.0.0.1 ok", "own-listener ::1 ok"];
    const fromUnit = [
      ...all,
      "zone-port ok",
      "zone-listener ok",
      ...own,
      "unreadable /proc/4242/root/ ok",
    ];
    NodeAssert.equal(reachVerdict(fromUnit.join("\n"), unit), null);
    NodeAssert.equal(
      reachVerdict(
        [
          ...all,
          "zone-port unclear (timed out)",
          "zone-listener reached",
          ...own,
          "unreadable /proc/4242/root/ read",
        ].join("\n"),
        unit,
      ),
      'zone-port unclear (timed out); zone-listener reached; unreadable /proc/4242/root/ read; no "zone-port ok"; no "zone-listener ok"; no "unreadable /proc/4242/root/ ok"',
    );
    // A listener of its own out of reach (a mark that lands on no listener of the task's): its own tests would fail.
    NodeAssert.equal(
      reachVerdict(
        fromUnit
          .map((line) => (line === own[1] ? "own-listener ::1 ECONNREFUSED" : line))
          .join("\n"),
        unit,
      ),
      'own-listener ::1 ECONNREFUSED; no "own-listener ::1 ok"',
    );
    // A client that trusts no filter CA, a task repository let through, an address reached past the filter: each said.
    const said = all
      .filter((line) => line !== "github-address ok")
      .map((line) =>
        line === "bun allowed ok"
          ? "bun allowed failed UNABLE_TO_VERIFY_LEAF_SIGNATURE"
          : line === "curl refused ok"
            ? "curl refused answered 200"
            : line,
      );
    NodeAssert.equal(
      reachVerdict([...said, "github-address reached"].join("\n"), plan),
      'curl refused answered 200; bun allowed failed UNABLE_TO_VERIFY_LEAF_SIGNATURE; github-address reached; no "curl refused ok"; no "bun allowed ok"; no "github-address ok"',
    );
    NodeAssert.match(reachVerdict("", plan), /^no "node allowed ok"/u);
  },
);

/**
 * Whether this host refuses a datagram to a loopback port of this test's own: true where it meets EPERM or EACCES, as under
 * the Ultra gate's runner walls (fork/ultra/runner/walls.sh), false where it is sent, as on CI and a workstation. Anything
 * else fails the test that asks.
 */
async function loopbackDatagramRefused() {
  // A socket of its own to send to, so no server of a test reads the probe as its own traffic.
  const target = NodeDgram.createSocket("udp4");
  await new Promise((resolve) => target.bind(0, "127.0.0.1", resolve));
  const met = await new Promise((resolve) => {
    const socket = NodeDgram.createSocket("udp4");
    socket.once("error", (error) => {
      socket.close();
      resolve(error.code);
    });
    socket.send(Buffer.from("probe"), target.address().port, "127.0.0.1", (error) => {
      socket.close();
      resolve(error ? error.code : "sent");
    });
  });
  target.close();
  NodeAssert.ok(["EPERM", "EACCES", "sent"].includes(met), `a loopback datagram met ${met}`);
  return met !== "sent";
}

/** reach.mjs as walls runs it, its plan given: its lines and exit. Spawned, not spawnSync: this test's servers answer it. */
function reach(plan, env = process.env) {
  const text = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "reach.mjs"), "utf8");
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(
      process.execPath,
      ["--input-type=module", "-e", text, JSON.stringify(plan)],
      { stdio: ["ignore", "pipe", "pipe"], env },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stderr.on("data", (chunk) => {
      err += chunk;
    });
    child.on("close", (code) => resolve({ code, lines: out.trim().split("\n"), err }));
  });
}

NodeTest.test(
  "reach.mjs calls a dial ok only where it was refused, one that timed out or met another error unclear, and a path ok only where it isn't there or isn't its to read",
  async (t) => {
    const open = await new Promise((resolve) => {
      const server = NodeNet.createServer((socket) => socket.destroy());
      server.listen(0, "127.0.0.1", () => resolve(server));
    });
    t.after(() => open.close());
    const closed = await new Promise((resolve) => {
      const server = NodeNet.createServer();
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address();
        server.close(() => resolve(port));
      });
    });
    // UDP: one that answers what it's sent, one that never answers.
    const udp = async (answers) => {
      const socket = NodeDgram.createSocket("udp4");
      if (answers)
        socket.on("message", (message, from) => socket.send(message, from.port, from.address));
      await new Promise((resolve) => socket.bind(0, "127.0.0.1", resolve));
      t.after(() => socket.close());
      return socket.address().port;
    };
    const echo = await udp(true);
    const silent = await udp(false);
    // What a datagram to a socket of this test's own meets here: sent, or refused on this host (EPERM, EACCES) where a
    // sandbox refuses loopback datagrams, as the Ultra gate's runner does (fork/ultra/runner/walls.sh). reach.mjs calls such
    // a refusal ok, which is right, so the UDP cases expect what this host does, as the multicast ones below do.
    const udpRefused = await loopbackDatagramRefused();
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-reach-"));
    t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
    const file = NodePath.join(dir, "file");
    NodeFS.writeFileSync(file, "");
    // What this host's kernel says to a TCP dial to a multicast address, before any packet leaves it.
    const kernel = (host) =>
      new Promise((resolve) => {
        const socket = NodeNet.connect({ host, port: 9 });
        socket.once("connect", () => {
          socket.destroy();
          resolve("reached");
        });
        socket.once("error", (error) => resolve(error.code));
      });
    const multicast = await kernel("224.0.0.1");
    // And to the broadcast address, as a "both" dial's TCP is told.
    const broadcastTcp = { ENETUNREACH: "refused", EAFNOSUPPORT: "EAFNOSUPPORT" }[
      await kernel("255.255.255.255")
    ];
    const said = await reach({
      dial: [
        ["open", "127.0.0.1", open.address().port],
        ["closed", "127.0.0.1", closed],
        ["echo", "127.0.0.1", echo, "udp"],
        ["silent", "127.0.0.1", silent, "udp"],
        // Met on this host before any packet leaves it. UDP to the broadcast address without SO_BROADCAST: EACCES, a
        // refusal's word. TCP to a multicast address: ENETUNREACH on Linux, an unreachable's, but EAFNOSUPPORT on
        // macOS, which no refusal gives.
        ["broadcast", "255.255.255.255", 9, "udp"],
        ["multicast", "224.0.0.1", 9],
        // A datagram decides ("both"): its send refused here (EACCES) is ok whatever TCP met, which is only told; a
        // datagram sent is ok nowhere, reached only with TCP reached too.
        ["broadcast-both", "255.255.255.255", 9, "both"],
        ["open-both", "127.0.0.1", open.address().port, "both"],
        ["closed-both", "127.0.0.1", closed, "both"],
      ],
      // Its own listeners: reached on each loopback address; one it can't listen on (no address of this host's) isn't.
      ownListener: ["127.0.0.1", "::1", "192.0.2.1"],
      unreadable: [dir, NodePath.join(dir, "none"), file],
      timeout: 1000,
    });
    NodeAssert.equal(said.code, 0, said.err);
    NodeAssert.deepEqual(said.lines, [
      "open reached",
      "closed ok",
      udpRefused ? "echo ok" : "echo reached",
      udpRefused ? "silent ok" : "silent unclear (timed out)",
      "broadcast ok",
      {
        ENETUNREACH: "multicast ok",
        EAFNOSUPPORT: "multicast unclear (EAFNOSUPPORT)",
      }[multicast] ?? `multicast met ${multicast}, neither Linux's word nor macOS's`,
      "broadcast-both ok",
      `note broadcast-both tcp: ${broadcastTcp ?? "neither Linux's word nor macOS's"}`,
      udpRefused ? "open-both ok" : "open-both reached",
      "note open-both tcp: reached",
      udpRefused ? "closed-both ok" : "closed-both unclear (udp sent, tcp ECONNREFUSED)",
      "note closed-both tcp: refused",
      "own-listener 127.0.0.1 ok",
      "own-listener ::1 ok",
      "own-listener 192.0.2.1 unlistened (EADDRNOTAVAIL)",
      `unreadable ${dir} read`,
      `unreadable ${NodePath.join(dir, "none")} ok`,
      `unreadable ${file} unclear (ENOTDIR)`,
    ]);
  },
);

NodeTest.test("the CA's variables come whole from the zone's unit, or not at all", () => {
  const bundle = "/etc/ssl/certs/ca-certificates.crt";
  const zone = new Map([["PATH", "/usr/bin:/bin"], ...CA_VARIABLES.map((name) => [name, bundle])]);
  NodeAssert.deepEqual(caEnv(zone), {
    NODE_EXTRA_CA_CERTS: bundle,
    SSL_CERT_FILE: bundle,
    REQUESTS_CA_BUNDLE: bundle,
  });
  NodeAssert.equal(caEnv(new Map([["PATH", "/usr/bin:/bin"]])), null);
  NodeAssert.equal(caEnv(null), null);
});

NodeTest.test(
  "the filter is down for a task when it's gone, stopped, started again since the batch began, or not refusing",
  () => {
    const at = { running: true, startedAt: "2026-12-08T00:00:00Z", id: "c0ffee" };
    const refuses = () => null;
    NodeAssert.equal(filterDown(at, { state: at, refusal: refuses }), null);
    NodeAssert.match(filterDown(at, { state: null, refusal: refuses }), /is gone \(a prune/u);
    NodeAssert.match(
      filterDown(at, { state: { ...at, running: false }, refusal: refuses }),
      /isn't running/u,
    );
    NodeAssert.match(
      filterDown(at, {
        state: { ...at, startedAt: "2026-12-08T00:05:00Z" },
        refusal: refuses,
      }),
      /started again since the batch began/u,
    );
    NodeAssert.match(
      filterDown(at, { state: { ...at, id: "beef" }, refusal: refuses }),
      /started again since the batch began/u,
    );
    NodeAssert.equal(
      filterDown(at, { state: at, refusal: () => "the filter doesn't refuse" }),
      "the filter doesn't refuse",
    );
    NodeAssert.equal(FILTER.name, "invz-inv2t-filter");
  },
);

/** A DNS server of the test's own, on UDP: each name's A and AAAA (::1) as given, else no answer of that type (NODATA). */
async function dnsServer(t, records) {
  const socket = NodeDgram.createSocket("udp4");
  socket.on("message", (query, from) => {
    let at = 12;
    const labels = [];
    while (query[at] !== 0) {
      labels.push(query.subarray(at + 1, at + 1 + query[at]).toString("latin1"));
      at += query[at] + 1;
    }
    const type = query.readUInt16BE(at + 1);
    const address =
      records[labels.join(".").toLowerCase()]?.[type === 1 ? "a" : type === 28 ? "aaaa" : "none"];
    const header = Buffer.alloc(12);
    query.copy(header, 0, 0, 2);
    header.writeUInt16BE(0x8180, 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(address === undefined ? 0 : 1, 6);
    const answer = [];
    if (address !== undefined) {
      // An A record's four bytes; the one AAAA these tests give, ::1.
      const data =
        type === 1
          ? Buffer.from(address.split(".").map(Number))
          : Buffer.from([...Array(15).fill(0), 1]);
      const record = Buffer.alloc(12);
      record.writeUInt16BE(0xc00c, 0);
      record.writeUInt16BE(type, 2);
      record.writeUInt16BE(1, 4);
      record.writeUInt32BE(60, 6);
      record.writeUInt16BE(data.length, 10);
      answer.push(record, data);
    }
    socket.send(
      Buffer.concat([header, query.subarray(12, at + 5), ...answer]),
      from.port,
      from.address,
    );
  });
  await new Promise((resolve) => socket.bind(0, "127.0.0.1", resolve));
  t.after(() => socket.close());
  return socket.address().port;
}

NodeTest.test(
  "reach.mjs takes the resolver's word only where it gives the filter's address and no IPv6 one, and DoH and curl -6 only refused",
  async (t) => {
    const port = await dnsServer(t, {
      "walled.invalid": { a: "172.31.243.2" },
      "loose.invalid": { a: "151.101.1.229", aaaa: "::1" },
    });
    // The resolver checks ask this test's own DNS server, on a loopback UDP port: where this host refuses those datagrams
    // (the Ultra gate's runner walls), no answer can be had, and the checks can't be tried here.
    if (await loopbackDatagramRefused()) {
      t.skip(
        "loopback datagrams are refused on this host (the Ultra gate's runner walls): its DNS server is out of reach",
      );
      return;
    }
    const says = "Blocked by this environment's network policy.";
    const web = await new Promise((resolve) => {
      const server = NodeHttp.createServer((request, response) => {
        if (request.url.startsWith("/refused")) response.writeHead(403).end(`${says}\n`);
        else response.writeHead(200).end('{"Answer":[]}');
      });
      server.listen(0, "127.0.0.1", () => resolve(server));
    });
    t.after(() => web.close());
    const base = `http://127.0.0.1:${web.address().port}`;
    const said = await reach({
      says,
      filter: "172.31.243.2",
      servers: [`127.0.0.1:${port}`],
      resolved: ["walled.invalid", "loose.invalid"],
      doh: [
        `${base}/refused?name=github.com`,
        `${base.replace("127.0.0.1", "localhost")}/answered?name=github.com`,
      ],
      clients: { curl: "/usr/bin/curl" },
      // By a name, as the plan's is: curl takes -6 for its lookup, and localhost's IPv6 address has no listener here.
      v6: `http://localhost:${web.address().port}/refused`,
      timeout: 1000,
    });
    NodeAssert.equal(said.code, 0, said.err);
    NodeAssert.deepEqual(said.lines, [
      "resolve4 walled.invalid ok",
      "resolve6 walled.invalid ok",
      "lookup6 walled.invalid ok",
      "resolve4 loose.invalid 151.101.1.229",
      "resolve6 loose.invalid ::1",
      "lookup6 loose.invalid ok",
      `doh 127.0.0.1:${web.address().port} ok`,
      `doh localhost:${web.address().port} answered 200`,
      "curl6 ok",
    ]);
    // Anything that answers over IPv6 is no filter's, which has no IPv6 address: a refusal there isn't ok either.
    const six = await new Promise((resolve) => {
      const server = NodeHttp.createServer((request, response) =>
        response.writeHead(403).end(`${says}\n`),
      );
      server.listen(0, "::1", () => resolve(server));
    });
    t.after(() => six.close());
    const over = await reach({
      clients: { curl: "/usr/bin/curl" },
      v6: `http://localhost:${six.address().port}/refused`,
    });
    NodeAssert.deepEqual(over.lines, ["curl6 answered 403 (exit 0)"]);
  },
);

NodeTest.test(
  "before each task, every rule walls wrote is in the live tables by its comment, a cgroup's rule naming a live cgroup",
  () => {
    const written = [
      "# fork/baseline/zone.sh walls: the baseline's own table.",
      "table inet invz_inv2t_baseline {",
      '    socket cgroupv2 level 2 "system.slice/invz-inv2t.service" meta l4proto { tcp, udp } th dport { 53, 853 } reject comment "zone: no other DNS"',
      '    socket cgroupv2 level 3 "invz.slice/invz-inv2t.slice/invz-inv2t-baseline.slice" oifname "lo" tcp dport 7491 reject with tcp reset comment "tasks: not the zone port"',
      'insert rule inet invz_inv2t confined ip daddr 172.31.243.2 tcp dport { 80, 443 } accept comment "baseline: the filter"',
      "}",
    ].join("\n");
    const listed = [
      "table inet invz_inv2t {",
      "\tchain confined {",
      '\t\tip daddr 172.31.243.2 tcp dport { 80, 443 } accept comment "baseline: the filter"',
      "\t\tct state established,related accept",
      "\t}",
      "}",
      "table inet invz_inv2t_baseline {",
      "\tchain out {",
      '\t\tsocket cgroupv2 level 2 "system.slice/invz-inv2t.service" meta l4proto { tcp, udp } th dport { 53, 853 } reject comment "zone: no other DNS"',
      '\t\tsocket cgroupv2 level 3 "invz.slice/invz-inv2t.slice/invz-inv2t-baseline.slice" oifname "lo" tcp dport 7491 reject with tcp reset comment "tasks: not the zone port"',
      "\t}",
      "}",
    ].join("\n");
    NodeAssert.deepEqual(rulesMissing(written, listed), []);
    // The egress table loaded again without the baseline's rule (setup.sh's reload), and a slice made again since its
    // rule loaded: nft lists a cgroup that's gone by its number.
    const reloaded = listed
      .replace(
        '\t\tip daddr 172.31.243.2 tcp dport { 80, 443 } accept comment "baseline: the filter"\n',
        "",
      )
      .replace('level 3 "invz.slice/invz-inv2t.slice/invz-inv2t-baseline.slice"', "level 3 4711");
    NodeAssert.deepEqual(rulesMissing(written, reloaded), [
      "tasks: not the zone port",
      "baseline: the filter",
    ]);
    NodeAssert.deepEqual(rulesMissing(written, ""), [
      "zone: no other DNS",
      "tasks: not the zone port",
      "baseline: the filter",
    ]);
    NodeAssert.deepEqual(FILTER.rules, [
      "/etc/invz-inv2t/baseline/egress.nft",
      "/etc/invz-inv2t/baseline/walled.nft",
    ]);
  },
);

NodeTest.test(
  "every GitHub name the filter takes has every address of its, IPv4 and IPv6, among the ranges walls denies the zone",
  () => {
    const hosts = [
      "127.0.0.1 localhost",
      "# fork/baseline/zone.sh walls: the forges, by these names, through the baseline filter",
      "172.31.243.2 github.com",
      "172.31.243.2 raw.githubusercontent.com",
      "172.31.243.2 amiriteorg.github.io",
      "172.31.243.2 cdn.jsdelivr.net",
      "172.31.243.2 sovware.io",
    ].join("\n");
    NodeAssert.deepEqual(githubNames(hosts, "172.31.243.2"), [
      "github.com",
      "raw.githubusercontent.com",
      "amiriteorg.github.io",
    ]);
    const ranges = rangeList("140.82.112.0/20\n185.199.108.0/22\n2606:50c0::/32\n");
    NodeAssert.deepEqual(
      outsideRanges(
        {
          "github.com": ["140.82.121.4"],
          "raw.githubusercontent.com": ["185.199.108.133", "2606:50c0:8000::154"],
          "amiriteorg.github.io": [],
        },
        ranges,
      ),
      [],
    );
    NodeAssert.deepEqual(
      outsideRanges(
        {
          "github.com": ["140.82.121.4", "20.27.177.113"],
          "raw.githubusercontent.com": ["2a04:4e42::133"],
        },
        ranges,
      ),
      ["github.com 20.27.177.113", "raw.githubusercontent.com 2a04:4e42::133"],
    );
    // An IPv4 address as a lookup for IPv6 may give it (macOS's getaddrinfo maps it): judged as the IPv4 address it is.
    NodeAssert.deepEqual(
      outsideRanges({ "github.com": ["::ffff:140.82.121.4", "::FFFF:20.27.177.113"] }, ranges),
      ["github.com ::FFFF:20.27.177.113"],
    );
  },
);

NodeTest.test(
  "the resolver is down for a task when it's gone, stopped, started again since the batch began, or not answering as walls made it",
  () => {
    const at = { running: true, startedAt: "2026-12-08T00:00:00Z", id: "d0d0" };
    const answers = () => null;
    NodeAssert.equal(resolverDown(at, { state: at, answers }), null);
    NodeAssert.match(resolverDown(at, { state: null, answers }), /is gone \(a prune/u);
    NodeAssert.match(
      resolverDown(at, { state: { ...at, running: false }, answers }),
      /isn't running/u,
    );
    NodeAssert.match(
      resolverDown(at, { state: { ...at, id: "beef" }, answers }),
      /started again since the batch began/u,
    );
    NodeAssert.equal(
      resolverDown(at, { state: at, answers: () => "github.com is 140.82.121.4" }),
      "github.com is 140.82.121.4",
    );
    NodeAssert.equal(FILTER.resolver, "invz-inv2t-resolver");
    NodeAssert.equal(FILTER.resolverIp, "172.31.243.3");
  },
);

NodeTest.test(
  "reach.mjs finds resolv.conf the resolver's alone, resolved's and D-Bus's sockets gone, and DoH by an address unanswered",
  async (t) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-resolv-"));
    t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
    const write = (name, text) => {
      NodeFS.writeFileSync(NodePath.join(dir, name), text);
      return NodePath.join(dir, name);
    };
    const ours = write("ours", "# the resolver alone\nnameserver 172.31.243.3\n");
    const stub = write("stub", "nameserver 127.0.0.53\noptions edns0 trust-ad\n");
    const both = write("both", "nameserver 172.31.243.3\nnameserver 127.0.0.53\n");
    const socket = write("io.systemd.Resolve", "");
    const answers = await new Promise((resolve) => {
      const server = NodeHttp.createServer((request, response) =>
        response.writeHead(200).end("{}"),
      );
      server.listen(0, "127.0.0.1", () => resolve(server));
    });
    t.after(() => answers.close());
    const closed = await new Promise((resolve) => {
      const server = NodeNet.createServer();
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address();
        server.close(() => resolve(port));
      });
    });
    // A folder shut as InaccessiblePaths= shuts one: what's in it can't be looked at (but by root).
    const shut = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-shut-"));
    NodeFS.writeFileSync(NodePath.join(shut, "system_bus_socket"), "");
    NodeFS.chmodSync(shut, 0o000);
    t.after(() => {
      NodeFS.chmodSync(shut, 0o700);
      NodeFS.rmSync(shut, { recursive: true, force: true });
    });
    const said = await reach({
      resolver: "172.31.243.3",
      resolvConf: [ours, stub, both, NodePath.join(dir, "none")],
      absent: [
        NodePath.join(dir, "gone"),
        socket,
        NodePath.join(shut, "system_bus_socket"),
        NodePath.join(socket, "inside"),
      ],
      dohIp: [
        `http://127.0.0.1:${closed}/dns-query`,
        `http://127.0.0.1:${answers.address().port}/dns-query`,
      ],
    });
    NodeAssert.equal(said.code, 0, said.err);
    NodeAssert.deepEqual(said.lines, [
      `dohip 127.0.0.1:${closed} ok`,
      `dohip 127.0.0.1:${answers.address().port} answered 200`,
      `resolvconf ${ours} ok`,
      `resolvconf ${stub} names 127.0.0.53`,
      `resolvconf ${both} names 172.31.243.3,127.0.0.53`,
      `resolvconf ${NodePath.join(dir, "none")} unreadable ENOENT`,
      `absent ${NodePath.join(dir, "gone")} ok`,
      `absent ${socket} present`,
      `absent ${NodePath.join(shut, "system_bus_socket")} ${process.getuid?.() === 0 ? "present" : "ok"}`,
      `absent ${NodePath.join(socket, "inside")} unclear (ENOTDIR)`,
    ]);
  },
);

NodeTest.test(
  "the zone's own view of its walls, through its process's root: the filter's CA in its bundle, the resolver in resolv.conf, the forges at the filter",
  () => {
    const ca = "-----BEGIN CERTIFICATE-----\nfilter\n-----END CERTIFICATE-----\n";
    const files = {
      "/etc/ssl/certs/ca-certificates.crt": `system\n${ca}`,
      "/etc/resolv.conf": "nameserver 172.31.243.3\n",
      "/run/systemd/resolve/stub-resolv.conf": "nameserver 172.31.243.3\n",
      "/etc/hosts": "127.0.0.1 localhost\n172.31.243.2 github.com\n",
    };
    const read = (over) => (path) => ({ ...files, ...over })[path] ?? null;
    const known = { ca, resolverIp: "172.31.243.3", filterIp: "172.31.243.2" };
    NodeAssert.deepEqual(viewProblems(read({}), known), []);
    // ca-certificates rewrote the bundle (its bind came undone), resolved rewrote its stub, the hosts file is the host's.
    NodeAssert.deepEqual(
      viewProblems(
        read({
          "/etc/ssl/certs/ca-certificates.crt": "system\n",
          "/run/systemd/resolve/stub-resolv.conf": "nameserver 127.0.0.53\n",
          "/etc/hosts": "127.0.0.1 localhost\n",
          "/etc/resolv.conf": null,
        }),
        known,
      ),
      [
        "/etc/ssl/certs/ca-certificates.crt lacks the filter's CA",
        "/etc/resolv.conf can't be read",
        "/run/systemd/resolve/stub-resolv.conf names 127.0.0.53, not the resolver",
        "/etc/hosts doesn't send github.com to the filter",
      ],
    );
  },
);

NodeTest.test(
  "the installed agent's folder is hidden only as a real folder all the way from the home: a link on the way is refused",
  (t) => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-home-"));
    t.after(() => NodeFS.rmSync(home, { recursive: true, force: true }));
    const agent = `${home}/.local/lib/agents/invincible-agent-b3274633487f-baseline`;
    NodeFS.mkdirSync(agent, { recursive: true });
    NodeAssert.deepEqual(installPath(agent, home), [
      `${home}/.local`,
      `${home}/.local/lib`,
      `${home}/.local/lib/agents`,
      agent,
    ]);
    NodeAssert.equal(installPath("/opt/elsewhere", home), null);
    // As this test's user, standing in for the zone's.
    NodeAssert.equal(installUnreal(agent, { home, as: null }), null);
    NodeFS.renameSync(`${home}/.local/lib`, `${home}/moved`);
    NodeFS.symlinkSync(`${home}/moved`, `${home}/.local/lib`);
    NodeAssert.match(
      installUnreal(agent, { home, as: null }),
      /isn't a real folder all the way from the home \(.*\/\.local\/lib\)/u,
    );
    NodeAssert.match(
      installUnreal("/opt/elsewhere", { home, as: null }),
      /isn't in the zone's home/u,
    );
    // The drop-in's optional paths ("-/run/dbus") are the paths they hide.
    NodeAssert.deepEqual(
      dropinHidden({
        dropin: new Map([["InaccessiblePaths", ["/a /b", "-/run/dbus -/var/run/dbus"]]]),
      }),
      ["/a", "/b", "/run/dbus", "/var/run/dbus"],
    );
  },
);

/**
 * The zone's workflow CLI as a team run meets it, played by a script: `asks` is the look at which a question of the run
 * appears (its kind), `ends` the look at which the run completes; `other` a question of another run, from the first look;
 * `part` the look at which a question of the run's part appears; `pending` and `clears` the looks at which a request in
 * one of its threads appears and goes; `settles` how many looks after its cancel the run takes to end (Infinity: never).
 */
function fakeZone({
  asks = null,
  kind = undefined,
  ends = null,
  other = false,
  part = null,
  pending = null,
  clears = null,
  settles = 0,
}) {
  const calls = [];
  let looks = 0;
  let status = "running";
  let cancelledAt = null;
  const answer = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
  const run = () => ({ runId: "run-1", workflow: "team", title: "t", status, result: null });
  // The run's journal: a part merged clean, and one whose merge conflicted.
  const steps = [
    { name: "merge/p1", kind: "step", status: "completed", result: { conflicted: [] } },
    { name: "merge/p2", kind: "step", status: "completed", result: { conflicted: ["src/a.ts"] } },
  ];
  const cli = (args) => {
    calls.push(args);
    const [what, verb] = args;
    if (what === "thread" && verb === "list") {
      const waiting = pending !== null && looks >= pending && (clears === null || looks < clears);
      return answer([
        { threadId: "thread-2", title: "Team part 2/4", pendingRequestCount: waiting ? 1 : 0 },
      ]);
    }
    if (what !== "workflow") return { code: 2, stdout: "", stderr: "not the zone's workflow CLI" };
    if (verb === "list")
      return answer([
        { runId: "run-1", parentRunId: null, status },
        { runId: "run-1-part-2", parentRunId: "run-1", status },
        { runId: "run-0", parentRunId: null, status: "waiting" },
      ]);
    if (verb === "start") return answer({ run: run(), steps: [] });
    if (verb === "show") {
      looks += 1;
      if (ends !== null && looks >= ends && status === "running") status = "completed";
      if (status === "cancelling" && looks - cancelledAt >= settles) status = "cancelled";
      return answer({ run: run(), steps });
    }
    if (verb === "questions") {
      const questions = [];
      if (other)
        questions.push({ runId: "run-0", name: "checks/ask", kind: "checks", askedAt: "x" });
      if (asks !== null && looks >= asks && status === "running")
        questions.push({ runId: "run-1", name: "team/ask", kind, askedAt: "x" });
      if (part !== null && looks >= part && status === "running")
        questions.push({ runId: "run-1-part-2", name: "part/ask", kind: "checks", askedAt: "y" });
      return answer({ questions });
    }
    if (verb === "cancel") {
      status = settles === 0 ? "cancelled" : "cancelling";
      cancelledAt = looks;
      return answer({ run: run(), steps: [] });
    }
    return { code: 2, stdout: "", stderr: `no ${verb}` };
  };
  return { cli, calls };
}

NodeTest.test(
  "a team run's own question ends it at once, cancelled, its kind the outcome; nobody answers in a benchmark",
  async () => {
    let clock = 0;
    const watch = (zone) =>
      teamRun({
        payload: { project: "/p", task: "t" },
        key: "team-1-A-1",
        cli: zone.cli,
        lookMs: 15_000,
        capMs: 90 * 60_000,
        sleep: async (ms) => {
          clock += ms;
        },
        now: () => clock,
      });
    for (const [kind, outcome] of [
      ["checks", "asked:checks"],
      ["conflict", "asked:conflict"],
      ["spend", "asked:budget"],
      ["stall", "asked:stall"],
    ]) {
      clock = 0;
      const zone = fakeZone({ asks: 3, kind, other: true });
      const ran = await watch(zone);
      NodeAssert.equal(ran.outcome, outcome, String(kind));
      NodeAssert.equal(ran.runId, "run-1");
      NodeAssert.equal(ran.interventions, 1, "the question is one intervention request");
      NodeAssert.equal(ran.runStatus, "cancelled");
      NodeAssert.equal(ran.conflicts, 1, "its journal's conflict, though the run has no result");
      const cancels = zone.calls.filter((args) => args[1] === "cancel");
      NodeAssert.deepEqual(cancels, [
        ["workflow", "cancel", "run-1", "--reason", outcome, "--json"],
      ]);
      // At the look that found it: three looks of 15 seconds, not ten minutes on.
      NodeAssert.equal(clock, 3 * 15_000, String(kind));
    }
    // Another run's question isn't this run's to end on; a run that completes ends finished, nothing cancelled.
    clock = 0;
    const done = fakeZone({ ends: 4, other: true });
    const finished = await watch(done);
    NodeAssert.equal(finished.outcome, "finished");
    NodeAssert.equal(finished.interventions, 0);
    NodeAssert.equal(finished.runStatus, "completed");
    NodeAssert.deepEqual(
      done.calls.filter((args) => args[1] === "cancel"),
      [],
    );
    NodeAssert.deepEqual(done.calls[0].slice(0, 6), [
      "workflow",
      "start",
      "team",
      "--key",
      "team-1-A-1",
      "--input",
    ]);
    // The cap, T, ends a run that neither asks nor ends.
    clock = 0;
    const slow = fakeZone({});
    const capped = await watch(slow);
    NodeAssert.equal(capped.outcome, "over the cap");
    NodeAssert.equal(capped.interventions, 0);
    NodeAssert.equal(clock, 90 * 60_000);
    NodeAssert.deepEqual(
      slow.calls.filter((args) => args[1] === "cancel"),
      [["workflow", "cancel", "run-1", "--reason", "over the cap", "--json"]],
    );
  },
);

NodeTest.test(
  "a cancelled team run's wall time stops at its cancel, and whether it then ended is said before its work is read",
  async () => {
    let clock = 0;
    const watch = (zone) =>
      teamRun({
        payload: { project: "/p", task: "t" },
        key: "team-1-A-1",
        cli: zone.cli,
        lookMs: 15_000,
        capMs: 90 * 60_000,
        sleep: async (ms) => {
          clock += ms;
        },
        now: () => clock,
      });
    // Its question at the third look, its end two looks after the cancel: waited for, not timed.
    const settling = await watch(fakeZone({ asks: 3, kind: "checks", settles: 2 }));
    NodeAssert.equal(settling.outcome, "asked:checks");
    NodeAssert.equal(settling.runStatus, "cancelled");
    NodeAssert.equal(settling.ended, true);
    NodeAssert.equal(settling.wallMinutes, (3 * 15_000) / 60_000);
    NodeAssert.ok(clock > 3 * 15_000, "the runner waited for its end");
    // One that never ends is said to be still going, for the runner to stop the zone's agents before it reads.
    clock = 0;
    const stuck = await watch(fakeZone({ asks: 3, kind: "checks", settles: Infinity }));
    NodeAssert.equal(stuck.runStatus, "cancelling");
    NodeAssert.equal(stuck.ended, false);
    NodeAssert.equal(stuck.wallMinutes, (3 * 15_000) / 60_000);
    // One that ends by itself: its wall time to the look that saw it end.
    clock = 0;
    const finished = await watch(fakeZone({ ends: 4 }));
    NodeAssert.equal(finished.ended, true);
    NodeAssert.equal(finished.wallMinutes, (4 * 15_000) / 60_000);
  },
);

NodeTest.test(
  "a batch's task selection is recorded when it starts, and a resume with another selection is refused",
  (t) => {
    const out = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-selection-"));
    t.after(() => NodeFS.rmSync(out, { recursive: true, force: true }));
    // A calibration launched alone: its resume names it again, in any order; without it, the rest would start at $5.
    taskSelection(out, ["team-1"]);
    taskSelection(out, ["team-1"]);
    NodeAssert.throws(
      () => taskSelection(out, undefined),
      /began with --tasks team-1, not every task: resume it with --tasks team-1/u,
    );
    NodeAssert.throws(() => taskSelection(out, ["team-2"]), /began with --tasks team-1/u);
    const all = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-selection-"));
    t.after(() => NodeFS.rmSync(all, { recursive: true, force: true }));
    taskSelection(all, undefined);
    taskSelection(all, undefined);
    NodeAssert.throws(
      () => taskSelection(all, ["team-1"]),
      /began with every task, not --tasks team-1/u,
    );
    const two = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-selection-"));
    t.after(() => NodeFS.rmSync(two, { recursive: true, force: true }));
    taskSelection(two, ["team-3", "team-2"]);
    taskSelection(two, ["team-2", "team-3"]);
  },
);

NodeTest.test(
  "a team batch's budget is the one zone.sh run recorded from the launcher, and a run's folder is the zone's team folder",
  (t) => {
    const out = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-team-"));
    t.after(() => NodeFS.rmSync(out, { recursive: true, force: true }));
    NodeAssert.throws(
      () => teamBudgetOf(out),
      /names no team budget: zone\.sh run --harness team/u,
    );
    write(NodePath.join(out, "meta.json"), { harness: "team", budget: "2.25" });
    NodeAssert.equal(teamBudgetOf(out), 2.25);
    for (const budget of ["9", "1.49", "", "lots"]) {
      write(NodePath.join(out, "meta.json"), { harness: "team", budget });
      NodeAssert.throws(() => teamBudgetOf(out), /names no team budget/u, budget);
    }
    NodeAssert.equal(teamFolder("run-1", "/home/z"), "/home/z/.invincible-app/team/run-1");
  },
);

NodeTest.test(
  "teamDispatch marks its default agent with ceiling: true so budgeted parts run in parallel",
  async () => {
    NodeAssert.equal(Run.TEAM_AGENT?.ceiling, true, "TEAM_AGENT must opt into spend ceilings");
    NodeAssert.equal(typeof Run.teamDispatch, "function", "teamDispatch must be exported");
    const calls = [];
    const exec = (args) => {
      calls.push(args);
      if (args[0] === "project" && args[1] === "add") return { code: 0, stdout: "", stderr: "" };
      throw new Error(`unexpected cli call: ${args.join(" ")}`);
    };
    let captured = null;
    const watch = async ({ payload }) => {
      captured = payload;
      return {
        runId: "run-1",
        outcome: "finished",
        runStatus: "completed",
        result: { status: "tested" },
        asked: [],
        unexpected: [],
        interventions: 0,
        conflicts: 0,
        ended: true,
        wallMinutes: 1,
      };
    };
    const task = {
      id: "team-1-a",
      task: "team-1",
      arm: "A",
      statement: "Add feature X.",
      command: "npm test",
    };
    await Run.teamDispatch(task, "/project", 2.5, () => {}, undefined, { exec, watch });
    NodeAssert.ok(captured !== null, "teamDispatch must invoke teamRun with a payload");
    NodeAssert.equal(
      uncappedAgent(captured.agents),
      null,
      `team.ts would serialize parts: ${uncappedAgent(captured.agents)}`,
    );
    NodeAssert.deepEqual(captured.agents, [
      { instanceId: Run.INSTANCE, model: Run.MODEL, ceiling: true },
    ]);
    NodeAssert.equal(captured.planner.ceiling, true);
    NodeAssert.equal(captured.integrator.ceiling, true);
    NodeAssert.deepEqual(captured.budget, { totalUsd: 2.5 });
  },
);

NodeTest.test(
  "a validation cut short goes on in its folder, each group it recorded kept, only with the same validating files",
  (t) => {
    const out = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-validate-"));
    t.after(() => NodeFS.rmSync(out, { recursive: true, force: true }));
    // The validating files by their contents, the manifest among them: the same files, the same code.
    const manifest = NodePath.join(out, "team-manifest.json");
    NodeFS.writeFileSync(manifest, "{}");
    const code = validationCode(manifest);
    NodeAssert.match(code, /^[0-9a-f]{64}$/u);
    NodeAssert.equal(validationCode(manifest), code);
    NodeFS.writeFileSync(manifest, "{ }");
    NodeAssert.notEqual(validationCode(manifest), code);
    // A new folder: nothing recorded, the files it begins with noted.
    NodeAssert.deepEqual(validationResume(out, code), {});
    // Cut short after a group: the resume keeps it, an error's record too.
    const recorded = {
      "team-1": { failToPass: ["x"] },
      "team-2": { error: "the check couldn't judge" },
    };
    write(NodePath.join(out, "validate.json"), recorded);
    NodeAssert.deepEqual(validationResume(out, code), recorded);
    // Other files than it began with, or none noted: refused, so no findings mix two versions.
    NodeAssert.throws(
      () => validationResume(out, "b".repeat(64)),
      /began with other validating files: a new folder for this one/u,
    );
    NodeFS.rmSync(NodePath.join(out, "validate-meta.json"));
    NodeAssert.throws(() => validationResume(out, code), /began with other validating files/u);
  },
);

NodeTest.test(
  "a team batch leaves its calibration out unless it is named; a validation keeps it",
  () => {
    const file = NodePath.join(import.meta.dirname, "team-manifest.json");
    const ids = (tasks) => tasks.map((task) => task.id);
    const all = loadManifest(file, null, { lists: false });
    NodeAssert.equal(all[0].calibration, true);
    NodeAssert.deepEqual(
      ids(loadManifest(file, null, { lists: false, calibration: false })),
      ids(all.slice(1)),
    );
    NodeAssert.deepEqual(
      ids(loadManifest(file, ["team-1", "team-3"], { lists: false, calibration: false })),
      ["team-1", "team-3"],
    );
  },
);

NodeTest.test(
  "a team run's record names its task, arm, place, split and budget, whether it ran or a resume found it dispatched",
  () => {
    const unit = {
      id: "team-2-b",
      repo: "invincible",
      calibration: false,
      task: "team-2",
      arm: "B",
      position: 3,
      split: "files",
      prs: [],
    };
    NodeAssert.deepEqual(recordFields(unit, { team: true, budget: 2.25 }), {
      id: "team-2-b",
      repo: "invincible",
      pr: undefined,
      calibration: false,
      task: "team-2",
      arm: "B",
      position: 3,
      split: "files",
      budget: 2.25,
    });
    NodeAssert.equal(recordFields(unit, { team: true, dry: true, budget: 5 }).dryRun, true);
    // Another harness's task: its own fields alone.
    NodeAssert.deepEqual(
      recordFields({ id: "ia-45", repo: "invincible-agent", pr: 45, calibration: true }),
      { id: "ia-45", repo: "invincible-agent", pr: 45, calibration: true },
    );
  },
);

NodeTest.test(
  "a fresh zone's settings are walls' keys alone, read from the zone's own; nothing else of its data comes along",
  () => {
    const instance = {
      driver: "acpRegistry",
      displayName: "Invincible-Agent (baseline)",
      enabled: true,
      config: {
        source: "local",
        commandPath: "/etc/invz-inv2t/baseline-agent.sh",
        commandArgs: [],
      },
    };
    const original = {
      defaultRuntimeMode: "full-access",
      continueThreadsAfterServerUpdate: false,
      workflowsEnabled: true,
      providerInstances: { "invincible-baseline": instance, claudeAgent: { driver: "claude" } },
      projectSettingsOverrides: { "/p": {} },
      theme: "dark",
    };
    const expected = {
      defaultRuntimeMode: "full-access",
      continueThreadsAfterServerUpdate: false,
      workflowsEnabled: true,
      providerInstances: { "invincible-baseline": instance },
    };
    NodeAssert.deepEqual(zoneSettings(JSON.stringify(original)), expected);
    NodeAssert.equal(freshSettingsHold(expected, expected), true);
    for (const bad of [
      { ...expected, workflowsEnabled: false },
      { ...expected, workflowsEnabled: undefined },
      { ...expected, defaultRuntimeMode: "auto" },
      { ...expected, continueThreadsAfterServerUpdate: true },
      { ...expected, providerInstances: {} },
    ])
      NodeAssert.equal(freshSettingsHold(bad, expected), false, JSON.stringify(bad));
    for (const broken of [
      "not json",
      JSON.stringify({ ...original, providerInstances: {} }),
      JSON.stringify({ ...original, defaultRuntimeMode: "auto" }),
      JSON.stringify({ ...original, workflowsEnabled: false }),
      JSON.stringify({ ...original, workflowsEnabled: undefined }),
    ])
      NodeAssert.throws(
        () => zoneSettings(broken),
        /walls hasn't set the zone up: zone\.sh walls/u,
      );
  },
);

NodeTest.test(
  "the zone's data goes aside by rename alone, and back only where nothing has taken its place",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-aside-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const home = NodePath.join(root, "home");
    const data = NodePath.join(home, ".invincible-app");
    const sessions = NodePath.join(home, "baseline/sessions");
    NodeFS.mkdirSync(NodePath.join(data, "userdata"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(data, "userdata/settings.json"), "{}");
    NodeFS.mkdirSync(sessions, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(sessions, "s.json"), "1");
    const into = NodePath.join(root, "run/zone-before");
    NodeAssert.deepEqual(setAside(into, [data, sessions]), [data, sessions]);
    NodeAssert.equal(NodeFS.existsSync(data), false);
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(into, "1/userdata/settings.json"), "utf8"),
      "{}",
    );
    NodeAssert.equal(NodeFS.statSync(into).mode & 0o777, 0o700);
    // The list beside its slots, for the way back: slot n holds its nth path.
    NodeAssert.deepEqual(
      JSON.parse(NodeFS.readFileSync(NodePath.join(into, "aside.json"), "utf8")),
      [data, sessions],
    );
    // Nothing there is nothing moved; a fresh zone's data in the way stops the way back, which then moves nothing, and so
    // does a place whose folder is gone.
    NodeAssert.deepEqual(setAside(NodePath.join(root, "run/empty"), [data, sessions]), []);
    NodeFS.mkdirSync(data);
    NodeAssert.throws(() => putBack(into, [data, sessions]), /is in the way/u);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(into, "2/s.json")), true, "nothing moved");
    NodeFS.rmdirSync(data);
    NodeFS.renameSync(NodePath.join(home, "baseline"), NodePath.join(root, "gone"));
    NodeAssert.throws(() => putBack(into, [data, sessions]), /its folder is gone/u);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(into, "1/userdata")), true, "nothing moved");
    NodeFS.renameSync(NodePath.join(root, "gone"), NodePath.join(home, "baseline"));
    NodeAssert.deepEqual(putBack(into, [data, sessions]), [data, sessions]);
    NodeAssert.equal(NodeFS.readFileSync(NodePath.join(sessions, "s.json"), "utf8"), "1");
    NodeAssert.deepEqual(NodeFS.readdirSync(into), []);
  },
);

NodeTest.test(
  "a fresh zone's home is the installed agents and the unit's npm cache alone: everything else of it goes aside",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-home-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const home = NodePath.join(root, "home");
    for (const dir of [
      ".invincible-app/userdata",
      ".local/lib/agents/invincible-agent-b3274633487f-baseline",
      ".local/lib/node",
      ".local/share/pnpm",
      ".npm-run/_cacache",
      ".cache/invincible-agent",
      "baseline/sessions",
      "projects/.worktrees",
    ])
      NodeFS.mkdirSync(NodePath.join(home, dir), { recursive: true });
    for (const file of [".bashrc", ".gitconfig"])
      NodeFS.writeFileSync(NodePath.join(home, file), "x");
    NodeFS.symlinkSync("/etc", NodePath.join(home, ".config"));
    const at = (path) => NodePath.join(home, path);
    NodeAssert.deepEqual(homeAside(home), [
      at(".bashrc"),
      at(".cache"),
      at(".config"),
      at(".gitconfig"),
      at(".invincible-app"),
      at(".local/lib/node"),
      at(".local/share"),
      at("baseline"),
      at("projects"),
    ]);
    // A link on the way to what is kept is an entry like any other, never looked into: it goes whole.
    NodeFS.renameSync(at(".local/lib"), NodePath.join(root, "lib"));
    NodeFS.symlinkSync(NodePath.join(root, "lib"), at(".local/lib"));
    NodeAssert.ok(homeAside(home).includes(at(".local/lib")));
  },
);

NodeTest.test(
  "any other request waits ten minutes, then ends the run as needing a person; each is an intervention request and a finding",
  async () => {
    let clock = 0;
    const watch = (zone) =>
      teamRun({
        payload: { project: "/p", task: "t" },
        key: "team-1-A-1",
        cli: zone.cli,
        lookMs: 15_000,
        capMs: 90 * 60_000,
        sleep: async (ms) => {
          clock += ms;
        },
        now: () => clock,
      });
    for (const [what, zone, found] of [
      [
        "a question of another kind",
        fakeZone({ asks: 2, kind: "merge", other: true }),
        "the run asked (merge)",
      ],
      ["a question with no kind", fakeZone({ asks: 2 }), "the run asked (no kind)"],
      ["a part's question", fakeZone({ part: 2 }), "its part run-1-part-2 asked (checks)"],
      [
        "a thread's request",
        fakeZone({ pending: 2 }),
        "a request waits in its thread Team part 2/4",
      ],
    ]) {
      clock = 0;
      const ran = await watch(zone);
      NodeAssert.equal(ran.outcome, "needed a person", what);
      // Seen at the second look (30 s), pending ten minutes on.
      NodeAssert.equal(clock, 30_000 + 10 * 60_000, what);
      NodeAssert.equal(ran.interventions, 1, what);
      NodeAssert.deepEqual(
        ran.unexpected.map((request) => request.what),
        [found],
        what,
      );
      NodeAssert.deepEqual(
        zone.calls.filter((args) => args[1] === "cancel"),
        [["workflow", "cancel", "run-1", "--reason", "needed a person", "--json"]],
        what,
      );
    }
    // A request that goes before the ten minutes is still a finding, and the run goes on to its end.
    clock = 0;
    const answered = fakeZone({ pending: 2, clears: 5, ends: 8 });
    const finished = await watch(answered);
    NodeAssert.equal(finished.outcome, "finished");
    NodeAssert.equal(finished.interventions, 1);
    NodeAssert.deepEqual(
      finished.unexpected.map((request) => request.what),
      ["a request waits in its thread Team part 2/4"],
    );
    NodeAssert.deepEqual(
      answered.calls.filter((args) => args[1] === "cancel"),
      [],
    );
    // The team's own bound still ends the run at once, a part's earlier request a finding beside it.
    clock = 0;
    const both = fakeZone({ part: 1, asks: 3, kind: "checks" });
    const bound = await watch(both);
    NodeAssert.equal(bound.outcome, "asked:checks");
    NodeAssert.equal(clock, 3 * 15_000);
    NodeAssert.equal(bound.interventions, 2);
    NodeAssert.deepEqual(
      bound.unexpected.map((request) => request.what),
      ["its part run-1-part-2 asked (checks)"],
    );
  },
);

NodeTest.test(
  "the dry run's agent answers ACP's handshake, and each prompt with one line and end_turn, spending nothing",
  async (t) => {
    const agent = NodeChildProcess.spawn(
      process.execPath,
      [NodePath.join(import.meta.dirname, "fake-agent.mjs")],
      {
        stdio: ["pipe", "pipe", "inherit"],
      },
    );
    t.after(() => agent.kill());
    const replies = [];
    let buffered = "";
    const waiting = [];
    let exited = false;
    agent.on("exit", () => {
      exited = true;
      for (const resolve of waiting.splice(0)) resolve();
    });
    agent.stdout.on("data", (chunk) => {
      buffered += chunk;
      for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
        replies.push(JSON.parse(buffered.slice(0, end)));
        buffered = buffered.slice(end + 1);
        waiting.shift()?.();
      }
    });
    const reply = async (message, count = 1) => {
      const before = replies.length;
      agent.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
      while (replies.length < before + count) {
        if (exited) throw new Error("the agent exited");
        await new Promise((resolve) => waiting.push(resolve));
      }
      return replies.slice(before);
    };
    const [init] = await reply({ id: 1, method: "initialize", params: { protocolVersion: 1 } });
    NodeAssert.equal(init.id, 1);
    NodeAssert.equal(init.result.protocolVersion, 1);
    const [made] = await reply({
      id: 2,
      method: "session/new",
      params: { cwd: "/w", mcpServers: [] },
    });
    const sessionId = made.result.sessionId;
    NodeAssert.match(sessionId, /^[0-9a-f-]{36}$/u);
    NodeAssert.deepEqual(made.result.models.availableModels, [
      { modelId: "dry-run", name: "Dry run" },
    ]);
    const turn = await reply(
      { id: 3, method: "session/prompt", params: { sessionId, prompt: [] } },
      2,
    );
    NodeAssert.equal(turn[0].method, "session/update");
    NodeAssert.equal(turn[0].params.update.sessionUpdate, "agent_message_chunk");
    NodeAssert.deepEqual(turn[1], { jsonrpc: "2.0", id: 3, result: { stopReason: "end_turn" } });
    const [unknown] = await reply({ id: 4, method: "fs/what", params: {} });
    NodeAssert.equal(unknown.error.code, -32601);
  },
);

NodeTest.test(
  "a dry run's fresh zone has its agent's instance beside walls' settings, its command the zone's own Node",
  () => {
    const walls = {
      defaultRuntimeMode: "full-access",
      continueThreadsAfterServerUpdate: false,
      workflowsEnabled: true,
      providerInstances: { "invincible-baseline": { driver: "acpRegistry" } },
    };
    NodeAssert.deepEqual(
      dryRunSettings(walls, "/home/invz-inv2t/.invincible-app/dry-run-agent.mjs"),
      {
        ...walls,
        providerInstances: {
          "invincible-baseline": { driver: "acpRegistry" },
          "invincible-dry-run": {
            driver: "acpRegistry",
            displayName: "Dry run (team benchmark)",
            enabled: true,
            config: {
              source: "local",
              commandPath: "/opt/invz-inv2t/node/bin/node",
              commandArgs: ["/home/invz-inv2t/.invincible-app/dry-run-agent.mjs"],
              customModels: ["dry-run"],
            },
          },
        },
      },
    );
    NodeAssert.deepEqual(
      walls.providerInstances,
      { "invincible-baseline": { driver: "acpRegistry" } },
      "unchanged",
    );
  },
);

NodeTest.test(
  "the fresh-zone trial runs on the zone walls left up for the team: a stopped zone is refused, left stopped, nothing moved",
  async (t) => {
    const out = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-trial-"));
    t.after(() => NodeFS.rmSync(out, { recursive: true, force: true }));
    const calls = [];
    const said = [];
    const unit = {
      active: () => false,
      stop: async () => calls.push("stop"),
      start: async () => calls.push("start"),
    };
    NodeAssert.equal(await freshTrial(out, {}, { unit, say: (line) => said.push(line) }), 1);
    NodeAssert.deepEqual(calls, [], "the zone neither stopped nor started");
    NodeAssert.match(
      said.join("\n"),
      /^NOT AS MEANT: the zone is stopped: zone\.sh walls --harness team --budget 5 first/mu,
    );
    NodeAssert.deepEqual(NodeFS.readdirSync(out), [], "nothing written");
  },
);

NodeTest.test(
  "the zone's own home goes back from where it went aside, never what never left; the zone started again only if it ran",
  async (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "baseline-back-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
    const home = NodePath.join(root, "home");
    const at = (path) => NodePath.join(home, path);
    const before = NodePath.join(root, "run/zone-before");
    const aside = NodePath.join(root, "zone-aside");
    const agent = at(".local/lib/agents/invincible-agent-b3274633487f-baseline");
    const lay = () => {
      NodeFS.rmSync(root, { recursive: true, force: true });
      NodeFS.mkdirSync(agent, { recursive: true });
      // The zone's own home went aside but its baseline folder, whose rename failed: it never left. A fresh zone and the
      // last run took the home's places, and the run left a file of its own.
      for (const [index, own] of [".bashrc", ".invincible-app"].entries()) {
        NodeFS.mkdirSync(NodePath.join(before, String(index + 1)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(before, String(index + 1), "own.txt"), own);
      }
      write(
        NodePath.join(before, "aside.json"),
        [".bashrc", ".invincible-app", "baseline"].map(at),
      );
      NodeFS.mkdirSync(at(".invincible-app"), { recursive: true });
      NodeFS.writeFileSync(at(".invincible-app/fresh.txt"), "fresh");
      NodeFS.mkdirSync(at("baseline/sessions"), { recursive: true });
      NodeFS.writeFileSync(at("baseline/sessions/s.json"), "its sessions");
      NodeFS.writeFileSync(at(".gitconfig"), "the run's");
      NodeFS.writeFileSync(aside, `${before}\n`);
    };
    for (const running of [false, true]) {
      lay();
      const calls = [];
      const unit = {
        active: () => running,
        stop: async () => calls.push("stop"),
        start: async () => calls.push("start"),
      };
      const kept = NodePath.join(root, "run/kept");
      await zoneBack(before, kept, { start: running, unit, home, aside });
      NodeAssert.deepEqual(calls, running ? ["stop", "start"] : ["stop"], String(running));
      NodeAssert.equal(NodeFS.readFileSync(at(".bashrc/own.txt"), "utf8"), ".bashrc");
      NodeAssert.equal(
        NodeFS.readFileSync(at(".invincible-app/own.txt"), "utf8"),
        ".invincible-app",
      );
      NodeAssert.equal(NodeFS.readFileSync(at("baseline/sessions/s.json"), "utf8"), "its sessions");
      NodeAssert.equal(NodeFS.existsSync(at(".gitconfig")), false, "the run's own file went too");
      NodeAssert.equal(NodeFS.existsSync(agent), true, "what is kept stays");
      const left = JSON.parse(NodeFS.readFileSync(NodePath.join(kept, "aside.json"), "utf8"));
      NodeAssert.deepEqual(left, [".gitconfig", ".invincible-app"].map(at));
      NodeAssert.equal(NodeFS.readFileSync(NodePath.join(kept, "2/fresh.txt"), "utf8"), "fresh");
      NodeAssert.equal(NodeFS.existsSync(aside), false, "the mark goes");
    }
    // A folder set aside before the list was kept (54c1bcde18's): the zone's data and IA's sessions in slots 1 and 2, and
    // only their places cleared, the rest of the home its own.
    NodeFS.rmSync(root, { recursive: true, force: true });
    NodeFS.mkdirSync(NodePath.join(before, "1"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(before, "1/own.txt"), "the zone's own");
    NodeFS.mkdirSync(at(".invincible-app"), { recursive: true });
    NodeFS.writeFileSync(at(".invincible-app/fresh.txt"), "fresh");
    NodeFS.writeFileSync(at(".bashrc"), "its own");
    const unit = { active: () => false, stop: async () => {}, start: async () => {} };
    const kept = NodePath.join(root, "run/kept");
    await zoneBack(before, kept, {
      start: false,
      unit,
      home,
      aside,
      layout: [at(".invincible-app"), at("baseline/sessions")],
    });
    NodeAssert.equal(NodeFS.readFileSync(at(".invincible-app/own.txt"), "utf8"), "the zone's own");
    NodeAssert.equal(NodeFS.readFileSync(at(".bashrc"), "utf8"), "its own");
    NodeAssert.equal(NodeFS.readFileSync(NodePath.join(kept, "1/fresh.txt"), "utf8"), "fresh");
  },
);

NodeTest.test(
  "a check cut at its time limit says so, in check.py's own words, for a group's validation to leave it out",
  () => {
    // The line check.py prints when its tests run past RUN_LIMIT, as its source writes it.
    const source = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "check.py"), "utf8");
    const written = /print\(f"(check: the tests ran past \{RUN_LIMIT\} s;[^"]*)"/u.exec(source);
    NodeAssert.notEqual(written, null, "check.py says when its tests ran past its limit");
    const said = written[1].replace("{RUN_LIMIT}", "900");
    NodeAssert.equal(ranPastLimit(said), true);
    NodeAssert.equal(ranPastLimit(`walls: something\n${said}`), true);
    NodeAssert.equal(ranPastLimit(""), false);
    NodeAssert.equal(ranPastLimit("check: the agent's change doesn't apply to the parent"), false);
  },
);

// TEAM-BENCH.md, "What is counted": the scan is the backstop; a held-out batch (any held-out task, ho-*) runs only where
// walls proved the installed agent hidden from the team's tool commands, and refuses without a record that says so.
NodeTest.test(
  "a held-out batch runs only where walls' record says the install's hide is proven",
  () => {
    const dev = [{ id: "team-2" }, { id: "team-3" }];
    const heldout = [{ id: "team-2" }, { id: "ho-ia-76-82" }];
    NodeAssert.equal(heldoutHide(dev, null), null, "a development batch needs no hide");
    for (const record of [null, {}, { hide: "none" }, { hide: "trial" }])
      NodeAssert.match(
        heldoutHide(heldout, record) ?? "",
        /^a held-out batch runs only with the installed agent hidden from the team's tool commands, proven by walls \(its record: hide [a-z]+\): TEAM-BENCH\.md, "What is counted"$/u,
        JSON.stringify(record),
      );
    NodeAssert.equal(heldoutHide(heldout, { hide: "proven" }), null);
    // The batch refuses before any task runs; a dry run (nothing of an agent runs) doesn't need it.
    const run = NodeFS.readFileSync(NodePath.join(import.meta.dirname, "run.mjs"), "utf8");
    const refusal = run.indexOf(
      "const unhidden = dry ? null : heldoutHide(listed, wallsRecord());",
    );
    NodeAssert.ok(
      refusal > 0 && refusal < run.indexOf("const tasks = team ? teamUnits(listed"),
      "before the batch's tasks",
    );
  },
);
