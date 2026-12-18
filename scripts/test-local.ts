// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- standalone script with no Effect runtime: picks test files and hands them to test-cached.ts
// The fast way to run tests on your own machine: CI's cached runner, run locally.
//
//   vp run test:local                     the tests your branch touches (changed test files, and
//                                         the test files beside changed source files)
//   vp run test:local <ref>               the same, against the merge base with <ref>
//   vp run test:local apps/server         every test file under a path (one or more paths)
//   vp run test:local --concurrency 2     fewer test processes at once (default: half the cores, at most 8)
//
// Files run in parallel through `test:cached`, so a file whose inputs haven't changed since its
// last pass in this checkout is skipped. Cache entries are keyed by the checkout's path, so a
// fresh worktree starts cold even with a shared VITE_CACHE_PATH; reuse a worktree to keep them.
// Plain `vp test run` in apps/server runs one file at a time (fileParallelism: false) and never
// skips; keep it for a single file. If a load-sensitive test flakes, rerun it alone.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const TEST = /\.(?:test|spec|story)\.[cm]?[jt]sx?$/;
const CODE = /\.[cm]?[jt]sx?$/;

/** Half the cores, at least 1 and at most 8: CI runs 4 per 4-vCPU runner without flakes. */
export const defaultConcurrency = (cores: number) =>
  Math.max(1, Math.min(8, Math.floor(cores / 2)));

/**
 * Changed test files, plus the test files beside each changed source file
 * (foo.ts -> foo.test.ts, foo.browser.test.tsx), the rule `check:changed` uses.
 * `siblings(dir)` lists a directory's file names; deleted files are skipped.
 */
export function testsForChanges(
  changed: ReadonlyArray<string>,
  exists: (file: string) => boolean,
  siblings: (dir: string) => ReadonlyArray<string>,
): Array<string> {
  const tests = new Set<string>();
  for (const file of changed) {
    if (file.startsWith(".repos/") || !CODE.test(file) || !exists(file)) continue;
    if (TEST.test(file)) {
      tests.add(file);
      continue;
    }
    const dir = NodePath.posix.dirname(file);
    const prefix = `${NodePath.posix.basename(file).replace(CODE, "")}.`;
    for (const entry of siblings(dir)) {
      if (entry.startsWith(prefix) && TEST.test(entry)) tests.add(NodePath.posix.join(dir, entry));
    }
  }
  return [...tests].sort();
}

const git = (root: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });

/** The merge base with `ref`, or with the first remote main found (`check:changed` does the same). */
function mergeBase(root: string, ref: string | undefined): string {
  const refs = ref
    ? [ref]
    : git(root, ["for-each-ref", "--format=%(refname:short)", "refs/remotes/*/main"])
        .split("\n")
        .filter(Boolean);
  for (const candidate of refs) {
    try {
      return git(root, ["merge-base", "HEAD", candidate]).trim();
    } catch {
      continue;
    }
  }
  throw new Error(
    ref ? `No merge base with ${ref}` : "No remote main to compare with; pass a ref.",
  );
}

function changedFiles(root: string, ref: string | undefined): Array<string> {
  const base = mergeBase(root, ref);
  const committed = git(root, ["diff", "--name-only", "-z", base]).split("\0");
  const untracked = git(root, ["ls-files", "-z", "--others", "--exclude-standard"]).split("\0");
  return [...new Set([...committed, ...untracked])].filter(Boolean);
}

function main() {
  const root = NodePath.resolve(import.meta.dirname, "..");
  const { values, positionals } = NodeUtil.parseArgs({
    args: process.argv[2] === "--" ? process.argv.slice(3) : process.argv.slice(2),
    allowPositionals: true,
    options: {
      concurrency: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log("vp run test:local [<ref> | <paths…>] [--concurrency n]");
    return;
  }
  const concurrency =
    values.concurrency ?? String(defaultConcurrency(NodeOS.availableParallelism()));
  const paths = positionals.filter((arg) => NodeFS.existsSync(NodePath.resolve(arg)));
  const refs = positionals.filter((arg) => !paths.includes(arg));
  if (refs.length > 1 || (refs.length === 1 && paths.length > 0)) {
    throw new Error("Pass either one ref or test paths, not both.");
  }
  let targets = paths;
  if (paths.length === 0) {
    targets = testsForChanges(
      changedFiles(root, refs[0]),
      (file) => NodeFS.existsSync(NodePath.join(root, file)),
      (dir) => NodeFS.readdirSync(NodePath.join(root, dir)),
    );
    if (targets.length === 0) {
      console.log(
        "No changed test files, and no tests beside the changed files. Pass a path to run more.",
      );
      return;
    }
    console.log(`Tests for this branch's changes: ${targets.length} file(s)`);
  }
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    [NodePath.join(root, "scripts/test-cached.ts"), "--concurrency", concurrency, ...targets],
    { cwd: root, stdio: "inherit" },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

if (import.meta.main) main();
