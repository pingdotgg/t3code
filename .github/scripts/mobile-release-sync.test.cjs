const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const { test } = require("node:test");

const { createGit, plan, replay } = require("./mobile-release-sync.cjs");

function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), "mobile-release-sync-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  run("init", "--quiet", "--initial-branch=main");
  const repo = createGit(cwd);
  const change = (message, files) => {
    for (const [path, contents] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), contents);
    }
    run("add", "--all");
    run("commit", "--quiet", "--no-verify", "-m", message);
    return run("rev-parse", "HEAD");
  };
  const fingerprint = (commit) => run("show", `${commit}:native.swift`);
  const show = (commit, path) => run("show", `${commit}:${path}`);
  return { repo, run, change, fingerprint, show };
}

test("native commits are left out and everything around them is merged", (t) => {
  const { repo, run, change, fingerprint, show } = setup(t);
  change("base", { "native.swift": "1", "a.ts": "1", "b.ts": "1" });
  run("branch", "release");
  change("js", { "a.ts": "2" });
  const native = change("native", { "native.swift": "2", "c.ts": "needs native 2" });
  change("more js", { "b.ts": "2" });
  // Conflicts with the branch's native.swift; should still be skipped, not stop.
  const nativeAgain = change("native again", { "native.swift": "3" });
  change("last js", { "a.ts": "3" });

  const result = plan({ repo, branch: "release", main: "main", fingerprint });

  assert.equal(result.stopped, null);
  assert.deepEqual(
    result.steps.filter((step) => step.action === "skip").map((step) => step.sha),
    [native, nativeAgain],
  );
  assert.equal(show(result.tip, "native.swift"), "1");
  assert.equal(show(result.tip, "a.ts"), "3");
  assert.equal(show(result.tip, "b.ts"), "2");
  assert.throws(() => run("cat-file", "-e", `${result.tip}:c.ts`));
  assert.equal(run("merge-base", "main", result.tip), run("rev-parse", "main"));
  assert.equal(replay({ repo, main: "main", plan: result }), result.tip);
});

test("a conflict stops at that commit, and merging it by hand lets the next run continue", (t) => {
  const { repo, run, change, fingerprint, show } = setup(t);
  change("base", { "native.swift": "1", "a.ts": "1", "b.ts": "1" });
  run("branch", "release");
  change("native", { "native.swift": "2", "a.ts": "native" });
  change("js", { "b.ts": "2" });
  const conflicting = change("js on top of native", { "a.ts": "native, then js" });
  change("later js", { "b.ts": "3" });

  const first = plan({ repo, branch: "release", main: "main", fingerprint });
  assert.deepEqual(first.stopped, { sha: conflicting, conflicts: ["a.ts"] });
  assert.equal(show(first.tip, "b.ts"), "2");

  run("checkout", "--quiet", "-B", "release", first.tip);
  assert.throws(() => run("merge", conflicting));
  change("resolve", { "a.ts": "js without native" });

  const second = plan({ repo, branch: "release", main: "main", fingerprint });
  assert.equal(second.stopped, null);
  assert.equal(show(second.tip, "a.ts"), "js without native");
  assert.equal(show(second.tip, "b.ts"), "3");
});

test("conflicts in other apps and Nitro patches follow main, while other lockfile conflicts stop", (t) => {
  const { repo, run, change, fingerprint, show } = setup(t);
  const patch = "patches/nitro-ui-renderer@1.patch";
  const nitro = (contents, dependency) => {
    const hash = createHash("sha256").update(contents).digest("hex");
    return {
      [patch]: contents,
      "pnpm-lock.yaml": `patches:\n  nitro-ui-renderer@1: ${hash}\nmobile:\n  list: ${dependency}\nnitro:\n  renderer: 1(patch_hash=${hash})\n`,
    };
  };
  change("base", { "native.swift": "1", "apps/server/a.ts": "1", ...nitro("1", "1") });
  run("branch", "release");
  change("native", { "native.swift": "2", "apps/server/a.ts": "2", ...nitro("2", "1") });
  change("nitro and server", { "apps/server/a.ts": "3", ...nitro("3", "1") });
  const updated = change("dependency", nitro("3", "2"));

  const result = plan({ repo, branch: "release", main: "main", fingerprint });
  assert.equal(result.stopped, null);
  for (const path of ["apps/server/a.ts", patch, "pnpm-lock.yaml"]) {
    assert.equal(show(result.tip, path), show(updated, path));
  }
  assert.equal(show(result.tip, "native.swift"), "1");
  assert.equal(replay({ repo, main: "main", plan: result }), result.tip);

  change("native dependency", { "native.swift": "3", ...nitro("3", "native") });
  const conflicting = change("same dependency", nitro("4", "3"));
  const next = plan({ repo, branch: result.tip, main: "main", fingerprint });
  assert.deepEqual(next.stopped, { sha: conflicting, conflicts: ["pnpm-lock.yaml"] });
});

test("a pushed fix with nothing to merge is marked published only once", (t) => {
  const { repo, run, change, fingerprint, show } = setup(t);
  change("base", { "native.swift": "1", "a.ts": "1" });
  run("checkout", "--quiet", "-b", "release");
  const fix = change("hotfix", { "a.ts": "fixed" });

  const first = plan({ repo, branch: "release", main: "main", fingerprint });
  assert.notEqual(first.tip, fix);
  assert.equal(show(first.tip, "a.ts"), "fixed");
  assert.equal(replay({ repo, main: "main", plan: first }), first.tip);
  assert.equal(plan({ repo, branch: first.tip, main: "main", fingerprint }).tip, first.tip);
});

test("replay refuses foreign commits, skipped ranges, or a mismatched tip", (t) => {
  const { repo, run, change, fingerprint } = setup(t);
  change("base", { "native.swift": "1", "a.ts": "1" });
  run("branch", "release");
  change("js", { "a.ts": "2" });
  const last = change("more js", { "a.ts": "3" });
  const good = plan({ repo, branch: "release", main: "main", fingerprint });
  run("checkout", "--quiet", "-b", "other", "release");
  const foreign = change("not on main", { "a.ts": "evil" });

  assert.throws(
    () =>
      replay({ repo, main: "main", plan: { ...good, steps: [{ sha: foreign, action: "merge" }] } }),
    /is-ancestor/,
  );
  assert.throws(
    () => replay({ repo, main: "main", plan: { ...good, steps: [{ sha: last, action: "skip" }] } }),
    /is-ancestor/,
  );
  assert.throws(() => replay({ repo, main: "main", plan: { ...good, tip: foreign } }), /not/);
});
