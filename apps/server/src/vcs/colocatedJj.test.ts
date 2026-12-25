// oxlint-disable effecttsgo/node-builtin-import -- spawns git/jj synchronously in test setup and skipIf probe.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { forgetStaleJjWorkspaces, secondaryJjWorkspaceName } from "./colocatedJj.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";

const runSync = (cmd: string, cwd: string, args: ReadonlyArray<string>) => {
  const res = NodeChildProcess.spawnSync(cmd, [...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", JJ_CONFIG: "/dev/null" },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim();
};

const jjColocateAvailable = (() => {
  const probe = NodeChildProcess.spawnSync(
    "jj",
    ["--no-pager", "--color=never", "workspace", "add", "--help"],
    { encoding: "utf8" },
  );
  return probe.status === 0 && (probe.stdout ?? "").includes("--colocate");
})();

const layerServerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-colocated-jj-" });
const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(layerServerConfig),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const listWorkspaces = (repo: string) =>
  runSync("jj", repo, [
    "--no-pager",
    "--color=never",
    "--ignore-working-copy",
    "workspace",
    "list",
    "-T",
    'name ++ "\\n"',
  ])
    .split("\n")
    .filter(Boolean);

const initColocatedRepo = Effect.fn("ColocatedJjTest.init")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-jj-repo-" }));
  const repo = path.join(tmp, "repo");
  yield* fs.makeDirectory(repo, { recursive: true });
  runSync("git", repo, ["init", "-b", "main"]);
  runSync("git", repo, ["config", "user.email", "jj-test@example.com"]);
  runSync("git", repo, ["config", "user.name", "JJ Test"]);
  yield* fs.writeFileString(path.join(repo, "README.md"), "initial\n");
  runSync("git", repo, ["add", "."]);
  runSync("git", repo, ["commit", "-m", "initial"]);
  runSync("jj", repo, ["git", "init", "--colocate"]);
  runSync("jj", repo, ["config", "set", "--repo", "user.name", "JJ Test"]);
  runSync("jj", repo, ["config", "set", "--repo", "user.email", "jj-test@example.com"]);
  runSync("jj", repo, ["new", "-m", "main wip"]);
  return { tmp, repo, mainCommit: runSync("git", repo, ["rev-parse", "refs/heads/main"]) };
});

it.live.skipIf(!jjColocateAvailable)(
  "creates, renames, removes, and rolls back colocated jj worktrees without touching main",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { tmp, repo, mainCommit } = yield* initColocatedRepo();
      const worktreesDirectory = path.join(tmp, "worktrees");
      runSync("jj", repo, ["sparse", "set", "--clear"]);

      assert.isNull(yield* secondaryJjWorkspaceName(repo, repo));
      const { worktree } = yield* driver.createWorktree(
        { cwd: repo, refName: "main", baseRefName: "main", newRefName: "t3/12345678", path: null },
        { worktreesDirectory },
      );
      assert.equal((yield* fs.stat(path.join(worktree.path, ".jj", "repo"))).type, "File");
      assert.isTrue(yield* fs.exists(path.join(worktree.path, "README.md")));
      assert.equal(runSync("git", worktree.path, ["status", "--porcelain"]), "");
      assert.equal(runSync("git", worktree.path, ["rev-parse", "HEAD"]), mainCommit);
      assert.equal(
        runSync("git", worktree.path, ["symbolic-ref", "--short", "HEAD"]),
        "t3/12345678",
      );
      assert.equal(yield* driver.readBranchBase(repo, "t3/12345678"), "main");

      yield* driver.renameBranch({
        cwd: worktree.path,
        oldBranch: "t3/12345678",
        newBranch: "feature/colocated",
      });
      assert.equal(
        runSync("git", worktree.path, ["symbolic-ref", "--short", "HEAD"]),
        "feature/colocated",
      );
      assert.include(runSync("jj", worktree.path, ["status"]), "Working copy");

      yield* driver.removeWorktree({ cwd: repo, path: worktree.path, force: true });
      assert.isFalse(yield* fs.exists(worktree.path));
      assert.deepEqual(listWorkspaces(repo), ["default"]);

      runSync("git", repo, ["checkout", "-q", "feature/colocated"]);
      runSync("git", repo, ["checkout", "-q", "main"]);
      const aliasRace = yield* Effect.all(
        [
          driver
            .createWorktree({ cwd: repo, refName: "-", path: path.join(tmp, "prev-alias") })
            .pipe(Effect.result),
          driver
            .createWorktree({
              cwd: repo,
              refName: "feature/colocated",
              path: path.join(tmp, "prev-named"),
            })
            .pipe(Effect.result),
        ],
        { concurrency: 2 },
      );
      const winners = aliasRace.filter((r) => r._tag === "Success");
      assert.equal(winners.length, 1);
      assert.equal(
        runSync("git", winners[0]!.success.worktree.path, ["symbolic-ref", "--short", "HEAD"]),
        "feature/colocated",
      );
      yield* driver.removeWorktree({
        cwd: repo,
        path: winners[0]!.success.worktree.path,
        force: true,
      });

      const existingDir = path.join(tmp, "existing-dir");
      yield* fs.makeDirectory(existingDir, { recursive: true });
      yield* fs.writeFileString(path.join(existingDir, "keep.txt"), "keep\n");
      const failed = yield* driver
        .createWorktree({
          cwd: repo,
          refName: "main",
          newRefName: "feature/existing",
          path: existingDir,
        })
        .pipe(Effect.result);
      assert.equal(failed._tag, "Failure");
      assert.equal(yield* fs.readFileString(path.join(existingDir, "keep.txt")), "keep\n");
      assert.equal(runSync("git", repo, ["branch", "--list", "feature/existing"]), "");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.skipIf(!jjColocateAvailable)(
  "prunes stale workspaces, restores at the same path, handles concurrent basenames, skips ahead, and falls back without jj",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { tmp, repo } = yield* initColocatedRepo();
      const worktreePath = path.join(tmp, "worktrees", "restorable");

      yield* driver.createWorktree({
        cwd: repo,
        refName: "main",
        newRefName: "feature/restore",
        path: worktreePath,
      });
      yield* fs.remove(worktreePath, { recursive: true });
      yield* driver.pruneWorktrees({ cwd: repo, path: worktreePath, branch: "feature/restore" });
      yield* forgetStaleJjWorkspaces(repo, repo);
      assert.deepEqual(listWorkspaces(repo), ["default"]);

      yield* driver.createWorktree({ cwd: repo, refName: "feature/restore", path: worktreePath });
      assert.equal((yield* fs.stat(path.join(worktreePath, ".jj", "repo"))).type, "File");
      assert.equal(
        runSync("git", worktreePath, ["symbolic-ref", "--short", "HEAD"]),
        "feature/restore",
      );

      const [first, second] = yield* Effect.all(
        [
          driver.createWorktree({
            cwd: repo,
            refName: "main",
            newRefName: "feature/a",
            path: path.join(tmp, "a", "same"),
          }),
          driver.createWorktree({
            cwd: repo,
            refName: "main",
            newRefName: "feature/b",
            path: path.join(tmp, "b", "same"),
          }),
        ],
        { concurrency: 2 },
      );
      assert.equal((yield* fs.stat(path.join(first.worktree.path, ".jj", "repo"))).type, "File");
      assert.equal((yield* fs.stat(path.join(second.worktree.path, ".jj", "repo"))).type, "File");

      const claimed = yield* Deferred.make<string>();
      const aheadDir = path.join(tmp, "ahead-wt");
      const aheadFiber = yield* driver
        .createWorktree(
          { cwd: repo, refName: "main", path: null, ahead: true },
          {
            worktreesDirectory: aheadDir,
            progress: { onWorktreeClaimed: (p) => Deferred.succeed(claimed, p) },
          },
        )
        .pipe(Effect.result, Effect.forkChild);
      const { worktree } = yield* driver.createWorktree(
        { cwd: repo, refName: "main", newRefName: "feature/direct", path: null },
        { worktreesDirectory: aheadDir },
      );
      yield* Fiber.interrupt(aheadFiber);
      assert.isFalse(yield* Deferred.isDone(claimed));
      assert.isFalse(
        (yield* fs.readDirectory(path.join(aheadDir, "repo"))).some((e) => e.startsWith(".early-")),
      );
      assert.equal((yield* fs.stat(path.join(worktree.path, ".jj", "repo"))).type, "File");

      const gitPath = runSync("sh", repo, ["-c", "command -v git"]);
      const fakeBin = path.join(tmp, "bin-no-jj");
      yield* fs.makeDirectory(fakeBin, { recursive: true });
      yield* fs.symlink(gitPath, path.join(fakeBin, "git"));
      const env = yield* HostProcess.Environment;
      const layerNoJj = GitVcsDriver.layer.pipe(
        Layer.provideMerge(layerServerConfig),
        Layer.provideMerge(Layer.succeed(HostProcess.Environment, { ...env, PATH: fakeBin })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      yield* Effect.gen(function* () {
        const fallbackPath = path.join(tmp, "fallback");
        yield* (yield* GitVcsDriver.GitVcsDriver).createWorktree({
          cwd: repo,
          refName: "main",
          newRefName: "feature/fallback",
          path: fallbackPath,
        });
        assert.isFalse(yield* fs.exists(path.join(fallbackPath, ".jj")));
      }).pipe(Effect.provide(layerNoJj));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
