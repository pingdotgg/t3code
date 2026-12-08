import { assert, describe, it } from "@effect/vitest";
import {
  classifyGitInvocation,
  gitInvocationRunsHooks,
  parseGitInvocation,
} from "./gitCommandKind.ts";

const parse = (args: ReadonlyArray<string>, cwd = "/repo") => parseGitInvocation(args, cwd);
const kindOf = (...args: Array<string>) => classifyGitInvocation(parse(args));
const runsHooks = (...args: Array<string>) => gitInvocationRunsHooks(parse(args), args);

describe("parseGitInvocation", () => {
  it("finds the subcommand past -c, -C and --git-dir=", () => {
    const invocation = parse(["-c", "core.quotepath=false", "-C", "sub", "--git-dir=x", "status"]);
    assert.equal(invocation.subcommand, "status");
    assert.deepStrictEqual(invocation.rest, []);
  });

  it("skips the separate-value forms and the flags without a value", () => {
    const invocation = parse([
      "--git-dir",
      "x",
      "--work-tree",
      "y",
      "--namespace=n",
      "--config-env",
      "a=B",
      "--no-pager",
      "-P",
      "--no-optional-locks",
      "--literal-pathspecs",
      "--no-replace-objects",
      "--bare",
      "log",
      "--oneline",
    ]);
    assert.equal(invocation.subcommand, "log");
    assert.deepStrictEqual(invocation.rest, ["--oneline"]);
  });

  it("applies each -C in order against the cwd", () => {
    assert.equal(parse(["-C", "a", "-C", "b", "status"]).effectiveDirectory, "/repo/a/b");
    assert.equal(
      parse(["-C", "/elsewhere", "-C", "b", "status"]).effectiveDirectory,
      "/elsewhere/b",
    );
    assert.equal(parse(["status"]).effectiveDirectory, "/repo");
    assert.deepStrictEqual(
      parse(["-C", "a", "-c", "k=v", "-C", "b", "commit", "-C", "HEAD"]).argsInEffectiveDirectory,
      ["-c", "k=v", "commit", "-C", "HEAD"],
    );
  });
});

describe("classifyGitInvocation", () => {
  it.each([
    "status",
    "diff",
    "diff-index",
    "diff-files",
    "diff-tree",
    "log",
    "show",
    "rev-parse",
    "rev-list",
    "ls-files",
    "ls-tree",
    "cat-file",
    "for-each-ref",
    "show-ref",
    "merge-base",
    "name-rev",
    "describe",
    "blame",
    "grep",
    "check-ignore",
    "check-attr",
    "check-ref-format",
    "count-objects",
    "var",
    "version",
  ])("treats %s as read-only", (subcommand) => {
    assert.equal(kindOf(subcommand), "read-only");
  });

  it.each([
    ["config", "--get", "user.name"],
    ["config", "--list"],
    ["config", "get", "user.name"],
    ["worktree", "list", "--porcelain", "-z"],
    ["branch", "-v"],
    ["branch", "--list", "feat/*"],
    ["branch", "--show-current"],
    ["branch", "--contains", "abc123"],
    ["symbolic-ref", "--quiet", "HEAD"],
    ["remote"],
    ["remote", "-v"],
    ["remote", "get-url", "origin"],
    ["hash-object", "file.txt"],
  ])("treats `git %s` as read-only", (...args) => {
    assert.equal(kindOf(...args), "read-only");
  });

  it.each([
    ["config", "user.name", "x"],
    ["branch", "-D", "x"],
    ["branch", "newname"],
    ["branch", "--contains", "abc123", "newname"],
    ["symbolic-ref", "HEAD", "refs/heads/x"],
    ["symbolic-ref", "--delete", "HEAD"],
    ["hash-object", "-w", "file.txt"],
    ["remote", "add", "origin", "url"],
    ["fetch"],
    ["reset", "--hard"],
    ["read-tree", "HEAD"],
    ["update-index", "--add", "f"],
    ["write-tree"],
    ["commit-tree", "abc"],
    ["update-ref", "refs/heads/x", "abc"],
    ["worktree", "add", "../wt"],
    ["worktree", "remove", "../wt"],
    ["frobnicate"],
  ])("treats `git %s` as mutating", (...args) => {
    assert.equal(kindOf(...args), "mutating");
  });

  it("classifies after the global options, not before them", () => {
    assert.equal(kindOf("-c", "a=b", "-C", "x", "status"), "read-only");
    assert.equal(kindOf("-c", "a=b", "-C", "x", "fetch"), "mutating");
  });

  it("treats a call with no subcommand as mutating", () => {
    assert.equal(kindOf("--version"), "mutating");
    assert.equal(kindOf(), "mutating");
  });
});

describe("gitInvocationRunsHooks", () => {
  it.each([
    ["commit", "-m", "x"],
    ["push"],
    ["pull"],
    ["merge", "main"],
    ["rebase", "main"],
    ["am", "patch"],
    ["checkout", "main"],
    ["switch", "main"],
    ["cherry-pick", "abc"],
    ["revert", "abc"],
    ["clone", "url"],
    ["worktree", "add", "../wt"],
    ["hook", "run", "pre-commit"],
  ])("runs hooks for `git %s`", (...args) => {
    assert.isTrue(runsHooks(...args));
  });

  it.each([
    ["worktree", "list"],
    ["commit-tree", "abc"],
    ["update-ref", "refs/heads/x", "abc"],
    ["status"],
  ])("runs no hooks for `git %s`", (...args) => {
    assert.isFalse(runsHooks(...args));
  });

  it("runs no hooks once core.hooksPath is /dev/null", () => {
    assert.isFalse(runsHooks("-c", "core.hooksPath=/dev/null", "commit", "-m", "x"));
  });
});
