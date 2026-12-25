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
import {
  forgetStaleJjWorkspaces,
  secondaryJjWorkspaceName,
  supportsJjColocate,
} from "./colocatedJj.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";

const isWindows = HostProcess.Platform.defaultValue() === "win32";
const devNull = isWindows ? "NUL" : "/dev/null";

const runSync = (cmd: string, cwd: string, args: ReadonlyArray<string>) => {
  const res = NodeChildProcess.spawnSync(cmd, [...args], {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, JJ_CONFIG: devNull },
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
  "creates, renames, and removes a colocated jj worktree without inheriting main sparse patterns",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { tmp, repo, mainCommit } = yield* initColocatedRepo();
      runSync("jj", repo, ["sparse", "set", "--clear"]);

      assert.isNull(yield* secondaryJjWorkspaceName(repo, repo));
      const { worktree } = yield* driver.createWorktree(
        { cwd: repo, refName: "main", baseRefName: "main", newRefName: "t3/12345678", path: null },
        { worktreesDirectory: path.join(tmp, "worktrees") },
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
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.skipIf(isWindows || !jjColocateAvailable)(
  "runs Git post-checkout hook on colocated jj worktree creation",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { tmp, repo, mainCommit } = yield* initColocatedRepo();
      const hookLog = path.join(tmp, "post-checkout.log");
      const hookPath = path.join(repo, ".git", "hooks", "post-checkout");
      yield* fs.makeDirectory(path.dirname(hookPath), { recursive: true });
      yield* fs.writeFileString(hookPath, `#!/bin/sh\nprintf '%s' "$2:$3" > "${hookLog}"\n`);
      yield* fs.chmod(hookPath, 0o755);

      yield* driver.createWorktree(
        { cwd: repo, refName: "main", newRefName: "feature/hook", path: null },
        { worktreesDirectory: path.join(tmp, "worktrees") },
      );
      assert.equal(yield* fs.readFileString(hookLog), `${mainCommit}:1`);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.skipIf(!jjColocateAvailable)(
  "populates an existing empty directory and refuses a non-empty directory or worktree collision",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { tmp, repo } = yield* initColocatedRepo();

      // restoreMissingWorktree clears leftovers and keeps the empty worktree folder for createWorktree.
      const emptyDir = path.join(tmp, "empty-target");
      yield* fs.makeDirectory(emptyDir, { recursive: true });
      yield* driver.createWorktree({
        cwd: repo,
        refName: "main",
        newRefName: "feature/empty",
        path: emptyDir,
      });
      assert.equal((yield* fs.stat(path.join(emptyDir, ".jj", "repo"))).type, "File");
      assert.isTrue(yield* fs.exists(path.join(emptyDir, "README.md")));

      // Colliding with an existing worktree must fail without deleting its files or keeping the new branch.
      yield* fs.writeFileString(path.join(emptyDir, "dirty.txt"), "keep-me\n");
      const collision = yield* driver
        .createWorktree({
          cwd: repo,
          refName: "main",
          newRefName: "feature/collision",
          path: emptyDir,
        })
        .pipe(Effect.result);
      assert.equal(collision._tag, "Failure");
      assert.equal(yield* fs.readFileString(path.join(emptyDir, "dirty.txt")), "keep-me\n");
      assert.equal(runSync("git", repo, ["branch", "--list", "feature/collision"]), "");

      // Colliding with an arbitrary non-empty directory preserves its files.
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
  'serializes concurrent refName "-" and named branch attachment',
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { tmp, repo } = yield* initColocatedRepo();
      runSync("git", repo, ["checkout", "-q", "-b", "feature/prev"]);
      runSync("git", repo, ["checkout", "-q", "main"]);

      const race = yield* Effect.all(
        [
          driver
            .createWorktree({ cwd: repo, refName: "-", path: path.join(tmp, "prev-alias") })
            .pipe(Effect.result),
          driver
            .createWorktree({
              cwd: repo,
              refName: "feature/prev",
              path: path.join(tmp, "prev-named"),
            })
            .pipe(Effect.result),
        ],
        { concurrency: 2 },
      );
      const winners = race.filter((r) => r._tag === "Success");
      assert.equal(winners.length, 1);
      assert.equal(
        runSync("git", winners[0]!.success.worktree.path, ["symbolic-ref", "--short", "HEAD"]),
        "feature/prev",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.skipIf(!jjColocateAvailable)(
  "forgets the jj workspace when removeWorktree runs after external directory deletion",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { tmp, repo } = yield* initColocatedRepo();
      const wtPath = path.join(tmp, "ext-deleted");

      yield* driver.createWorktree({
        cwd: repo,
        refName: "main",
        newRefName: "feature/ext-del",
        path: wtPath,
      });
      yield* fs.remove(wtPath, { recursive: true });
      yield* driver.removeWorktree({ cwd: repo, path: wtPath, force: true });
      assert.deepEqual(listWorkspaces(repo), ["default"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.skipIf(isWindows || !jjColocateAvailable)(
  "resolves, removes, prunes, and restores workspaces across a symlinked root at a different depth",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { tmp, repo } = yield* initColocatedRepo();
      const realRoot = path.join(tmp, "nested", "real-worktrees");
      const linkRoot = path.join(tmp, "link-worktrees");
      yield* fs.makeDirectory(realRoot, { recursive: true });
      yield* fs.symlink(realRoot, linkRoot);
      const worktreePath = path.join(linkRoot, "restorable");

      yield* driver.createWorktree({
        cwd: repo,
        refName: "main",
        newRefName: "feature/restore",
        path: worktreePath,
      });
      assert.equal(yield* secondaryJjWorkspaceName(repo, worktreePath), "restorable");
      yield* driver.removeWorktree({ cwd: repo, path: worktreePath, force: true });
      assert.deepEqual(listWorkspaces(repo), ["default"]);

      yield* driver.createWorktree({ cwd: repo, refName: "feature/restore", path: worktreePath });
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
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.skipIf(!jjColocateAvailable)(
  "handles worktree basenames requiring jj revset quoting across create, collision, and removal",
  () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { tmp, repo } = yield* initColocatedRepo();
      const firstPath = path.join(tmp, "a", "feat #1");
      const secondPath = path.join(tmp, "b", "feat #1");

      yield* driver.createWorktree({
        cwd: repo,
        refName: "main",
        newRefName: "feature/quoted-a",
        path: firstPath,
      });
      yield* driver.createWorktree({
        cwd: repo,
        refName: "main",
        newRefName: "feature/quoted-b",
        path: secondPath,
      });
      assert.equal(yield* secondaryJjWorkspaceName(repo, firstPath), "feat #1");
      assert.equal(yield* secondaryJjWorkspaceName(repo, secondPath), "feat #1-2");

      yield* driver.removeWorktree({ cwd: repo, path: firstPath, force: true });
      yield* driver.removeWorktree({ cwd: repo, path: secondPath, force: true });
      assert.deepEqual(listWorkspaces(repo), ["default"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.skipIf(!jjColocateAvailable)(
  "assigns distinct jj workspace names for concurrent worktrees with the same basename",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { tmp, repo } = yield* initColocatedRepo();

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
      assert.equal(listWorkspaces(repo).length, 3);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.skipIf(!jjColocateAvailable)(
  "skips ahead worktree pre-creation in colocated jj repos",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { tmp, repo } = yield* initColocatedRepo();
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
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.skipIf(isWindows || !jjColocateAvailable)(
  "falls back to plain Git worktrees when jj is missing and retries uncached colocate probes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { tmp, repo } = yield* initColocatedRepo();
      const env = yield* HostProcess.Environment;
      const gitPath = runSync("sh", repo, ["-c", "command -v git"]);
      const jjPath = runSync("sh", repo, ["-c", "command -v jj"]);
      const fakeBin = path.join(tmp, "bin-no-jj");
      yield* fs.makeDirectory(fakeBin, { recursive: true });
      yield* fs.symlink(gitPath, path.join(fakeBin, "git"));

      const probeCache = new Map<string, boolean>();
      assert.isFalse(
        yield* supportsJjColocate(probeCache).pipe(
          Effect.provideService(HostProcess.Environment, { ...env, PATH: fakeBin }),
        ),
      );
      assert.equal(probeCache.size, 0);

      const layerNoJj = GitVcsDriver.layer.pipe(
        Layer.provideMerge(layerServerConfig),
        Layer.provideMerge(Layer.succeed(HostProcess.Environment, { ...env, PATH: fakeBin })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const fallbackPath = path.join(tmp, "fallback");
      yield* Effect.gen(function* () {
        yield* (yield* GitVcsDriver.GitVcsDriver).createWorktree({
          cwd: repo,
          refName: "main",
          newRefName: "feature/fallback",
          path: fallbackPath,
        });
      }).pipe(Effect.provide(layerNoJj));
      assert.isFalse(yield* fs.exists(path.join(fallbackPath, ".jj")));

      yield* fs.symlink(jjPath, path.join(fakeBin, "jj"));
      assert.isTrue(
        yield* supportsJjColocate(probeCache).pipe(
          Effect.provideService(HostProcess.Environment, { ...env, PATH: fakeBin }),
        ),
      );
      assert.equal(probeCache.get(fakeBin), true);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.skipIf(!jjColocateAvailable)(
  "refuses attaching an existing branch held by a paused rebase in another worktree",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const { tmp, repo } = yield* initColocatedRepo();

      runSync("git", repo, ["checkout", "-q", "-b", "feature/rebasing", "main"]);
      yield* fs.writeFileString(path.join(repo, "README.md"), "branch\n");
      runSync("git", repo, ["commit", "-am", "branch change"]);
      runSync("git", repo, ["checkout", "-q", "main"]);
      yield* fs.writeFileString(path.join(repo, "README.md"), "main\n");
      runSync("git", repo, ["commit", "-am", "main change"]);

      const rebaseWt = path.join(tmp, "rebase-wt");
      yield* driver.createWorktree({ cwd: repo, refName: "feature/rebasing", path: rebaseWt });
      const rebaseRes = NodeChildProcess.spawnSync("git", ["rebase", "main"], {
        cwd: rebaseWt,
        env: { ...process.env, GIT_CONFIG_GLOBAL: devNull },
        encoding: "utf8",
      });
      assert.notEqual(rebaseRes.status, 0);

      const dupPath = path.join(tmp, "rebase-dup");
      const duplicate = yield* driver
        .createWorktree({ cwd: repo, refName: "feature/rebasing", path: dupPath })
        .pipe(Effect.result);
      assert.equal(duplicate._tag, "Failure");
      assert.isFalse(yield* fs.exists(dupPath));
      runSync("git", rebaseWt, ["rebase", "--abort"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.skipIf(isWindows || !jjColocateAvailable)(
  "rolls back the partial workspace when a branch moves during jj workspace add",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { tmp, repo } = yield* initColocatedRepo();
      const env = yield* HostProcess.Environment;
      const gitPath = runSync("sh", repo, ["-c", "command -v git"]);
      const jjPath = runSync("sh", repo, ["-c", "command -v jj"]);

      runSync("git", repo, ["checkout", "-q", "main"]);
      yield* fs.writeFileString(path.join(repo, "README.md"), "second\n");
      runSync("git", repo, ["commit", "-am", "second"]);
      const movedBase = runSync("git", repo, ["rev-parse", "refs/heads/main~1"]);
      const movedTip = runSync("git", repo, ["rev-parse", "refs/heads/main"]);
      runSync("git", repo, ["branch", "feature/moved", movedBase]);

      const raceBin = path.join(tmp, "race-bin");
      yield* fs.makeDirectory(raceBin, { recursive: true });
      yield* fs.symlink(gitPath, path.join(raceBin, "git"));
      const jjWrapper = path.join(raceBin, "jj");
      yield* fs.writeFileString(
        jjWrapper,
        [
          "#!/bin/sh",
          `"${jjPath}" "$@"`,
          "status=$?",
          'case " $* " in *" --colocate "*)',
          `  "${gitPath}" -C "${repo}" branch -f feature/moved "${movedTip}" ;;`,
          "esac",
          "exit $status",
          "",
        ].join("\n"),
      );
      yield* fs.chmod(jjWrapper, 0o755);

      const layerMoved = GitVcsDriver.layer.pipe(
        Layer.provideMerge(layerServerConfig),
        Layer.provideMerge(Layer.succeed(HostProcess.Environment, { ...env, PATH: raceBin })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const movedPath = path.join(tmp, "moved-wt");
      const movedRes = yield* Effect.gen(function* () {
        return yield* (yield* GitVcsDriver.GitVcsDriver)
          .createWorktree({ cwd: repo, refName: "feature/moved", path: movedPath })
          .pipe(Effect.result);
      }).pipe(Effect.provide(layerMoved));
      assert.equal(movedRes._tag, "Failure");
      assert.isFalse(yield* fs.exists(movedPath));
      assert.deepEqual(listWorkspaces(repo), ["default"]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
