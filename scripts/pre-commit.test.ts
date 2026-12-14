// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { isWindowsHost } from "@t3tools/shared/testing/hostPlatform";
import { describe, expect, it, vi } from "vite-plus/test";

const HOOK = NodePath.resolve(import.meta.dirname, "../.vite-hooks/pre-commit");

/** The `vp` commands the hook runs when `file` is the only staged file. */
function hookCommands(file: string) {
  const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-pre-commit-"));
  try {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
    );
    const run = (command: string, args: ReadonlyArray<string>) =>
      NodeChildProcess.execFileSync(command, args, { cwd: repo, env, encoding: "utf8" });
    run("git", ["init", "-q"]);
    NodeFS.mkdirSync(NodePath.join(repo, "node_modules/.bin"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(repo, "node_modules/.bin/vp"), '#!/bin/sh\necho "vp $*"\n', {
      mode: 0o755,
    });
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(repo, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(repo, file), "changed\n");
    run("git", ["add", "--", file]);
    return run("sh", [HOOK]).trim().split("\n");
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
}

describe("pre-commit hook", () => {
  // vp staged appends the staged files to each command. A whole-repo check here (knip took about
  // 7 GB per pass) would run in every worktree committing at once, outside check:changed's shared
  // memory budget, so the hook stays on these file-scoped commands and the doc line check, which
  // reads a few docs. Whole-repo checks belong in check:changed.
  it("formats and lints only the staged files, and checks the short-line docs with any Markdown", async () => {
    const config = await vi.importActual("../vite.config.ts");
    expect(config.default).toHaveProperty("staged", {
      "*": ["vp fmt --no-error-on-unmatched-pattern", "vp lint --no-error-on-unmatched-pattern"],
      "*.md": ["node .github/scripts/doc-lines.cjs"],
    });
  });

  describe.skipIf(isWindowsHost)("agent context budget", () => {
    const budgetTest = "vp test run apps/server/src/provider/AgentContextBudget.test.ts";

    it.each([
      "AGENTS.md",
      "apps/server/src/mcp/toolkits/example.ts",
      "packages/provider-core/src/server/orchestrationInstructions.ts",
      "apps/server/src/provider/CodexDeveloperInstructions.ts",
    ])("is checked for %s", (file) => {
      expect(hookCommands(file)).toEqual(["vp staged", budgetTest]);
    });

    it.each(["apps/web/AGENTS.md", "README.md"])("is not checked for %s", (file) => {
      expect(hookCommands(file)).toEqual(["vp staged"]);
    });
  });
});
