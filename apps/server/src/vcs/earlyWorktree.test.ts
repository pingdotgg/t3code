// oxlint-disable effecttsgo/node-builtin-import -- Fixtures drive git directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import { makeEarlyWorktrees } from "./earlyWorktree.ts";

const layerTest = ServerConfig.layerTest(process.cwd(), { prefix: "t3-early-worktree-" }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@test.com", ...args],
    { cwd, encoding: "utf8" },
  ).trim();

const setup = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "early-worktree-" });
  const repo = NodePath.join(root, "repo");
  NodeFS.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  const commit = (contents: string) => {
    NodeFS.writeFileSync(NodePath.join(repo, "a.txt"), contents);
    git(repo, "add", ".");
    git(repo, "commit", "-qm", contents);
  };
  NodeFS.writeFileSync(NodePath.join(repo, "same.txt"), "same\n");
  commit("one\n");
  NodeFS.writeFileSync(
    NodePath.join(repo, ".git", "hooks", "post-checkout"),
    `#!/bin/sh\necho "$2 $3" >> "$(git rev-parse --git-common-dir)/hook-runs"\n`,
    { mode: 0o755 },
  );
  const driver = yield* makeGitVcsDriverCore();
  const worktrees = NodePath.join(root, "worktrees");
  const folders = () => {
    return NodeFS.readdirSync(worktrees);
  };
  const prepare = driver.prepareWorktree(
    { cwd: repo, refName: "main" },
    { worktreesDirectory: worktrees },
  );
  const create = (path: string | null) =>
    driver
      .createWorktree(
        { cwd: repo, refName: "main", newRefName: "topic", path },
        { worktreesDirectory: worktrees },
      )
      .pipe(Effect.map(({ worktree }) => worktree.path));
  return { root, repo, worktrees, driver, commit, folders, prepare, create };
});

it.layer(layerTest)("early worktree", (it) => {
  it.effect("becomes the new worktree, brought up to date with a base that has moved", () =>
    Effect.gen(function* () {
      const { repo, commit, folders, prepare, create } = yield* setup;
      yield* prepare;
      yield* prepare;
      commit("two\n");
      const created = yield* create(null);

      assert.deepStrictEqual(folders(), ["repo"]);
      assert.equal(NodeFS.readFileSync(NodePath.join(created, "a.txt"), "utf8"), "two\n");
      assert.equal(git(created, "status", "--porcelain"), "");
      assert.equal(git(created, "branch", "--show-current"), "topic");
      const head = git(repo, "rev-parse", "main");
      assert.equal(git(created, "rev-parse", "HEAD"), head);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(repo, ".git", "hook-runs"), "utf8"),
        `${head} 1\n`,
      );
      assert.match(NodeFS.readFileSync(NodePath.join(created, ".git"), "utf8"), /t3-early/);
      assert.notInclude(git(repo, "worktree", "list", "--porcelain"), "locked");
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a folder that is already at the worktree's path alone", () =>
    Effect.gen(function* () {
      const { root, prepare, create } = yield* setup;
      const taken = NodePath.join(root, "taken");
      NodeFS.mkdirSync(taken);
      NodeFS.writeFileSync(NodePath.join(taken, "mine.txt"), "mine\n");
      yield* prepare;
      yield* Effect.flip(create(taken));
      assert.deepStrictEqual(NodeFS.readdirSync(taken), ["mine.txt"]);
    }).pipe(Effect.scoped),
  );

  it.effect("is not used when the new base writes unchanged files differently", () =>
    Effect.gen(function* () {
      const { repo, commit, prepare, create } = yield* setup;
      yield* prepare;
      NodeFS.writeFileSync(NodePath.join(repo, ".gitattributes"), "same.txt text eol=crlf\n");
      commit("two\n");
      const created = yield* create(null);
      assert.equal(NodeFS.readFileSync(NodePath.join(created, "same.txt"), "utf8"), "same\r\n");
      assert.equal(git(created, "status", "--porcelain"), "");
    }).pipe(Effect.scoped),
  );

  it.effect("is deleted at startup when the server that made it is gone", () =>
    Effect.gen(function* () {
      const { repo, folders, worktrees, driver } = yield* setup;
      const stopped = NodeChildProcess.spawnSync(process.execPath, ["-e", ""]).pid;
      for (const pid of [stopped, process.pid, process.ppid]) {
        git(
          repo,
          "worktree",
          "add",
          "-q",
          "--detach",
          NodePath.join(worktrees, `.t3-early-${pid}-x`),
        );
      }
      yield* driver.discardAbandonedWorktrees({ worktreesDirectory: worktrees });
      assert.deepStrictEqual(folders(), [`.t3-early-${process.ppid}-x`]);
      assert.notInclude(git(repo, "worktree", "list"), `early-${stopped}-`);
    }).pipe(Effect.scoped),
  );

  it.effect("is deleted five minutes after the last request", () =>
    Effect.gen(function* () {
      const commands: Array<string> = [];
      const early = yield* makeEarlyWorktrees({
        execute: ({ args }) =>
          Effect.sync(() => {
            commands.push(args.join(" "));
            return {
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout: "",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            };
          }),
      });
      const prepare = early.prepare({
        repository: "repo",
        cwd: "repo",
        parent: "worktrees",
        refName: "main",
        checkoutWorkers: "0",
      });
      const count = (command: string) => commands.filter((line) => line.includes(command)).length;
      yield* prepare;
      yield* TestClock.adjust("4 minutes");
      yield* prepare;
      yield* TestClock.adjust("4 minutes");
      assert.deepStrictEqual([count("worktree add"), count("worktree remove")], [1, 0]);
      yield* TestClock.adjust("2 minutes");
      assert.deepStrictEqual([count("worktree add"), count("worktree remove")], [1, 1]);
    }).pipe(Effect.scoped),
  );
});
