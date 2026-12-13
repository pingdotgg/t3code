import type { PermissionRequest } from "@microsoft/copilot-sdk";
import { assert, it } from "@effect/vitest";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The policy resolves paths with node:path, and Windows adds a drive letter.
import * as NodePath from "node:path";

import {
  copilotInvestigationDecision,
  copilotInvestigationToolDecision,
  isInsideDirectory,
} from "./investigationPolicy.ts";

it("checks directory containment across trailing slashes, root, sibling prefixes, and traversal", () => {
  assert.isTrue(isInsideDirectory("/repo", "/repo"));
  assert.isTrue(isInsideDirectory("/repo/", "/repo/src/a.ts"));
  assert.isTrue(isInsideDirectory("/repo/", "src/a.ts"));
  assert.isTrue(isInsideDirectory("/", "/etc/hosts"));
  assert.isFalse(isInsideDirectory("/repo", "/repository/other"));
  assert.isFalse(isInsideDirectory("/repo/", "/repo-other/a.ts"));
  assert.isFalse(isInsideDirectory("/repo", "../secret"));
  assert.isFalse(isInsideDirectory("/repo", "/repo/../secret"));
  assert.isFalse(isInsideDirectory("/repo", "a/../b"));
});

it("lets an investigation run plain git reads and read the checkout, and nothing else", () => {
  const shell = (fullCommandText: string, hasWriteFileRedirection = false) =>
    ({ kind: "shell", fullCommandText, hasWriteFileRedirection }) as PermissionRequest;
  const read = (path: string) => ({ kind: "read", path }) as PermissionRequest;
  const decide = (request: PermissionRequest) =>
    copilotInvestigationDecision(request, "/repo").kind;

  for (const allowed of [
    shell("git diff --stat abc123...HEAD"),
    shell("git log --oneline --format=%H abc123..HEAD"),
    shell("git diff abc123...HEAD -- src/a.ts"),
    shell("git show HEAD:src/a.ts"),
    read("/repo"),
    read("/repo/src/a.ts"),
    read("src/a.ts"),
  ]) {
    assert.strictEqual(decide(allowed), "approve-once");
  }
  for (const refused of [
    shell("git diff --output=/tmp/x"),
    shell("git diff --outp=/tmp/x"),
    shell("git diff -o /tmp/x"),
    shell("git diff --ext-diff"),
    shell("git diff --no-index /etc/passwd /dev/null"),
    shell("git diff /etc/passwd README.md"),
    shell("git diff ../secret README.md"),
    shell("git diff -- ../secret README.md"),
    shell("git diff ~/secret README.md"),
    shell("git diff C:/secret README.md"),
    shell("git diff \\Windows\\System32 README.md"),
    shell("git show HEAD:../secret"),
    shell("git show HEAD:/etc/passwd"),
    shell("git show :0:../secret"),
    shell("git diff -O/etc/passwd"),
    shell("git log --textconv"),
    shell("git diff | sh"),
    shell("git diff; rm -rf ."),
    shell("git diff $(rm x)"),
    shell("git diff\nrm -rf ."),
    shell("git diff\t--output=/tmp/x"),
    shell("git diff > out", true),
    shell("git checkout main"),
    shell("git -c core.pager=sh diff"),
    shell("rm -rf ."),
    read("/etc/passwd"),
    read("../secrets"),
    read("/repo/../secrets"),
    read("/repository/other"),
    { kind: "write" } as PermissionRequest,
    { kind: "url" } as PermissionRequest,
    { kind: "mcp" } as PermissionRequest,
  ]) {
    assert.strictEqual(decide(refused), "reject");
  }
});

// Copilot skips the permission request for these, so the hook alone stops them.
it("refuses tool calls Copilot would run without asking", async () => {
  const links: Record<string, string> = { [NodePath.resolve("/repo/out")]: "/etc/passwd" };
  const decide = async (toolName: string, toolArgs: unknown, cwd = "/repo") =>
    (
      await copilotInvestigationToolDecision(
        { toolName, toolArgs },
        cwd,
        async (path) => links[path] ?? path,
      )
    ).permissionDecision;

  for (const [toolName, toolArgs, expected] of [
    ["bash", { command: "git log --oneline a..HEAD" }, "allow"],
    ["view", { path: "/repo/a.ts" }, "allow"],
    ["grep", { pattern: "x" }, "allow"],
    ["grep", { pattern: "x", paths: "src", output_mode: "content", "-n": true }, "allow"],
    ["grep", { pattern: "../not-a-path", glob: "**/*.ts" }, "allow"],
    ["glob", { pattern: "src/**/*.ts" }, "allow"],
    ["bash", { command: "git diff --output=leak.txt" }, "deny"],
    ["bash", { command: "git diff ../secret a.ts" }, "deny"],
    ["bash", { command: "git diff\nrm -rf ." }, "deny"],
    ["bash", { command: "ls" }, "deny"],
    ["bash", {}, "deny"],
    ["grep", { pattern: "x", path: "/etc" }, "deny"],
    ["grep", { pattern: "x", glob: "../**" }, "deny"],
    ["glob", { pattern: "/etc/*" }, "deny"],
    ["glob", { pattern: "\\Windows\\*" }, "deny"],
    ["glob", { pattern: "C:/Windows/*" }, "deny"],
    ["glob", { pattern: "{a,/etc}/*" }, "deny"],
    ["glob", { pattern: "../*" }, "deny"],
    ["view", { path: "/repo/../secrets" }, "deny"],
    ["view", { path: "/repo/out" }, "deny"],
    ["view", undefined, "deny"],
    ["view", "malformed", "deny"],
    ["grep", { pattern: "x", paths: "out" }, "deny"],
    ["grep", { pattern: "x", paths: ["src", "out"] }, "deny"],
    ["grep", { pattern: "x", somethingNew: "/etc" }, "deny"],
    ["grep", { pattern: "x", nested: { path: "/etc/passwd" } }, "deny"],
    ["edit", { path: "/repo/a.ts" }, "deny"],
  ] as const) {
    assert.strictEqual(await decide(toolName, toolArgs), expected, JSON.stringify(toolArgs));
  }
  // Trailing slash on cwd must resolve relative paths without doubling slashes or failing symlink checks.
  assert.strictEqual(await decide("view", { path: "out" }, "/repo/"), "deny");
  assert.strictEqual(await decide("view", { path: "src/a.ts" }, "/repo/"), "allow");
});

it("lets an investigation search commit messages and name tree paths that start with ~", async () => {
  for (const [command, expected] of [
    ["git show :/fix", "allow"],
    ["git log :/fix", "allow"],
    ["git show HEAD:~x", "allow"],
    ["git show HEAD:/etc/passwd", "deny"],
    ["git show :/../secret", "deny"],
    ["git diff ~/secret", "deny"],
  ] as const) {
    assert.strictEqual(
      (
        await copilotInvestigationToolDecision(
          { toolName: "bash", toolArgs: { command } },
          "/repo",
          async (path) => path,
        )
      ).permissionDecision,
      expected,
      command,
    );
  }
});
