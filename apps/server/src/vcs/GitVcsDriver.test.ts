// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's symlink cannot make a Windows junction.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Metric from "effect/Metric";
import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { CheckpointRef } from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import { type VcsError, VcsProcessExitError, VcsProcessTimeoutError } from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "../config.ts";
import { gitCommandDuration, gitCommandsTotal } from "../observability/Metrics.ts";
import * as ProcessLauncher from "../process/ProcessLauncher.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as CheckpointCaptureIndex from "./checkpointCaptureIndex.ts";
import * as CheckpointShadowRepo from "./checkpointShadowRepo.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { readGitIndexIdentity } from "./GitVcsDriverCore.ts";
import * as VcsProcess from "./VcsProcess.ts";
import { runVcsDriverContractSuite } from "./testing/VcsDriverContractHarness.ts";

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-git-vcs-contract-",
});
const layerServerConfigOnNode = layerServerConfig.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerGitContract = Layer.mergeAll(GitVcsDriver.layerVcs, GitVcsDriver.layer).pipe(
  Layer.provideMerge(layerServerConfig),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    yield* driver.execute({
      operation: "GitVcsDriver.contract.git",
      cwd,
      args,
      timeoutMs: 10_000,
    });
  });

type GitContractError = GitCommandError | PlatformError.PlatformError;

runVcsDriverContractSuite<GitVcsDriver.GitVcsDriver, GitContractError>({
  name: "Git",
  kind: "git",
  layer: layerGitContract,
  fixture: {
    createRepo: (cwd) =>
      Effect.gen(function* () {
        yield* runGit(cwd, ["init"]);
        yield* runGit(cwd, ["config", "user.email", "test@test.com"]);
        yield* runGit(cwd, ["config", "user.name", "Test"]);
      }),
    writeFile: (cwd, relativePath, contents) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const absolutePath = path.join(cwd, relativePath);
        yield* fileSystem.makeDirectory(path.dirname(absolutePath), { recursive: true });
        yield* fileSystem.writeFileString(absolutePath, contents);
      }),
    trackFile: (cwd, relativePath) => runGit(cwd, ["add", relativePath]),
    commit: (cwd, message) => runGit(cwd, ["commit", "-m", message]),
    ignorePath: (cwd, pattern) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), `${pattern}\n`);
      }),
  },
});

it.effect.each([
  {
    fetchUrl: "https://github.com/pingdotgg/t3code.git",
    pushUrl: "git@github.com:octocat/t3code.git",
    lineEnding: "\n",
  },
])(
  "lists the fetch and push URLs of a partial clone remote (%j)",
  ({ fetchUrl, pushUrl, lineEnding }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-partial-clone-remotes-",
      });
      const process = yield* VcsProcess.VcsProcess;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) =>
            process.run(input).pipe(
              Effect.map((result) => ({
                ...result,
                stdout: result.stdout.replace(/\r?\n/g, lineEnding),
              })),
            ),
        }),
      );
      yield* runGit(cwd, ["init"]);
      yield* runGit(cwd, ["remote", "add", "origin", fetchUrl]);
      yield* runGit(cwd, ["remote", "set-url", "--push", "origin", pushUrl]);
      yield* runGit(cwd, ["config", "remote.origin.promisor", "true"]);
      yield* runGit(cwd, ["config", "remote.origin.partialclonefilter", "blob:none"]);

      const result = yield* driver.listRemotes(cwd);
      assert.deepEqual(result.remotes, [
        {
          name: "origin",
          url: fetchUrl,
          pushUrl: Option.some(pushUrl),
          isPrimary: true,
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect(
  "caches linked-worktree index flags and rescans when the index inode changes in the same ms",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-clean-head-repo-" });
      const worktree = path.join(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-clean-head-worktrees-" }),
        "linked",
      );
      let indexScans = 0;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          readFile: (filePath) => {
            if (path.basename(filePath) === "index") indexScans++;
            return fileSystem.readFile(filePath);
          },
        }),
      );
      yield* runGit(repo, ["init"]);
      yield* runGit(repo, ["config", "user.email", "test@test.com"]);
      yield* runGit(repo, ["config", "user.name", "Test"]);
      yield* fileSystem.writeFileString(path.join(repo, "file.txt"), "committed\n");
      yield* runGit(repo, ["add", "file.txt"]);
      yield* runGit(repo, ["commit", "-m", "initial"]);
      yield* runGit(repo, ["worktree", "add", "--detach", worktree]);
      yield* runGit(worktree, ["update-index", "--no-assume-unchanged", "file.txt"]);
      const head = (yield* driver.execute({
        operation: "test.head",
        cwd: worktree,
        args: ["rev-parse", "HEAD"],
      })).stdout.trim();
      const indexPath = (yield* driver.execute({
        operation: "test.indexPath",
        cwd: worktree,
        args: ["rev-parse", "--path-format=absolute", "--git-path", "index"],
      })).stdout.trim();
      const pinnedMtimeSeconds = 1_700_000_000;
      yield* fileSystem.utimes(indexPath, pinnedMtimeSeconds, pinnedMtimeSeconds);

      assert.strictEqual(yield* driver.checkpoints.resolveCleanHead(worktree), head);
      assert.strictEqual(yield* driver.checkpoints.resolveCleanHead(worktree), head);
      assert.strictEqual(indexScans, 1);

      const beforeStat = yield* fileSystem.stat(indexPath);

      yield* runGit(worktree, ["update-index", "--assume-unchanged", "file.txt"]);
      yield* fileSystem.writeFileString(path.join(worktree, "file.txt"), "edited\n");
      yield* fileSystem.utimes(indexPath, pinnedMtimeSeconds, pinnedMtimeSeconds);

      const afterStat = yield* fileSystem.stat(indexPath);
      assert.strictEqual(afterStat.size, beforeStat.size);
      assert.strictEqual(
        Option.getOrUndefined(afterStat.mtime)?.getTime(),
        pinnedMtimeSeconds * 1000,
      );
      assert.notStrictEqual(
        Option.getOrUndefined(afterStat.ino),
        Option.getOrUndefined(beforeStat.ino),
      );

      assert.isNull(yield* driver.checkpoints.resolveCleanHead(worktree));
      assert.strictEqual(indexScans, 2);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect(
  "resolves relative gitfiles from the physical checkout when opened through a symlink",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-clean-head-symlink-" }),
      );
      const repo = path.join(base, "real", "repo");
      const worktree = path.join(base, "real", "linked");
      const decoyRepo = path.join(base, "alias", "repo");
      const decoyWorktree = path.join(base, "alias", "linked-decoy");
      const symlinkDir = path.join(base, "alias", "via-link");
      const driver = yield* GitVcsDriver.makeVcsDriverShape();

      yield* fileSystem.makeDirectory(repo, { recursive: true });
      yield* fileSystem.makeDirectory(decoyRepo, { recursive: true });
      for (const dir of [repo, decoyRepo]) {
        yield* runGit(dir, ["init"]);
        yield* runGit(dir, ["config", "user.email", "test@test.com"]);
        yield* runGit(dir, ["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(dir, "file.txt"), "committed\n");
        yield* runGit(dir, ["add", "file.txt"]);
        yield* runGit(dir, ["commit", "-m", "initial"]);
      }
      yield* runGit(repo, ["worktree", "add", "--detach", worktree]);
      yield* runGit(decoyRepo, ["worktree", "add", "--detach", decoyWorktree]);
      const realGitDir = (yield* driver.execute({
        operation: "test.realGitDir",
        cwd: worktree,
        args: ["rev-parse", "--path-format=absolute", "--git-dir"],
      })).stdout.trim();
      const decoyGitDir = (yield* driver.execute({
        operation: "test.decoyGitDir",
        cwd: decoyWorktree,
        args: ["rev-parse", "--path-format=absolute", "--git-dir"],
      })).stdout.trim();
      const relativeTarget = path.relative(worktree, realGitDir);
      const decoyTarget = path.resolve(path.dirname(symlinkDir), relativeTarget);
      yield* fileSystem.makeDirectory(path.dirname(decoyTarget), { recursive: true });
      yield* fileSystem.copy(decoyGitDir, decoyTarget);
      yield* fileSystem.writeFileString(path.join(worktree, ".git"), `gitdir: ${relativeTarget}\n`);
      yield* fileSystem.symlink(worktree, symlinkDir);

      const head = (yield* driver.execute({
        operation: "test.head",
        cwd: symlinkDir,
        args: ["rev-parse", "HEAD"],
      })).stdout.trim();
      assert.strictEqual(yield* driver.checkpoints.resolveCleanHead(symlinkDir), head);

      yield* runGit(symlinkDir, ["update-index", "--assume-unchanged", "file.txt"]);
      yield* fileSystem.writeFileString(path.join(symlinkDir, "file.txt"), "edited\n");
      assert.isNull(yield* driver.checkpoints.resolveCleanHead(symlinkDir));
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("follows symlink hops before dotdot inside a relative gitfile target", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-clean-head-hop-" }),
    );
    const repo = path.join(base, "target", "repo");
    const hopDest = path.join(base, "target", "nested");
    const worktree = path.join(base, "origin", "linked");
    const hopLink = path.join(base, "origin", "hop-link");
    const decoyRepo = path.join(base, "origin", "repo");
    const decoyWorktree = path.join(base, "origin", "decoy-linked");
    const driver = yield* GitVcsDriver.makeVcsDriverShape();

    yield* fileSystem.makeDirectory(repo, { recursive: true });
    yield* fileSystem.makeDirectory(hopDest, { recursive: true });
    yield* fileSystem.makeDirectory(decoyRepo, { recursive: true });
    for (const dir of [repo, decoyRepo]) {
      yield* runGit(dir, ["init"]);
      yield* runGit(dir, ["config", "user.email", "test@test.com"]);
      yield* runGit(dir, ["config", "user.name", "Test"]);
      yield* fileSystem.writeFileString(path.join(dir, "file.txt"), "committed\n");
      yield* runGit(dir, ["add", "file.txt"]);
      yield* runGit(dir, ["commit", "-m", "initial"]);
    }
    yield* runGit(repo, ["worktree", "add", "--detach", worktree]);
    yield* runGit(decoyRepo, ["worktree", "add", "--detach", decoyWorktree]);
    const realGitDir = (yield* driver.execute({
      operation: "test.realGitDir",
      cwd: worktree,
      args: ["rev-parse", "--path-format=absolute", "--git-dir"],
    })).stdout.trim();
    const decoyGitDir = (yield* driver.execute({
      operation: "test.decoyGitDir",
      cwd: decoyWorktree,
      args: ["rev-parse", "--path-format=absolute", "--git-dir"],
    })).stdout.trim();
    const relativeViaHop = `../hop-link/../${path.relative(path.join(base, "target"), realGitDir)}`;
    const lexicalDecoyTarget = path.resolve(worktree, relativeViaHop);
    yield* fileSystem.makeDirectory(path.dirname(lexicalDecoyTarget), { recursive: true });
    yield* fileSystem.copy(decoyGitDir, lexicalDecoyTarget);
    yield* fileSystem.symlink(hopDest, hopLink);
    yield* fileSystem.writeFileString(path.join(worktree, ".git"), `gitdir: ${relativeViaHop}\n`);

    const head = (yield* driver.execute({
      operation: "test.head",
      cwd: worktree,
      args: ["rev-parse", "HEAD"],
    })).stdout.trim();
    assert.strictEqual(yield* driver.checkpoints.resolveCleanHead(worktree), head);

    yield* runGit(worktree, ["update-index", "--assume-unchanged", "file.txt"]);
    yield* fileSystem.writeFileString(path.join(worktree, "file.txt"), "edited\n");
    assert.isNull(yield* driver.checkpoints.resolveCleanHead(worktree));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "skips caching when a gitfile target contains invalid UTF-8 bytes",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-clean-head-utf8-" });
      const repo = path.join(base, "repo");
      const decoyRepo = path.join(base, "decoy-repo");
      const worktree = path.join(base, "linked");
      const decoyWorktree = path.join(base, "decoy-linked");
      const driver = yield* GitVcsDriver.makeVcsDriverShape();

      yield* fileSystem.makeDirectory(repo, { recursive: true });
      yield* fileSystem.makeDirectory(decoyRepo, { recursive: true });
      for (const dir of [repo, decoyRepo]) {
        yield* runGit(dir, ["init"]);
        yield* runGit(dir, ["config", "user.email", "test@test.com"]);
        yield* runGit(dir, ["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(dir, "file.txt"), "committed\n");
        yield* runGit(dir, ["add", "file.txt"]);
        yield* runGit(dir, ["commit", "-m", "initial"]);
      }
      yield* runGit(repo, ["worktree", "add", "--detach", worktree]);
      yield* runGit(decoyRepo, ["worktree", "add", "--detach", decoyWorktree]);
      const realGitDir = (yield* driver.execute({
        operation: "test.realGitDir",
        cwd: worktree,
        args: ["rev-parse", "--path-format=absolute", "--git-dir"],
      })).stdout.trim();
      const decoyGitDir = (yield* driver.execute({
        operation: "test.decoyGitDir",
        cwd: decoyWorktree,
        args: ["rev-parse", "--path-format=absolute", "--git-dir"],
      })).stdout.trim();
      const rawLinkPath = Buffer.concat([
        Buffer.from(path.join(base, "raw-")),
        Buffer.from([0xff]),
      ]);
      const decodedDecoyPath = path.join(base, "raw-\ufffd");
      const vcsProcess = yield* VcsProcess.VcsProcess;
      yield* vcsProcess.run({
        operation: "test.rawSymlink",
        command: process.execPath,
        cwd: base,
        args: [
          "-e",
          'require("node:fs").symlinkSync(process.argv[1],Buffer.concat([Buffer.from(process.argv[2]),Buffer.from([0xff])]))',
          realGitDir,
          path.join(base, "raw-"),
        ],
      });
      yield* fileSystem.copy(decoyGitDir, decodedDecoyPath);
      yield* fileSystem.writeFile(
        path.join(worktree, ".git"),
        Buffer.concat([Buffer.from("gitdir: "), rawLinkPath, Buffer.from("\n")]),
      );

      const head = (yield* driver.execute({
        operation: "test.head",
        cwd: worktree,
        args: ["rev-parse", "HEAD"],
      })).stdout.trim();
      assert.strictEqual(yield* driver.checkpoints.resolveCleanHead(worktree), head);

      yield* runGit(worktree, ["update-index", "--assume-unchanged", "file.txt"]);
      yield* fileSystem.writeFileString(path.join(worktree, "file.txt"), "edited\n");
      assert.isNull(yield* driver.checkpoints.resolveCleanHead(worktree));
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("skips caching when a subdirectory holds an inert .git directory", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-clean-head-inert-" });
    const sub = path.join(repo, "sub");
    const driver = yield* GitVcsDriver.makeVcsDriverShape();

    yield* fileSystem.makeDirectory(sub, { recursive: true });
    yield* runGit(repo, ["init"]);
    yield* runGit(repo, ["config", "user.email", "test@test.com"]);
    yield* runGit(repo, ["config", "user.name", "Test"]);
    yield* fileSystem.writeFileString(path.join(sub, "file.txt"), "committed\n");
    yield* runGit(repo, ["add", "sub/file.txt"]);
    yield* runGit(repo, ["commit", "-m", "initial"]);

    const inertGit = path.join(sub, ".git");
    yield* fileSystem.makeDirectory(inertGit);
    yield* fileSystem.copyFile(path.join(repo, ".git", "index"), path.join(inertGit, "index"));

    const head = (yield* driver.execute({
      operation: "test.head",
      cwd: sub,
      args: ["rev-parse", "HEAD"],
    })).stdout.trim();
    assert.strictEqual(yield* driver.checkpoints.resolveCleanHead(sub), head);

    yield* runGit(sub, ["update-index", "--assume-unchanged", "file.txt"]);
    yield* fileSystem.writeFileString(path.join(sub, "file.txt"), "edited\n");
    assert.isNull(yield* driver.checkpoints.resolveCleanHead(sub));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("rescans when index content changes on the same inode, size, and mtime", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-clean-head-inplace-" });
    const driver = yield* GitVcsDriver.makeVcsDriverShape();

    yield* runGit(repo, ["init"]);
    yield* runGit(repo, ["config", "user.email", "test@test.com"]);
    yield* runGit(repo, ["config", "user.name", "Test"]);
    yield* fileSystem.writeFileString(path.join(repo, "file.txt"), "committed\n");
    yield* runGit(repo, ["add", "file.txt"]);
    yield* runGit(repo, ["commit", "-m", "initial"]);
    yield* runGit(repo, ["update-index", "--no-assume-unchanged", "file.txt"]);

    const indexPath = path.join(repo, ".git", "index");
    const origHardlink = path.join(repo, ".git", "index-orig-inode");
    const fixedSeconds = 1_700_000_000;
    yield* fileSystem.utimes(indexPath, fixedSeconds, fixedSeconds);
    const before = yield* fileSystem.stat(indexPath);
    yield* fileSystem.link(indexPath, origHardlink);

    const head = (yield* driver.execute({
      operation: "test.head",
      cwd: repo,
      args: ["rev-parse", "HEAD"],
    })).stdout.trim();
    assert.strictEqual(yield* driver.checkpoints.resolveCleanHead(repo), head);

    yield* runGit(repo, ["update-index", "--assume-unchanged", "file.txt"]);
    const updatedBytes = yield* fileSystem.readFile(indexPath);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fileSystem.open(origHardlink, { flag: "r+" });
        yield* handle.writeAll(updatedBytes);
        yield* handle.truncate(updatedBytes.byteLength);
      }),
    );
    yield* fileSystem.rename(origHardlink, indexPath);
    yield* fileSystem.utimes(indexPath, fixedSeconds, fixedSeconds);
    const after = yield* fileSystem.stat(indexPath);
    assert.strictEqual(
      after.ino._tag === "Some" ? after.ino.value : null,
      before.ino._tag === "Some" ? before.ino.value : null,
    );
    assert.strictEqual(after.size, before.size);
    assert.strictEqual(
      after.mtime._tag === "Some" ? after.mtime.value.getTime() : null,
      before.mtime._tag === "Some" ? before.mtime.value.getTime() : null,
    );

    yield* fileSystem.writeFileString(path.join(repo, "file.txt"), "edited\n");
    assert.isNull(yield* driver.checkpoints.resolveCleanHead(repo));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("skips caching when a subdirectory .git folder has a non-refs HEAD", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-clean-head-badhead-" });
    const sub = path.join(repo, "sub");
    const driver = yield* GitVcsDriver.makeVcsDriverShape();

    yield* fileSystem.makeDirectory(sub, { recursive: true });
    yield* runGit(repo, ["init"]);
    yield* runGit(repo, ["config", "user.email", "test@test.com"]);
    yield* runGit(repo, ["config", "user.name", "Test"]);
    yield* fileSystem.writeFileString(path.join(sub, "file.txt"), "committed\n");
    yield* runGit(repo, ["add", "sub/file.txt"]);
    yield* runGit(repo, ["commit", "-m", "initial"]);

    const decoyGit = path.join(sub, ".git");
    yield* fileSystem.makeDirectory(path.join(decoyGit, "objects"), { recursive: true });
    yield* fileSystem.makeDirectory(path.join(decoyGit, "refs"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(decoyGit, "HEAD"), "ref: garbage\n");
    yield* fileSystem.copyFile(path.join(repo, ".git", "index"), path.join(decoyGit, "index"));

    const head = (yield* driver.execute({
      operation: "test.head",
      cwd: sub,
      args: ["rev-parse", "HEAD"],
    })).stdout.trim();
    assert.strictEqual(yield* driver.checkpoints.resolveCleanHead(sub), head);

    yield* runGit(sub, ["update-index", "--assume-unchanged", "file.txt"]);
    yield* fileSystem.writeFileString(path.join(sub, "file.txt"), "edited\n");
    assert.isNull(yield* driver.checkpoints.resolveCleanHead(sub));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("skips caching for nested .git folders missing refs or holding commondir", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-clean-head-nested-" });
    const reftableSub = path.join(repo, "sub-reftable");
    const commondirSub = path.join(repo, "sub-commondir");
    const driver = yield* GitVcsDriver.makeVcsDriverShape();

    yield* fileSystem.makeDirectory(reftableSub, { recursive: true });
    yield* fileSystem.makeDirectory(commondirSub, { recursive: true });
    yield* runGit(repo, ["init"]);
    yield* runGit(repo, ["config", "user.email", "test@test.com"]);
    yield* runGit(repo, ["config", "user.name", "Test"]);
    yield* fileSystem.writeFileString(path.join(reftableSub, "file.txt"), "committed\n");
    yield* fileSystem.writeFileString(path.join(commondirSub, "file.txt"), "committed\n");
    yield* runGit(repo, ["add", "sub-reftable/file.txt", "sub-commondir/file.txt"]);
    yield* runGit(repo, ["commit", "-m", "initial"]);

    const reftableGit = path.join(reftableSub, ".git");
    yield* fileSystem.makeDirectory(path.join(reftableGit, "objects"), { recursive: true });
    yield* fileSystem.makeDirectory(path.join(reftableGit, "reftable"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(reftableGit, "HEAD"), "ref: refs/heads/main\n");
    yield* fileSystem.copyFile(path.join(repo, ".git", "index"), path.join(reftableGit, "index"));

    const commondirGit = path.join(commondirSub, ".git");
    yield* fileSystem.makeDirectory(path.join(commondirGit, "objects"), { recursive: true });
    yield* fileSystem.makeDirectory(path.join(commondirGit, "refs"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(commondirGit, "HEAD"), "ref: refs/heads/main\n");
    yield* fileSystem.writeFileString(path.join(commondirGit, "commondir"), "missing-common\n");
    yield* fileSystem.copyFile(path.join(repo, ".git", "index"), path.join(commondirGit, "index"));

    const head = (yield* driver.execute({
      operation: "test.head",
      cwd: repo,
      args: ["rev-parse", "HEAD"],
    })).stdout.trim();
    assert.strictEqual(yield* driver.checkpoints.resolveCleanHead(reftableSub), head);
    assert.strictEqual(yield* driver.checkpoints.resolveCleanHead(commondirSub), head);

    yield* runGit(repo, [
      "update-index",
      "--assume-unchanged",
      "sub-reftable/file.txt",
      "sub-commondir/file.txt",
    ]);
    yield* fileSystem.writeFileString(path.join(reftableSub, "file.txt"), "edited\n");
    yield* fileSystem.writeFileString(path.join(commondirSub, "file.txt"), "edited\n");
    assert.isNull(yield* driver.checkpoints.resolveCleanHead(reftableSub));
    assert.isNull(yield* driver.checkpoints.resolveCleanHead(commondirSub));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("skips caching when index.skipHash is enabled", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-clean-head-skiphash-" });
    const repo = path.join(base, "repo");
    const worktree = path.join(base, "linked");
    const driver = yield* GitVcsDriver.makeVcsDriverShape();

    yield* fileSystem.makeDirectory(repo, { recursive: true });
    yield* runGit(repo, ["init"]);
    yield* runGit(repo, ["config", "user.email", "test@test.com"]);
    yield* runGit(repo, ["config", "user.name", "Test"]);
    yield* runGit(repo, ["config", "index.skipHash", "true"]);
    yield* fileSystem.writeFileString(path.join(repo, "file.txt"), "committed\n");
    yield* runGit(repo, ["add", "file.txt"]);
    yield* runGit(repo, ["commit", "-m", "initial"]);
    yield* runGit(repo, ["worktree", "add", "--detach", worktree]);
    yield* runGit(worktree, ["update-index", "--no-assume-unchanged", "file.txt"]);

    const gitDir = (yield* driver.execute({
      operation: "test.gitDir",
      cwd: worktree,
      args: ["rev-parse", "--path-format=absolute", "--git-dir"],
    })).stdout.trim();
    const indexPath = path.join(gitDir, "index");
    const origHardlink = path.join(gitDir, "index-orig-inode");
    const fixedSeconds = 1_700_000_000;
    yield* fileSystem.utimes(indexPath, fixedSeconds, fixedSeconds);
    yield* fileSystem.link(indexPath, origHardlink);

    const head = (yield* driver.execute({
      operation: "test.head",
      cwd: worktree,
      args: ["rev-parse", "HEAD"],
    })).stdout.trim();
    assert.strictEqual(yield* driver.checkpoints.resolveCleanHead(worktree), head);

    yield* runGit(worktree, ["update-index", "--assume-unchanged", "file.txt"]);
    const updatedBytes = yield* fileSystem.readFile(indexPath);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fileSystem.open(origHardlink, { flag: "r+" });
        yield* handle.writeAll(updatedBytes);
        yield* handle.truncate(updatedBytes.byteLength);
      }),
    );
    yield* fileSystem.rename(origHardlink, indexPath);
    yield* fileSystem.utimes(indexPath, fixedSeconds, fixedSeconds);

    yield* fileSystem.writeFileString(path.join(worktree, "file.txt"), "edited\n");
    assert.isNull(yield* driver.checkpoints.resolveCleanHead(worktree));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "returns null without blocking when the index path is a FIFO",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-clean-head-fifo-" });

      yield* runGit(repo, ["init"]);
      yield* fileSystem.remove(path.join(repo, ".git", "index"), { force: true });
      yield* vcsProcess.run({
        operation: "test.mkfifo",
        command: "mkfifo",
        cwd: repo,
        args: [path.join(repo, ".git", "index")],
      });

      assert.isNull(yield* readGitIndexIdentity(repo, path));
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("reclaims index refresh files a crashed server left behind", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-stale-refresh-" });
    const driver = yield* GitVcsDriver.GitVcsDriver;
    yield* runGit(cwd, ["init"]);
    yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "content\n");
    yield* runGit(cwd, ["add", "file.txt"]);
    const now = 1_800_000_000;
    yield* TestClock.setTime(now * 1000);
    // No process can have this id, so its server is gone.
    const copy = path.join(cwd, ".git", "index.t3-refresh-4294967295-1");
    for (const file of [copy, `${copy}.lock`]) {
      yield* fileSystem.writeFileString(file, "");
      yield* fileSystem.utimes(file, now - 48 * 3600, now - 48 * 3600);
    }

    yield* driver.statusDetailsLocal(cwd);
    yield* (yield* GitVcsDriver.makeVcsDriverShape()).checkpoints.captureCheckpoint({
      cwd,
      checkpointRef: CheckpointRef.make("refs/t3/checkpoints/stale-refresh/turn/1"),
    });

    const names = yield* fileSystem.readDirectory(path.join(cwd, ".git"));
    assert.deepStrictEqual(
      names.filter((name) => name.includes("t3-refresh")),
      [],
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("reclaims only abandoned index refresh files beside a linked worktree's index", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-stale-refresh-linked-" });
    const repository = path.join(root, "repository");
    const cwd = path.join(root, "linked");
    yield* fileSystem.makeDirectory(repository);
    yield* runGit(repository, ["init"]);
    yield* runGit(repository, ["config", "user.email", "test@test.com"]);
    yield* runGit(repository, ["config", "user.name", "Test"]);
    yield* runGit(repository, ["commit", "--allow-empty", "-m", "initial"]);
    yield* runGit(repository, ["worktree", "add", "--detach", cwd]);
    const now = 1_800_000_000;
    yield* TestClock.setTime(now * 1000);
    const adminDir = path.join(repository, ".git", "worktrees", "linked");
    // A copy in use has the index's old mtime, so only its name says that it is new.
    const inUse = `index.t3-refresh-${now * 1000 - 1000}-1-1`;
    const crashed = `index.t3-refresh-${(now - 48 * 3600) * 1000}-1-1`;
    for (const name of [inUse, crashed, `${crashed}.lock`, "index.t3-refresh"]) {
      const file = path.join(adminDir, name);
      yield* fileSystem.writeFileString(file, "");
      yield* fileSystem.utimes(file, now - 48 * 3600, now - 48 * 3600);
    }

    yield* (yield* GitVcsDriver.makeVcsDriverShape()).checkpoints.captureCheckpoint({
      cwd,
      checkpointRef: CheckpointRef.make("refs/t3/checkpoints/stale-refresh-linked/turn/1"),
    });

    const names = yield* fileSystem.readDirectory(adminDir);
    assert.deepStrictEqual(
      names.filter((name) => name.includes("t3-refresh")),
      [inUse],
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("repository detection waits as long as any other Git command for a slow Git", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-detect-timeout-" });
    const process = yield* VcsProcess.VcsProcess;
    const timeouts: Array<number | undefined> = [];
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          if (input.operation === "GitVcsDriver.detectRepository") timeouts.push(input.timeoutMs);
          return process.run(input);
        },
      }),
    );
    yield* runGit(cwd, ["init"]);

    assert.notStrictEqual(yield* driver.detectRepository(cwd), null);
    assert.deepStrictEqual(timeouts, [undefined]);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// Forking the server for every git call stalls its event loop in proportion to its RSS.
it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "runs git from the process launcher instead of forking the server",
  () =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const result = yield* driver.execute({
        operation: "GitVcsDriver.test.parentPid",
        cwd: process.cwd(),
        args: ["-c", "alias.parent-pid=!awk '{print $4}' /proc/$PPID/stat", "parent-pid"],
      });

      assert.match(result.stdout.trim(), /^[1-9]\d*$/);
      assert.notStrictEqual(Number(result.stdout.trim()), process.pid);
    }).pipe(
      Effect.provide(
        GitVcsDriver.layer.pipe(
          Layer.provide(layerServerConfig),
          Layer.provideMerge(VcsProcess.layer),
          // The server's spawner stack, as server.ts builds it.
          Layer.provide(ProcessLauncher.layerServer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

interface CaptureIndexChange {
  readonly git: Effect.Success<ReturnType<typeof makeCheckpointFixture>>["git"];
  readonly checkpoints: Effect.Success<ReturnType<typeof makeCheckpointFixture>>["checkpoints"];
  readonly write: (
    relativePath: string,
    contents: string,
  ) => Effect.Effect<void, PlatformError.PlatformError>;
  readonly checkpointRef: CheckpointRef;
  readonly gitWithIndex: (
    indexFile: string,
    args: ReadonlyArray<string>,
  ) => ReturnType<Effect.Success<ReturnType<typeof makeCheckpointFixture>>["git"]>;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly cwd: string;
}

type CheckpointTestDriver = Effect.Success<ReturnType<typeof GitVcsDriver.makeVcsDriverShape>>;

const checkpointRepositoryOf = Effect.fn("checkpointRepositoryOf")(function* (
  driver: CheckpointTestDriver,
  cwd: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { checkpointReposDir } = yield* ServerConfig.ServerConfig;
  const commonDir = yield* driver.execute({
    operation: "checkpoint-test",
    cwd,
    args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
  });
  const shadow = yield* CheckpointShadowRepo.shadowRepoFor(
    yield* Digest.Digest,
    path,
    checkpointReposDir,
    yield* fileSystem.realPath(commonDir.stdout.trim()),
  );
  const git = (args: ReadonlyArray<string>) =>
    driver.execute({
      operation: "checkpoint-test",
      cwd: shadow.repoDir,
      args: [...CheckpointShadowRepo.gitDirArgs(shadow.repoDir), ...args],
    });
  return { ...shadow, git };
});

const makeCheckpointFixture = Effect.fn("makeCheckpointFixture")(function* (
  driver: CheckpointTestDriver,
  cwd: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = (args: ReadonlyArray<string>) =>
    driver.execute({ operation: "checkpoint-test", cwd, args });
  yield* git(["init"]);
  yield* git(["config", "user.name", "Test"]);
  yield* git(["config", "user.email", "test@test.com"]);
  yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "initial\n");
  yield* git(["add", "."]);
  yield* git(["commit", "-m", "initial"]);
  const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/test");
  yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "staged\n");
  yield* git(["add", "."]);
  yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "unstaged\n");
  return { git, checkpointRef, checkpoints: yield* checkpointRepositoryOf(driver, cwd) };
});

it.effect.each(["interrupt", "timeout", "success"] as const)(
  "checkpoint bulk staging cleans operation-owned packs after $0 and can retry",
  (stop) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const liveProcess = yield* VcsProcess.VcsProcess;
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bulk-checkpoint-" });
      const cwd = path.join(sandbox, "repo");
      yield* fs.makeDirectory(cwd);
      const { git, checkpointRef, checkpoints } = yield* makeCheckpointFixture(driver, cwd);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      const originalCheckpoint = (yield* checkpoints.git(["rev-parse", checkpointRef])).stdout;
      const originalIndex = yield* fs.readFile(path.join(cwd, ".git/index"));
      const originalHead = (yield* git(["rev-parse", "HEAD"])).stdout;
      yield* git(["config", "core.bigFileThreshold", "1m"]);
      const crypto = yield* SecureRandom.SecureRandom;
      const payload = yield* crypto.randomBytes(2 * 1024 * 1024);
      yield* fs.writeFile(path.join(cwd, "a-media.bin"), payload);

      // Git keeps bulk-checkin's pack open while the next path's clean filter runs.
      // The socket is a barrier, not a race against the speed of compression.
      const connected = Promise.withResolvers<NodeNet.Socket>();
      const sockets = new Set<NodeNet.Socket>();
      let released = false;
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeNet.createServer((socket) => {
            sockets.add(socket);
            connected.resolve(socket);
            // Git can run the filter again while refreshing the staged entry.
            if (released) socket.end();
          }),
        ),
        (server) =>
          Effect.sync(() => {
            for (const socket of sockets) socket.destroy();
            server.close();
          }),
      );
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
          }),
      );
      const address = server.address();
      assert.isTrue(address !== null && typeof address !== "string");
      if (address === null || typeof address === "string") return;
      const filter = path.join(sandbox, "filter.cjs");
      yield* fs.writeFileString(
        filter,
        `const s = require('node:net').connect(${address.port}, '127.0.0.1'); s.resume(); process.stdin.resume(); s.on('end', () => process.exit(0));`,
      );
      yield* git(["config", "filter.barrier.clean", `"${process.execPath}" "${filter}"`]);
      yield* git(["config", "filter.barrier.required", "true"]);
      yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "z-gate filter=barrier\n");
      yield* fs.writeFileString(path.join(cwd, "z-gate"), "gate\n");
      const sharedObjects = checkpoints.objectsDir;
      const sharedPacks = path.join(sharedObjects, "pack");
      const sharedPack = path.join(sharedPacks, "tmp_pack_other_operation");
      yield* fs.writeFileString(sharedPack, "owned by another Git operation");
      let objectDirectory = sharedObjects;
      const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (input.args.includes("add") && input.env?.GIT_OBJECT_DIRECTORY)
              objectDirectory = input.env.GIT_OBJECT_DIRECTORY;
            return liveProcess.run(input);
          },
        }),
      );
      const fiber = yield* captureDriver.checkpoints
        .captureCheckpoint({ cwd, checkpointRef })
        .pipe(Effect.exit, Effect.forkScoped);
      const socket = yield* Effect.promise(() => connected.promise).pipe(
        Effect.raceFirst(
          Fiber.join(fiber).pipe(
            Effect.flatMap((result) =>
              Exit.isFailure(result)
                ? Effect.failCause(result.cause)
                : Effect.die("capture ended before the filter connected"),
            ),
          ),
        ),
      );
      assert.notStrictEqual(objectDirectory, sharedObjects);
      // With batch fsync, Git writes the pack in a temporary object directory inside ours.
      const packs = (yield* fs.readDirectory(objectDirectory, { recursive: true })).filter((name) =>
        path.basename(name).startsWith("tmp_pack_"),
      );
      assert.strictEqual(packs.length, 1);
      const pendingPack = path.join(objectDirectory, packs[0]!);
      assert.isAbove(Number((yield* fs.stat(pendingPack)).size), 1024 * 1024);
      // An overlapping capture publishes the same large blob while the first
      // still owns an unfinished pack. Its objects/ref must survive either exit.
      const concurrentRef = CheckpointRef.make("refs/t3/checkpoints/concurrent");
      const concurrentDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) =>
            liveProcess.run({ ...input, args: ["-c", "filter.barrier.clean=cat", ...input.args] }),
        }),
      );
      yield* concurrentDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef: concurrentRef });
      const concurrentOid = (yield* checkpoints.git(["rev-parse", concurrentRef])).stdout;
      const sharedPackNames = (yield* fs.readDirectory(sharedPacks)).sort();
      const packName = sharedPackNames.find((name) => name.endsWith(".pack"));
      assert.isDefined(packName);
      const sharedPackBytes = yield* fs.readFile(path.join(sharedPacks, packName!));
      if (stop === "interrupt") yield* Fiber.interrupt(fiber);
      else if (stop === "timeout") yield* TestClock.adjust("30 seconds");
      released = true;
      socket.end();
      const result = yield* Fiber.await(fiber);
      if (stop === "interrupt")
        assert.isTrue(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause));
      else if (stop === "timeout") {
        assert.isTrue(Exit.isSuccess(result));
        if (Exit.isSuccess(result)) {
          assert.isTrue(Exit.isFailure(result.value));
          if (Exit.isFailure(result.value)) {
            const error = Cause.findErrorOption(result.value.cause);
            assert.isTrue(Option.isSome(error) && error.value._tag === "VcsProcessTimeoutError");
          }
        }
      } else assert.isTrue(Exit.isSuccess(result) && Exit.isSuccess(result.value));
      assert.deepEqual((yield* fs.readDirectory(sharedPacks)).sort(), sharedPackNames);
      assert.deepEqual(yield* fs.readFile(path.join(sharedPacks, packName!)), sharedPackBytes);
      assert.strictEqual(
        (yield* checkpoints.git(["rev-parse", concurrentRef])).stdout,
        concurrentOid,
      );
      assert.isFalse(yield* fs.exists(pendingPack));
      assert.isFalse(yield* fs.exists(objectDirectory));
      assert.strictEqual(yield* fs.readFileString(sharedPack), "owned by another Git operation");
      if (stop !== "success")
        assert.strictEqual(
          (yield* checkpoints.git(["rev-parse", checkpointRef])).stdout,
          originalCheckpoint,
        );
      assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git/index")), originalIndex);
      assert.strictEqual((yield* git(["rev-parse", "HEAD"])).stdout, originalHead);
      assert.deepEqual(yield* fs.readFile(path.join(cwd, "a-media.bin")), payload);

      yield* git(["config", "filter.barrier.clean", "cat"]);
      yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.isFalse(yield* fs.exists(objectDirectory));
      const blob = (yield* git(["hash-object", "a-media.bin"])).stdout.trim();
      assert.strictEqual(
        (yield* checkpoints.git(["rev-parse", `${checkpointRef}:a-media.bin`])).stdout.trim(),
        blob,
      );
      yield* fs.remove(sharedPack);
      yield* checkpoints.git(["fsck", "--full"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

const checkpointLfsStorageCases = [
  { configuredStorage: undefined, prepared: false },
  { configuredStorage: "lfs objects\u00a0", prepared: false },
  { configuredStorage: undefined, prepared: true },
];

it.effect.each(checkpointLfsStorageCases)(
  "checkpoint staging moves Git LFS objects into configured storage $configuredStorage (prepared after a timeout: $prepared)",
  ({ configuredStorage, prepared }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const live = yield* VcsProcess.VcsProcess;
      let timeOut = false;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) =>
            timeOut && input.args.includes("add") && (input.timeoutMs ?? 30_000) <= 30_000
              ? Effect.fail(
                  new VcsProcessTimeoutError({
                    operation: input.operation,
                    command: "git",
                    cwd: input.cwd,
                    timeoutMs: 30_000,
                  }),
                )
              : live.run(input),
        }),
      );
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lfs-checkpoint-" });
      const cwd = path.join(sandbox, "repo");
      yield* fs.makeDirectory(cwd);
      const { git, checkpointRef, checkpoints } = yield* makeCheckpointFixture(driver, cwd);
      // Like git-lfs clean: hash through <lfs.storage>/tmp, then move the copy into objects.
      const filter = path.join(sandbox, "lfs-clean.cjs");
      yield* fs.writeFileString(
        filter,
        [
          "const fs = require('node:fs');",
          `const storage = require('node:child_process').execSync('git config --default .git/lfs lfs.storage').toString().trim();`,
          "const content = fs.readFileSync(0);",
          "const oid = require('node:crypto').createHash('sha256').update(content).digest('hex');",
          "fs.mkdirSync(storage + '/tmp', { recursive: true });",
          "const dir = storage + '/objects/' + oid.slice(0, 2) + '/' + oid.slice(2, 4);",
          "fs.mkdirSync(dir, { recursive: true });",
          "fs.writeFileSync(storage + '/tmp/' + process.pid, content);",
          "fs.renameSync(storage + '/tmp/' + process.pid, dir + '/' + oid);",
          "process.stdout.write('oid sha256:' + oid + '\\n');",
        ].join("\n"),
      );
      // Not "lfs": a machine-wide git-lfs install sets filter.lfs.process, which wins over clean.
      yield* git(["config", "filter.lfs-standin.clean", `"${process.execPath}" "${filter}"`]);
      yield* git(["config", "filter.lfs-standin.required", "true"]);
      if (configuredStorage !== undefined) yield* git(["config", "lfs.storage", configuredStorage]);
      yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "*.npz filter=lfs-standin\n");
      yield* fs.writeFileString(path.join(cwd, "weights.npz"), "large untracked data\n");
      // Older than the index, so Git trusts its stat data instead of filtering it again.
      yield* fs.utimes(path.join(cwd, "weights.npz"), 1_700_000_000, 1_700_000_000);

      if (prepared) {
        const jobs: Array<Effect.Effect<void, VcsError>> = [];
        timeOut = true;
        yield* Effect.flip(
          driver.checkpoints.captureCheckpoint({
            cwd,
            checkpointRef,
            onStagingTimeout: (job) => jobs.push(job),
          }),
        );
        yield* jobs[0]!;
        timeOut = false;
      }
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      const pointer = yield* checkpoints.git(["show", `${checkpointRef}:weights.npz`]);
      const oid = pointer.stdout.trim().slice("oid sha256:".length);
      const storage = path.join(cwd, ".git", configuredStorage ?? "lfs");
      assert.strictEqual(
        yield* fs.readFileString(
          path.join(storage, "objects", oid.slice(0, 2), oid.slice(2, 4), oid),
        ),
        "large untracked data\n",
      );
      assert.isFalse(yield* fs.exists(path.join(storage, "tmp")));
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(
  (["interrupt", "timeout"] as const).flatMap((stop) => [
    { stop, during: "working tree" as const },
    // The filter finds the merge-base diff through /proc.
    ...(HostProcess.Platform.defaultValue() === "linux"
      ? [{ stop, during: "branch totals" as const }]
      : []),
  ]),
)(
  "status scan $stop during $during removes the Git LFS temp files its clean filters wrote",
  ({ stop, during }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lfs-status-" });
      const cwd = path.join(sandbox, "repo");
      yield* fs.makeDirectory(cwd);
      const git = (args: ReadonlyArray<string>) =>
        driver.execute({ operation: "status-lfs-test", cwd, args });
      yield* git(["init", "--initial-branch=main"]);
      yield* git(["config", "user.name", "Test"]);
      yield* git(["config", "user.email", "test@test.com"]);
      yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "*.npz filter=lfs-standin\n");
      yield* fs.writeFileString(path.join(cwd, "weights.npz"), "committed data\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "initial"]);
      const mergeBase = (yield* git(["rev-parse", "HEAD"])).stdout.trim();
      if (during === "branch totals") {
        yield* git(["checkout", "-b", "topic"]);
        yield* fs.writeFileString(path.join(cwd, "topic.txt"), "topic\n");
        yield* git(["add", "topic.txt"]);
        yield* git(["commit", "-m", "topic"]);
        yield* git(["config", "branch.topic.gh-merge-base", "main"]);
      }
      const lfsTmp = path.join(cwd, ".git/lfs/tmp");
      yield* fs.makeDirectory(lfsTmp, { recursive: true });
      yield* fs.writeFileString(path.join(lfsTmp, "owned-by-another-git-lfs"), "in use");

      const connected = Promise.withResolvers<void>();
      const connectedAgain = Promise.withResolvers<void>();
      const sockets = new Set<NodeNet.Socket>();
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeNet.createServer((socket) => {
            sockets.add(socket);
            connected.resolve();
            if (sockets.size > 1) connectedAgain.resolve();
          }),
        ),
        (server) =>
          Effect.sync(() => {
            for (const socket of sockets) socket.destroy();
            server.close();
          }),
      );
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
          }),
      );
      const address = server.address();
      assert.isTrue(address !== null && typeof address !== "string");
      if (address === null || typeof address === "string") return;
      // Like git-lfs clean: copy the content into <lfs.storage>/tmp while hashing. A killed filter strands it.
      const filter = path.join(sandbox, "lfs-clean.cjs");
      yield* fs.writeFileString(
        filter,
        [
          "const fs = require('node:fs');",
          `const storage = require('node:child_process').execSync('git config --default .git/lfs lfs.storage').toString().trim();`,
          "fs.mkdirSync(storage + '/tmp', { recursive: true });",
          // Pass through every other run, so only the merge-base diff blocks.
          `let pid = process.ppid, target = ${during === "working tree"};`,
          "for (let i = 0; i < 4 && !target && pid > 1; i++) {",
          "  try {",
          `    target = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0').includes(${JSON.stringify(mergeBase)});`,
          "    pid = Number(fs.readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ')[1].split(' ')[1]);",
          "  } catch { break; }",
          "}",
          "if (!target) { process.stdin.pipe(process.stdout); return; }",
          "fs.writeFileSync(storage + '/tmp/' + process.pid, Buffer.alloc(1024 * 1024));",
          `const s = require('node:net').connect(${address.port}, '127.0.0.1');`,
          "s.resume(); process.stdin.resume();",
          "s.on('close', () => process.exit(0));",
        ].join("\n"),
      );
      // Not "lfs": a machine-wide git-lfs install sets filter.lfs.process, which wins over clean.
      yield* git(["config", "filter.lfs-standin.clean", `"${process.execPath}" "${filter}"`]);
      // An unchanged file with a new mtime makes Git run the clean filter again to compare it,
      // but the index refresh then saves its stat data; a modified file is hashed by every diff.
      if (during === "working tree") yield* fs.utimes(path.join(cwd, "weights.npz"), 0, 0);
      else yield* fs.writeFileString(path.join(cwd, "weights.npz"), "modified data\n");

      const fiber = yield* driver
        .statusDetailsLocal(cwd, { includeBranchChanges: during === "branch totals" })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Effect.promise(() => connected.promise);
      if (stop === "interrupt") yield* Fiber.interrupt(fiber);
      else {
        yield* TestClock.adjust("30 seconds");
        if (during === "working tree") {
          // The index refresh timed out first; status and the numstat start after it.
          yield* Effect.promise(() => connectedAgain.promise);
          yield* TestClock.adjust("30 seconds");
        }
      }
      yield* Fiber.await(fiber);

      assert.sameMembers(yield* fs.readDirectory(lfsTmp), ["owned-by-another-git-lfs"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(["interrupt"] as const)(
  "checkpoint publication $0 preserves existing refs and permits retry",
  (stop) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-publish-" });
      const { checkpointRef, checkpoints } = yield* makeCheckpointFixture(driver, cwd);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      const previous = (yield* checkpoints.git(["show-ref"])).stdout;
      yield* fs.writeFileString(path.join(cwd, "new.txt"), "new checkpoint content\n");
      const published = yield* Deferred.make<void>();
      const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          link: (source, destination) =>
            fs.link(source, destination).pipe(
              Effect.andThen(Deferred.succeed(published, undefined)),
              Effect.andThen(
                stop === "interrupt"
                  ? Effect.never
                  : Effect.fail(
                      PlatformError.systemError({
                        _tag: "BadResource",
                        module: "FileSystem",
                        method: "link",
                      }),
                    ),
              ),
            ),
        }),
      );
      const fiber = yield* captureDriver.checkpoints
        .captureCheckpoint({ cwd, checkpointRef })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(published);
      if (stop === "interrupt") yield* Fiber.interrupt(fiber);
      const result = yield* Fiber.await(fiber);
      if (stop === "interrupt")
        assert.isTrue(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause));
      else {
        assert.isTrue(Exit.isSuccess(result) && Exit.isFailure(result.value));
        if (Exit.isSuccess(result) && Exit.isFailure(result.value)) {
          const error = Cause.findErrorOption(result.value.cause);
          assert.isTrue(
            Option.isSome(error) &&
              error.value._tag === "VcsCheckpointStorageError" &&
              error.value.stage === "publish",
          );
        }
      }
      assert.strictEqual((yield* checkpoints.git(["show-ref"])).stdout, previous);
      assert.deepEqual(
        (yield* fs.readDirectory(checkpoints.objectsDir)).filter((name) =>
          name.startsWith("tmp_objdir-t3-checkpoint-"),
        ),
        [],
      );
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual(
        (yield* checkpoints.git(["show", `${checkpointRef}:new.txt`])).stdout,
        "new checkpoint content\n",
      );
      yield* checkpoints.git(["fsck", "--full"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// A file no older than the index that recorded it is racy: Git must read it, not trust its stat.
// 2100-01-01, in seconds.
const racyFileTime = 4_102_444_800;
const makeRacy = ({ fs, path, cwd }: CaptureIndexChange) =>
  fs.utimes(path.join(cwd, "nested/large.txt"), racyFileTime, racyFileTime);
const racyEdit = (context: CaptureIndexChange) =>
  context
    .write("nested/large.txt", "LINE\r\n".repeat(3 * 1024 * 1024))
    .pipe(Effect.andThen(makeRacy(context)));

// 2000-01-01, in seconds.
const backdate = ({ fs, path, cwd }: CaptureIndexChange) =>
  fs.utimes(path.join(cwd, "nested/large.txt"), 946_684_800, 946_684_800);

const trackIgnoredFileOnBranch = ({ git, write }: CaptureIndexChange) =>
  Effect.gen(function* () {
    yield* git(["switch", "--quiet", "-c", "other"]);
    yield* write(".gitignore", "tracked-but-ignored.txt\n");
    yield* write("tracked-but-ignored.txt", "tracked by HEAD\n");
    yield* git(["add", "--force", ".gitignore", "tracked-but-ignored.txt"]);
    yield* git(["commit", "--quiet", "-m", "other"]);
  });

const makeNestedRepository = ({ git }: CaptureIndexChange) =>
  git(["init", "--quiet", "nested"]).pipe(
    Effect.andThen(
      git([
        "-C",
        "nested",
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@test.com",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "nested",
      ]),
    ),
  );

it.effect.each([
  { name: "nothing changed", reuses: true, change: () => Effect.void },
  {
    name: "a new scope captures the same workspace after an edit",
    newScope: true,
    reuses: true,
    change: ({ write }: CaptureIndexChange) => write("nested/small.txt", "another thread\n"),
  },
  {
    name: "an untracked file was rewritten at the same size",
    reuses: true,
    change: ({ write }: CaptureIndexChange) =>
      write("nested/large.txt", "LINE\r\n".repeat(3 * 1024 * 1024)),
  },
  {
    name: "a racy untracked file was rewritten at the same size and mtime",
    reuses: true,
    // Only whole-second mtime and size count, so nothing but Git's racy check sees the edit.
    setup: (context: CaptureIndexChange) =>
      context
        .git(["config", "core.checkStat", "minimal"])
        .pipe(
          Effect.andThen(context.git(["config", "core.trustctime", "false"])),
          Effect.andThen(makeRacy(context)),
        ),
    change: racyEdit,
  },
  {
    name: "files were added, edited and deleted",
    reuses: true,
    change: ({ fs, path, cwd, write }: CaptureIndexChange) =>
      Effect.all([
        write("nested/new.txt", "new\n"),
        write("file.txt", "edited again\n"),
        fs.remove(path.join(cwd, "nested/small.txt")),
      ]),
  },
  {
    name: "a tracked file was deleted",
    reuses: true,
    change: ({ fs, path, cwd }: CaptureIndexChange) => fs.remove(path.join(cwd, "file.txt")),
  },
  {
    name: "an untracked file became ignored",
    reuses: true,
    change: ({ write }: CaptureIndexChange) => write(".gitignore", "nested/\n"),
  },
  {
    name: "an ignored file stopped being ignored",
    reuses: true,
    setup: ({ write }: CaptureIndexChange) =>
      write(".gitignore", "*.log\n").pipe(Effect.andThen(write("nested/build.log", "log\n"))),
    change: ({ write }: CaptureIndexChange) => write(".gitignore", "other\n"),
  },
  {
    name: "HEAD now tracks an untracked file",
    reuses: true,
    change: ({ git }: CaptureIndexChange) =>
      git(["add", "nested/large.txt"]).pipe(Effect.andThen(git(["commit", "-m", "track"]))),
  },
  {
    name: "HEAD moved to a new branch whose commit tracks an ignored file",
    reuses: true,
    change: trackIgnoredFileOnBranch,
  },
  {
    name: "HEAD was reset past the commit tracking an ignored file",
    reuses: true,
    setup: trackIgnoredFileOnBranch,
    change: ({ git }: CaptureIndexChange) => git(["reset", "--soft", "HEAD~1"]),
  },
  {
    name: "HEAD moved to a commit that no longer tracks a captured file",
    reuses: true,
    change: ({ git }: CaptureIndexChange) =>
      git(["rm", "--quiet", "--cached", "-f", "file.txt"]).pipe(
        Effect.andThen(git(["commit", "--quiet", "-m", "drop"])),
      ),
  },
  {
    name: "the user's index flags tracked files and adds an intent-to-add entry",
    reuses: true,
    change: ({ git, write }: CaptureIndexChange) =>
      Effect.gen(function* () {
        yield* git(["update-index", "--assume-unchanged", "file.txt"]);
        yield* write("file.txt", "hidden from status\n");
        yield* write("nested/intent.txt", "intent\n");
        yield* git(["add", "--intent-to-add", "nested/intent.txt"]);
      }),
  },
  {
    name: "an untracked directory became a repository",
    reuses: true,
    change: makeNestedRepository,
  },
  {
    name: "an untracked repository lost its .git but kept its files",
    reuses: true,
    setup: makeNestedRepository,
    change: ({ fs, path, cwd }: CaptureIndexChange) =>
      fs.remove(path.join(cwd, "nested/.git"), { recursive: true }),
  },
  {
    name: "an unpopulated submodule was bumped in HEAD",
    reuses: true,
    setup: ({ fs, path, cwd, git }: CaptureIndexChange) =>
      fs
        .makeDirectory(path.join(cwd, "sub"))
        .pipe(
          Effect.andThen(
            git(["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`]),
          ),
          Effect.andThen(git(["commit", "--quiet", "-m", "add unpopulated submodule"])),
        ),
    change: ({ git }: CaptureIndexChange) =>
      git(["update-index", "--cacheinfo", `160000,${"2".repeat(40)},sub`]).pipe(
        Effect.andThen(git(["commit", "--quiet", "-m", "bump unpopulated submodule"])),
      ),
  },
  {
    name: "HEAD now has a submodule in place of captured files",
    reuses: true,
    setup: ({ write }: CaptureIndexChange) => write("nested.txt", "beside it\n"),
    change: ({ git }: CaptureIndexChange) =>
      git(["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},nested`]).pipe(
        Effect.andThen(git(["commit", "--quiet", "-m", "add submodule"])),
      ),
  },
  {
    name: "an untracked repository switched to an unborn branch",
    reuses: false,
    setup: makeNestedRepository,
    change: ({ git }: CaptureIndexChange) =>
      git(["-C", "nested", "symbolic-ref", "HEAD", "refs/heads/unborn"]),
  },
  {
    name: "an untracked file was edited under core.ignorestat",
    reuses: true,
    setup: ({ git }: CaptureIndexChange) => git(["config", "core.ignorestat", "true"]),
    change: ({ write }: CaptureIndexChange) => write("nested/small.txt", "edited\n"),
  },
  {
    name: "HEAD now tracks a file that differs from it, under core.ignorestat",
    reuses: true,
    // The kept index takes HEAD's entry for the new path; it must not be marked assume-unchanged.
    setup: ({ git }: CaptureIndexChange) => git(["config", "core.ignorestat", "true"]),
    change: ({ git, write }: CaptureIndexChange) =>
      Effect.gen(function* () {
        yield* write("committed.txt", "committed\n");
        yield* git(["add", "committed.txt"]);
        yield* git(["commit", "--quiet", "-m", "commit"]);
        yield* write("committed.txt", "edited after the commit\n");
      }),
  },
  {
    name: "core.ignorestat was turned on",
    reuses: false,
    change: ({ git }: CaptureIndexChange) => git(["config", "core.ignorestat", "true"]),
  },
  {
    name: "the last of several core.attributesFile values changed its rules",
    reuses: false,
    // Git reads only the last value, as a local value overrides a global one.
    setup: ({ git, write, path, cwd }: CaptureIndexChange) =>
      Effect.gen(function* () {
        for (const name of ["attributes-first", "attributes-last"]) {
          yield* write(`.git/${name}`, "");
          yield* git(["config", "--add", "core.attributesFile", path.join(cwd, ".git", name)]);
        }
      }),
    change: ({ write }: CaptureIndexChange) => write(".git/attributes-last", "*.txt text eol=lf\n"),
  },
  {
    name: "a relative core.attributesFile changed its rules, captured from a subfolder",
    workspace: "nested",
    reuses: false,
    // Git reads a relative path from the working-tree root, not from the capture's folder.
    setup: (context: CaptureIndexChange) =>
      context.write(".git/capture-attributes", "").pipe(
        Effect.andThen(context.git(["config", "core.attributesFile", ".git/capture-attributes"])),
        // Older than the user's index, whose timestamp a rebuild keeps, so Git trusts its stat.
        Effect.andThen(backdate(context)),
      ),
    change: ({ write }: CaptureIndexChange) =>
      write(".git/capture-attributes", "*.txt text eol=lf\n"),
  },
  {
    name: "an ignored root .gitattributes changed its rules",
    reuses: false,
    setup: ({ write }: CaptureIndexChange) =>
      write(".gitignore", ".gitattributes\n").pipe(Effect.andThen(write(".gitattributes", ""))),
    change: ({ write }: CaptureIndexChange) => write(".gitattributes", "*.txt text eol=lf\n"),
  },
  {
    name: "an ignored root .gitattributes changed its rules, captured from a subfolder",
    workspace: "nested",
    reuses: false,
    setup: (context: CaptureIndexChange) =>
      context
        .write(".gitignore", ".gitattributes\n")
        .pipe(
          Effect.andThen(context.write(".gitattributes", "")),
          Effect.andThen(backdate(context)),
        ),
    change: ({ write }: CaptureIndexChange) => write(".gitattributes", "*.txt text eol=lf\n"),
  },
  {
    name: "its conversion attributes changed",
    reuses: false,
    change: ({ write }: CaptureIndexChange) => write(".gitattributes", "*.txt text eol=lf\n"),
  },
  {
    name: "a clean filter now applies through info/attributes",
    reuses: false,
    change: ({ git, write }: CaptureIndexChange) =>
      write(".git/info/attributes", "*.txt filter=upper\n").pipe(
        Effect.andThen(git(["config", "filter.upper.clean", "tr a-z A-Z"])),
      ),
  },
  {
    name: "its conversion config changed",
    reuses: false,
    change: ({ git }: CaptureIndexChange) => git(["config", "core.autocrlf", "true"]),
  },
  {
    name: "its conversion config changed while the previous capture ran",
    reuses: false,
    during: ({ git }: CaptureIndexChange) =>
      Effect.orDie(Effect.asVoid(git(["config", "core.autocrlf", "true"]))),
    change: () => Effect.void,
  },
  {
    name: "its blobs were pruned",
    reuses: false,
    change: ({ checkpoints, checkpointRef }: CaptureIndexChange) =>
      checkpoints
        .git(["update-ref", "-d", checkpointRef])
        .pipe(Effect.andThen(checkpoints.git(["prune", "--expire=now"]))),
  },
  {
    name: "git gc repacked the repository",
    reuses: true,
    change: ({ git }: CaptureIndexChange) => git(["gc", "--quiet", "--prune=now"]),
  },
  {
    name: "the kept index is corrupt",
    reuses: false,
    change: ({ fs, path, checkpoints }: CaptureIndexChange) =>
      Effect.gen(function* () {
        const root = path.join(checkpoints.repoDir, "t3-checkpoint-indexes");
        for (const scope of yield* fs.readDirectory(root)) {
          for (const entry of yield* fs.readDirectory(path.join(root, scope))) {
            if (entry.startsWith("index."))
              yield* fs.writeFileString(path.join(root, scope, entry), "DIRC garbage");
          }
        }
      }),
  },
  {
    name: "the kept index is missing",
    reuses: false,
    change: ({ fs, path, checkpoints }: CaptureIndexChange) =>
      fs.remove(path.join(checkpoints.repoDir, "t3-checkpoint-indexes"), { recursive: true }),
  },
  {
    name: "the listing of captured paths ends early",
    reuses: false,
    cutListing: true,
    change: ({ write }: CaptureIndexChange) => write(".gitignore", "small.txt\n"),
  },
  {
    name: "the kept index uses another index version",
    reuses: true,
    change: ({ gitWithIndex, fs, path, checkpoints }: CaptureIndexChange) =>
      Effect.gen(function* () {
        const root = path.join(checkpoints.repoDir, "t3-checkpoint-indexes");
        for (const scope of yield* fs.readDirectory(root)) {
          for (const entry of yield* fs.readDirectory(path.join(root, scope))) {
            if (!entry.startsWith("index.")) continue;
            const file = path.join(root, scope, entry);
            const { mtime } = yield* fs.stat(file);
            yield* gitWithIndex(file, ["update-index", "--index-version", "4"]);
            const at = Option.getOrThrow(mtime);
            yield* fs.utimes(file, at, at);
          }
        }
      }),
  },
  ...(HostProcess.Platform.defaultValue() === "win32"
    ? []
    : [
        {
          name: "an untracked file became ignored under a name that looks like a git pathspec",
          file: ":large.txt",
          reuses: true,
          change: ({ write }: CaptureIndexChange) => write(".gitignore", ":large.txt\n"),
        },
        {
          name: "an untracked file's name looks like git pathspec magic",
          file: ":(magic)",
          reuses: true,
          change: ({ write }: CaptureIndexChange) => write(":(magic)", "edited\n"),
        },
      ]),
])(
  "checkpoint capture through a kept index stages what a rebuilt index would: $name",
  ({
    file = "nested/large.txt",
    workspace = "",
    newScope = false,
    cutListing = false,
    reuses,
    setup,
    change,
    during,
  }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveProcess = yield* VcsProcess.VcsProcess;
      let rebuilt = 0;
      let matched: string | undefined;
      let afterPublish: Effect.Effect<void> = Effect.void;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (
              input.operation === VcsProcess.CHECKPOINT_CAPTURE_OPERATION &&
              input.args.includes("read-tree")
            )
              rebuilt++;
            if (
              input.operation === VcsProcess.CHECKPOINT_CAPTURE_OPERATION &&
              input.args.includes("check-ignore")
            ) {
              // Without --no-index Git scans the whole index for each path it is asked about.
              if (!input.args.includes("--no-index")) assert.strictEqual(input.stdin, matched);
              return liveProcess.run(input).pipe(
                Effect.tap((result) =>
                  Effect.sync(() => {
                    matched = result.exitCode === 0 ? result.stdout : undefined;
                  }),
                ),
              );
            }
            const onStdoutChunk = input.onStdoutChunk;
            if (cutListing && onStdoutChunk && input.args.includes("diff-tree")) {
              return liveProcess.run({
                ...input,
                onStdoutChunk: (chunk) => onStdoutChunk(chunk.subarray(0, -1)),
              });
            }
            return input.args.includes("update-ref")
              ? liveProcess.run(input).pipe(Effect.tap(() => afterPublish))
              : liveProcess.run(input);
          },
        }),
      );
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-capture-index-" });
      const { git, checkpointRef, checkpoints } = yield* makeCheckpointFixture(driver, cwd);
      const write = (relativePath: string, contents: string) =>
        fs.writeFileString(path.join(cwd, relativePath), contents);
      const gitWithIndex = (indexFile: string, args: ReadonlyArray<string>) =>
        driver.execute({
          operation: "checkpoint-test",
          cwd,
          args,
          env: { GIT_INDEX_FILE: indexFile },
        });
      const context: CaptureIndexChange = {
        git,
        checkpoints,
        gitWithIndex,
        write,
        checkpointRef,
        fs,
        path,
        cwd,
      };
      yield* fs.makeDirectory(path.join(cwd, "nested"));
      yield* write(file, "line\r\n".repeat(3 * 1024 * 1024));
      yield* write("nested/small.txt", "small\n");
      if (setup !== undefined) yield* setup(context);
      const captureCwd = path.join(cwd, workspace);
      yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef });
      if (during !== undefined) afterPublish = during(context);
      yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef });
      afterPublish = Effect.void;
      rebuilt = 0;

      yield* change(context);
      const target = newScope ? CheckpointRef.make("refs/t3/other/0") : checkpointRef;
      yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef: target });
      // A fresh driver and scope have no kept index to reuse.
      const freshRef = CheckpointRef.make("refs/t3/fresh/0");
      yield* (yield* GitVcsDriver.makeVcsDriverShape()).checkpoints.captureCheckpoint({
        cwd: captureCwd,
        checkpointRef: freshRef,
      });

      assert.strictEqual(
        (yield* checkpoints.git(["rev-parse", `${target}^{tree}`])).stdout,
        (yield* checkpoints.git(["rev-parse", `${freshRef}^{tree}`])).stdout,
      );
      assert.strictEqual(rebuilt === 0, reuses);
      yield* checkpoints.git(["fsck", "--connectivity-only"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

const CHECKPOINT_SCRATCH_ROOM = 256 * 1024 * 1024;

// On Linux the scratch folder is a tmpfs, so it is on another filesystem than the shadow repository.
const makeScratchSandbox = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({
    ...((yield* fs.exists("/dev/shm")) ? { directory: "/dev/shm" } : {}),
    prefix: "t3-checkpoint-scratch-",
  });
});

const captureIndexFilesIn = Effect.fn("captureIndexFilesIn")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(directory))) return [];
  return (yield* fs.readDirectory(directory, { recursive: true })).filter((entry) =>
    path.basename(entry).startsWith("t3-checkpoint-index-"),
  );
});

const makeScratchCaptureDriver = Effect.fn("makeScratchCaptureDriver")(function* (options: {
  readonly scratchDir: string | null;
  readonly freeBytes?: number;
  readonly onRun?: (
    input: VcsProcess.VcsProcessInput,
  ) => ReturnType<VcsProcess.VcsProcess["Service"]["run"]> | undefined;
}) {
  const liveProcess = yield* VcsProcess.VcsProcess;
  const config = yield* ServerConfig.ServerConfig;
  let rebuilt = 0;
  const indexFiles = new Set<string>();
  const driver = yield* GitVcsDriver.makeVcsDriverShape({
    checkpointScratchFreeBytes: () => Effect.succeed(options.freeBytes ?? CHECKPOINT_SCRATCH_ROOM),
  }).pipe(
    Effect.provideService(VcsProcess.VcsProcess, {
      run: (input) => {
        if (input.operation === VcsProcess.CHECKPOINT_CAPTURE_OPERATION) {
          if (input.args.includes("read-tree")) rebuilt++;
          const indexFile = input.env?.GIT_INDEX_FILE;
          if (indexFile !== undefined) indexFiles.add(indexFile);
        }
        return options.onRun?.(input) ?? liveProcess.run(input);
      },
    }),
    Effect.provideService(ServerConfig.ServerConfig, {
      ...config,
      checkpointScratchDir: options.scratchDir,
    }),
  );
  const takeRebuilt = () => {
    const count = rebuilt;
    rebuilt = 0;
    return count;
  };
  return { driver, indexFiles, takeRebuilt };
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "checkpoint scratch folder",
  () => {
    it.effect.each([
      { name: "a private folder with room", scratch: "private", room: 0, inScratch: true },
      {
        name: "a private folder one byte short of room",
        scratch: "private",
        room: -1,
        inScratch: false,
      },
      { name: "a folder other users can read", scratch: "shared", room: 0, inScratch: false },
      { name: "a symlink to a private folder", scratch: "symlink", room: 0, inScratch: false },
      { name: "a folder whose parent is missing", scratch: "orphan", room: 0, inScratch: false },
      { name: "no scratch folder", scratch: "none", room: 0, inScratch: false },
    ] as const)(
      "checkpoint capture keeps its index in the scratch folder only when it is usable: $name",
      ({ scratch, room, inScratch }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sandbox = yield* makeScratchSandbox;
          const scratchDir = path.join(sandbox, scratch === "orphan" ? "missing" : "", "scratch");
          const target = path.join(sandbox, "target");
          if (scratch === "shared") {
            yield* fs.makeDirectory(scratchDir);
            yield* fs.chmod(scratchDir, 0o755);
          }
          if (scratch === "symlink") {
            yield* fs.makeDirectory(target);
            yield* fs.chmod(target, 0o700);
            yield* fs.symlink(target, scratchDir);
          }
          const { driver, indexFiles, takeRebuilt } = yield* makeScratchCaptureDriver({
            scratchDir: scratch === "none" ? null : scratchDir,
            freeBytes: CHECKPOINT_SCRATCH_ROOM + room,
          });
          const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-scratch-repo-" });
          const { checkpointRef, checkpoints } = yield* makeCheckpointFixture(driver, cwd);

          yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
          assert.strictEqual(takeRebuilt(), 1);
          yield* fs.writeFileString(path.join(cwd, "file.txt"), "edited\n");
          yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

          assert.strictEqual(takeRebuilt(), 0, "the second capture reuses the kept index");
          assert.strictEqual(
            (yield* checkpoints.git(["show", `${checkpointRef}:file.txt`])).stdout,
            "edited\n",
          );
          assert.isNotEmpty([...indexFiles]);
          for (const indexFile of indexFiles) {
            assert.isTrue(
              inScratch
                ? indexFile.startsWith(`${scratchDir}${path.sep}`)
                : path.dirname(indexFile) === checkpoints.repoDir,
              indexFile,
            );
          }
          const shadowEntries = yield* fs.readDirectory(checkpoints.repoDir);
          assert.strictEqual(shadowEntries.includes("t3-checkpoint-indexes"), !inScratch);
          assert.deepStrictEqual(yield* captureIndexFilesIn(checkpoints.repoDir), []);
          assert.deepStrictEqual(yield* captureIndexFilesIn(sandbox), []);
          if (scratch === "symlink") assert.deepStrictEqual(yield* fs.readDirectory(target), []);
        }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
    );

    it.effect.each(["failure", "interrupt"] as const)(
      "checkpoint capture through the scratch folder leaves no capture index on $0",
      (stop) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const scratchDir = (yield* Path.Path).join(yield* makeScratchSandbox, "scratch");
          const reached = yield* Deferred.make<void>();
          let stopping = false;
          const { driver } = yield* makeScratchCaptureDriver({
            scratchDir,
            onRun: (input) =>
              stopping && input.args.includes("write-tree")
                ? Deferred.succeed(reached, undefined).pipe(
                    Effect.andThen(
                      stop === "interrupt"
                        ? Effect.never
                        : Effect.fail(
                            new VcsProcessExitError({
                              operation: input.operation,
                              command: input.command,
                              cwd: input.cwd,
                              exitCode: 128,
                              detail: "write-tree failed.",
                            }),
                          ),
                    ),
                  )
                : undefined,
          });
          const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-scratch-repo-" });
          const { checkpointRef, checkpoints } = yield* makeCheckpointFixture(driver, cwd);
          // The stopped capture claims the index this one keeps.
          yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
          yield* fs.writeFileString((yield* Path.Path).join(cwd, "file.txt"), "second capture\n");
          stopping = true;
          const fiber = yield* driver.checkpoints
            .captureCheckpoint({ cwd, checkpointRef })
            .pipe(Effect.exit, Effect.forkScoped);
          yield* Deferred.await(reached);
          if (stop === "interrupt") yield* Fiber.interrupt(fiber);
          const result = yield* Fiber.await(fiber);
          stopping = false;

          assert.isTrue(
            stop === "interrupt"
              ? Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)
              : Exit.isSuccess(result) && Exit.isFailure(result.value),
          );
          assert.deepStrictEqual(yield* captureIndexFilesIn(scratchDir), []);
          assert.deepStrictEqual(yield* captureIndexFilesIn(checkpoints.repoDir), []);
          yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
          assert.deepStrictEqual(yield* captureIndexFilesIn(scratchDir), []);
        }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
    );

    it.effect("removing a scope's capture indexes clears them from the scratch folder too", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const scratchDir = path.join(yield* makeScratchSandbox, "scratch");
        const onDisk = yield* makeScratchCaptureDriver({ scratchDir: null });
        const inScratch = yield* makeScratchCaptureDriver({ scratchDir });
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-scratch-repo-" });
        const { checkpointRef, checkpoints } = yield* makeCheckpointFixture(onDisk.driver, cwd);
        const capture = (driver: CheckpointTestDriver) =>
          driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
        // Each driver keeps the scope's index where it captures.
        yield* capture(onDisk.driver);
        yield* capture(inScratch.driver);
        onDisk.takeRebuilt();
        inScratch.takeRebuilt();

        yield* CheckpointCaptureIndex.removeForScopes(fs, path, scratchDir, checkpoints.repoDir, [
          checkpointRef.slice(0, checkpointRef.lastIndexOf("/") + 1),
        ]);

        yield* capture(onDisk.driver);
        yield* capture(inScratch.driver);
        assert.strictEqual(onDisk.takeRebuilt(), 1);
        assert.strictEqual(inScratch.takeRebuilt(), 1);
      }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
    );

    it.effect.each([
      { name: "another user owns", untrust: "owner" },
      { name: "other users can read", untrust: "mode" },
      { name: "is a symlink", untrust: "symlink" },
    ] as const)(
      "removing a scope's capture indexes leaves a scratch folder that $name untouched",
      ({ untrust }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sandbox = yield* makeScratchSandbox;
          const target = path.join(sandbox, "scratch");
          const onDisk = yield* makeScratchCaptureDriver({ scratchDir: null });
          const inScratch = yield* makeScratchCaptureDriver({ scratchDir: target });
          const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-scratch-repo-" });
          const { checkpointRef, checkpoints } = yield* makeCheckpointFixture(onDisk.driver, cwd);
          yield* onDisk.driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
          yield* inScratch.driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
          onDisk.takeRebuilt();
          const scratchDir = untrust === "symlink" ? path.join(sandbox, "link") : target;
          if (untrust === "symlink") yield* fs.symlink(target, scratchDir);
          if (untrust === "mode") yield* fs.chmod(target, 0o755);
          const owner = Option.getOrThrow((yield* fs.lstat(target)).uid);
          const kept = (yield* fs.readDirectory(target, { recursive: true })).toSorted();
          assert.isTrue(kept.some((entry) => entry.includes(`t3-checkpoint-indexes${path.sep}`)));

          yield* CheckpointCaptureIndex.removeForScopes(fs, path, scratchDir, checkpoints.repoDir, [
            checkpointRef.slice(0, checkpointRef.lastIndexOf("/") + 1),
          ]).pipe(
            Effect.provideService(HostProcess.UserId, untrust === "owner" ? owner + 1 : owner),
          );

          assert.deepStrictEqual(
            (yield* fs.readDirectory(target, { recursive: true })).toSorted(),
            kept,
          );
          yield* onDisk.driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
          assert.strictEqual(onDisk.takeRebuilt(), 1, "the shadow repository's kept index is gone");
        }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
    );

    it.effect.each([
      { name: "differs from the scratch folder's owner", serverUid: (owner: number) => owner + 1 },
      { name: "is unknown", serverUid: () => undefined },
    ])(
      "checkpoint capture keeps its index in the shadow repository when the server's uid $name",
      ({ serverUid }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const scratchDir = path.join(yield* makeScratchSandbox, "scratch");
          yield* fs.makeDirectory(scratchDir);
          yield* fs.chmod(scratchDir, 0o700);
          const owner = Option.getOrThrow((yield* fs.lstat(scratchDir)).uid);
          const { driver, indexFiles } = yield* makeScratchCaptureDriver({ scratchDir }).pipe(
            Effect.provideService(HostProcess.UserId, serverUid(owner)),
          );
          const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-scratch-repo-" });
          const { checkpointRef, checkpoints } = yield* makeCheckpointFixture(driver, cwd);

          yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

          assert.isNotEmpty([...indexFiles]);
          for (const indexFile of indexFiles) {
            assert.strictEqual(path.dirname(indexFile), checkpoints.repoDir);
          }
          assert.deepStrictEqual(yield* fs.readDirectory(scratchDir), []);
        }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
    );

    it.effect(
      "checkpoint capture keeps its index in the shadow repository when the repository's scratch folder is a symlink",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sandbox = yield* makeScratchSandbox;
          const scratchDir = path.join(sandbox, "scratch");
          const elsewhere = path.join(sandbox, "elsewhere");
          yield* fs.makeDirectory(elsewhere);
          const { driver, indexFiles } = yield* makeScratchCaptureDriver({ scratchDir });
          const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-scratch-repo-" });
          const { checkpointRef, checkpoints } = yield* makeCheckpointFixture(driver, cwd);
          yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
          const repoFolders = yield* fs.readDirectory(scratchDir);
          assert.lengthOf(repoFolders, 1);
          const repoFolder = path.join(scratchDir, ...repoFolders);
          yield* fs.remove(repoFolder, { recursive: true });
          yield* fs.symlink(elsewhere, repoFolder);
          indexFiles.clear();

          yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

          assert.isNotEmpty([...indexFiles]);
          for (const indexFile of indexFiles) {
            assert.strictEqual(path.dirname(indexFile), checkpoints.repoDir);
          }
          assert.deepStrictEqual(yield* fs.readDirectory(elsewhere), []);
        }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
    );
  },
);

it.effect.each(["sha1"] as const)(
  "checkpoint object isolation supports linked worktrees with $0 objects",
  (format) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-worktree-" });
      // A separator must remain part of the alternate's path, not split the list.
      const platform = yield* HostProcess.Platform;
      const cwd = path.join(sandbox, platform === "win32" ? "repo;space" : 'repo:space"\u0001');
      yield* fs.makeDirectory(cwd);
      yield* driver.execute({
        operation: "test.init",
        cwd,
        args: ["init", `--object-format=${format}`],
      });
      const { git, checkpointRef, checkpoints } = yield* makeCheckpointFixture(driver, cwd);
      const worktree = path.join(sandbox, "linked");
      yield* git(["worktree", "add", "-b", "linked", worktree]);
      yield* fs.writeFileString(path.join(worktree, "untracked.txt"), "linked worktree\n");
      const originalIndex = yield* fs.readFile(path.join(cwd, ".git/index"));
      yield* driver.checkpoints.captureCheckpoint({ cwd: worktree, checkpointRef });
      assert.strictEqual(
        (yield* checkpoints.git(["show", `${checkpointRef}:untracked.txt`])).stdout,
        "linked worktree\n",
      );
      assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git/index")), originalIndex);
      yield* checkpoints.git(["fsck", "--full"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a linked worktree reuses its index scan across clean-head probes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-clean-head-worktree-" });
    const cwd = path.join(sandbox, "repo");
    yield* fs.makeDirectory(cwd);
    const { git } = yield* makeCheckpointFixture(driver, cwd);
    // Keep the checkout byte-for-byte, so the worktree's index is clean on every host.
    yield* git(["config", "core.autocrlf", "false"]);
    // The worktree checks out HEAD, so its index is clean while the main checkout is not.
    const worktree = path.join(sandbox, "linked");
    yield* git(["worktree", "add", "-b", "linked", worktree]);
    // Drop the cache-tree extension now, so flagging later rewrites the index at the same size.
    yield* git(["-C", worktree, "update-index", "--assume-unchanged", "file.txt"]);
    yield* git(["-C", worktree, "update-index", "--no-assume-unchanged", "file.txt"]);

    let scans = 0;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const countingDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          if (input.args.includes("ls-files") && input.args.includes("-v")) scans += 1;
          return liveProcess.run(input);
        },
      }),
    );
    assert.notStrictEqual(yield* countingDriver.checkpoints.resolveCleanHead(worktree), null);
    assert.notStrictEqual(yield* countingDriver.checkpoints.resolveCleanHead(worktree), null);
    assert.strictEqual(scans, 0);

    // Give the flagged index the cached index's timestamps, as a coarse clock would.
    const index = path.join(cwd, ".git", "worktrees", "linked", "index");
    const before = yield* fs.stat(index);
    yield* git(["-C", worktree, "update-index", "--assume-unchanged", "file.txt"]);
    yield* fs.utimes(index, Option.getOrThrow(before.atime), Option.getOrThrow(before.mtime));
    assert.strictEqual(yield* countingDriver.checkpoints.resolveCleanHead(worktree), null);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture skips untracked nested repositories without a commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-unborn-" });
    const { git, checkpointRef, checkpoints } = yield* makeCheckpointFixture(driver, cwd);
    const nested = "scratch/empty [repo]";
    yield* git(["init", nested]);
    yield* git(["init", "another empty"]);
    yield* fileSystem.writeFileString(path.join(cwd, nested, "private.txt"), "nested\n");
    yield* git(["init", "committed"]);
    yield* git([
      "-C",
      "committed",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@test.com",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    ]);
    const nestedHead = (yield* git(["-C", "committed", "rev-parse", "HEAD"])).stdout.trim();
    yield* fileSystem.writeFileString(path.join(cwd, "untracked.txt"), "new\n");
    const originalIndex = yield* fileSystem.readFile(path.join(cwd, ".git", "index"));

    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    assert.strictEqual(
      (yield* checkpoints.git(["show", `${checkpointRef}:file.txt`])).stdout,
      "unstaged\n",
    );
    assert.strictEqual(
      (yield* checkpoints.git(["show", `${checkpointRef}:untracked.txt`])).stdout,
      "new\n",
    );
    assert.strictEqual(
      (yield* checkpoints.git(["ls-tree", "-r", checkpointRef, "--", nested])).stdout,
      "",
    );
    assert.strictEqual(
      (yield* checkpoints.git(["ls-tree", checkpointRef, "--", "another empty"])).stdout,
      "",
    );
    assert.strictEqual(
      (yield* checkpoints.git(["ls-tree", checkpointRef, "--", "committed"])).stdout,
      `160000 commit ${nestedHead}\tcommitted\n`,
    );
    assert.deepEqual(yield* fileSystem.readFile(path.join(cwd, ".git", "index")), originalIndex);
    assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));
    assert.strictEqual(
      yield* fileSystem.readFileString(path.join(cwd, nested, "private.txt")),
      "nested\n",
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// Root reads mode-000 files, so the permission failure only exists for other users.
it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
  "checkpoint capture keeps the indexed version of files it cannot read",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-checkpoint-unreadable-",
      });
      const { git, checkpointRef, checkpoints } = yield* makeCheckpointFixture(driver, cwd);
      yield* fileSystem.writeFileString(path.join(cwd, "locked.txt"), "committed\n");
      yield* git(["add", "locked.txt"]);
      yield* git(["commit", "-m", "locked"]);
      yield* fileSystem.writeFileString(path.join(cwd, "locked.txt"), "changed\n");
      yield* fileSystem.writeFileString(path.join(cwd, "secret.txt"), "untracked\n");
      yield* fileSystem.writeFileString(path.join(cwd, "untracked.txt"), "new\n");
      yield* Effect.acquireRelease(
        Effect.all([
          fileSystem.chmod(path.join(cwd, "locked.txt"), 0),
          fileSystem.chmod(path.join(cwd, "secret.txt"), 0),
        ]),
        () =>
          Effect.all([
            fileSystem.chmod(path.join(cwd, "locked.txt"), 0o644),
            fileSystem.chmod(path.join(cwd, "secret.txt"), 0o644),
          ]).pipe(Effect.orDie),
      );

      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      assert.strictEqual(
        (yield* checkpoints.git(["show", `${checkpointRef}:file.txt`])).stdout,
        "unstaged\n",
      );
      assert.strictEqual(
        (yield* checkpoints.git(["show", `${checkpointRef}:untracked.txt`])).stdout,
        "new\n",
      );
      assert.strictEqual(
        (yield* checkpoints.git(["show", `${checkpointRef}:locked.txt`])).stdout,
        "committed\n",
      );
      assert.strictEqual(
        (yield* checkpoints.git(["ls-tree", checkpointRef, "--", "secret.txt"])).stdout,
        "",
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// `> NUL` in a POSIX shell on Windows creates a real file that Git cannot open.
it.live.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "checkpoints capture and restore when a folder holds a file named NUL",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveProcess = yield* VcsProcess.VcsProcess;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-nul-" });
      let stagings = 0;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (input.args.includes("add") && input.env?.GIT_OBJECT_DIRECTORY) stagings++;
            return liveProcess.run(input);
          },
        }),
      );
      const { checkpoints, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* fileSystem.makeDirectory(path.join(cwd, "nested"));
      yield* fileSystem.writeFileString(path.join(cwd, "nested", "null.txt"), "new\n");
      // Only the extended path reaches a file with a device's name.
      const writeStray = (file: string) =>
        Effect.acquireRelease(fileSystem.writeFileString(`\\\\?\\${file}`, "stray output\n"), () =>
          fileSystem.remove(`\\\\?\\${file}`).pipe(Effect.orDie),
        );
      yield* writeStray(path.join(cwd, "NUL"));
      yield* writeStray(path.join(cwd, "nested", "nul"));

      // The first capture learns that the folder holds the file; later ones stage once, also when
      // the user ignores it.
      for (const contents of ["first\n", "second\n", "ignored\n"]) {
        if (contents === "ignored\n")
          yield* fileSystem.writeFileString(path.join(cwd, ".git", "info", "exclude"), "/NUL\n");
        stagings = 0;
        yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), contents);
        yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
        if (contents !== "first\n") assert.strictEqual(stagings, 1);
        assert.strictEqual(
          (yield* checkpoints.git(["show", `${checkpointRef}:file.txt`])).stdout,
          contents,
        );
      }
      assert.strictEqual(
        (yield* checkpoints.git(["ls-tree", "-r", "--name-only", checkpointRef])).stdout,
        "file.txt\nnested/null.txt\n",
      );

      yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "later\n");
      yield* fileSystem.makeDirectory(path.join(cwd, "later"));
      yield* fileSystem.writeFileString(path.join(cwd, "later", "new.txt"), "later\n");
      yield* writeStray(path.join(cwd, "later", "NUL"));
      assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));
      assert.strictEqual(yield* fileSystem.readFileString(path.join(cwd, "file.txt")), "ignored\n");
      assert.isFalse(yield* fileSystem.exists(path.join(cwd, "later", "new.txt")));
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture keeps the shared index a split index still uses", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-split-" });
    const { git, checkpointRef, checkpoints } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["config", "core.splitIndex", "true"]);
    yield* git(["config", "splitIndex.sharedIndexExpire", "now"]);
    yield* git(["update-index", "--split-index"]);
    yield* fileSystem.writeFileString(path.join(cwd, "untracked.txt"), "new\n");

    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    assert.strictEqual(
      (yield* checkpoints.git(["show", `${checkpointRef}:untracked.txt`])).stdout,
      "new\n",
    );
    assert.strictEqual((yield* git(["ls-files", "--cached"])).stdout, "file.txt\n");
    assert.strictEqual((yield* git(["diff", "--cached", "--name-only"])).stdout, "file.txt\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture still fails when a clean filter rejects a file", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-checkpoint-filter-failure-",
    });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* fileSystem.writeFileString(path.join(cwd, ".gitattributes"), "file.txt filter=reject\n");
    yield* git(["config", "filter.reject.clean", "false"]);
    yield* git(["config", "filter.reject.required", "true"]);
    const originalIndex = yield* fileSystem.readFile(path.join(cwd, ".git", "index"));

    const result = yield* Effect.result(
      driver.checkpoints.captureCheckpoint({ cwd, checkpointRef }),
    );

    assert.strictEqual(result._tag, "Failure");
    if (result._tag === "Failure") {
      assert.strictEqual(result.failure._tag, "VcsProcessExitError");
    }
    assert.deepEqual(yield* fileSystem.readFile(path.join(cwd, ".git", "index")), originalIndex);
    assert.isFalse(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef }));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture skips an ignored project while keeping its allowed sibling", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-ignored-" });
    const { checkpoints } = yield* makeCheckpointFixture(driver, parent);
    yield* fs.writeFileString(
      path.join(parent, ".gitignore"),
      "*\n!.gitignore\n!file.txt\n!keep/\n!keep/**\n",
    );
    const ignoredCwd = path.join(parent, "ignored");
    const keepCwd = path.join(parent, "keep");
    yield* fs.makeDirectory(ignoredCwd);
    yield* fs.makeDirectory(keepCwd);
    yield* fs.writeFileString(path.join(ignoredCwd, "secret.txt"), "private\n");
    yield* fs.writeFileString(path.join(keepCwd, "new.txt"), "new\n");
    const originalIndex = yield* fs.readFile(path.join(parent, ".git", "index"));
    const ignoredRef = CheckpointRef.make("refs/t3/checkpoints/ignored");
    const keepRef = CheckpointRef.make("refs/t3/checkpoints/keep");

    const ignored = yield* Effect.result(
      driver.checkpoints.captureCheckpoint({ cwd: ignoredCwd, checkpointRef: ignoredRef }),
    );
    yield* driver.checkpoints.captureCheckpoint({ cwd: keepCwd, checkpointRef: keepRef });

    assert.strictEqual(
      (yield* checkpoints.git(["show", `${keepRef}:keep/new.txt`])).stdout,
      "new\n",
    );
    assert.strictEqual(
      (yield* checkpoints.git(["ls-tree", "-r", keepRef, "--", "ignored"])).stdout,
      "",
    );
    assert.isFalse(
      yield* driver.checkpoints.hasCheckpointRef({ cwd: parent, checkpointRef: ignoredRef }),
    );
    assert.deepEqual(yield* fs.readFile(path.join(parent, ".git", "index")), originalIndex);
    assert.strictEqual(ignored._tag, "Failure");
    if (ignored._tag === "Failure") {
      assert.strictEqual(ignored.failure._tag, "VcsUnsupportedOperationError");
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([
  { workspace: "the repository root", subdirectory: "" },
  { workspace: "a subdirectory", subdirectory: "sub" },
])(
  "checkpoint capture keeps new files in $workspace when the root .gitignore has a blank CRLF line",
  ({ subdirectory }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-crlf-ignore-" });
      const { checkpointRef, checkpoints } = yield* makeCheckpointFixture(driver, parent);
      yield* fs.writeFileString(path.join(parent, ".gitignore"), "a.txt\r\n\r\nb.txt\r\n");
      const cwd = path.join(parent, subdirectory);
      yield* fs.makeDirectory(cwd, { recursive: true });
      yield* fs.writeFileString(path.join(cwd, "notes.md"), "notes\n");
      const notesPath = subdirectory === "" ? "notes.md" : `${subdirectory}/notes.md`;

      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      assert.include(
        (yield* checkpoints.git(["ls-tree", "-r", "--name-only", checkpointRef])).stdout.split(
          "\n",
        ),
        notesPath,
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(
  [false, true].flatMap((nested) =>
    (["sparse", "flags", "manual-skip", "missing", "non-cone-missing"] as const).map(
      (indexState) => ({ nested, indexState }),
    ),
  ),
)(
  "sparse checkpoint preserves two captures (nested=$nested, index=$indexState)",
  ({ nested, indexState }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveProcess = yield* VcsProcess.VcsProcess;
      let freshReadTrees = 0;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (input.args.includes("read-tree") && input.args.includes("index.sparse=true"))
              freshReadTrees++;
            return liveProcess.run(input);
          },
        }),
      );
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-sparse-" });
      const { git, checkpoints } = yield* makeCheckpointFixture(driver, cwd);
      const write = Effect.fn(function* (name: string, contents: string) {
        yield* fs.makeDirectory(path.dirname(path.join(cwd, name)), { recursive: true });
        yield* fs.writeFileString(path.join(cwd, name), contents);
      });
      for (const name of [
        "scope/in/edit",
        "scope/in/delete",
        "scope/out/deep/absent",
        "scope/out/present",
        "elsewhere/file",
      ]) {
        yield* write(name, "original\n");
      }
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "sparse fixture"]);
      yield* git(["sparse-checkout", "set", "--cone", "--sparse-index", "scope/in", "elsewhere"]);
      if (indexState === "non-cone-missing")
        yield* git(["sparse-checkout", "set", "--no-cone", "/scope/in/", "/elsewhere/"]);
      yield* write("scope/in/edit", "staged\n");
      yield* write("elsewhere/file", "staged outside\n");
      yield* git(["add", "."]);
      if (indexState === "flags")
        yield* git(["update-index", "--assume-unchanged", "scope/in/delete"]);
      if (indexState === "manual-skip")
        yield* git(["update-index", "--skip-worktree", "scope/in/delete"]);
      yield* git(["config", "sparse.expectFilesOutsideOfPatterns", "true"]);
      yield* write("scope/in/edit", "working\n");
      yield* write("scope/out/present", "modified skipped\n");
      yield* write("scope/out/new file", "new outside cone\n");
      yield* write("elsewhere/file", "working outside\n");
      yield* fs.remove(path.join(cwd, "scope/in/delete"));
      const indexPath = path.join(cwd, ".git/index");
      if (indexState.endsWith("missing")) yield* fs.remove(indexPath);
      const originalIndex = yield* fs.readFile(indexPath).pipe(Effect.orElseSucceed(() => null));
      const captureCwd = nested ? path.join(cwd, "scope") : cwd;
      for (const turn of [1, 2]) {
        const ref = CheckpointRef.make(`refs/t3/checkpoints/sparse/${turn}`);
        if (turn === 2) {
          yield* write("scope/in/edit", "second\n");
          yield* fs.remove(path.join(cwd, "scope/out/new file"));
          yield* write("scope/out/second", "second addition\n");
        }
        const capture = driver.checkpoints.captureCheckpoint({
          cwd: captureCwd,
          checkpointRef: ref,
        });
        if (indexState === "non-cone-missing") {
          assert.strictEqual((yield* capture.pipe(Effect.flip))._tag, "VcsProcessExitError");
          assert.isFalse(
            yield* driver.checkpoints.hasCheckpointRef({ cwd: captureCwd, checkpointRef: ref }),
          );
          assert.isFalse(yield* fs.exists(indexPath));
          break;
        }
        yield* capture;
        for (const [name, content] of [
          ["scope/out/deep/absent", "original\n"],
          ["scope/out/present", "modified skipped\n"],
          ["scope/in/edit", turn === 1 ? "working\n" : "second\n"],
          ["elsewhere/file", nested ? "original\n" : "working outside\n"],
          [
            turn === 1 ? "scope/out/new file" : "scope/out/second",
            turn === 1 ? "new outside cone\n" : "second addition\n",
          ],
        ]) {
          assert.strictEqual((yield* checkpoints.git(["show", `${ref}:${name}`])).stdout, content);
        }
        const files = (yield* checkpoints.git(["ls-tree", "-rz", "--name-only", ref])).stdout.split(
          "\0",
        );
        assert.notInclude(files, "scope/in/delete");
        if (turn === 2) assert.notInclude(files, "scope/out/new file");
        assert.deepEqual(
          yield* fs.readFile(indexPath).pipe(Effect.orElseSucceed(() => null)),
          originalIndex,
        );
        assert.isFalse(yield* fs.exists(path.join(cwd, "scope/out/deep/absent")));
        assert.strictEqual(
          yield* fs.readFileString(path.join(cwd, "elsewhere/file")),
          "working outside\n",
        );
      }
      assert.strictEqual(freshReadTrees, indexState === "missing" ? 2 : 0);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([1_700_000_000])(
  "checkpoint capture preserves same-size edits with racy index timestamps (%s)",
  (timestamp) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-racy-" });
      const { git, checkpointRef, checkpoints } = yield* makeCheckpointFixture(driver, cwd);
      const filePath = path.join(cwd, "file.txt");
      const indexPath = path.join(cwd, ".git", "index");
      yield* git(["config", "core.trustctime", "false"]);
      yield* fileSystem.writeFileString(filePath, "before\n");
      yield* fileSystem.utimes(filePath, timestamp, timestamp);
      yield* git(["add", "file.txt"]);
      yield* git(["commit", "-m", "record racy file"]);
      yield* fileSystem.utimes(indexPath, timestamp, timestamp);
      const originalIndex = yield* fileSystem.readFile(indexPath);
      const originalIndexMtime = (yield* fileSystem.stat(indexPath)).mtime;
      yield* driver.checkpoints.prepareCheckpoint!(cwd);
      yield* fileSystem.writeFileString(path.join(cwd, "new.txt"), "during draft\n");
      yield* fileSystem.writeFileString(filePath, "after!\n");
      yield* fileSystem.utimes(filePath, timestamp, timestamp);

      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      assert.strictEqual(
        (yield* checkpoints.git(["show", `${checkpointRef}:file.txt`])).stdout,
        "after!\n",
      );
      assert.strictEqual(
        (yield* checkpoints.git(["show", `${checkpointRef}:new.txt`])).stdout,
        "during draft\n",
      );
      assert.deepEqual(yield* fileSystem.readFile(indexPath), originalIndex);
      assert.deepEqual((yield* fileSystem.stat(indexPath)).mtime, originalIndexMtime);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(["local", "mixed", "exit", "non-UTF-8 refs", "pruned ref"] as const)(
  "checkpoint authorship uses local evidence or full fallback ($0)",
  (mode) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const liveProcess = yield* VcsProcess.VcsProcess;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-authorship-" });
      const { git } = yield* makeCheckpointFixture(driver, cwd);
      yield* git(["commit", "-am", "baseline"]);
      const fromCheckpointRef = CheckpointRef.make("refs/t3/checkpoints/authorship/from");
      const toCheckpointRef = CheckpointRef.make("refs/t3/checkpoints/authorship/to");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: fromCheckpointRef });
      if (mode !== "local" && mode !== "exit") {
        yield* fs.writeFileString(path.join(cwd, "imported.txt"), "upstream\n");
        yield* git(["add", "."]);
        const tree = (yield* git(["write-tree"])).stdout.trim();
        const imported = (yield* git([
          "commit-tree",
          tree,
          "-p",
          "HEAD",
          "-m",
          "upstream",
        ])).stdout.trim();
        yield* git([
          "update-ref",
          "--create-reflog",
          "-m",
          "fetch origin: fast-forward",
          "refs/remotes/origin/main",
          imported,
        ]);
        yield* git(["reset", "--hard", imported]);
      }
      yield* fs.writeFileString(path.join(cwd, "local.txt"), "local\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "local"]);
      yield* driver.checkpoints.captureCheckpoint({
        cwd,
        checkpointRef: toCheckpointRef,
        previousCheckpointRef: fromCheckpointRef,
      });

      const reflogScopes: string[] = [];
      const queryDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (mode === "non-UTF-8 refs" && input.args.includes("for-each-ref")) {
              return liveProcess
                .run(input)
                .pipe(Effect.map((result) => ({ ...result, stdoutInvalidUtf8: true })));
            }
            // Pruned between listing the refs and walking their reflogs.
            if (mode === "pruned ref" && input.args.includes("for-each-ref")) {
              return liveProcess.run(input).pipe(
                Effect.map((result) => ({
                  ...result,
                  stdout: `refs/remotes/origin/pruned\n${result.stdout}`,
                })),
              );
            }
            if (!input.args.includes("--walk-reflogs")) return liveProcess.run(input);
            const scope = input.args.includes("--all")
              ? `worktree HEADs${input.args.includes("--branches") ? " and --branches" : ""}`
              : input.args.includes("--remotes")
                ? "--remotes"
                : input.args.includes("--stdin")
                  ? "refs"
                  : "HEAD";
            reflogScopes.push(scope);
            if (scope !== "HEAD" || mode !== "exit") return liveProcess.run(input);
            return Effect.fail(
              new VcsProcessExitError({
                operation: input.operation,
                command: input.command,
                cwd: input.cwd,
                exitCode: 1,
                detail: "HEAD reflog unavailable.",
              }),
            );
          },
        }),
      );
      assert.deepEqual(
        yield* queryDriver.checkpoints.listAuthoredPaths({
          cwd,
          fromCheckpointRef,
          toCheckpointRef,
        }),
        new Set(["local.txt"]),
      );
      assert.deepEqual(
        reflogScopes,
        {
          local: ["HEAD"],
          mixed: ["HEAD", "refs", "worktree HEADs"],
          // Without an import no remote-tracking ref holds the turn's commits, so none is read.
          exit: ["HEAD"],
          "non-UTF-8 refs": ["HEAD", "--remotes", "worktree HEADs and --branches"],
          "pruned ref": ["HEAD", "refs", "worktree HEADs"],
        }[mode],
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint authorship works with git that rejects --diff-merges=remerge", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const liveProcess = yield* VcsProcess.VcsProcess;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-old-git-" });
    const { git } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["commit", "-am", "baseline"]);
    const fromCheckpointRef = CheckpointRef.make("refs/t3/checkpoints/old-git/from");
    const toCheckpointRef = CheckpointRef.make("refs/t3/checkpoints/old-git/to");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: fromCheckpointRef });
    yield* fs.writeFileString(path.join(cwd, "local.txt"), "local\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "local"]);
    yield* driver.checkpoints.captureCheckpoint({
      cwd,
      checkpointRef: toCheckpointRef,
      previousCheckpointRef: fromCheckpointRef,
    });

    // Git before 2.36 (Ubuntu 22.04 ships 2.34.1) has no remerge diff mode.
    const oldGitDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          if (input.args.at(-1) === "version" && input.args.length <= 3) {
            return liveProcess
              .run(input)
              .pipe(Effect.map((result) => ({ ...result, stdout: "git version 2.34.1\n" })));
          }
          if (!input.args.includes("--diff-merges=remerge")) return liveProcess.run(input);
          return Effect.fail(
            new VcsProcessExitError({
              operation: input.operation,
              command: input.command,
              cwd: input.cwd,
              exitCode: 128,
              detail: "fatal: unknown value for --diff-merges: remerge",
            }),
          );
        },
      }),
    );
    assert.deepEqual(
      yield* oldGitDriver.checkpoints.listAuthoredPaths({
        cwd,
        fromCheckpointRef,
        toCheckpointRef,
      }),
      new Set(["local.txt"]),
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([{ snapshot: "before the switch" }, { snapshot: "after the switch" }])(
  "a turn that switched branches from a clean folder starts on the branch it landed on (snapshot $snapshot)",
  ({ snapshot }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-checkpoint-clean-switch-",
      });
      const git = (args: ReadonlyArray<string>, at = 1_700_000_000) =>
        driver.execute({
          operation: "checkpoint-test",
          cwd,
          args,
          env: { ...process.env, GIT_COMMITTER_DATE: `@${at} +0000` },
        });
      yield* git(["init"]);
      yield* git(["config", "user.name", "Test"]);
      yield* git(["config", "user.email", "test@test.com"]);
      yield* fileSystem.writeFileString(path.join(cwd, "f.txt"), "base\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "base"]);
      yield* git(["branch", "b"]);
      yield* git(["checkout", "-b", "a"]);
      yield* fileSystem.writeFileString(path.join(cwd, "a.txt"), "a\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "a"]);
      const head = (yield* git(["rev-parse", "HEAD"])).stdout.trim();
      const [first, second] = ["1", "2"].map((turn) =>
        CheckpointRef.make(`refs/t3/checkpoints/clean-switch/${turn}`),
      ) as [CheckpointRef, CheckpointRef];
      const refs = { cwd, fromCheckpointRef: first, toCheckpointRef: second };

      if (snapshot === "before the switch") {
        yield* driver.checkpoints.captureHeadCheckpoint({ cwd, checkpointRef: first, head });
      }
      yield* git(["checkout", "b"], 1_700_002_000);
      if (snapshot === "after the switch") {
        yield* driver.checkpoints.captureHeadCheckpoint({
          cwd,
          checkpointRef: first,
          head,
          seenAt: 1_700_001_000,
        });
      }
      yield* fileSystem.writeFileString(path.join(cwd, "b.txt"), "b\n");
      yield* driver.checkpoints.captureCheckpoint({
        cwd,
        checkpointRef: second,
        previousCheckpointRef: first,
      });

      const patch = yield* driver.checkpoints.diffCheckpoints({ ...refs, ignoreWhitespace: false });
      assert.notInclude(patch, "a.txt");
      assert.include(patch, "b/b.txt");
      assert.isNull(yield* driver.checkpoints.listAuthoredPaths(refs));
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(
  [false, true].flatMap((nested) =>
    (["normal", "flags", "split"] as const).map((indexMode) => ({ nested, indexMode })),
  ),
)(
  "checkpoint index reuse preserves two turns (nested=$nested, index=$indexMode)",
  ({ nested, indexMode }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-turns-" });
      const { git, checkpoints } = yield* makeCheckpointFixture(driver, cwd);
      const write = (name: string, contents: string) =>
        fileSystem.writeFileString(path.join(cwd, name), contents);
      yield* fileSystem.makeDirectory(path.join(cwd, "scope"));
      for (const name of [
        "scope/staged",
        "scope/deleted",
        "scope/assumed",
        "scope/skipped",
        "outside",
      ]) {
        yield* write(name, "original\n");
      }
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "initial scoped files"]);
      yield* write("scope/staged", "staged\n");
      yield* write("scope/new-deleted", "staged then deleted\n");
      yield* write("outside", "staged outside\n");
      yield* git(["add", "."]);
      if (indexMode === "flags") {
        yield* git(["update-index", "--assume-unchanged", "scope/assumed"]);
        yield* git(["update-index", "--skip-worktree", "scope/skipped"]);
      }
      if (indexMode === "split") {
        yield* git(["update-index", "--split-index"]);
      }
      const originalIndex = yield* fileSystem.readFile(path.join(cwd, ".git", "index"));
      for (const name of ["scope/staged", "scope/assumed", "scope/skipped", "outside"]) {
        yield* write(name, "working\n");
      }
      yield* write("scope/new", "first\n");
      yield* fileSystem.remove(path.join(cwd, "scope/deleted"));
      yield* fileSystem.remove(path.join(cwd, "scope/new-deleted"));
      const captureCwd = nested ? path.join(cwd, "scope") : cwd;
      const first = CheckpointRef.make("refs/t3/checkpoints/turns/1");
      const second = CheckpointRef.make("refs/t3/checkpoints/turns/2");
      yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef: first });
      for (const name of ["scope/staged", "scope/assumed", "scope/skipped"]) {
        assert.strictEqual(
          (yield* checkpoints.git(["show", `${first}:${name}`])).stdout,
          "working\n",
        );
      }
      assert.strictEqual(
        (yield* checkpoints.git(["show", `${first}:outside`])).stdout,
        nested ? "original\n" : "working\n",
      );
      const files = (yield* checkpoints.git(["ls-tree", "-r", "--name-only", first])).stdout.split(
        "\n",
      );
      assert.notInclude(files, "scope/deleted");
      assert.notInclude(files, "scope/new-deleted");
      assert.include(files, "scope/new");

      yield* write("scope/staged", "second\n");
      yield* fileSystem.remove(path.join(cwd, "scope/new"));
      yield* write("scope/second", "added in second turn\n");
      yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef: second });
      assert.strictEqual(
        (yield* checkpoints.git(["diff", "--name-only", first, second])).stdout,
        "scope/new\nscope/second\nscope/staged\n",
      );
      assert.strictEqual(
        (yield* checkpoints.git(["show", `${second}:scope/staged`])).stdout,
        "second\n",
      );
      assert.strictEqual(
        (yield* checkpoints.git(["show", `${second}:scope/second`])).stdout,
        "added in second turn\n",
      );
      assert.deepEqual(yield* fileSystem.readFile(path.join(cwd, ".git", "index")), originalIndex);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

const captureRecordingGitCommands = Effect.fn("test.captureRecordingGitCommands")(function* (
  cwd: string,
  checkpointRef: CheckpointRef,
  preparation: "prepared" | "configured hook" | "committed" | "unborn",
) {
  const liveProcess = yield* VcsProcess.VcsProcess;
  const commands: Array<string | undefined> = [];
  const operations = new Set<string>();
  const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
    Effect.provideService(VcsProcess.VcsProcess, {
      run: (input) => {
        const args = input.args.filter((arg) => !arg.startsWith("--git-dir="));
        let index = 0;
        while (args[index] === "-C" || args[index] === "-c") index += 2;
        commands.push(args[index]);
        operations.add(input.operation);
        return liveProcess.run(input);
      },
    }),
  );
  if (preparation === "prepared" || preparation === "configured hook") {
    yield* driver.checkpoints.prepareCheckpoint!(cwd);
    assert.deepStrictEqual([...operations], ["GitVcsDriver.checkpoints.prepareCheckpoint"]);
    assert.strictEqual(commands.includes("read-tree"), preparation === "prepared");
    commands.length = 0;
  }
  yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
  return commands;
});

it.effect.each(["committed", "prepared", "configured hook", "unborn"] as const)(
  "checkpoint capture reads the repository with one rev-parse (HEAD=%s)",
  (head) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-checkpoint-processes-" })
        .pipe(Effect.flatMap(fileSystem.realPath));
      const git = (args: ReadonlyArray<string>) =>
        driver.execute({ operation: "checkpoint-test", cwd, args });
      const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/test");
      if (head !== "unborn") {
        yield* makeCheckpointFixture(driver, cwd);
      } else {
        yield* git(["init"]);
        yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "unstaged\n");
      }

      const checkpoints = yield* checkpointRepositoryOf(driver, cwd);
      // A repository's first capture also creates its shadow repository.
      yield* CheckpointShadowRepo.make({
        execute: driver.execute,
        fileSystem,
        path,
        platform: yield* HostProcess.Platform,
        durableWrite: [],
        scope: yield* Effect.scope,
      }).ensure(checkpoints, cwd, "checkpoint-test");
      if (head === "configured hook") {
        yield* git(["config", "hook.example.event", "post-index-change"]);
        yield* git(["config", "hook.example.command", "true"]);
      }
      const commands = yield* captureRecordingGitCommands(cwd, checkpointRef, head);

      assert.deepStrictEqual(commands, [
        "rev-parse",
        ...(head !== "unborn" ? ["log"] : []),
        "config",
        ...(head === "committed" || head === "configured hook" ? ["read-tree"] : []),
        "add",
        "write-tree",
        "commit-tree",
        // Copies what the shadow does not hold yet: HEAD's commit and tree for a committed HEAD.
        // A process's first copy also reads whether the repository is a partial clone.
        "rev-list",
        "config",
        "for-each-ref",
        "rev-list",
        "cat-file",
        ...(head !== "unborn" ? ["pack-objects"] : []),
        "update-ref",
      ]);
      assert.strictEqual(
        (yield* checkpoints.git(["show", `${checkpointRef}:file.txt`])).stdout,
        "unstaged\n",
      );
      const [, ...parents] = (yield* checkpoints.git([
        "rev-list",
        "--parents",
        "-n",
        "1",
        checkpointRef,
      ])).stdout
        .trim()
        .split(" ");
      assert.deepStrictEqual(
        parents,
        head !== "unborn" ? [(yield* git(["rev-parse", "HEAD"])).stdout.trim()] : [],
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(["ignored", "ordinary", "ignored beside a large import"])(
  "restores a staged %s addition present before the turn",
  (kind) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const cwd = yield* fs.makeTempDirectoryScoped();
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, root);
      yield* git(["worktree", "add", "-b", "task", cwd]);
      const file = path.join(cwd, "fixture.json");
      if (kind === "ignored beside a large import") {
        // Quoted as octal, each set of paths lists more than the 16 MiB output cap: one is
        // committed and later ignored, the other a staged import. Paths stay under macOS's
        // 1,024-byte limit.
        const deep = path.join(...Array.from({ length: 3 }, () => "記事資料集目録".repeat(12)));
        for (const folder of ["committed", "imported"]) {
          yield* fs.makeDirectory(path.join(cwd, folder, deep), { recursive: true });
          for (let index = 0; index < 6000; index++) {
            yield* fs.writeFileString(path.join(cwd, folder, deep, `${index}.txt`), "x\n");
          }
          yield* git(["-C", cwd, "add", "--", folder]);
          if (folder === "committed") yield* git(["-C", cwd, "commit", "-qm", "committed"]);
        }
      }
      if (kind !== "ordinary") {
        yield* fs.writeFileString(
          path.join(root, ".git", "info", "exclude"),
          "fixture.json\ncommitted/\n",
        );
      }
      yield* fs.writeFileString(file, "[]\n");
      yield* git(["-C", cwd, "add", "-f", "fixture.json"]);
      assert.equal((yield* git(["-C", cwd, "show", ":fixture.json"])).stdout, "[]\n");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      yield* fs.writeFileString(path.join(cwd, "file.txt"), "turn edit\n");
      assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));
      assert.isTrue(yield* fs.exists(file));
      assert.equal(yield* fs.readFileString(file), "[]\n");
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(["full", "targeted"] as const)(
  "a %s restore keeps an ignored file the turn staged",
  (restore) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      const nested = path.join(cwd, "nested");
      yield* fs.writeFileString(path.join(cwd, ".git", "info", "exclude"), ".env\n*.log\n");
      const deleted = path.join(cwd, "deleted.log");
      const intended = path.join(cwd, "intended.log");
      if (restore === "full") {
        // An older commit that untracked the file says nothing about the checkpoint.
        yield* fs.writeFileString(path.join(cwd, ".env"), "OLD\n");
        yield* git(["add", "-f", ".env"]);
        yield* git(["commit", "-qm", "track"]);
        yield* git(["rm", "-q", ".env"]);
        yield* git(["commit", "-qm", "untrack"]);
      } else {
        // Tracked but already deleted before the turn, which then writes it again.
        yield* fs.writeFileString(deleted, "committed\n");
        yield* git(["add", "-f", "deleted.log"]);
        yield* git(["commit", "-qm", "log"]);
        yield* fs.remove(deleted);
      }
      yield* fs.makeDirectory(nested);
      yield* fs.writeFileString(path.join(cwd, ".env"), "TOKEN\n");
      yield* fs.writeFileString(path.join(nested, ".env"), "NESTED\n");
      yield* fs.writeFileString(intended, "INTENDED\n");
      // Later than every file written here.
      yield* TestClock.setTime(2_000_000_000_000);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      yield* fs.writeFileString(path.join(cwd, "added.txt"), "turn\n");
      yield* git(["add", "-f", "-N", "intended.log"]);
      if (restore === "targeted") yield* fs.writeFileString(deleted, "turn\n");
      yield* git(["add", "-f", ".env", "added.txt"]);
      if (restore === "full") {
        // Left in place, the turn's own rules would expose the nested file to clean.
        yield* fs.writeFileString(path.join(nested, ".gitignore"), "!.env\n.gitignore\n");
        yield* git(["add", "-f", "nested/.gitignore"]);
        assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));
      } else {
        const currentCheckpointRef = CheckpointRef.make(`${checkpointRef}-now`);
        yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: currentCheckpointRef });
        const prepared = yield* driver.checkpoints.prepareRestore!({ cwd, checkpointRef });
        assert.isDefined(prepared);
        assert.isTrue(
          yield* driver.checkpoints.restoreCheckpoint({
            cwd,
            checkpointRef,
            currentCheckpointRef,
            prepared,
          }),
        );
      }
      assert.equal(yield* fs.readFileString(path.join(cwd, ".env")), "TOKEN\n");
      assert.equal(yield* fs.readFileString(intended), "INTENDED\n");
      assert.isFalse(yield* fs.exists(path.join(cwd, "added.txt")));
      assert.isFalse(yield* fs.exists(deleted));
      assert.deepStrictEqual(yield* fs.readDirectory(nested), [".env"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([
  { workspace: ".", restore: "full", rules: ".gitignore", staged: true, turn: "" },
  { workspace: "pkg", restore: "prepared", rules: ".gitignore", staged: true, turn: "" },
  { workspace: "pkg", restore: "prepared", rules: ".gitignore", staged: false, turn: "" },
  { workspace: ".", restore: "prepared", rules: "app/.gitignore", staged: false, turn: "" },
  // The new rule file ignores itself, so Git does not list it.
  {
    workspace: ".",
    restore: "prepared",
    rules: "app/.gitignore",
    staged: false,
    turn: ".gitignore",
  },
  // The checkpoint ignores rule files, but this one is the turn's and hides another of its files.
  {
    workspace: ".",
    restore: "prepared",
    rules: "app/.gitignore",
    staged: false,
    turn: "added.txt",
  },
] as const)(
  "a $restore restore of $workspace keeps a local file the turn stopped ignoring in $rules (staged: $staged, also ignores: $turn)",
  ({ workspace, restore, rules, staged, turn }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const cwd = path.join(root, workspace);
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, root);
      yield* fs.makeDirectory(path.join(cwd, "app"), { recursive: true });
      yield* fs.writeFileString(
        path.join(root, ".gitignore"),
        turn === "added.txt" ? "*.local\n.gitignore\n" : "*.local\n",
      );
      yield* fs.writeFileString(path.join(cwd, "tracked.txt"), "before\n");
      const deleted = path.join(cwd, "app", "deleted.local");
      yield* fs.writeFileString(deleted, "committed\n");
      yield* git(["add", "-Af"]);
      yield* git(["commit", "-qm", "rules"]);
      yield* fs.writeFileString(path.join(cwd, "app", "overrides.local"), "theme=red\n");
      yield* git(["rm", "-q", deleted]);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      yield* fs.writeFileString(path.join(root, rules), `!.gitignore\n!*.local\n${turn}\n`);
      yield* fs.writeFileString(path.join(cwd, "tracked.txt"), "turn\n");
      yield* fs.writeFileString(path.join(cwd, "app", "added.txt"), "turn\n");
      yield* fs.writeFileString(deleted, "turn\n");
      if (staged) yield* git(["add", "-A"]);
      yield* git(["config", "splitIndex.sharedIndexExpire", "now"]);
      yield* git(["update-index", "--split-index"]);
      yield* git(["config", "core.splitIndex", "true"]);

      const currentCheckpointRef = CheckpointRef.make(`${checkpointRef}-now`);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: currentCheckpointRef });
      const prepared =
        restore === "prepared"
          ? yield* driver.checkpoints.prepareRestore!({ cwd, checkpointRef })
          : undefined;
      assert.equal(prepared !== undefined, restore === "prepared");
      assert.isTrue(
        yield* driver.checkpoints.restoreCheckpoint({
          cwd,
          checkpointRef,
          ...(prepared === undefined ? {} : { currentCheckpointRef, prepared }),
        }),
      );
      assert.equal(
        yield* fs.readFileString(path.join(cwd, "app", "overrides.local")),
        "theme=red\n",
      );
      assert.equal(yield* fs.readFileString(path.join(cwd, "tracked.txt")), "before\n");
      assert.isFalse(yield* fs.exists(path.join(cwd, "app", "added.txt")));
      assert.isFalse(yield* fs.exists(deleted));
      assert.equal((yield* git(["diff", "--cached", "--name-only", "--", cwd])).stdout, "");
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("changes nothing when the ignored files a restore must keep cannot be listed", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const vcsProcess = yield* VcsProcess.VcsProcess;
    let failing = false;
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) =>
          failing && input.args.some((arg) => arg === "--ignored" || arg === "check-ignore")
            ? Effect.fail(
                new VcsProcessExitError({
                  operation: input.operation,
                  command: input.command,
                  cwd: input.cwd,
                  exitCode: 128,
                  detail: "listing failed",
                }),
              )
            : vcsProcess.run(input),
      }),
    );
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* fs.writeFileString(path.join(cwd, ".git", "info", "exclude"), ".env\n");
    yield* fs.writeFileString(path.join(cwd, ".env"), "TOKEN\n");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    yield* git(["add", "-f", ".env"]);
    yield* fs.writeFileString(path.join(cwd, "file.txt"), "turn edit\n");
    const before = (yield* git(["status", "--porcelain"])).stdout;
    failing = true;
    const error = yield* driver.checkpoints
      .restoreCheckpoint({ cwd, checkpointRef })
      .pipe(Effect.flip);
    assert.include(error.message, "listing failed");
    assert.equal(yield* fs.readFileString(path.join(cwd, ".env")), "TOKEN\n");
    assert.equal((yield* git(["status", "--porcelain"])).stdout, before);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("restores empty checkpoints without changing paths outside the workspace", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    for (const nested of [false, true]) {
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-empty-checkpoint-" });
      yield* runGit(root, ["init"]);
      yield* runGit(root, ["config", "user.email", "test@test.com"]);
      yield* runGit(root, ["config", "user.name", "Test"]);
      if (nested) {
        // Exercise the post-restore case check even on case-sensitive CI volumes.
        yield* runGit(root, ["config", "core.ignoreCase", "true"]);
        yield* fileSystem.writeFileString(path.join(root, "outside.txt"), "original\n");
        yield* runGit(root, ["add", "."]);
      }
      yield* runGit(root, ["commit", "--allow-empty", "-m", "initial"]);
      const cwd = nested ? path.join(root, "nested") : root;
      yield* fileSystem.makeDirectory(cwd, { recursive: true });
      const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/empty");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      if (nested) {
        yield* fileSystem.writeFileString(path.join(root, "outside.txt"), "changed\n");
        yield* runGit(root, ["add", "outside.txt"]);
      }
      for (const staged of [false, true]) {
        const addedPath = path.join(cwd, "added.txt");
        yield* fileSystem.writeFileString(addedPath, "new\n");
        if (staged) yield* runGit(cwd, ["add", "added.txt"]);
        assert.isTrue(
          yield* driver.checkpoints.restoreCheckpoint({
            cwd,
            checkpointRef,
            fallbackToHead: false,
          }),
        );
        assert.isTrue(yield* fileSystem.exists(cwd));
        assert.isFalse(yield* fileSystem.exists(addedPath));
      }
      yield* fileSystem.writeFileString(
        path.join(root, ".git", "info", "exclude"),
        "ignored.txt\n",
      );
      yield* fileSystem.writeFileString(path.join(cwd, "ignored.txt"), "keep\n");
      yield* fileSystem.makeDirectory(path.join(cwd, "untracked"));
      yield* fileSystem.writeFileString(path.join(cwd, "untracked", "file.txt"), "remove\n");
      yield* fileSystem.writeFileString(path.join(cwd, "untracked", ".gitignore"), "hidden.txt\n");
      yield* fileSystem.writeFileString(path.join(cwd, "untracked", "hidden.txt"), "remove\n");
      assert.isTrue(
        yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false }),
      );
      assert.strictEqual(yield* fileSystem.readFileString(path.join(cwd, "ignored.txt")), "keep\n");
      assert.isFalse(yield* fileSystem.exists(path.join(cwd, "untracked")));
      if (nested) {
        assert.strictEqual(
          yield* fileSystem.readFileString(path.join(root, "outside.txt")),
          "changed\n",
        );
        const staged = yield* driver.execute({
          operation: "test",
          cwd: root,
          args: ["diff", "--cached", "--name-only"],
        });
        assert.strictEqual(staged.stdout.trim(), "outside.txt");
      }
      yield* fileSystem.writeFileString(path.join(cwd, "checkpoint.txt"), "checkpoint\n");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      yield* fileSystem.writeFileString(path.join(cwd, "checkpoint.txt"), "later\n");
      let deepest = cwd;
      for (let depth = 0; depth < 4; depth++) {
        yield* fileSystem.writeFileString(path.join(deepest, ".gitignore"), "d/.gitignore\n");
        deepest = path.join(deepest, "d");
        yield* fileSystem.makeDirectory(deepest);
      }
      yield* fileSystem.writeFileString(path.join(deepest, ".gitignore"), "hidden.txt\n");
      yield* fileSystem.writeFileString(path.join(deepest, "hidden.txt"), "remove\n");
      const incomplete = yield* driver.checkpoints
        .restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false })
        .pipe(Effect.flip);
      assert.strictEqual(incomplete._tag, "VcsProcessExitError");
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(cwd, "checkpoint.txt")),
        "checkpoint\n",
      );
      assert.strictEqual(
        (yield* driver.execute({
          operation: "test",
          cwd,
          args: ["diff", "--cached", "--name-only", "--", "."],
        })).stdout,
        "",
      );
      if (nested) {
        assert.strictEqual(
          (yield* driver.execute({
            operation: "test",
            cwd: root,
            args: ["diff", "--cached", "--name-only"],
          })).stdout.trim(),
          "outside.txt",
        );
      }
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a timed-out first checkpoint prepares blobs without publishing a stale snapshot", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    yield* runGit(cwd, ["init"]);
    const file = path.join(cwd, "work.txt");
    yield* fs.writeFileString(file, "first");
    const live = yield* VcsProcess.VcsProcess;
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) =>
          input.args.includes("add") && (input.timeoutMs ?? 30_000) <= 30_000
            ? Effect.fail(
                new VcsProcessTimeoutError({
                  operation: input.operation,
                  command: "git",
                  cwd,
                  timeoutMs: 30_000,
                }),
              )
            : live.run(input),
      }),
    );
    const git = (args: string[]) =>
      driver
        .execute({ operation: "test", cwd, args })
        .pipe(Effect.map((result) => result.stdout.trim()));
    const oid = yield* git(["hash-object", "work.txt"]);
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/first");
    const jobs: Array<Effect.Effect<void, VcsError>> = [];
    const failed = yield* Effect.flip(
      driver.checkpoints.captureCheckpoint({
        cwd,
        checkpointRef,
        onStagingTimeout: (job) => jobs.push(job),
      }),
    );
    assert.strictEqual(failed._tag, "VcsProcessTimeoutError");
    assert.lengthOf(jobs, 1);
    yield* jobs[0]!;
    const checkpoints = yield* checkpointRepositoryOf(driver, cwd);
    assert.strictEqual((yield* checkpoints.git(["cat-file", "blob", oid])).stdout.trim(), "first");
    assert.strictEqual((yield* checkpoints.git(["for-each-ref"])).stdout.trim(), "");
    assert.strictEqual(yield* git(["for-each-ref"]), "");
    assert.strictEqual(yield* git(["ls-files"]), "");

    yield* fs.writeFileString(file, "edited since preparation");
    const next = yield* GitVcsDriver.makeVcsDriverShape();
    yield* next.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    assert.strictEqual(
      (yield* checkpoints.git(["show", `${checkpointRef}:work.txt`])).stdout.trim(),
      "edited since preparation",
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a capture after a timed-out one does not filter unchanged files again", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-timeout-filter-" });
    const cwd = path.join(sandbox, "repo");
    yield* fs.makeDirectory(cwd);
    const filtered = path.join(sandbox, "filtered.log");
    const filter = path.join(sandbox, "clean.cjs");
    yield* fs.writeFileString(
      filter,
      `require('node:fs').appendFileSync(${JSON.stringify(filtered)}, 'run\\n'); process.stdin.pipe(process.stdout);`,
    );
    const live = yield* VcsProcess.VcsProcess;
    let timeOut = false;
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) =>
          timeOut && input.args.includes("add") && (input.timeoutMs ?? 30_000) <= 30_000
            ? Effect.fail(
                new VcsProcessTimeoutError({
                  operation: input.operation,
                  command: "git",
                  cwd,
                  timeoutMs: 30_000,
                }),
              )
            : live.run(input),
      }),
    );
    yield* runGit(cwd, ["init"]);
    yield* runGit(cwd, ["config", "user.email", "test@test.com"]);
    yield* runGit(cwd, ["config", "user.name", "Test"]);
    yield* runGit(cwd, ["config", "filter.counted.clean", `"${process.execPath}" "${filter}"`]);
    yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "*.bin filter=counted\n");
    const asset = path.join(cwd, "asset.bin");
    yield* fs.writeFileString(asset, "asset\n");
    yield* fs.utimes(asset, 1_700_000_000, 1_700_000_000);
    yield* runGit(cwd, ["add", "-A"]);
    yield* runGit(cwd, ["commit", "-m", "initial"]);

    const jobs: Array<Effect.Effect<void, VcsError>> = [];
    const checkpoint = (turn: number, thread = "filtered") =>
      driver.checkpoints.captureCheckpoint({
        cwd,
        checkpointRef: CheckpointRef.make(`refs/t3/checkpoints/${thread}/turn/${turn}`),
        onStagingTimeout: (job) => jobs.push(job),
      });
    yield* checkpoint(1, "other");
    yield* checkpoint(1);

    // Same content with new stat data. The user's index is refreshed; the kept one is not.
    yield* fs.utimes(asset, 1_700_000_100, 1_700_000_100);
    yield* runGit(cwd, ["status"]);
    timeOut = true;
    assert.strictEqual((yield* Effect.flip(checkpoint(2)))._tag, "VcsProcessTimeoutError");
    assert.lengthOf(jobs, 1);
    yield* jobs[0]!;
    timeOut = false;

    // A capture in another folder must not hide the prepared index from this one's threads.
    const elsewhere = path.join(sandbox, "elsewhere");
    yield* fs.makeDirectory(elsewhere);
    yield* runGit(elsewhere, ["init"]);
    yield* runGit(elsewhere, ["config", "user.email", "test@test.com"]);
    yield* runGit(elsewhere, ["config", "user.name", "Test"]);
    yield* runGit(elsewhere, ["commit", "--allow-empty", "-m", "initial"]);
    yield* driver.checkpoints.captureCheckpoint({
      cwd: elsewhere,
      checkpointRef: CheckpointRef.make("refs/t3/checkpoints/elsewhere/turn/1"),
    });

    yield* fs.writeFileString(filtered, "");
    // Another thread in the folder starts from the prepared index too, not its own stale one.
    yield* checkpoint(2, "other");
    yield* checkpoint(3);
    assert.strictEqual(yield* fs.readFileString(filtered), "");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("restores a checkpoint before the first commit without staging its files", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    for (const nested of [false, true]) {
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-unborn-restore-" });
      yield* runGit(root, ["init"]);
      yield* runGit(root, ["config", "user.email", "test@test.com"]);
      yield* runGit(root, ["config", "user.name", "Test"]);
      if (nested) {
        yield* fileSystem.writeFileString(path.join(root, "outside.txt"), "staged\n");
        yield* runGit(root, ["add", "outside.txt"]);
      }
      const cwd = nested ? path.join(root, "nested") : root;
      yield* fileSystem.makeDirectory(cwd, { recursive: true });
      // Git lists this name first, and its first character is longer than one byte.
      const file = "说明.txt";
      yield* fileSystem.writeFileString(path.join(cwd, file), "original\n");
      const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/unborn");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      yield* fileSystem.writeFileString(path.join(cwd, file), "changed\n");
      yield* fileSystem.writeFileString(path.join(cwd, "added.txt"), "new\n");

      assert.isTrue(
        yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false }),
      );

      assert.strictEqual(yield* fileSystem.readFileString(path.join(cwd, file)), "original\n");
      assert.isFalse(yield* fileSystem.exists(path.join(cwd, "added.txt")));
      const staged = yield* driver.execute({
        operation: "test",
        cwd: root,
        args: ["diff", "--cached", "--name-only"],
      });
      assert.strictEqual(staged.stdout.trim(), nested ? "outside.txt" : "");
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// Fails only on a case-insensitive volume (Windows, macOS), where Git sets core.ignorecase.
it.effect("restores files renamed afterwards to a lowercase spelling", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-case-rename-restore-" });
    yield* runGit(cwd, ["init"]);
    yield* runGit(cwd, ["config", "user.email", "test@test.com"]);
    yield* runGit(cwd, ["config", "user.name", "Test"]);
    yield* fileSystem.makeDirectory(path.join(cwd, "Components"));
    yield* fileSystem.writeFileString(path.join(cwd, "Components", "Button.tsx"), "button\n");
    yield* fileSystem.writeFileString(path.join(cwd, "Components", "Card.tsx"), "card\n");
    yield* fileSystem.writeFileString(path.join(cwd, "Utils.ts"), "utils\n");
    yield* runGit(cwd, ["add", "-A"]);
    yield* runGit(cwd, ["commit", "-m", "initial"]);
    yield* fileSystem.writeFileString(path.join(cwd, "Components", "Button.tsx"), "edited\n");
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/case-rename");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    // A one-step case-only `git mv` of a folder fails on a case-insensitive volume.
    yield* runGit(cwd, ["mv", "Components", "renaming"]);
    yield* runGit(cwd, ["mv", "renaming", "components"]);
    yield* runGit(cwd, ["mv", "Utils.ts", "renaming.ts"]);
    yield* runGit(cwd, ["mv", "renaming.ts", "utils.ts"]);
    yield* runGit(cwd, ["commit", "-m", "lowercase"]);

    assert.isTrue(
      yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false }),
    );

    assert.deepStrictEqual((yield* fileSystem.readDirectory(cwd)).toSorted(), [
      ".git",
      "Components",
      "Utils.ts",
    ]);
    assert.strictEqual(
      yield* fileSystem.readFileString(path.join(cwd, "Components", "Button.tsx")),
      "edited\n",
    );
    assert.strictEqual(
      yield* fileSystem.readFileString(path.join(cwd, "Components", "Card.tsx")),
      "card\n",
    );
    assert.strictEqual(yield* fileSystem.readFileString(path.join(cwd, "Utils.ts")), "utils\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("restores edits to skip-worktree files whose checkpoint content matches HEAD", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-skip-worktree-restore-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const skippedPath = path.join(cwd, "skipped.txt");
    yield* fileSystem.writeFileString(skippedPath, "original\n");
    yield* git(["add", "skipped.txt"]);
    yield* git(["commit", "-m", "add skipped file"]);
    yield* git(["update-index", "--skip-worktree", "skipped.txt"]);
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    yield* fileSystem.writeFileString(skippedPath, "later\n");

    assert.isTrue(
      yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false }),
    );

    assert.strictEqual(yield* fileSystem.readFileString(skippedPath), "original\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("sparse restore rewrites manual skip-worktree files and keeps exclusions absent", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const liveProcess = yield* VcsProcess.VcsProcess;
    // One byte per chunk, so the index listing splits inside every record.
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          const onStdoutChunk = input.onStdoutChunk;
          return liveProcess.run(
            onStdoutChunk === undefined
              ? input
              : {
                  ...input,
                  onStdoutChunk: (chunk) => {
                    for (let index = 0; index < chunk.length; index++)
                      onStdoutChunk(chunk.subarray(index, index + 1));
                  },
                },
          );
        },
      }),
    );
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sparse-restore-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    for (const name of ["in/normal", "in/skipped", "in/s space", "out/deep/absent", "out/stray"]) {
      yield* fs.makeDirectory(path.dirname(path.join(cwd, name)), { recursive: true });
      yield* fs.writeFileString(path.join(cwd, name), "original\n");
    }
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "sparse fixture"]);
    yield* git(["sparse-checkout", "set", "--cone", "--sparse-index", "in"]);
    // Keeps Git from clearing the bit on files that are present.
    yield* git(["config", "sparse.expectFilesOutsideOfPatterns", "true"]);
    yield* git(["update-index", "--skip-worktree", "in/skipped", "in/s space"]);
    const captureCwd = path.join(cwd, "in");
    yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef });
    yield* fs.writeFileString(path.join(cwd, "in/skipped"), "later\n");
    yield* fs.writeFileString(path.join(cwd, "in/s space"), "later\n");
    yield* fs.writeFileString(path.join(cwd, "in/normal"), "later\n");

    for (const restoreCwd of [captureCwd, cwd]) {
      assert.isTrue(
        yield* driver.checkpoints.restoreCheckpoint({
          cwd: restoreCwd,
          checkpointRef,
          fallbackToHead: false,
        }),
      );
      assert.strictEqual(yield* fs.readFileString(path.join(cwd, "in/skipped")), "original\n");
      assert.strictEqual(yield* fs.readFileString(path.join(cwd, "in/s space")), "original\n");
      assert.strictEqual(yield* fs.readFileString(path.join(cwd, "in/normal")), "original\n");
      assert.isFalse(yield* fs.exists(path.join(cwd, "out")));
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("restores and deletes checkpoints inside populated submodules", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const git = (cwd: string, args: ReadonlyArray<string>) =>
      driver.execute({ operation: "test", cwd, args });
    const makeRepository = Effect.fn("makeRepository")(function* (prefix: string) {
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix });
      yield* git(cwd, ["init"]);
      yield* git(cwd, ["config", "user.email", "test@test.com"]);
      yield* git(cwd, ["config", "user.name", "Test"]);
      yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "original\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "initial"]);
      return cwd;
    });
    const nested = yield* makeRepository("t3-submodule-nested-");
    const library = yield* makeRepository("t3-submodule-library-");
    const addSubmodule = (cwd: string, url: string, name: string) =>
      git(cwd, ["-c", "protocol.file.allow=always", "submodule", "add", url, name]).pipe(
        Effect.andThen(git(cwd, ["commit", "-m", `add ${name}`])),
      );
    yield* addSubmodule(library, nested, "nested");
    const root = yield* makeRepository("t3-submodule-root-");
    yield* addSubmodule(root, library, "library");
    yield* git(root, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "update",
      "--init",
      "--recursive",
    ]);
    const files = ["file.txt", "library/file.txt", "library/nested/file.txt"].map((file) =>
      path.join(root, file),
    );
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/submodules");
    yield* fileSystem.writeFileString(files[1]!, "captured\n");
    yield* driver.checkpoints.captureCheckpoint({ cwd: root, checkpointRef });
    // The root ref alone would not carry the submodules' own refs.
    const copyRef = CheckpointRef.make("refs/t3/checkpoints/submodules-copy");
    assert.isFalse(
      yield* driver.checkpoints.copyCheckpointRef({
        cwd: root,
        fromCheckpointRef: checkpointRef,
        toCheckpointRef: copyRef,
      }),
    );
    assert.isFalse(
      yield* driver.checkpoints.hasCheckpointRef({ cwd: root, checkpointRef: copyRef }),
    );

    // Left alone, the submodules' refs are copied with the root's; an edit in one stops the copy.
    const copyIfUnchanged = driver.checkpoints.copyCheckpointRefIfUnchanged({
      cwd: root,
      fromCheckpointRef: checkpointRef,
      toCheckpointRef: copyRef,
    });
    assert.isTrue(yield* copyIfUnchanged);
    const repositories = [root, path.join(root, "library"), path.join(root, "library", "nested")];
    for (const cwd of repositories) {
      const checkpoints = yield* checkpointRepositoryOf(driver, cwd);
      assert.strictEqual(
        (yield* checkpoints.git(["rev-parse", copyRef])).stdout,
        (yield* checkpoints.git(["rev-parse", checkpointRef])).stdout,
      );
    }
    yield* driver.checkpoints.deleteCheckpointRefs({ cwd: root, checkpointRefs: [copyRef] });

    // A submodule the turn left alone is checkpointed again as of now, so a file saved again since
    // the last one keeps its line endings through a restore; an edited one is captured.
    const submodules = [path.join(root, "library"), path.join(root, "library", "nested")];
    const setAttributes = (attributes: string) =>
      Effect.forEach(submodules, (cwd) =>
        git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "info/attributes"]).pipe(
          Effect.flatMap(({ stdout }) => fileSystem.writeFileString(stdout.trim(), attributes)),
        ),
      );
    const saveSubmoduleFiles = Effect.forEach(files.slice(1), (file) =>
      fileSystem.writeFileString(file, "captured\n"),
    );
    const turnRefs = [0, 1, 2].map((turn) =>
      CheckpointRef.make(`refs/t3/checkpoints/submodule-turns/${turn}`),
    );
    // Restore compares the capture time with the files' own times.
    const captureTurn = (turn: number) =>
      TestClock.withLive(
        driver.checkpoints.captureCheckpoint({
          cwd: root,
          checkpointRef: turnRefs[turn]!,
          ...(turn === 0 ? {} : { previousCheckpointRef: turnRefs[turn - 1]! }),
        }),
      );
    yield* setAttributes("*.txt text eol=crlf\n");
    yield* saveSubmoduleFiles;
    yield* captureTurn(0);
    yield* saveSubmoduleFiles;
    yield* fileSystem.writeFileString(files[0]!, "turn 1\n");
    yield* captureTurn(1);
    yield* fileSystem.writeFileString(files[0]!, "turn 2\n");
    yield* captureTurn(2);
    yield* driver.checkpoints.restoreCheckpoint({
      cwd: root,
      checkpointRef: turnRefs[1]!,
      fallbackToHead: false,
    });
    assert.deepStrictEqual(
      yield* Effect.forEach(files, (file) => fileSystem.readFileString(file)),
      ["turn 1\n", "captured\n", "captured\n"],
    );
    yield* fileSystem.writeFileString(files[2]!, "edited\n");
    yield* captureTurn(2);
    assert.strictEqual(
      (yield* (yield* checkpointRepositoryOf(driver, submodules[1]!)).git([
        "show",
        `${turnRefs[2]}:file.txt`,
      ])).stdout,
      "edited\n",
    );
    yield* driver.checkpoints.deleteCheckpointRefs({ cwd: root, checkpointRefs: turnRefs });
    yield* setAttributes("");
    assert.isFalse(yield* copyIfUnchanged);
    assert.isFalse(
      yield* driver.checkpoints.hasCheckpointRef({ cwd: root, checkpointRef: copyRef }),
    );

    for (const file of files) {
      yield* fileSystem.writeFileString(file, "changed\n");
      yield* fileSystem.writeFileString(`${file}.added`, "new\n");
    }
    yield* fileSystem.remove(path.join(root, ".gitmodules"));
    assert.isTrue(
      yield* driver.checkpoints.restoreCheckpoint({
        cwd: root,
        excludePaths: [".gitmodules"],
        checkpointRef,
        fallbackToHead: false,
      }),
    );

    assert.deepStrictEqual(
      yield* Effect.forEach(files, (file) => fileSystem.readFileString(file)),
      ["original\n", "captured\n", "original\n"],
    );
    for (const file of files) assert.isFalse(yield* fileSystem.exists(`${file}.added`));

    // Under submodule.recurse, a submodule removed since the capture comes back with its edits.
    const libraryCheckout = path.join(root, "library");
    yield* git(root, ["config", "submodule.recurse", "true"]);
    for (const removed of [path.join(libraryCheckout, "nested"), libraryCheckout]) {
      yield* fileSystem.remove(removed, { recursive: true });
      yield* driver.checkpoints.restoreCheckpoint({ cwd: root, checkpointRef });
      assert.deepStrictEqual(
        yield* Effect.forEach(files, (file) => fileSystem.readFileString(file)),
        ["original\n", "captured\n", "original\n"],
      );
    }

    // Files the turn wrote in place of a captured submodule make way for it.
    yield* git(root, ["rm", "-f", "--", "library"]);
    yield* fileSystem.makeDirectory(libraryCheckout);
    yield* fileSystem.writeFileString(path.join(libraryCheckout, "plain.txt"), "vendored\n");
    yield* driver.checkpoints.restoreCheckpoint({ cwd: root, checkpointRef });
    assert.deepStrictEqual(
      yield* Effect.forEach(files, (file) => fileSystem.readFileString(file)),
      ["original\n", "captured\n", "original\n"],
    );
    assert.isFalse(yield* fileSystem.exists(path.join(libraryCheckout, "plain.txt")));

    // A submodule initialized after the capture has no checkpoint; its edits and branch stay, and
    // a checkout removed inside it comes back at the commit its HEAD records.
    const libraryCheckpoints = yield* checkpointRepositoryOf(driver, libraryCheckout);
    yield* libraryCheckpoints.git(["update-ref", "-d", checkpointRef]);
    yield* git(libraryCheckout, ["checkout", "-b", "local-work"]);
    yield* fileSystem.writeFileString(files[0]!, "changed\n");
    yield* fileSystem.writeFileString(files[1]!, "local edit\n");
    yield* fileSystem.remove(path.join(libraryCheckout, "nested"), { recursive: true });
    assert.isTrue(
      yield* driver.checkpoints.restoreCheckpoint({
        cwd: root,
        checkpointRef,
        fallbackToHead: false,
      }),
    );
    assert.strictEqual(yield* fileSystem.readFileString(files[0]!), "original\n");
    assert.strictEqual(yield* fileSystem.readFileString(files[1]!), "local edit\n");
    assert.strictEqual(yield* fileSystem.readFileString(files[2]!), "original\n");
    assert.strictEqual(
      (yield* git(libraryCheckout, ["branch", "--show-current"])).stdout.trim(),
      "local-work",
    );

    yield* git(root, ["rm", "--", ".gitmodules"]);
    yield* driver.checkpoints.deleteCheckpointRefs({ cwd: root, checkpointRefs: [checkpointRef] });
    for (const cwd of repositories) {
      const checkpoints = yield* checkpointRepositoryOf(driver, cwd);
      assert.strictEqual((yield* checkpoints.git(["for-each-ref", "refs/t3"])).stdout, "");
    }

    // No checkpoint holds files in a deinitialized submodule's folder, so a restore leaves them.
    yield* git(root, ["checkout", "HEAD", "--", ".gitmodules"]);
    yield* git(root, ["config", "submodule.active", "."]);
    yield* git(root, ["submodule", "deinit", "-f", "--", "library"]);
    yield* fileSystem.writeFileString(files[1]!, "local file\n");
    yield* driver.checkpoints.captureCheckpoint({ cwd: root, checkpointRef });
    yield* fileSystem.writeFileString(files[0]!, "changed\n");
    yield* driver.checkpoints.restoreCheckpoint({ cwd: root, checkpointRef });
    assert.strictEqual(yield* fileSystem.readFileString(files[0]!), "original\n");
    assert.strictEqual(yield* fileSystem.readFileString(files[1]!), "local file\n");
    assert.isFalse(yield* fileSystem.exists(path.join(libraryCheckout, ".git")));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("copies a checkpoint under another name without making a commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-copy-" });
    const { checkpointRef, checkpoints } = yield* makeCheckpointFixture(driver, cwd);
    const ref = (ordinal: number) => CheckpointRef.make(`${checkpointRef}/${ordinal}`);
    const commitOf = (ordinal: number) =>
      checkpoints.git(["rev-parse", ref(ordinal)]).pipe(Effect.map((result) => result.stdout));
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(2) });
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(5) });
    const existing = yield* commitOf(5);
    const copy = (from: number, to: number) =>
      driver.checkpoints.copyCheckpointRef({
        cwd,
        fromCheckpointRef: ref(from),
        toCheckpointRef: ref(to),
      });

    assert.isTrue(yield* copy(2, 4));
    assert.strictEqual(yield* commitOf(4), yield* commitOf(2));
    // An existing checkpoint is kept, and a missing source copies nothing.
    assert.isTrue(yield* copy(2, 5));
    assert.strictEqual(yield* commitOf(5), existing);
    assert.isFalse(yield* copy(1, 6));
    assert.isFalse(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: ref(6) }));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// A turn leaves most of a project's repositories alone, uncommitted work included.
it.effect("copies a checkpoint only while a capture would record the same files", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-unchanged-" });
    const { git, checkpointRef, checkpoints } = yield* makeCheckpointFixture(driver, cwd);
    const file = (name: string) => path.join(cwd, name);
    const write = (name: string, content: string) =>
      fileSystem.writeFileString(file(name), content);
    const ref = (ordinal: number) => CheckpointRef.make(`${checkpointRef}/${ordinal}`);
    const commitOf = (ordinal: number) =>
      checkpoints.git(["rev-parse", ref(ordinal)]).pipe(Effect.map((result) => result.stdout));
    const excludePaths = ["nested"];
    const copy = (from: number, options: { readonly excludePaths?: ReadonlyArray<string> }) =>
      driver.checkpoints.copyCheckpointRefIfUnchanged({
        cwd,
        fromCheckpointRef: ref(from),
        toCheckpointRef: ref(from + 1),
        ...options,
      });
    // A file Git ignores but tracks, one it does not track, and a folder with its own checkpoints.
    yield* write(".git/info/exclude", "*.log\n");
    yield* write("tracked.log", "tracked\n");
    yield* git(["add", "--force", "tracked.log"]);
    yield* git(["commit", "-m", "track a log"]);
    yield* write("untracked.txt", "new\n");
    yield* fileSystem.makeDirectory(file("nested"));
    yield* write("nested/file.txt", "nested\n");

    let ordinal = 1;
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(ordinal), excludePaths });
    // After `change` the copy is refused; captured and left alone, it is made, and a capture agrees.
    const refusesAfter = Effect.fnUntraced(function* <E>(
      label: string,
      change: Effect.Effect<unknown, E>,
    ) {
      assert.isTrue(yield* copy(ordinal, { excludePaths }), `before ${label}`);
      assert.strictEqual(yield* commitOf(ordinal + 1), yield* commitOf(ordinal));
      yield* change;
      assert.isFalse(yield* copy(ordinal + 1, { excludePaths }), label);
      assert.isFalse(
        yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: ref(ordinal + 2) }),
      );
      const range = yield* driver.checkpoints.captureCheckpoint({
        cwd,
        checkpointRef: ref(ordinal + 2),
        previousCheckpointRef: ref(ordinal + 1),
        excludePaths,
      });
      assert.isFalse(range?.unchanged, label);
      ordinal += 2;
    });

    // The same size within the same second: only the content tells.
    yield* refusesAfter("an edit", write("file.txt", "unstageD\n"));
    yield* refusesAfter("a new file", write("added.txt", "added\n"));
    yield* refusesAfter("a deleted file", fileSystem.remove(file("tracked.log")));
    // Status lists neither: Git ignores the one, and the other is in the index it reads.
    yield* refusesAfter("an ignored file HEAD tracks coming back", write("tracked.log", "back\n"));
    yield* refusesAfter(
      "a captured file becoming ignored",
      write(".git/info/exclude", "*.log\nuntracked.txt\n"),
    );
    yield* refusesAfter("an ignored file being staged", git(["add", "--force", "untracked.txt"]));
    assert.isTrue(yield* copy(ordinal, { excludePaths }));
    // Git hashes a file whose stat is unchanged by the rules it was first hashed under.
    yield* git(["config", "core.autocrlf", "input"]);
    assert.isFalse(yield* copy(ordinal, { excludePaths }));
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(ordinal), excludePaths });

    // The folder with its own checkpoints is another capture's to watch.
    yield* write("nested/file.txt", "edited\n");
    assert.isTrue(yield* copy(ordinal, { excludePaths }));
    assert.isFalse(yield* copy(ordinal, {}));
    // A commit of the same files still moves HEAD, which a checkpoint records.
    yield* git(["add", "--all", "--", ".", ":(exclude)nested"]);
    yield* git(["commit", "-m", "commit the work"]);
    assert.isFalse(yield* copy(ordinal, { excludePaths }));
    // Nothing to compare with: a checkpoint that is absent, and one whose index is gone.
    assert.isFalse(yield* copy(ordinal + 10, { excludePaths }));
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(ordinal), excludePaths });
    yield* fileSystem.remove(path.join(checkpoints.repoDir, "t3-checkpoint-indexes"), {
      recursive: true,
    });
    assert.isFalse(yield* copy(ordinal, { excludePaths }));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// The real VCS process, spawning `command` wherever the driver runs git.
const vcsProcessSpawning = (command: string) =>
  Layer.effect(
    VcsProcess.VcsProcess,
    Effect.map(VcsProcess.make, (vcsProcess) =>
      VcsProcess.VcsProcess.of({ run: (input) => vcsProcess.run({ ...input, command }) }),
    ),
  ).pipe(
    Layer.provide(ProcessRunner.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

it.effect("GitVcsDriver treats a missing git executable as outside any repository", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-missing-git-" });
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provide(vcsProcessSpawning(path.join(cwd, "git"))),
    );

    assert.strictEqual(yield* driver.isInsideWorkTree(cwd), false);
    assert.strictEqual(yield* driver.detectRepository(cwd), null);
  }).pipe(Effect.scoped, Effect.provide(layerServerConfigOnNode)),
);

it.effect("GitVcsDriver reports no repository for a deleted cwd or a bare repository", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-no-work-tree-" });
    const bare = path.join(root, "bare.git");
    yield* fileSystem.makeDirectory(bare);
    yield* runGit(bare, ["init", "--bare"]);
    const driver = yield* GitVcsDriver.makeVcsDriverShape();

    for (const cwd of [path.join(root, "deleted"), bare]) {
      assert.equal(yield* driver.isInsideWorkTree(cwd), false, cwd);
      assert.equal(yield* driver.detectRepository(cwd), null, cwd);
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// Git output CI's Git version cannot produce with a real repository.
it.effect("GitVcsDriver fails a checkpoint ref lookup when git cannot read its object", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-unreadable-ref-" });
    yield* runGit(cwd, ["init"]);
    const process = yield* VcsProcess.VcsProcess;
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) =>
          input.args.includes("--verify")
            ? process.run(input).pipe(
                Effect.map((result) => ({
                  ...result,
                  exitCode: 1,
                  stdout: "",
                  stderr: "error: unable to open loose object 0733271782d6: Permission denied\n",
                })),
              )
            : process.run(input),
      }),
    );
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/unreadable/0");

    const exit = yield* Effect.exit(driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef }));
    assert.isTrue(Exit.isFailure(exit), "an unreadable checkpoint object is not an absent ref");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("GitVcsDriver reads an absent checkpoint ref as absent despite a Git warning", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-git-warning-" });
    yield* runGit(cwd, ["init"]);
    // Valid legacy config that makes every Git command print a deprecation warning.
    yield* runGit(cwd, ["config", "core.fsyncObjectFiles", "true"]);
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/absent/0");

    assert.isFalse(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef }));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

const makeShadowFixture = Effect.fn("makeShadowFixture")(function* (
  initArgs: ReadonlyArray<string> = [],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sandbox = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-shadow-" }),
  );
  const cwd = path.join(sandbox, "repo");
  yield* fs.makeDirectory(cwd);
  const makeDriver = GitVcsDriver.makeVcsDriverShape();
  const driver = yield* makeDriver;
  const git = (args: ReadonlyArray<string>, at = cwd) =>
    driver.execute({ operation: "checkpoint-shadow-test", cwd: at, args });
  const write = (relativePath: string, contents: string, at = cwd) =>
    fs.writeFileString(path.join(at, relativePath), contents);
  yield* git(["init", "-b", "main", ...initArgs]);
  yield* git(["config", "user.name", "Test"]);
  yield* git(["config", "user.email", "test@test.com"]);
  yield* write("file.txt", "initial\n");
  yield* git(["add", "."]);
  yield* git(["commit", "-m", "initial"]);
  const shadow = yield* checkpointRepositoryOf(driver, cwd);
  const shadowGit = shadow.git;
  const listRefs = (run: typeof git) =>
    run(["for-each-ref", "--format=%(refname)", "refs/t3"]).pipe(
      Effect.map((result) => result.stdout.split("\n").filter(Boolean).sort()),
    );
  const userRepoState = Effect.gen(function* () {
    const objects = (yield* git(["count-objects", "-v"])).stdout
      .split("\n")
      .filter((line) => /^(?:count|in-pack|packs):/.test(line));
    const scratch = (yield* fs.readDirectory(path.join(cwd, ".git"))).filter((entry) =>
      entry.startsWith("t3-checkpoint"),
    );
    return { refs: yield* listRefs(git), objects, scratch };
  });
  return {
    fs,
    path,
    cwd,
    makeDriver,
    driver,
    git,
    write,
    shadow,
    shadowGit,
    userRefs: listRefs(git),
    shadowRefs: listRefs(shadowGit),
    userRepoState,
  };
});

it.effect("captures checkpoints into the shadow repository and none into the user's", () =>
  Effect.gen(function* () {
    const f = yield* makeShadowFixture();
    const { cwd } = f;
    const before = yield* f.userRepoState;
    const head = yield* f.driver.checkpoints.resolveCleanHead(cwd);
    assert.isNotNull(head);
    const headRef = CheckpointRef.make("refs/t3/checkpoints/shadow/head");
    yield* f.driver.checkpoints.captureHeadCheckpoint({ cwd, checkpointRef: headRef, head: head! });

    yield* f.write("file.txt", "changed\n");
    yield* f.write("untracked.txt", "new\n");
    const first = CheckpointRef.make("refs/t3/checkpoints/shadow/0");
    const second = CheckpointRef.make("refs/t3/checkpoints/shadow/1");
    yield* f.driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: first });
    yield* f.write("file.txt", "changed again\n");
    const range = yield* f.driver.checkpoints.captureCheckpoint({
      cwd,
      checkpointRef: second,
      previousCheckpointRef: first,
    });
    const copy = CheckpointRef.make("refs/t3/checkpoints/shadow/2");
    assert.isTrue(
      yield* f.driver.checkpoints.copyCheckpointRefIfUnchanged({
        cwd,
        fromCheckpointRef: second,
        toCheckpointRef: copy,
      }),
    );

    assert.deepStrictEqual(yield* f.userRepoState, before);
    assert.deepStrictEqual(yield* f.shadowRefs, [first, second, copy, headRef].sort());
    assert.isFalse(yield* f.fs.exists(f.path.join(f.shadow.objectsDir, "info", "alternates")));
    assert.strictEqual(
      (yield* f.shadowGit(["show", `${second}:file.txt`])).stdout,
      "changed again\n",
    );
    assert.strictEqual((yield* f.shadowGit(["show", `${second}:untracked.txt`])).stdout, "new\n");
    assert.strictEqual(range?.from, (yield* f.shadowGit(["rev-parse", first])).stdout.trim());
    assert.isTrue(yield* f.fs.exists(f.path.join(f.shadow.repoDir, "t3-checkpoint-indexes")));
    for (const checkpointRef of [headRef, first, second, copy]) {
      assert.isTrue(yield* f.driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef }));
    }
    const patch = yield* f.driver.checkpoints.diffCheckpoints({
      cwd,
      fromCheckpointRef: headRef,
      toCheckpointRef: second,
      ignoreWhitespace: false,
    });
    assert.include(patch, "-initial\n+changed again\n");
    assert.include(patch, "+++ b/untracked.txt");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect(
  "reads, diffs, copies, restores and deletes checkpoints left in the user's repository",
  () =>
    Effect.gen(function* () {
      const f = yield* makeShadowFixture();
      const { cwd } = f;
      const legacy = CheckpointRef.make("refs/t3/checkpoints/legacy/0");
      yield* f.write("file.txt", "legacy\n");
      yield* f.write("legacy-only.txt", "legacy\n");
      yield* f.git(["add", "--all"]);
      const legacyTree = (yield* f.git(["write-tree"])).stdout.trim();
      yield* f.git(["reset", "--quiet"]);
      const legacyCommit = (yield* f.git([
        "commit-tree",
        legacyTree,
        "-p",
        "HEAD",
        "-m",
        "legacy",
      ])).stdout.trim();
      yield* f.git(["update-ref", legacy, legacyCommit]);
      assert.deepStrictEqual(yield* f.userRefs, [legacy]);

      assert.isTrue(yield* f.driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: legacy }));
      yield* f.write("file.txt", "shadow\n");
      const current = CheckpointRef.make("refs/t3/checkpoints/legacy/1");
      const range = yield* f.driver.checkpoints.captureCheckpoint({
        cwd,
        checkpointRef: current,
        previousCheckpointRef: legacy,
      });
      assert.strictEqual(range?.from, legacyCommit);
      assert.include(
        yield* f.driver.checkpoints.diffCheckpoints({
          cwd,
          fromCheckpointRef: legacy,
          toCheckpointRef: current,
          ignoreWhitespace: false,
        }),
        "-legacy\n+shadow\n",
      );

      const copy = CheckpointRef.make("refs/t3/checkpoints/legacy-copy/0");
      assert.isTrue(
        yield* f.driver.checkpoints.copyCheckpointRef({
          cwd,
          fromCheckpointRef: legacy,
          toCheckpointRef: copy,
        }),
      );
      assert.strictEqual((yield* f.shadowGit(["rev-parse", copy])).stdout.trim(), legacyCommit);
      assert.deepStrictEqual(yield* f.userRefs, [legacy]);

      yield* f.write("file.txt", "edited\n");
      yield* f.fs.remove(f.path.join(cwd, "legacy-only.txt"));
      assert.isTrue(
        yield* f.driver.checkpoints.restoreCheckpoint({
          cwd,
          checkpointRef: legacy,
          fallbackToHead: false,
        }),
      );
      assert.strictEqual(yield* f.fs.readFileString(f.path.join(cwd, "file.txt")), "legacy\n");
      assert.strictEqual(
        yield* f.fs.readFileString(f.path.join(cwd, "legacy-only.txt")),
        "legacy\n",
      );

      yield* f.driver.checkpoints.deleteCheckpointRefs({
        cwd,
        checkpointRefs: [legacy, current, copy],
      });
      assert.deepStrictEqual(yield* f.userRefs, []);
      assert.deepStrictEqual(yield* f.shadowRefs, []);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("deletes the checkpoints beside one whose ref lock is held", () =>
  Effect.gen(function* () {
    const f = yield* makeShadowFixture();
    const { cwd } = f;
    const legacy = [0, 1].map((n) => CheckpointRef.make(`refs/t3/checkpoints/legacy/${n}`));
    for (const ref of legacy) yield* f.git(["update-ref", ref, "HEAD"]);
    const shadow = [0, 1].map((n) => CheckpointRef.make(`refs/t3/checkpoints/shadow/${n}`));
    for (const checkpointRef of shadow) {
      yield* f.driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    }
    for (const lock of [
      f.path.join(cwd, ".git", `${legacy[0]}.lock`),
      f.path.join(f.shadow.repoDir, `${shadow[0]}.lock`),
    ]) {
      yield* f.fs.makeDirectory(f.path.dirname(lock), { recursive: true });
      yield* f.fs.writeFileString(lock, "");
    }
    yield* f.driver.checkpoints.deleteCheckpointRefs({
      cwd,
      checkpointRefs: [...legacy, ...shadow],
    });
    assert.deepStrictEqual(yield* f.userRefs, [legacy[0]!]);
    assert.deepStrictEqual(yield* f.shadowRefs, [shadow[0]!]);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("copies no checkpoint over one of the same name left in the user's repository", () =>
  Effect.gen(function* () {
    const f = yield* makeShadowFixture();
    const { cwd } = f;
    const destination = CheckpointRef.make("refs/t3/checkpoints/legacy/1");
    yield* f.write("file.txt", "legacy\n");
    yield* f.git(["add", "file.txt"]);
    const legacyTree = (yield* f.git(["write-tree"])).stdout.trim();
    yield* f.git(["reset", "--quiet"]);
    const legacyCommit = (yield* f.git([
      "commit-tree",
      legacyTree,
      "-p",
      "HEAD",
      "-m",
      "legacy",
    ])).stdout.trim();
    yield* f.git(["update-ref", destination, legacyCommit]);
    yield* f.write("file.txt", "shadow\n");
    const source = CheckpointRef.make("refs/t3/checkpoints/legacy/0");
    yield* f.driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: source });

    assert.isTrue(
      yield* f.driver.checkpoints.copyCheckpointRef({
        cwd,
        fromCheckpointRef: source,
        toCheckpointRef: destination,
      }),
    );
    assert.deepStrictEqual(yield* f.shadowRefs, [source]);
    assert.isTrue(
      yield* f.driver.checkpoints.restoreCheckpoint({
        cwd,
        checkpointRef: destination,
        fallbackToHead: false,
      }),
    );
    assert.strictEqual(yield* f.fs.readFileString(f.path.join(cwd, "file.txt")), "legacy\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("restores a shadow checkpoint into a linked worktree's own index and files", () =>
  Effect.gen(function* () {
    const f = yield* makeShadowFixture();
    const worktree = f.path.join(f.path.dirname(f.cwd), "linked");
    yield* f.git(["worktree", "add", "-b", "linked", worktree]);
    yield* f.write("file.txt", "checkpointed\n", worktree);
    yield* f.git(["add", "file.txt"], worktree);
    yield* f.write("new.txt", "new\n", worktree);
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/linked/0");
    yield* f.driver.checkpoints.captureCheckpoint({ cwd: worktree, checkpointRef });

    yield* f.write("file.txt", "later\n", worktree);
    yield* f.fs.remove(f.path.join(worktree, "new.txt"));
    yield* f.write("stray.txt", "stray\n", worktree);
    assert.isTrue(
      yield* f.driver.checkpoints.restoreCheckpoint({
        cwd: worktree,
        checkpointRef,
        fallbackToHead: false,
      }),
    );

    assert.strictEqual(
      yield* f.fs.readFileString(f.path.join(worktree, "file.txt")),
      "checkpointed\n",
    );
    assert.strictEqual(yield* f.fs.readFileString(f.path.join(worktree, "new.txt")), "new\n");
    assert.isFalse(yield* f.fs.exists(f.path.join(worktree, "stray.txt")));
    assert.strictEqual(
      (yield* f.git(["status", "--porcelain"], worktree)).stdout,
      " M file.txt\n?? new.txt\n",
    );
    assert.deepStrictEqual(yield* f.shadowRefs, [checkpointRef]);
    assert.deepStrictEqual(yield* f.userRefs, []);
    assert.isFalse(yield* f.fs.exists(f.path.join(f.cwd, ".git", "refs", "t3")));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect(
  "keeps clean, dirty and copied checkpoints restorable after the repository prunes their objects",
  () =>
    Effect.gen(function* () {
      const f = yield* makeShadowFixture();
      const { cwd } = f;
      const head = (yield* f.git(["rev-parse", "HEAD"])).stdout.trim();
      const initialBlob = (yield* f.git(["rev-parse", "HEAD:file.txt"])).stdout.trim();
      const clean = CheckpointRef.make("refs/t3/checkpoints/pruned/0");
      yield* f.driver.checkpoints.captureHeadCheckpoint({ cwd, checkpointRef: clean, head });
      yield* f.write("file.txt", "dirty\n");
      yield* f.write("untracked.txt", "untracked\n");
      const dirty = CheckpointRef.make("refs/t3/checkpoints/pruned/1");
      yield* f.driver.checkpoints.captureCheckpoint({
        cwd,
        checkpointRef: dirty,
        previousCheckpointRef: clean,
      });
      const legacy = CheckpointRef.make("refs/t3/checkpoints/legacy/0");
      yield* f.write("legacy.txt", "legacy\n");
      yield* f.git(["add", "legacy.txt"]);
      const legacyTree = (yield* f.git(["write-tree"])).stdout.trim();
      yield* f.git(["reset", "--quiet"]);
      const legacyCommit = (yield* f.git([
        "commit-tree",
        legacyTree,
        "-p",
        "HEAD",
        "-m",
        "legacy",
      ])).stdout.trim();
      yield* f.git(["update-ref", legacy, legacyCommit]);
      const copied = CheckpointRef.make("refs/t3/checkpoints/pruned/2");
      assert.isTrue(
        yield* f.driver.checkpoints.copyCheckpointRef({
          cwd,
          fromCheckpointRef: legacy,
          toCheckpointRef: copied,
        }),
      );
      yield* f.git(["update-ref", "-d", legacy]);

      yield* f.git(["checkout", "--quiet", "--orphan", "rewritten"]);
      yield* f.git(["read-tree", "--empty"]);
      yield* f.write("rewritten.txt", "rewritten\n");
      yield* f.git(["add", "rewritten.txt"]);
      yield* f.git(["commit", "--quiet", "-m", "rewritten"]);
      yield* f.git(["branch", "-D", "main"]);
      yield* f.git(["reflog", "expire", "--expire=now", "--all"]);
      yield* f.git(["gc", "--quiet", "--prune=now"]);
      for (const oid of [head, initialBlob, legacyCommit]) {
        const present = yield* f.driver.execute({
          operation: "checkpoint-shadow-test",
          cwd,
          args: ["cat-file", "-e", oid],
          allowNonZeroExit: true,
        });
        assert.notStrictEqual(present.exitCode, 0);
      }

      const files = Effect.gen(function* () {
        const names = (yield* f.fs.readDirectory(cwd)).filter((name) => name !== ".git");
        const contents: Record<string, string> = {};
        for (const name of names)
          contents[name] = yield* f.fs.readFileString(f.path.join(cwd, name));
        return contents;
      });
      for (const [checkpointRef, expected] of [
        [clean, { "file.txt": "initial\n" }],
        [dirty, { "file.txt": "dirty\n", "untracked.txt": "untracked\n" }],
        [copied, { "file.txt": "initial\n", "legacy.txt": "legacy\n" }],
      ] as const) {
        assert.isTrue(yield* f.driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef }));
        assert.isTrue(
          yield* f.driver.checkpoints.restoreCheckpoint({
            cwd,
            checkpointRef,
            fallbackToHead: false,
          }),
        );
        assert.deepStrictEqual(yield* files, expected);
      }
      assert.include(
        yield* f.driver.checkpoints.diffCheckpoints({
          cwd,
          fromCheckpointRef: clean,
          toCheckpointRef: dirty,
          ignoreWhitespace: false,
        }),
        "-initial\n+dirty\n",
      );
      yield* f.shadowGit(["fsck", "--full", "--no-dangling"]);
      yield* f.shadowGit(["gc", "--quiet", "--prune=now"]);
      yield* f.shadowGit(["fsck", "--full", "--no-dangling"]);
      assert.deepStrictEqual(yield* f.shadowRefs, [clean, dirty, copied]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("keeps a shallow clone's checkpoints intact after the clone is unshallowed", () =>
  Effect.gen(function* () {
    const f = yield* makeShadowFixture();
    yield* f.write("file.txt", "second\n");
    yield* f.git(["commit", "--quiet", "-am", "second"]);
    const clone = f.path.join(f.path.dirname(f.cwd), "clone");
    yield* f.git(["clone", "--quiet", "--depth", "1", `file://${f.cwd}`, clone]);
    const head = (yield* f.git(["rev-parse", "HEAD"], clone)).stdout.trim();
    const shadow = yield* checkpointRepositoryOf(f.driver, clone);
    const clean = CheckpointRef.make("refs/t3/checkpoints/shallow/0");
    yield* f.driver.checkpoints.captureHeadCheckpoint({ cwd: clone, checkpointRef: clean, head });
    yield* f.write("file.txt", "dirty\n", clone);
    const dirty = CheckpointRef.make("refs/t3/checkpoints/shallow/1");
    yield* f.driver.checkpoints.captureCheckpoint({ cwd: clone, checkpointRef: dirty });
    assert.strictEqual(
      yield* f.fs.readFileString(f.path.join(shadow.repoDir, "shallow")),
      `${head}\n`,
    );
    yield* shadow.git(["gc", "--quiet", "--prune=now"]);

    yield* f.git(["fetch", "--quiet", "--unshallow"], clone);
    yield* shadow.git(["gc", "--quiet", "--prune=now"]);
    yield* shadow.git(["fsck", "--full", "--no-dangling"]);
    assert.isTrue(
      yield* f.driver.checkpoints.restoreCheckpoint({
        cwd: clone,
        checkpointRef: dirty,
        fallbackToHead: false,
      }),
    );
    assert.strictEqual(yield* f.fs.readFileString(f.path.join(clone, "file.txt")), "dirty\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("captures, restores and diffs checkpoints of a blobless sparse clone", () =>
  Effect.gen(function* () {
    const f = yield* makeShadowFixture();
    yield* f.fs.makeDirectory(f.path.join(f.cwd, "in"));
    yield* f.fs.makeDirectory(f.path.join(f.cwd, "out"));
    yield* f.write("in/a.txt", "a\n");
    yield* f.write("out/b.txt", "b\n");
    yield* f.git(["add", "."]);
    yield* f.git(["commit", "-m", "folders"]);
    yield* f.git(["config", "uploadpack.allowFilter", "true"]);
    const clone = f.path.join(f.path.dirname(f.cwd), "partial");
    yield* f.git(["clone", "--quiet", "--filter=blob:none", "--sparse", `file://${f.cwd}`, clone]);
    yield* f.git(["sparse-checkout", "set", "in"], clone);
    const outside = (yield* f.git(["rev-parse", "HEAD:out/b.txt"])).stdout.trim();
    const fetched = yield* f.driver.execute({
      operation: "checkpoint-shadow-test",
      cwd: clone,
      args: ["cat-file", "-e", outside],
      env: { GIT_NO_LAZY_FETCH: "1" },
      allowNonZeroExit: true,
    });
    assert.notStrictEqual(fetched.exitCode, 0);
    const shadow = yield* checkpointRepositoryOf(f.driver, clone);
    const head = (yield* f.git(["rev-parse", "HEAD"], clone)).stdout.trim();
    const clean = CheckpointRef.make("refs/t3/checkpoints/partial/0");
    yield* f.driver.checkpoints.captureHeadCheckpoint({ cwd: clone, checkpointRef: clean, head });
    yield* f.write("in/a.txt", "dirty\n", clone);
    const dirty = CheckpointRef.make("refs/t3/checkpoints/partial/1");
    yield* f.driver.checkpoints.captureCheckpoint({
      cwd: clone,
      checkpointRef: dirty,
      previousCheckpointRef: clean,
    });

    for (const args of [
      ["gc", "--quiet", "--prune=now"],
      ["fsck", "--full"],
    ]) {
      const result = yield* shadow.git(args);
      assert.strictEqual(result.exitCode, 0);
      assert.strictEqual(result.stderr, "");
    }
    assert.include(
      yield* f.driver.checkpoints.diffCheckpoints({
        cwd: clone,
        fromCheckpointRef: clean,
        toCheckpointRef: dirty,
        ignoreWhitespace: false,
      }),
      "-a\n+dirty\n",
    );
    for (const [checkpointRef, expected] of [
      [clean, "a\n"],
      [dirty, "dirty\n"],
    ] as const) {
      assert.isTrue(
        yield* f.driver.checkpoints.restoreCheckpoint({
          cwd: clone,
          checkpointRef,
          fallbackToHead: false,
        }),
      );
      assert.strictEqual(yield* f.fs.readFileString(f.path.join(clone, "in", "a.txt")), expected);
      assert.isFalse(yield* f.fs.exists(f.path.join(clone, "out")));
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("lets gc prune an expired dirty checkpoint of a blobless sparse clone", () =>
  Effect.gen(function* () {
    const f = yield* makeShadowFixture();
    yield* f.fs.makeDirectory(f.path.join(f.cwd, "in"));
    yield* f.fs.makeDirectory(f.path.join(f.cwd, "out"));
    yield* f.write("in/a.txt", "a\n");
    yield* f.write("out/b.txt", "b\n");
    yield* f.git(["add", "."]);
    yield* f.git(["commit", "-m", "folders"]);
    yield* f.git(["config", "uploadpack.allowFilter", "true"]);
    const clone = f.path.join(f.path.dirname(f.cwd), "partial");
    yield* f.git(["clone", "--quiet", "--filter=blob:none", "--sparse", `file://${f.cwd}`, clone]);
    yield* f.git(["sparse-checkout", "set", "in"], clone);
    const shadow = yield* checkpointRepositoryOf(f.driver, clone);
    yield* f.write("in/a.txt", "dirty\n", clone);
    yield* f.fs.makeDirectory(f.path.join(clone, "out"));
    yield* f.write("out/new.txt", "beside a never-fetched file\n", clone);
    const dirty = CheckpointRef.make("refs/t3/checkpoints/partial/0");
    yield* f.driver.checkpoints.captureCheckpoint({ cwd: clone, checkpointRef: dirty });
    const offline = (args: ReadonlyArray<string>) =>
      f.driver.execute({
        operation: "checkpoint-shadow-test",
        cwd: shadow.repoDir,
        args: [...CheckpointShadowRepo.gitDirArgs(shadow.repoDir), ...args],
        env: { GIT_NO_LAZY_FETCH: "1" },
        allowNonZeroExit: true,
      });
    yield* shadow.git(["gc", "--quiet", "--prune=now"]);
    assert.deepStrictEqual(
      yield* Effect.forEach([`${dirty}:in/a.txt`, `${dirty}:out/new.txt`], (spec) =>
        offline(["cat-file", "-p", spec]).pipe(Effect.map((result) => result.stdout)),
      ),
      ["dirty\n", "beside a never-fetched file\n"],
    );
    const commit = (yield* shadow.git(["rev-parse", dirty])).stdout.trim();
    const blob = (yield* shadow.git(["rev-parse", `${dirty}:in/a.txt`])).stdout.trim();

    yield* shadow.git(["update-ref", "-d", dirty]);
    yield* shadow.git(["gc", "--quiet", "--prune=now"]);
    yield* shadow.git(["fsck", "--full"]);
    for (const oid of [commit, blob]) {
      assert.notStrictEqual((yield* offline(["cat-file", "-e", oid])).exitCode, 0);
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("keeps a SHA-256 repository's checkpoints in a SHA-256 shadow repository", () =>
  Effect.gen(function* () {
    const f = yield* makeShadowFixture(["--object-format=sha256"]);
    yield* f.write("file.txt", "changed\n");
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/sha256/0");
    yield* f.driver.checkpoints.captureCheckpoint({ cwd: f.cwd, checkpointRef });
    assert.strictEqual(
      (yield* f.shadowGit(["rev-parse", "--show-object-format"])).stdout.trim(),
      "sha256",
    );
    assert.strictEqual(
      (yield* f.shadowGit(["show", `${checkpointRef}:file.txt`])).stdout,
      "changed\n",
    );
    assert.deepStrictEqual(yield* f.userRefs, []);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("restores a sparse linked worktree without adding objects to its repository", () =>
  Effect.gen(function* () {
    const f = yield* makeShadowFixture();
    yield* f.fs.makeDirectory(f.path.join(f.cwd, "in"));
    yield* f.fs.makeDirectory(f.path.join(f.cwd, "out"));
    yield* f.write("in/a.txt", "a\n");
    yield* f.write("out/b.txt", "b\n");
    yield* f.git(["add", "."]);
    yield* f.git(["commit", "-m", "folders"]);
    const worktree = f.path.join(f.path.dirname(f.cwd), "sparse");
    yield* f.git(["worktree", "add", "-b", "sparse", worktree]);
    yield* f.git(["sparse-checkout", "set", "--cone", "--sparse-index", "in"], worktree);
    yield* f.write("in/a.txt", "checkpointed\n", worktree);
    yield* f.write("in/new.txt", "new\n", worktree);
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/sparse/0");
    yield* f.driver.checkpoints.captureCheckpoint({ cwd: worktree, checkpointRef });
    yield* f.write("out/b.txt", "moved on\n");
    yield* f.git(["commit", "-am", "outside the cone"]);
    yield* f.git(["merge", "--ff-only", "main"], worktree);
    yield* f.write("in/a.txt", "later\n", worktree);
    yield* f.fs.remove(f.path.join(worktree, "in", "new.txt"));

    const before = yield* f.userRepoState;
    assert.isTrue(
      yield* f.driver.checkpoints.restoreCheckpoint({
        cwd: worktree,
        checkpointRef,
        fallbackToHead: false,
      }),
    );
    assert.deepStrictEqual(yield* f.userRepoState, before);
    assert.strictEqual(
      yield* f.fs.readFileString(f.path.join(worktree, "in", "a.txt")),
      "checkpointed\n",
    );
    assert.strictEqual(yield* f.fs.readFileString(f.path.join(worktree, "in", "new.txt")), "new\n");
    assert.strictEqual(yield* f.fs.readFileString(f.path.join(worktree, "out", "b.txt")), "b\n");
    assert.strictEqual(
      (yield* f.git(["status", "--porcelain"], worktree)).stdout,
      " M in/a.txt\n M out/b.txt\n?? in/new.txt\n",
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("keeps a SHA-1 repository's checkpoints in SHA-1 when Git defaults to SHA-256", () =>
  Effect.gen(function* () {
    const f = yield* makeShadowFixture();
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "init.defaultObjectFormat");
    vi.stubEnv("GIT_CONFIG_VALUE_0", "sha256");
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    yield* f.write("file.txt", "changed\n");
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/sha1/0");
    yield* f.driver.checkpoints.captureCheckpoint({ cwd: f.cwd, checkpointRef });
    assert.strictEqual(
      (yield* f.shadowGit(["rev-parse", "--show-object-format"])).stdout.trim(),
      "sha1",
    );
    assert.strictEqual(
      (yield* f.shadowGit(["show", `${checkpointRef}:file.txt`])).stdout,
      "changed\n",
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

const gitCommandCount = (operation: string, outcome: string) =>
  Metric.value(
    Metric.withAttributes(gitCommandsTotal, [
      ["operation", operation],
      ["outcome", outcome],
    ]),
  ).pipe(Effect.map((state) => state.count));

const gitCommandTiming = (operation: string) =>
  Metric.value(Metric.withAttributes(gitCommandDuration, [["operation", operation]]));

// Keep VcsProcess's exit classification; replace only the subprocess and its clock.
const makeMeteredDriver = Effect.fn("test.makeMeteredDriver")(function* (exitCode: number) {
  const process = yield* VcsProcess.make.pipe(
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: () =>
        TestClock.adjust("250 millis").pipe(
          Effect.as({
            code: ChildProcessSpawner.ExitCode(exitCode),
            stdout: "git output",
            stderr: exitCode === 0 ? "" : "fatal: test failure",
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          }),
        ),
    }),
  );
  return yield* GitVcsDriver.makeVcsDriverShape().pipe(
    Effect.provideService(VcsProcess.VcsProcess, process),
  );
});

it.effect("prepared targeted restore updates only changed paths and cleans empty dirs safely", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const commands: Array<ReadonlyArray<string>> = [];
    let recording = false;
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          if (recording) commands.push(input.args);
          return liveProcess.run(input);
        },
      }),
    );
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-targeted-restore-" });
    const git = (args: ReadonlyArray<string>) => driver.execute({ operation: "test", cwd, args });
    yield* git(["init"]);
    yield* git(["config", "core.eol", "lf"]);
    yield* git(["config", "user.email", "test@test.com"]);
    yield* git(["config", "user.name", "Test"]);
    yield* fileSystem.writeFileString(path.join(cwd, "keep.txt"), "original\n");
    yield* fileSystem.writeFileString(path.join(cwd, "deleted.txt"), "bring back\n");
    yield* fileSystem.writeFileString(path.join(cwd, "endings.txt"), "one\ntwo\n");
    yield* fileSystem.writeFileString(path.join(cwd, "edited-before.txt"), "committed\n");
    yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "ignored.txt\n");
    yield* fileSystem.makeDirectory(path.join(cwd, "excluded"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(cwd, "excluded", "stay.txt"), "initial\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "initial"]);
    yield* fileSystem.writeFileString(path.join(cwd, "draft.txt"), "untracked draft\n");
    yield* fileSystem.writeFileString(path.join(cwd, "note.txt"), "untracked note\n");
    yield* fileSystem.writeFileString(
      path.join(cwd, ".git", "info", "attributes"),
      "* text=auto\n",
    );
    yield* fileSystem.writeFileString(path.join(cwd, "loose.txt"), "loose\n");
    const untouched = ["edited-before.txt", "added-before.txt"];
    for (const file of untouched) {
      yield* fileSystem.writeFileString(path.join(cwd, file), "one\r\ntwo\n");
    }
    const assertUntouched = Effect.forEach(untouched, (file) =>
      Effect.map(fileSystem.readFileString(path.join(cwd, file)), (contents) =>
        assert.strictEqual(contents, "one\r\ntwo\n", file),
      ),
    );

    // Same size and times as the file it replaces, like a copy on Windows: Git's stat check misses it.
    const writeSameStat = Effect.fnUntraced(function* (contents: string) {
      yield* fileSystem.writeFileString(path.join(cwd, "same-stat.txt"), contents);
      yield* fileSystem.utimes(path.join(cwd, "same-stat.txt"), 1_000_000_000, 1_000_000_000);
    });
    yield* git(["config", "core.trustctime", "false"]);
    yield* writeSameStat("mine\n");

    // Later than every file written so far.
    const capturedAt = 2_000_000_000_000;
    yield* TestClock.setTime(capturedAt);
    const targetRef = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/test/ordinal/0");
    const preRewindRef = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/test/pre-rewind");
    yield* driver.checkpoints.captureCheckpoint({
      cwd,
      checkpointRef: targetRef,
      excludePaths: ["excluded"],
    });

    // Mutate workspace: modify tracked, delete tracked, add untracked in subdir, add empty dir,
    // add ignored file, and modify excluded folder.
    yield* fileSystem.writeFileString(path.join(cwd, "keep.txt"), "edited\n");
    yield* fileSystem.remove(path.join(cwd, "deleted.txt"));
    yield* fileSystem.writeFileString(path.join(cwd, "draft.txt"), "edited draft\n");
    yield* fileSystem.remove(path.join(cwd, "note.txt"));
    // Line-ending edits keep their blob, so only the files on disk show them.
    yield* fileSystem.writeFileString(path.join(cwd, "endings.txt"), "one\r\ntwo\r\n");
    yield* fileSystem.writeFileString(path.join(cwd, "loose.txt"), "loose\r\n");
    for (const file of ["endings.txt", "loose.txt"]) {
      yield* fileSystem.utimes(path.join(cwd, file), capturedAt / 1000, capturedAt / 1000);
    }
    yield* writeSameStat("turn\n");
    yield* fileSystem.makeDirectory(path.join(cwd, "added", "sub"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(cwd, "added", "sub", "new.txt"), "remove me\n");
    yield* fileSystem.makeDirectory(path.join(cwd, "empty-dir", "inner"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(cwd, "ignored.txt"), "keep ignored\n");
    yield* fileSystem.writeFileString(path.join(cwd, "excluded", "stay.txt"), "keep excluded\n");

    const { prepared } = yield* Effect.all(
      {
        captured: driver.checkpoints.captureCheckpoint({
          cwd,
          checkpointRef: preRewindRef,
          excludePaths: ["excluded"],
        }),
        prepared: driver.checkpoints.prepareRestore!({
          cwd,
          checkpointRef: targetRef,
          excludePaths: ["excluded"],
        }),
      },
      { concurrency: "unbounded" },
    );
    assert.isDefined(prepared);

    commands.length = 0;
    recording = true;
    assert.isTrue(
      yield* driver.checkpoints.restoreCheckpoint({
        cwd,
        checkpointRef: targetRef,
        fallbackToHead: false,
        excludePaths: ["excluded"],
        currentCheckpointRef: preRewindRef,
        prepared,
      }),
    );
    recording = false;

    assert.strictEqual(yield* fileSystem.readFileString(path.join(cwd, "keep.txt")), "original\n");
    assert.strictEqual(
      yield* fileSystem.readFileString(path.join(cwd, "deleted.txt")),
      "bring back\n",
    );
    assert.strictEqual(
      yield* fileSystem.readFileString(path.join(cwd, "draft.txt")),
      "untracked draft\n",
    );
    assert.strictEqual(
      yield* fileSystem.readFileString(path.join(cwd, "note.txt")),
      "untracked note\n",
    );
    assert.strictEqual(
      yield* fileSystem.readFileString(path.join(cwd, "endings.txt")),
      "one\ntwo\n",
    );
    assert.strictEqual(yield* fileSystem.readFileString(path.join(cwd, "loose.txt")), "loose\n");
    assert.strictEqual(yield* fileSystem.readFileString(path.join(cwd, "same-stat.txt")), "mine\n");
    yield* assertUntouched;
    assert.isFalse(yield* fileSystem.exists(path.join(cwd, "added")));
    assert.isFalse(yield* fileSystem.exists(path.join(cwd, "empty-dir")));
    assert.strictEqual(
      yield* fileSystem.readFileString(path.join(cwd, "ignored.txt")),
      "keep ignored\n",
    );
    assert.strictEqual(
      yield* fileSystem.readFileString(path.join(cwd, "excluded", "stay.txt")),
      "keep excluded\n",
    );
    // Proves the targeted path ran: a full restore passes `.` as its pathspec and cleans.
    assert.isFalse(commands.some((args) => args.includes("clean")));
    assert.isFalse(
      commands.some((args) => args.includes("restore") && !args.includes("--pathspec-from-file=-")),
    );

    // Staging goes back too, including a name that starts with a multi-byte character.
    yield* fileSystem.writeFileString(path.join(cwd, "日本語.md"), "staged\n");
    yield* git(["add", "日本語.md"]);
    const folder = { cwd, excludePaths: ["excluded"] };
    yield* driver.checkpoints.captureCheckpoint({ ...folder, checkpointRef: preRewindRef });
    const stagedPrepared = yield* driver.checkpoints.prepareRestore!({
      ...folder,
      checkpointRef: targetRef,
    });
    assert.isDefined(stagedPrepared);
    yield* driver.checkpoints.restoreCheckpoint({
      ...folder,
      checkpointRef: targetRef,
      currentCheckpointRef: preRewindRef,
      prepared: stagedPrepared,
    });
    const stagedAfter = yield* git(["diff", "--cached", "--name-only"]);
    assert.strictEqual(stagedAfter.stdout, "");
    assert.isFalse(yield* fileSystem.exists(path.join(cwd, "日本語.md")));

    assert.isTrue(
      yield* driver.checkpoints.restoreCheckpoint({ ...folder, checkpointRef: targetRef }),
    );
    yield* assertUntouched;
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect(
  "prepared targeted restore falls back safely for gitignore, case renames, D/F swaps, and index.lock",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-targeted-fallback-" });
      const git = (args: ReadonlyArray<string>) => driver.execute({ operation: "test", cwd, args });
      yield* git(["init"]);
      yield* git(["config", "user.email", "test@test.com"]);
      yield* git(["config", "user.name", "Test"]);
      yield* git(["config", "core.ignoreCase", "true"]);
      yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "always-ignored.txt\n");
      yield* fileSystem.makeDirectory(path.join(cwd, "Components"));
      yield* fileSystem.writeFileString(path.join(cwd, "Components", "Button.tsx"), "button\n");
      yield* fileSystem.writeFileString(path.join(cwd, "swap"), "file-version\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "initial"]);

      const targetRef = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/fb/ordinal/0");
      const preRewindRef = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/fb/pre-rewind");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: targetRef });

      const prepareAndRestore = Effect.gen(function* () {
        const { prepared } = yield* Effect.all(
          {
            captured: driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: preRewindRef }),
            prepared: driver.checkpoints.prepareRestore!({ cwd, checkpointRef: targetRef }),
          },
          { concurrency: "unbounded" },
        );
        return yield* driver.checkpoints.restoreCheckpoint({
          cwd,
          checkpointRef: targetRef,
          fallbackToHead: false,
          currentCheckpointRef: preRewindRef,
          ...(prepared === undefined ? {} : { prepared }),
        });
      });

      // 1. Modified tracked .gitignore hiding a newly created untracked file.
      yield* fileSystem.writeFileString(
        path.join(cwd, ".gitignore"),
        "always-ignored.txt\n*.tmp\n",
      );
      yield* fileSystem.writeFileString(path.join(cwd, "hidden.tmp"), "remove after restore\n");
      assert.isTrue(yield* prepareAndRestore);
      assert.isFalse(yield* fileSystem.exists(path.join(cwd, "hidden.tmp")));

      // 2. Case-only rename on core.ignoreCase=true.
      yield* git(["mv", "Components", "renaming"]);
      yield* git(["mv", "renaming", "components"]);
      yield* git(["commit", "-m", "lowercase"]);
      assert.isTrue(yield* prepareAndRestore);
      assert.isTrue(yield* fileSystem.exists(path.join(cwd, "Components", "Button.tsx")));
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(cwd, "Components", "Button.tsx")),
        "button\n",
      );

      // 3. Directory/file replacement conflict.
      yield* fileSystem.remove(path.join(cwd, "swap"));
      yield* fileSystem.makeDirectory(path.join(cwd, "swap"));
      yield* fileSystem.writeFileString(path.join(cwd, "swap", "child.txt"), "dir-version\n");
      assert.isTrue(yield* prepareAndRestore);
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(cwd, "swap")),
        "file-version\n",
      );

      // 4. Held index.lock must fail via Git rather than mutating files on the targeted path.
      yield* fileSystem.writeFileString(path.join(cwd, "swap"), "edited\n");
      const lockPath = path.join(cwd, ".git", "index.lock");
      yield* fileSystem.writeFileString(lockPath, "");
      const lockedError = yield* prepareAndRestore.pipe(Effect.flip);
      assert.strictEqual(lockedError._tag, "VcsProcessExitError");
      yield* fileSystem.remove(lockPath, { force: true });

      // 5. Unreadable modified file forces `--ignore-errors` recovery capture, which must fall back.
      const platform = yield* HostProcess.Platform;
      if (platform !== "win32" && process.getuid?.() !== 0) {
        const swapPath = path.join(cwd, "swap");
        yield* fileSystem.writeFileString(swapPath, "unreadable-edit\n");
        yield* fileSystem.chmod(swapPath, 0o000);
        yield* prepareAndRestore.pipe(
          Effect.ensuring(fileSystem.chmod(swapPath, 0o644).pipe(Effect.ignore)),
        );
        assert.strictEqual(yield* fileSystem.readFileString(swapPath), "file-version\n");
      }

      // 6. A global ignore file inside the workspace hides files until it is removed.
      yield* git(["config", "core.excludesFile", path.join(cwd, "local-excludes")]);
      yield* fileSystem.writeFileString(path.join(cwd, "local-excludes"), "*.tmp\n");
      yield* fileSystem.writeFileString(path.join(cwd, "hidden.tmp"), "remove after restore\n");
      assert.isTrue(yield* prepareAndRestore);
      assert.isFalse(yield* fileSystem.exists(path.join(cwd, "local-excludes")));
      assert.isFalse(yield* fileSystem.exists(path.join(cwd, "hidden.tmp")));

      // 7. Empty nested workspace where `git clean -dn -- .` emits `Would remove ./` must stay intact.
      const nestedCwd = path.join(cwd, "nested-empty");
      yield* fileSystem.makeDirectory(nestedCwd, { recursive: true });
      const nestedTargetRef = CheckpointRef.make(
        "refs/t3/orchestration-v2/checkpoints/fb-nested/ordinal/0",
      );
      const nestedPreRewindRef = CheckpointRef.make(
        "refs/t3/orchestration-v2/checkpoints/fb-nested/pre-rewind",
      );
      yield* fileSystem.writeFileString(path.join(nestedCwd, "inside.txt"), "keep\n");
      yield* driver.checkpoints.captureCheckpoint({
        cwd: nestedCwd,
        checkpointRef: nestedTargetRef,
      });
      yield* fileSystem.remove(path.join(nestedCwd, "inside.txt"));
      const { prepared: nestedPrepared } = yield* Effect.all(
        {
          captured: driver.checkpoints.captureCheckpoint({
            cwd: nestedCwd,
            checkpointRef: nestedPreRewindRef,
          }),
          prepared: driver.checkpoints.prepareRestore!({
            cwd: nestedCwd,
            checkpointRef: nestedTargetRef,
          }),
        },
        { concurrency: "unbounded" },
      );
      assert.isTrue(
        yield* driver.checkpoints.restoreCheckpoint({
          cwd: nestedCwd,
          checkpointRef: nestedTargetRef,
          fallbackToHead: false,
          currentCheckpointRef: nestedPreRewindRef,
          ...(nestedPrepared === undefined ? {} : { prepared: nestedPrepared }),
        }),
      );
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(nestedCwd, "inside.txt")),
        "keep\n",
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([
  { link: "newer", capturedAt: 946_684_800_000 },
  { link: "older", capturedAt: 4_102_444_800_000 },
])(
  "prepared restore treats a folder link $link than the checkpoint by its age",
  ({ link, capturedAt }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveProcess = yield* VcsProcess.VcsProcess;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) =>
            liveProcess.run({
              ...input,
              // Git for Windows looks through a junction here. Git elsewhere refuses to.
              ...(input.args.includes("check-ignore") ? { stdin: "./not-ignored\0" } : {}),
            }),
        }),
      );
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-targeted-link-" });
      const cwd = path.join(root, "repo");
      const skills = path.join(cwd, "skills");
      const shared = path.join(root, "shared");
      yield* fileSystem.makeDirectory(skills, { recursive: true });
      yield* driver.execute({ operation: "test", cwd, args: ["init"] });

      const targetRef = CheckpointRef.make("refs/t3/orchestration-v2/checkpoints/link/ordinal/0");
      const preRewindRef = CheckpointRef.make(
        "refs/t3/orchestration-v2/checkpoints/link/pre-rewind",
      );
      yield* TestClock.setTime(capturedAt);
      // Git outside Windows would replace an older link to write a file below it.
      if (link === "newer") {
        yield* fileSystem.writeFileString(path.join(skills, "review.md"), "project");
      }
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: targetRef });
      yield* fileSystem.writeFileString(path.join(skills, "review.md"), "shared");
      yield* fileSystem.writeFileString(path.join(skills, "deploy.md"), "shared");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: preRewindRef });
      const prepared = yield* driver.checkpoints.prepareRestore!({ cwd, checkpointRef: targetRef });
      assert.isDefined(prepared);
      // Git for Windows lists the files behind a junction by these same paths. Git elsewhere lists
      // the link instead, so the folder becomes one only now, ignored so that its clean keeps it.
      yield* fileSystem.rename(skills, shared);
      yield* Effect.promise(() => NodeFSP.symlink(shared, skills, "junction"));
      yield* fileSystem.writeFileString(path.join(cwd, ".git", "info", "exclude"), "/skills\n");

      assert.isTrue(
        yield* driver.checkpoints.restoreCheckpoint({
          cwd,
          checkpointRef: targetRef,
          currentCheckpointRef: preRewindRef,
          prepared,
        }),
      );
      const read = (...file: Array<string>) => fileSystem.readFileString(path.join(...file));
      assert.strictEqual(yield* read(shared, "deploy.md"), "shared");
      assert.strictEqual(yield* read(shared, "review.md"), "shared");
      assert.strictEqual(yield* read(skills, "review.md"), link === "newer" ? "project" : "shared");
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("GitVcsDriver meters each git command once under its operation", () =>
  Effect.gen(function* () {
    const operation = "GitVcsDriver.checkpoints.resolveHeadCommit";
    const driver = yield* makeMeteredDriver(0);

    const result = yield* driver.execute({ operation, cwd: "/repo", args: ["rev-parse", "HEAD"] });
    yield* driver.execute({ operation, cwd: "/another-repo", args: ["rev-parse", "other-ref"] });

    assert.strictEqual(result.stdout, "git output");
    assert.strictEqual(yield* gitCommandCount(operation, "success"), 2);
    assert.strictEqual(yield* gitCommandCount(operation, "failure"), 0);
    const timing = yield* gitCommandTiming(operation);
    assert.strictEqual(timing.count, 2);
    assert.strictEqual(timing.sum, 500);
  }).pipe(
    Effect.provide(layerServerConfigOnNode),
    Effect.provideService(Metric.MetricRegistry, new Map()),
  ),
);

const countGitObjects = Effect.fn("test.countGitObjects")(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const walk = (dir: string): Effect.Effect<number> =>
    Effect.gen(function* () {
      let count = 0;
      for (const name of yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []))) {
        const full = path.join(dir, name);
        const stat = yield* fs.lstat(full).pipe(Effect.orElseSucceed(() => null));
        if (stat === null) continue;
        if (stat.type === "Directory") count += yield* walk(full);
        else if (stat.type === "File") count++;
      }
      return count;
    });
  return yield* walk(path.join(cwd, ".git", "objects"));
});

it.effect.each(["committed", "unborn"] as const)(
  "checkpoint capture skips churned oversized data on every capture after the first (%s HEAD)",
  (head) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape({
        checkpointNewObjectsMaxBytes: 8_192,
      });
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-budget-" });
      yield* runGit(cwd, ["init", "-b", "main"]);
      yield* runGit(cwd, ["config", "user.email", "test@test.com"]);
      yield* runGit(cwd, ["config", "user.name", "Test"]);
      if (head === "committed") {
        yield* fs.writeFileString(path.join(cwd, "README.md"), "hello\n");
        yield* runGit(cwd, ["add", "."]);
        yield* runGit(cwd, ["commit", "-m", "init"]);
      }
      const cacheFile = path.join(cwd, "cache.bin");
      let state = 0x12345678;
      const writeIncompressible = () => {
        const bytes = new Uint8Array(32_768);
        for (let i = 0; i < bytes.length; i++) {
          state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
          bytes[i] = state >>> 24;
        }
        return fs.writeFile(cacheFile, bytes);
      };
      const ref = (ordinal: number) =>
        CheckpointRef.make(`refs/t3/checkpoints/budget/turn/${ordinal}`);

      // The scope's first checkpoint records a large file; unchanged, it costs nothing again.
      yield* writeIncompressible();
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(0) });
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(1) });
      const objectsBefore = yield* countGitObjects(cwd);

      for (let ordinal = 2; ordinal < 5; ordinal++) {
        yield* writeIncompressible();
        const exit = yield* Effect.exit(
          driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(ordinal) }),
        );
        assert.isTrue(Exit.isFailure(exit));
        if (Exit.isFailure(exit)) {
          const error = Cause.findErrorOption(exit.cause);
          assert.isTrue(Option.isSome(error) && error.value._tag === "VcsCheckpointSizeLimitError");
        }
        assert.isFalse(
          yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: ref(ordinal) }),
        );
      }
      // A refusal is marked without storing anything, also before a first commit.
      const markRef = CheckpointRef.make("refs/t3/checkpoints/budget/refused");
      yield* driver.checkpoints.markCheckpointScope({ cwd, checkpointRef: ref(4), markRef });
      assert.isTrue(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: markRef }));
      assert.strictEqual(yield* countGitObjects(cwd), objectsBefore);

      // A rewind's own snapshot shares the scope and is kept at any size.
      const preRewind = CheckpointRef.make("refs/t3/checkpoints/budget/pre-rewind");
      yield* driver.checkpoints.captureCheckpoint({
        cwd,
        checkpointRef: preRewind,
        anySize: true,
      });
      assert.isTrue(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: preRewind }));
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);
