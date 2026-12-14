// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

const HOOK = NodePath.resolve(import.meta.dirname, "../.vite-hooks/pre-commit");
const BUDGET_TEST = "apps/server/src/provider/AgentContextBudget.test.ts";
const RUN_BUDGET_TEST = `vp test run ${BUDGET_TEST}`;
const TOOL = "apps/server/src/mcp/toolkits/example.ts";

/**
 * Commits through the real hook, which Git runs with its own shell on every OS. `staged` files are
 * staged; `unstaged` files then get edits left out of the index, after staging when in both.
 * `moved` files are renamed with `git mv` when staged, else moved and added with `--intent-to-add`.
 */
function commitThroughHook(input: {
  readonly staged: ReadonlyArray<string>;
  readonly unstaged?: ReadonlyArray<string>;
  readonly moved?: ReadonlyArray<{
    readonly from: string;
    readonly to: string;
    readonly staged: boolean;
  }>;
}) {
  const unstaged = input.unstaged ?? [];
  const moved = input.moved ?? [];
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-pre-commit-"));
  try {
    const repo = NodePath.join(root, "repo");
    const hooks = NodePath.join(root, "hooks");
    NodeFS.mkdirSync(hooks);
    NodeFS.copyFileSync(HOOK, NodePath.join(hooks, "pre-commit"));
    NodeFS.chmodSync(NodePath.join(hooks, "pre-commit"), 0o755);
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
    );
    const git = (...args: ReadonlyArray<string>) =>
      NodeChildProcess.spawnSync("git", args, { cwd: repo, env, encoding: "utf8" });
    const run = (...args: ReadonlyArray<string>) => {
      const result = git(...args);
      if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
      return result.stdout.trim();
    };
    const write = (file: string, text: string) => {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(repo, file)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(repo, file), text);
    };

    NodeFS.mkdirSync(repo);
    run("init", "-q");
    for (const [key, value] of [
      ["user.name", "Hook Test"],
      ["user.email", "hook-test@example.com"],
      ["commit.gpgsign", "false"],
      ["core.autocrlf", "false"],
      ["core.hooksPath", hooks.replaceAll("\\", "/")],
    ] as const) {
      run("config", key, value);
    }
    write("node_modules/.bin/vp", '#!/bin/sh\necho "vp $*" >> .git/vp.log\n');
    NodeFS.chmodSync(NodePath.join(repo, "node_modules/.bin/vp"), 0o755);
    const files = [...new Set([...input.staged, ...unstaged, ...moved.map(({ from }) => from)])];
    for (const file of files) write(file, "base\n");
    run("add", "--", ...files);
    run("commit", "-q", "--no-verify", "-m", "base");
    const base = run("rev-parse", "HEAD");

    for (const file of input.staged) write(file, "staged\n");
    run("add", "--", ...input.staged);
    for (const file of unstaged) write(file, "unstaged\n");
    for (const { from, to, staged } of moved) {
      if (staged) {
        run("mv", from, to);
      } else {
        NodeFS.renameSync(NodePath.join(repo, from), NodePath.join(repo, to));
        run("add", "--intent-to-add", "--", to);
      }
    }
    const commit = git("commit", "-q", "-m", "change");

    const log = NodePath.join(repo, ".git/vp.log");
    return {
      committed: run("rev-parse", "HEAD") !== base,
      output: commit.stderr,
      commands: NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8").trim().split("\n") : [],
    };
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

/** The result of a commit the hook let through after running `commands`. */
const committedAfter = (...commands: ReadonlyArray<string>) => ({
  committed: true,
  output: "",
  commands,
});

/** The JSON files the budget test compares its measurements with. */
const recordedBudgetFiles = [
  ...NodeFS.readFileSync(NodePath.resolve(import.meta.dirname, "..", BUDGET_TEST), "utf8").matchAll(
    /^import \w+ from "\.\/([^"]+\.json)"/gm,
  ),
].map(([, file]) => `${NodePath.posix.dirname(BUDGET_TEST)}/${file}`);

describe("pre-commit hook", () => {
  // vp staged appends the staged files to each command. A whole-repo check here (knip took about
  // 7 GB per pass) would run in every worktree committing at once, outside check:changed's shared
  // memory budget, so the hook stays on these file-scoped commands. Whole-repo checks belong in
  // check:changed.
  it("formats, lints and checks the doc lines of only the staged files", async () => {
    const config = await vi.importActual("../vite.config.ts");
    expect(config.default).toHaveProperty("staged", {
      "*": [
        "vp fmt --no-error-on-unmatched-pattern",
        "vp lint --no-error-on-unmatched-pattern",
        "node .github/scripts/doc-lines.cjs",
      ],
    });
  });

  describe("agent context budget", () => {
    // Each JSON the budget test imports gets a case below, so a new one fails until the hook knows it.
    it("finds the files the budget test records its values in", () => {
      expect(recordedBudgetFiles).toContain("apps/server/src/provider/agentContextBudget.json");
    });

    it.each([
      "AGENTS.md",
      TOOL,
      "packages/provider-core/src/server/orchestrationInstructions.ts",
      "apps/server/src/provider/CodexDeveloperInstructions.ts",
      BUDGET_TEST,
      ...recordedBudgetFiles,
    ])("is checked for %s", (file) => {
      expect(commitThroughHook({ staged: [file] })).toEqual(
        committedAfter("vp staged", RUN_BUDGET_TEST),
      );
    });

    it.each(["apps/web/AGENTS.md", "README.md"])("is not checked for %s", (file) => {
      expect(commitThroughHook({ staged: [file] })).toEqual(committedAfter("vp staged"));
    });

    it("is checked for a tool moved out of the budget's inputs", () => {
      expect(
        commitThroughHook({ staged: [], moved: [{ from: TOOL, to: "moved.ts", staged: true }] }),
      ).toEqual(committedAfter("vp staged", RUN_BUDGET_TEST));
    });

    it("refuses a commit while a tool is moved out of the budget's inputs unstaged, and names it", () => {
      const result = commitThroughHook({
        staged: ["AGENTS.md"],
        moved: [{ from: TOOL, to: "moved.ts", staged: false }],
      });

      expect(result.committed).toBe(false);
      expect(result.output).toContain(`  ${TOOL}\n`);
    });

    // The test reads the working tree, so it would pass on edits the commit leaves out.
    it.each([
      {
        label: "AGENTS.md while the recorded budget has unstaged edits",
        staged: ["AGENTS.md"],
        unstaged: ["apps/server/src/provider/agentContextBudget.json"],
      },
      {
        label: "part of AGENTS.md",
        staged: ["AGENTS.md"],
        unstaged: ["AGENTS.md"],
      },
      {
        label: "a tool while its contract and recorded inputs have unstaged edits",
        staged: [TOOL],
        unstaged: [
          "apps/server/src/provider/mcpToolInputContracts.json",
          "packages/contracts/src/orchestratorMcp.ts",
        ],
      },
    ])("refuses a commit of $label and names the files", (input) => {
      const result = commitThroughHook(input);

      expect(result.committed).toBe(false);
      expect(result.commands).toEqual(["vp staged"]);
      for (const file of input.unstaged) expect(result.output).toContain(`  ${file}\n`);
    });

    it("commits with unstaged edits outside the budget's inputs", () => {
      expect(commitThroughHook({ staged: ["AGENTS.md"], unstaged: ["README.md"] })).toEqual(
        committedAfter("vp staged", RUN_BUDGET_TEST),
      );
    });

    it("commits a change outside the budget's inputs while its inputs have unstaged edits", () => {
      expect(
        commitThroughHook({
          staged: ["README.md"],
          unstaged: ["apps/server/src/provider/agentContextBudget.json"],
        }),
      ).toEqual(committedAfter("vp staged"));
    });
  });
});
