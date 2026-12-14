const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const {
  testing: { dropTransientRef, fetchMain },
} = require("./landing-turn.cjs");
const { setup } = require("./landing-turn.repo.testkit.cjs");

const PREFIX = "refs/worktree/landing-turn/";
// Each reading is a whole call later, so a fetch that runs out of time fails instead of running again.
let awake = 0;
const call = { timeoutMs: 60_000, awakeClock: () => (awake += 60_000) };

/** The lock another worktree's git holds on the packed-refs file they all share; deleting any ref needs it. */
function packedRefsLock(git, cwd) {
  return path.join(
    git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    "packed-refs.lock",
  );
}

/** Holds `lock` as another git would, for `ms` past git's default one-second wait for it. */
function holdLock(lock, ms) {
  fs.writeFileSync(lock, "");
  const holder = spawn(
    process.execPath,
    ["-e", `setTimeout(() => require("node:fs").rmSync(${JSON.stringify(lock)}), ${ms})`],
    { stdio: "ignore" },
  );
  return new Promise((resolve) => holder.once("exit", resolve));
}

// AB#11766: a landing 42 minutes in failed on `git update-ref -d` while another worktree held packed-refs.lock.
test("fetchMain waits out another worktree's packed-refs lock and leaves no ref of its own", async () => {
  const { root, git, clone, commit } = setup();
  try {
    const cwd = clone("contended");
    const mover = clone("mover");
    commit(mover, "moved.txt");
    git(mover, "push", "-q", "origin", "HEAD:main");
    git(cwd, "update-ref", `${PREFIX}other-owner`, "HEAD");
    const released = holdLock(packedRefsLock(git, cwd), 2500);

    const base = await fetchMain(cwd, "origin", "main", "contended", call);
    await released;

    assert.equal(base, git(mover, "rev-parse", "HEAD"));
    assert.equal(git(cwd, "for-each-ref", "--format=%(refname)", PREFIX), `${PREFIX}other-owner`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("fetchMain still fails when main cannot be fetched, and leaves no ref", async () => {
  const { root, git, clone } = setup();
  try {
    const cwd = clone("missing-branch");
    await assert.rejects(fetchMain(cwd, "origin", "no-such-branch", "missing", call), /git fetch/);
    assert.equal(git(cwd, "for-each-ref", PREFIX), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a lock held past the wait leaves the ref with a warning that names it, and fails nothing", async (t) => {
  const { root, git, clone } = setup();
  try {
    const cwd = clone("stale-lock");
    const ref = `${PREFIX}stale`;
    git(cwd, "update-ref", ref, "HEAD");
    const lock = packedRefsLock(git, cwd);
    fs.writeFileSync(lock, "");
    const warnings = [];
    t.mock.method(process.stderr, "write", (chunk) => warnings.push(String(chunk)) > 0);

    await dropTransientRef(cwd, ref, { lockWaitMs: 0 });

    assert.equal(git(cwd, "for-each-ref", "--format=%(refname)", PREFIX), ref);
    assert.match(warnings.join(""), new RegExp(`could not delete ${ref}.*packed-refs\\.lock`));
    fs.rmSync(lock);
    await dropTransientRef(cwd, ref);
    assert.equal(git(cwd, "for-each-ref", PREFIX), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
