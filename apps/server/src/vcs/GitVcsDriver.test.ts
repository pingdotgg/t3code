import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";
import * as Metric from "effect/Metric";
import { assert, it } from "@effect/vitest";

import {
  CheckpointRef,
  GitCommandError,
  type VcsError,
  VcsProcessExitError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "../config.ts";
import { gitCommandDuration, gitCommandsTotal } from "../observability/Metrics.ts";
import * as ProcessLauncher from "../process/ProcessLauncher.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { makeCheckpointIndexCache } from "./checkpointIndexCache.ts";
import * as VcsProcess from "./VcsProcess.ts";
import { runVcsDriverContractSuite } from "./testing/VcsDriverContractHarness.ts";

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-git-vcs-contract-",
});
const layerGitContract = Layer.mergeAll(GitVcsDriver.layerVcs, GitVcsDriver.layer).pipe(
  Layer.provide(layerServerConfig),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerGitCaptureContract = Layer.merge(
  layerGitContract,
  ProcessRunner.layer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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

// Machine-wide clean filters (including Git LFS on CI) deliberately disable the status fast path.
const withIsolatedGitConfig = Effect.updateService(VcsProcess.VcsProcess, (vcs) => ({
  run: (input) =>
    vcs.run({
      ...input,
      env: { ...input.env, GIT_CONFIG_GLOBAL: NodeOS.devNull, GIT_CONFIG_NOSYSTEM: "1" },
    }),
}));

const makeCheckpointFixture = Effect.fn("makeCheckpointFixture")(function* (
  driver: Effect.Success<ReturnType<typeof GitVcsDriver.makeVcsDriverShape>>,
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
  return { git, checkpointRef };
});

const makeCleanCheckpointFixture = Effect.fn("makeCleanCheckpointFixture")(function* (
  driver: Effect.Success<ReturnType<typeof GitVcsDriver.makeVcsDriverShape>>,
  cwd: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
  yield* git(["reset", "--hard", "HEAD"]);
  for (const directory of ["in", "out"]) {
    yield* fs.makeDirectory(path.join(cwd, directory));
    yield* fs.writeFileString(path.join(cwd, directory, "file.txt"), "baseline\n");
  }
  yield* git(["add", "."]);
  yield* git(["commit", "-m", "baseline"]);
  return { git, checkpointRef };
});

it.effect.each([
  "ordinary",
  "ordinary with untracked cache",
  "ordinary with split index",
  "ordinary with empty gitlink",
  "ordinary with initialized submodule",
  "cone",
  "linked cone",
  "cone with absent gitlink",
] as const)(
  "a clean $0 checkpoint reuses the HEAD tree and restores the full snapshot's contents",
  (mode) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-clean-checkpoint-" });
      const liveProcess = yield* VcsProcess.VcsProcess;
      const staged: string[] = [];
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (
              input.operation === VcsProcess.CHECKPOINT_CAPTURE_OPERATION &&
              input.env?.GIT_INDEX_FILE !== undefined
            ) {
              staged.push(...input.args);
            }
            return liveProcess.run(input);
          },
        }),
      );
      const { git: originalGit, checkpointRef } = yield* makeCleanCheckpointFixture(driver, root);
      const cwd = mode === "linked cone" ? path.join(root, "linked") : root;
      if (mode === "linked cone") {
        yield* originalGit(["worktree", "add", "--detach", cwd, "HEAD"]);
      }
      const git = (args: ReadonlyArray<string>) =>
        driver.execute({ operation: "checkpoint-test", cwd, args });
      if (mode === "ordinary with untracked cache") {
        yield* git(["config", "feature.manyFiles", "true"]);
        yield* git(["update-index", "--index-version", "4"]);
        yield* git(["update-index", "--force-untracked-cache"]);
      }
      if (mode === "ordinary with split index") {
        yield* git(["config", "core.splitIndex", "true"]);
        yield* git(["update-index", "--split-index"]);
      }
      if (mode === "ordinary with initialized submodule") {
        const subSource = yield* fs.makeTempDirectoryScoped({ prefix: "t3-clean-sub-" });
        const subGit = (args: ReadonlyArray<string>) =>
          driver.execute({ operation: "checkpoint-test", cwd: subSource, args });
        yield* subGit(["init"]);
        yield* subGit(["config", "user.email", "test@example.com"]);
        yield* subGit(["config", "user.name", "Test"]);
        yield* fs.writeFileString(path.join(subSource, "sub.txt"), "sub-baseline\n");
        yield* subGit(["add", "."]);
        yield* subGit(["commit", "-m", "sub baseline"]);
        yield* git(["-c", "protocol.file.allow=always", "submodule", "add", subSource, "sub"]);
        yield* git(["commit", "-m", "add submodule"]);
      }
      if (mode === "cone with absent gitlink" || mode === "ordinary with empty gitlink") {
        const parent = (yield* git(["rev-parse", "HEAD"])).stdout.trim();
        yield* fs.writeFileString(
          path.join(cwd, ".gitmodules"),
          '[submodule "nested"]\n  path = out/nested\n  url = ../nested\n',
        );
        yield* git(["add", ".gitmodules"]);
        yield* git(["update-index", "--add", "--cacheinfo", `160000,${parent},out/nested`]);
        yield* git(["commit", "-m", "add excluded submodule"]);
        if (mode === "ordinary with empty gitlink")
          yield* fs.makeDirectory(path.join(cwd, "out", "nested"));
      }
      if (!mode.startsWith("ordinary")) {
        yield* git(["sparse-checkout", "set", "--cone", "--sparse-index", "in"]);
      }
      const head = (yield* git(["rev-parse", "HEAD"])).stdout.trim();
      const indexPath = (yield* git([
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "index",
      ])).stdout.trim();
      const index = yield* fs.readFile(indexPath);
      const full = CheckpointRef.make("refs/t3/checkpoints/full/ordinal/0");
      yield* driver.checkpoints.captureCheckpoint({
        cwd,
        checkpointRef: full,
        excludePaths: ["not-in-fixture"],
      });
      assert.include(staged, "add");
      staged.length = 0;
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.notInclude(staged, "add");
      assert.notInclude(staged, "read-tree");
      assert.notInclude(staged, "write-tree");
      assert.deepEqual(yield* fs.readFile(indexPath), index);
      if (mode === "ordinary with initialized submodule") {
        assert.isNull(yield* driver.checkpoints.resolveCleanHead(cwd));
        assert.isTrue(
          yield* driver.checkpoints.hasCheckpointRef({
            cwd: path.join(cwd, "sub"),
            checkpointRef,
          }),
        );
      }
      const objects = (yield* git([
        "rev-parse",
        `${checkpointRef}^{tree}`,
        `${full}^{tree}`,
        `${checkpointRef}^1`,
      ])).stdout
        .trim()
        .split("\n");
      assert.strictEqual(objects[0], objects[1]);
      assert.strictEqual(objects[2], head);

      if (mode === "ordinary") {
        const end = CheckpointRef.make("refs/t3/checkpoints/end/1");
        const previous = CheckpointRef.make("refs/t3/checkpoints/previous/0");
        for (const wasClean of [true, false]) {
          if (!wasClean) {
            yield* fs.writeFileString(path.join(cwd, "file.txt"), "previous snapshot\n");
            yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: previous });
            yield* git(["restore", "--", "file.txt"]);
          }
          const previousCheckpointRef = wasClean ? checkpointRef : previous;
          staged.length = 0;
          const range = yield* driver.checkpoints.captureCheckpoint({
            cwd,
            checkpointRef: end,
            previousCheckpointRef,
          });
          assert.strictEqual(range?.unchanged, wasClean);
          assert.strictEqual(
            range?.from,
            (yield* git(["rev-parse", previousCheckpointRef])).stdout.trim(),
          );
          assert.strictEqual(range?.endHead, head);
          assert.notInclude(staged, "write-tree");
        }
      }

      for (const ref of [checkpointRef, full]) {
        yield* fs.writeFileString(path.join(cwd, "in", "file.txt"), "changed\n");
        yield* fs.writeFileString(path.join(cwd, "in", "created.txt"), "new\n");
        yield* git(["add", "in"]);
        assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef: ref }));
        assert.strictEqual(
          yield* fs.readFileString(path.join(cwd, "in", "file.txt")),
          "baseline\n",
        );
        assert.isFalse(yield* fs.exists(path.join(cwd, "in", "created.txt")));
        assert.strictEqual(
          yield* fs.exists(path.join(cwd, "out", "file.txt")),
          mode.startsWith("ordinary"),
        );
        if (mode === "cone with absent gitlink") {
          assert.isFalse(yield* fs.exists(path.join(cwd, "out", "nested")));
        }
        assert.strictEqual((yield* git(["rev-parse", "HEAD"])).stdout.trim(), head);
      }
    }).pipe(Effect.scoped, withIsolatedGitConfig, Effect.provide(layerGitContract)),
);

it.effect("a new linked worktree baseline includes post-checkout edits and untracked files", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-baseline-hook-" });
    const root = path.join(sandbox, "source");
    const cwd = path.join(sandbox, "linked");
    yield* fs.makeDirectory(root);
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const { git } = yield* makeCleanCheckpointFixture(driver, root);
    const hook = path.join(root, ".git/hooks/post-checkout");
    yield* fs.writeFileString(
      hook,
      "#!/bin/sh\necho edited > file.txt\necho generated > new.txt\n",
    );
    yield* fs.chmod(hook, 0o755);
    yield* git(["worktree", "add", "--detach", cwd, "HEAD"]);
    const checkpointRef = CheckpointRef.make("refs/t3/workspace-baselines/test/0");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "edited\n");
    assert.strictEqual((yield* git(["show", `${checkpointRef}:new.txt`])).stdout, "generated\n");
  }).pipe(Effect.scoped, withIsolatedGitConfig, Effect.provide(layerGitContract)),
);

it.effect.each([
  "dirty",
  "dirty cone",
  "mixed dirty",
  "intent to add",
  "changed attributes",
  "dirty split index",
  "implicit split index",
  "too many paths",
  "staged only",
  "untracked",
  "untracked vanishes before staging",
  "untracked outside cone",
  "deleted tracked path",
  "same-size edit",
  "assume-unchanged",
  "skip inside cone",
  "outside cone edit",
  "outside collapsed cone edit",
  "skip cleared outside cone",
  "concurrent index edit",
  "filemode changes during verification",
  "edit during clean verification",
] as const)("a $0 workspace still captures the working tree", (scenario) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-fallback-" });
    const liveProcess = yield* VcsProcess.VcsProcess;
    const full = CheckpointRef.make("refs/t3/checkpoints/full/ordinal/0");
    let changedIndex = false;
    let verifiedDuringEdit = false;
    let staged = false;
    let stagedTargeted = false;
    let resetIndex = false;
    const concurrent = scenario === "concurrent index edit";
    const vanishes = scenario === "untracked vanishes before staging";
    const changedFile =
      scenario === "outside cone edit" ||
      scenario === "outside collapsed cone edit" ||
      scenario === "skip cleared outside cone"
        ? "out/file.txt"
        : scenario === "untracked outside cone"
          ? "out/[new] file.txt"
          : scenario === "untracked" || vanishes
            ? "in/[new] file.txt"
            : "in/file.txt";
    const change = fs.writeFileString(path.join(cwd, changedFile), "user edit\n");
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          const command = liveProcess.run(input);
          if (input.operation === VcsProcess.CHECKPOINT_CAPTURE_OPERATION) {
            if (input.args.includes("add") && input.env?.GIT_INDEX_FILE !== undefined) {
              staged = true;
              stagedTargeted ||= input.args.includes("--pathspec-from-file=-");
              if (vanishes && input.args.includes("--pathspec-from-file=-"))
                return fs
                  .remove(path.join(cwd, changedFile))
                  .pipe(Effect.orDie, Effect.andThen(command));
            }
            if (input.args.includes("read-tree")) resetIndex = true;
            if (
              scenario === "edit during clean verification" &&
              input.args.includes("status") &&
              !verifiedDuringEdit
            ) {
              verifiedDuringEdit = true;
              return change.pipe(Effect.orDie, Effect.andThen(command));
            }
            if (input.args.includes("status") && concurrent && !changedIndex) {
              changedIndex = true;
              const hideEdit = liveProcess.run({
                operation: "checkpoint-test",
                command: "git",
                cwd,
                args: ["update-index", "--assume-unchanged", changedFile],
              });
              return command.pipe(
                Effect.tap(() => hideEdit.pipe(Effect.andThen(change.pipe(Effect.orDie)))),
              );
            }
            if (
              scenario === "filemode changes during verification" &&
              input.args.includes("status")
            ) {
              return command.pipe(
                Effect.tap(() =>
                  liveProcess.run({
                    operation: "checkpoint-test",
                    command: "git",
                    cwd,
                    args: ["config", "core.fileMode", "true"],
                  }),
                ),
              );
            }
          }
          return command;
        },
      }),
    );
    const { git, checkpointRef } = yield* makeCleanCheckpointFixture(driver, cwd);
    if (scenario.includes("cone")) {
      yield* git([
        "sparse-checkout",
        "set",
        "--cone",
        ...(scenario === "outside collapsed cone edit" ? ["--sparse-index"] : []),
        "in",
      ]);
    }
    if (scenario === "assume-unchanged") {
      yield* git(["update-index", "--assume-unchanged", changedFile]);
    }
    if (scenario === "dirty split index" || scenario === "implicit split index") {
      if (scenario === "dirty split index") yield* git(["config", "core.splitIndex", "true"]);
      yield* git(["update-index", "--split-index"]);
    }
    if (scenario === "skip inside cone") {
      yield* git(["update-index", "--skip-worktree", changedFile]);
      yield* fs.remove(path.join(cwd, changedFile));
    } else if (scenario === "skip cleared outside cone") {
      yield* git(["update-index", "--no-skip-worktree", "--", changedFile]);
    } else if (scenario === "filemode changes during verification") {
      yield* git(["config", "core.fileMode", "false"]);
      yield* fs.chmod(path.join(cwd, changedFile), 0o755);
    } else if (scenario === "deleted tracked path") {
      yield* fs.remove(path.join(cwd, changedFile));
    } else if (scenario === "intent to add") {
      yield* fs.writeFileString(path.join(cwd, "intent.txt"), "intent\n");
      yield* git(["add", "-N", "intent.txt"]);
    } else if (scenario === "changed attributes") {
      yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "*.txt text\n");
      yield* change;
    } else if (scenario === "too many paths") {
      for (let index = 0; index < 257; index++) {
        yield* fs.writeFileString(path.join(cwd, `new-${index}`), "new\n");
      }
    } else if (scenario === "mixed dirty") {
      yield* change;
      yield* fs.remove(path.join(cwd, "out", "file.txt"));
      yield* fs.makeDirectory(path.join(cwd, "extra"));
      yield* fs.writeFileString(path.join(cwd, "extra", "new.txt"), "extra\n");
    } else if (scenario === "same-size edit") {
      const filename = path.join(cwd, changedFile);
      const { mtime } = yield* fs.stat(filename);
      if (Option.isNone(mtime)) return yield* Effect.die("Missing fixture mtime");
      yield* fs.writeFileString(filename, "modified\n");
      yield* fs.utimes(filename, mtime.value, mtime.value);
    } else if (!concurrent && scenario !== "edit during clean verification") {
      if (
        scenario === "outside cone edit" ||
        scenario === "outside collapsed cone edit" ||
        scenario === "untracked outside cone"
      )
        yield* fs.makeDirectory(path.join(cwd, "out"));
      yield* change;
      if (scenario === "staged only") {
        yield* git(["add", changedFile]);
        yield* fs.writeFileString(path.join(cwd, changedFile), "baseline\n");
      }
    }

    const indexBefore = yield* fs.readFile(path.join(cwd, ".git/index"));
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    if (!concurrent)
      assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git/index")), indexBefore);
    assert.isTrue(staged);
    assert.strictEqual(changedIndex, concurrent);
    assert.strictEqual(verifiedDuringEdit, scenario === "edit during clean verification");
    const expectedTargeted = [
      "dirty",
      "dirty cone",
      "mixed dirty",
      "untracked",
      "untracked vanishes before staging",
      "untracked outside cone",
      "deleted tracked path",
      "same-size edit",
      "outside cone edit",
      "skip cleared outside cone",
      "edit during clean verification",
    ].includes(scenario);
    assert.strictEqual(stagedTargeted, expectedTargeted);
    assert.strictEqual(resetIndex, !expectedTargeted);
    yield* driver.checkpoints.captureCheckpoint({
      cwd,
      checkpointRef: full,
      excludePaths: ["not-in-fixture"],
    });
    const trees = (yield* git(["rev-parse", `${checkpointRef}^{tree}`, `${full}^{tree}`])).stdout
      .trim()
      .split("\n");
    assert.strictEqual(trees[0], trees[1]);
  }).pipe(Effect.scoped, withIsolatedGitConfig, Effect.provide(layerGitContract)),
);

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
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      const originalCheckpoint = (yield* git(["rev-parse", checkpointRef])).stdout;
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
      const sharedObjects = path.join(cwd, ".git/objects");
      const sharedPack = path.join(sharedObjects, "pack/tmp_pack_other_operation");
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
      const concurrentOid = (yield* git(["rev-parse", concurrentRef])).stdout;
      const sharedPackNames = (yield* fs.readDirectory(path.join(cwd, ".git/objects/pack"))).sort();
      const packName = sharedPackNames.find((name) => name.endsWith(".pack"));
      assert.isDefined(packName);
      const sharedPackBytes = yield* fs.readFile(path.join(cwd, ".git/objects/pack", packName!));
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
      assert.deepEqual(
        (yield* fs.readDirectory(path.join(cwd, ".git/objects/pack"))).sort(),
        sharedPackNames,
      );
      assert.deepEqual(
        yield* fs.readFile(path.join(cwd, ".git/objects/pack", packName!)),
        sharedPackBytes,
      );
      assert.strictEqual((yield* git(["rev-parse", concurrentRef])).stdout, concurrentOid);
      assert.isFalse(yield* fs.exists(pendingPack));
      assert.isFalse(yield* fs.exists(objectDirectory));
      assert.strictEqual(yield* fs.readFileString(sharedPack), "owned by another Git operation");
      if (stop !== "success")
        assert.strictEqual((yield* git(["rev-parse", checkpointRef])).stdout, originalCheckpoint);
      assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git/index")), originalIndex);
      assert.strictEqual((yield* git(["rev-parse", "HEAD"])).stdout, originalHead);
      assert.deepEqual(yield* fs.readFile(path.join(cwd, "a-media.bin")), payload);

      yield* git(["config", "filter.barrier.clean", "cat"]);
      yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.isFalse(yield* fs.exists(objectDirectory));
      const blob = (yield* git(["hash-object", "a-media.bin"])).stdout.trim();
      assert.strictEqual(
        (yield* git(["rev-parse", `${checkpointRef}:a-media.bin`])).stdout.trim(),
        blob,
      );
      yield* fs.remove(sharedPack);
      yield* git(["fsck", "--full"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

const checkpointLfsStorageCases = [undefined, "lfs objects\u00a0"];

it.effect.each(checkpointLfsStorageCases)(
  "checkpoint staging moves Git LFS objects into configured storage %s",
  (configuredStorage) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lfs-checkpoint-" });
      const cwd = path.join(sandbox, "repo");
      yield* fs.makeDirectory(cwd);
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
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

      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      const pointer = yield* git(["show", `${checkpointRef}:weights.npz`]);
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
    assert.strictEqual(scans, 1);

    // Give the flagged index the cached index's timestamps, as a coarse clock would.
    const index = path.join(cwd, ".git", "worktrees", "linked", "index");
    const before = yield* fs.stat(index);
    yield* git(["-C", worktree, "update-index", "--assume-unchanged", "file.txt"]);
    yield* fs.utimes(index, Option.getOrThrow(before.atime), Option.getOrThrow(before.mtime));
    assert.strictEqual(yield* countingDriver.checkpoints.resolveCleanHead(worktree), null);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect(
  "sparse checkout caches unflagged probes above 1 MiB and invalidates on rules or cone changes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sparse-unflagged-cache-" });
      const liveProcess = yield* VcsProcess.VcsProcess;
      const extraSkipped = new TextEncoder().encode(
        Array.from(
          { length: 10_500 },
          (_, index) => `S out/${"x".repeat(90)}/file-${String(index).padStart(5, "0")}.txt\0`,
        ).join(""),
      );
      assert.isAbove(extraSkipped.byteLength, 1024 * 1024);

      let lsFilesScans = 0;
      let checkRulesCalls = 0;
      let readTreeCalls = 0;
      let addCalls = 0;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (input.operation === VcsProcess.CHECKPOINT_CAPTURE_OPERATION) {
              if (
                input.args.includes("ls-files") &&
                input.args.includes("-v") &&
                !input.args.includes("--stage")
              ) {
                lsFilesScans += 1;
                return liveProcess
                  .run(input)
                  .pipe(Effect.tap(() => Effect.sync(() => input.onStdoutChunk?.(extraSkipped))));
              }
              if (
                input.args.includes("sparse-checkout") &&
                input.args.includes("check-rules") &&
                input.env?.GIT_OPTIONAL_LOCKS === "0"
              ) {
                checkRulesCalls += 1;
              }
              if (input.args.includes("read-tree")) readTreeCalls += 1;
              if (input.args.includes("add") && input.env?.GIT_INDEX_FILE !== undefined) {
                addCalls += 1;
              }
            }
            return liveProcess.run(input);
          },
        }),
      );

      const { git, checkpointRef } = yield* makeCleanCheckpointFixture(driver, cwd);
      yield* git(["sparse-checkout", "set", "--cone", "in"]);

      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual(lsFilesScans, 1);
      assert.strictEqual(checkRulesCalls, 1);
      assert.strictEqual(readTreeCalls, 0);
      assert.strictEqual(addCalls, 0);

      // Unchanged index, sparse-checkout rules, and cone config hit the unflagged cache.
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual(lsFilesScans, 1);
      assert.strictEqual(checkRulesCalls, 1);
      assert.strictEqual(readTreeCalls, 0);
      assert.strictEqual(addCalls, 0);

      // Dirty worktree reuses the unflagged cache and stages via targeted add.
      yield* fs.writeFileString(path.join(cwd, "in", "file.txt"), "edited\n");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual(lsFilesScans, 1);
      assert.strictEqual(checkRulesCalls, 1);
      assert.strictEqual(readTreeCalls, 0);
      assert.strictEqual(addCalls, 1);

      // Changing info/sparse-checkout invalidates the cache without changing the index.
      const rulesFile = path.join(cwd, ".git", "info", "sparse-checkout");
      const originalRules = yield* fs.readFileString(rulesFile);
      yield* fs.writeFileString(rulesFile, `${originalRules}/extra/\n`);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual(lsFilesScans, 2);
      assert.strictEqual(checkRulesCalls, 2);
      assert.strictEqual(readTreeCalls, 0);

      // Changing core.sparseCheckoutCone or core.ignoreCase invalidates the cache too.
      yield* git(["config", "--worktree", "core.sparseCheckoutCone", "false"]);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual(lsFilesScans, 3);
      assert.strictEqual(checkRulesCalls, 3);
      assert.strictEqual(readTreeCalls, 0);

      yield* git(["config", "--worktree", "core.ignoreCase", "false"]);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual(lsFilesScans, 4);
      assert.strictEqual(checkRulesCalls, 4);
      assert.strictEqual(readTreeCalls, 0);

      yield* git(["config", "--worktree", "core.ignoreCase", "true"]);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual(lsFilesScans, 5);
      assert.strictEqual(checkRulesCalls, 5);
      assert.strictEqual(readTreeCalls, 0);

      // A rule match over the 4 KiB check-rules output cap falls back without caching.
      yield* git(["config", "--worktree", "core.sparseCheckoutCone", "true"]);
      yield* fs.writeFileString(rulesFile, `${originalRules}/out/\n`);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual(lsFilesScans, 6);
      assert.strictEqual(checkRulesCalls, 6);
      assert.strictEqual(readTreeCalls, 1);

      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual(lsFilesScans, 7);
      assert.strictEqual(checkRulesCalls, 7);
    }).pipe(Effect.scoped, withIsolatedGitConfig, Effect.provide(layerGitContract)),
);

it.effect.each(["interrupt"] as const)(
  "checkpoint publication $0 preserves existing refs and permits retry",
  (stop) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-publish-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      const previous = (yield* git(["show-ref"])).stdout;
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
      assert.strictEqual((yield* git(["show-ref"])).stdout, previous);
      assert.deepEqual(
        (yield* fs.readDirectory(path.join(cwd, ".git/objects"))).filter((name) =>
          name.startsWith("tmp_objdir-t3-checkpoint-"),
        ),
        [],
      );
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual(
        (yield* git(["show", `${checkpointRef}:new.txt`])).stdout,
        "new checkpoint content\n",
      );
      yield* git(["fsck", "--full"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(["chmod", "link"] as const)(
  "checkpoint publication survives Git pruning an empty object directory before %s",
  (pruneBefore) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-pruned-directory-" });
      const git = (args: ReadonlyArray<string>) =>
        driver.execute({ operation: "checkpoint-test", cwd, args });
      yield* git(["init"]);
      const contents = "checkpoint object during Git maintenance\n";
      yield* fs.writeFileString(path.join(cwd, "new.txt"), contents);
      const objectDirectoryName = (yield* git(["hash-object", "new.txt"])).stdout.slice(0, 2);

      let pruned = false;
      const pruneDirectory = Effect.fn("test.pruneCheckpointObjectDirectory")(function* (
        directory: string,
      ) {
        if (pruned || path.basename(directory) !== objectDirectoryName) return;
        assert.isTrue(yield* fs.exists(directory));
        yield* git(["prune-packed"]).pipe(Effect.orDie);
        assert.isFalse(yield* fs.exists(directory));
        pruned = true;
      });
      const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          chmod: (directory, mode) =>
            (pruneBefore === "chmod" ? pruneDirectory(directory) : Effect.void).pipe(
              Effect.andThen(fs.chmod(directory, mode)),
            ),
          link: (source, destination) =>
            (pruneBefore === "link" ? pruneDirectory(path.dirname(destination)) : Effect.void).pipe(
              Effect.andThen(fs.link(source, destination)),
            ),
        }),
      );
      const checkpointRef = CheckpointRef.make("refs/t3/workspace-baselines/test/0");
      yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.isTrue(pruned);
      assert.strictEqual((yield* git(["show", `${checkpointRef}:new.txt`])).stdout, contents);
      yield* git(["fsck", "--full"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.live.each(["retry", "cancel"] as const)(
  "handles %s after Git refuses the checkpoint index lock",
  (action) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const liveProcess = yield* VcsProcess.VcsProcess;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-restore-index-lock-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      const file = path.join(cwd, "file.txt");
      yield* fs.writeFileString(file, "later\n");
      yield* git(["add", "file.txt"]);
      const lock = path.resolve(
        cwd,
        (yield* git(["rev-parse", "--git-path", "index.lock"])).stdout.trim(),
      );
      yield* fs.writeFileString(lock, "");
      let restoreAttempts = 0;
      const retryDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (
              input.operation !== "GitVcsDriver.checkpoints.restoreCheckpoint" ||
              !input.args.includes("--staged")
            ) {
              return liveProcess.run(input);
            }
            return Effect.suspend(() => {
              restoreAttempts += 1;
              return liveProcess.run(input).pipe(
                Effect.tapError((error) =>
                  Effect.gen(function* () {
                    if (error._tag !== "VcsProcessExitError") return yield* error;
                    assert.strictEqual(error.detail, VcsProcess.GIT_INDEX_LOCKED_DETAIL);
                    assert.strictEqual(yield* fs.readFileString(file), "later\n");
                    // Release the fixture's lock only after a real Git subprocess hit it.
                    yield* fs.remove(lock);
                  }).pipe(Effect.orDie),
                ),
              );
            });
          },
        }),
      );
      const restore = retryDriver.checkpoints.restoreCheckpoint({ cwd, checkpointRef });
      if (action === "cancel") {
        const waiting = yield* Deferred.make<void>();
        const clock = yield* Clock.Clock;
        const fiber = yield* restore.pipe(
          Effect.provideService(Clock.Clock, {
            currentTimeMillis: clock.currentTimeMillis,
            currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
            currentTimeNanos: clock.currentTimeNanos,
            currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
            monotonicTimeNanos: clock.monotonicTimeNanos,
            monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
            sleep: (duration) =>
              Duration.toMillis(duration) === 75
                ? Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never))
                : clock.sleep(duration),
          }),
          Effect.exit,
          Effect.forkScoped,
        );
        yield* Effect.raceFirst(
          Deferred.await(waiting),
          Fiber.join(fiber).pipe(
            Effect.flatMap((result) =>
              Exit.isFailure(result)
                ? Effect.failCause(result.cause)
                : Effect.die("restore ended before waiting for the index lock"),
            ),
          ),
        );
        yield* Fiber.interrupt(fiber);
        assert.strictEqual(restoreAttempts, 1);
        assert.strictEqual(yield* fs.readFileString(file), "later\n");
        assert.strictEqual((yield* git(["show", ":file.txt"])).stdout, "later\n");
        return;
      }
      assert.isTrue(yield* restore);
      assert.strictEqual(restoreAttempts, 2);
      assert.strictEqual(yield* fs.readFileString(file), "unstaged\n");
      assert.strictEqual((yield* git(["diff", "--cached", "--name-only"])).stdout, "");
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([
  { stop: "before git restore spawns", gate: "restore", index: "staged", file: "later\n" },
  { stop: "after git restore ran", gate: "clean", index: "head", file: "unstaged\n" },
] as const)(
  "checkpoint restore interrupted $stop leaves the $index index",
  ({ gate, index, file }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const liveProcess = yield* VcsProcess.VcsProcess;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-restore-interrupt-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      yield* fs.writeFileString(path.join(cwd, "file.txt"), "later\n");
      yield* git(["add", "file.txt"]);
      const stagedTree = (yield* git(["write-tree"])).stdout;
      const entered = yield* Deferred.make<void>();
      const gatedDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) =>
            input.operation === "GitVcsDriver.checkpoints.restoreCheckpoint" &&
            input.args.includes(gate)
              ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
              : liveProcess.run(input),
        }),
      );
      const fiber = yield* gatedDriver.checkpoints
        .restoreCheckpoint({ cwd, checkpointRef })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(fiber);
      const result = yield* Fiber.await(fiber);
      assert.isTrue(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause));

      assert.strictEqual(
        (yield* git(["write-tree"])).stdout,
        index === "head" ? (yield* git(["rev-parse", "HEAD^{tree}"])).stdout : stagedTree,
      );
      assert.strictEqual(yield* fs.readFileString(path.join(cwd, "file.txt")), file);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint publication falls back to rename where hardlinks are unavailable", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const crypto = yield* SecureRandom.SecureRandom;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-publish-no-links-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["config", "core.fsyncMethod", "batch"]);
    yield* git(["config", "core.bigFileThreshold", "1m"]);
    yield* fs.writeFile(path.join(cwd, "media.bin"), yield* crypto.randomBytes(2 * 1024 * 1024));
    const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        link: () =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "link",
            }),
          ),
      }),
    );
    yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    const files = yield* fs.readDirectory(path.join(cwd, ".git/objects/pack"));
    assert.isTrue(files.some((name) => name.endsWith(".pack")));
    assert.isTrue(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef }));
    assert.match((yield* git(["count-objects", "-v"])).stdout, /^garbage: 0$/m);
    yield* git(["fsck", "--full"]);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "checkpoint publication preserves Git's shared object directory permissions",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-publish-shared-" });
      const git = (args: ReadonlyArray<string>) =>
        driver.execute({ operation: "test.shared", cwd, args });
      yield* git(["init", "--shared=0660"]);
      const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/shared");
      yield* fs.writeFileString(path.join(cwd, "shared.txt"), "new shared object\n");
      const blob = (yield* git(["hash-object", "-w", "shared.txt"])).stdout.trim();
      const directory = path.join(cwd, ".git/objects", blob.slice(0, 2));
      const expectedMode = (yield* fs.stat(directory)).mode & 0o7777;
      yield* fs.remove(directory, { recursive: true });
      assert.isFalse(yield* fs.exists(directory));
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual((yield* fs.stat(directory)).mode & 0o7777, expectedMode);
      yield* git(["fsck", "--full"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture ignores an inherited object directory", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-inherited-objects-" });
    const cwd = path.join(sandbox, "repo");
    yield* fs.makeDirectory(cwd);
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const unrelated = path.join(sandbox, "unrelated");
    yield* git(["init", "--bare", unrelated]);
    const unrelatedObjects = path.join(unrelated, "objects");
    // VcsProcess clears inherited selectors from git children; only the driver sees this one.
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef }).pipe(
      Effect.provideService(HostProcess.Environment, {
        ...(yield* HostProcess.Environment),
        GIT_OBJECT_DIRECTORY: unrelatedObjects,
      }),
    );
    assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
    assert.deepEqual(
      (yield* fs.readDirectory(unrelatedObjects)).filter(
        (name) => name !== "info" && name !== "pack",
      ),
      [],
    );
    yield* git(["fsck", "--full"]);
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
    change: ({ git, checkpointRef }: CaptureIndexChange) =>
      git(["update-ref", "-d", checkpointRef]).pipe(Effect.andThen(git(["prune", "--expire=now"]))),
  },
  {
    name: "git gc repacked the repository",
    reuses: true,
    change: ({ git }: CaptureIndexChange) => git(["gc", "--quiet", "--prune=now"]),
  },
  {
    name: "the kept index is corrupt",
    reuses: false,
    change: ({ fs, path, cwd }: CaptureIndexChange) =>
      Effect.gen(function* () {
        const root = path.join(cwd, ".git", "t3-checkpoint-indexes");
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
    change: ({ fs, path, cwd }: CaptureIndexChange) =>
      fs.remove(path.join(cwd, ".git", "t3-checkpoint-indexes"), { recursive: true }),
  },
  {
    name: "the kept index uses another index version",
    reuses: true,
    change: ({ gitWithIndex, fs, path, cwd }: CaptureIndexChange) =>
      Effect.gen(function* () {
        const root = path.join(cwd, ".git", "t3-checkpoint-indexes");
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
      let afterPublish: Effect.Effect<void> = Effect.void;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (
              input.operation === VcsProcess.CHECKPOINT_CAPTURE_OPERATION &&
              input.args.includes("read-tree")
            )
              rebuilt++;
            return input.args.includes("update-ref")
              ? liveProcess.run(input).pipe(Effect.tap(() => afterPublish))
              : liveProcess.run(input);
          },
        }),
      );
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-capture-index-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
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
        (yield* git(["rev-parse", `${target}^{tree}`])).stdout,
        (yield* git(["rev-parse", `${freshRef}^{tree}`])).stdout,
      );
      assert.strictEqual(rebuilt === 0, reuses);
      yield* git(["fsck", "--connectivity-only"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([
  { name: "2", line: "sparseCheckout = 2", sparse: true },
  { name: "hexadecimal", line: "sparseCheckout = 0x2", sparse: true },
  { name: "hexadecimal zero", line: "sparseCheckout = 0x0", sparse: false },
  { name: "octal", line: "sparseCheckout = 010", sparse: true },
  { name: "with a unit", line: "sparseCheckout = 1k", sparse: true },
  { name: "zero with a unit", line: "sparseCheckout = 0g", sparse: false },
  { name: "padded", line: 'sparseCheckout = " 1"', sparse: true },
  { name: "off", line: "sparseCheckout = Off", sparse: false },
  { name: "valueless", line: "sparseCheckout", sparse: true },
  { name: "empty", line: "sparseCheckout =", sparse: false },
  { name: "missing", line: "", sparse: false },
])("checkpoint capture reads core.sparseCheckout as Git does: $name", ({ line, sparse }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const sparseAdds: boolean[] = [];
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          if (
            input.operation === VcsProcess.CHECKPOINT_CAPTURE_OPERATION &&
            input.args.includes("add") &&
            !input.args.includes("-h")
          )
            sparseAdds.push(input.args.includes("--sparse"));
          return liveProcess.run(input);
        },
      }),
    );
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-capture-sparse-bool-" });
    const { checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const configFile = path.join(cwd, ".git/config");
    yield* fs.writeFileString(
      configFile,
      `${yield* fs.readFileString(configFile)}[core]\n\t${line}\n`,
    );
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    assert.deepEqual(sparseAdds, [sparse]);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a capture through a kept index skips the index rebuild and its scan", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const liveProcess = yield* VcsProcess.VcsProcess;
    let commands: string[] = [];
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          if (
            input.operation === VcsProcess.CHECKPOINT_CAPTURE_OPERATION &&
            input.env?.GIT_OPTIONAL_LOCKS !== "0"
          ) {
            // The subcommand follows the "-C <dir>" and "-c <name>=<value>" pairs.
            let index = 0;
            while (input.args[index] === "-c" || input.args[index] === "-C") index += 2;
            commands.push(input.args[index]!);
          }
          return liveProcess.run(input);
        },
      }),
    );
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-capture-index-count-" });
    const { checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* fs.writeFileString(path.join(cwd, "untracked.txt"), "untracked\n");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    const rebuilt = commands;
    commands = [];
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    const [start, end] = [
      ["rev-parse", "config", "log"],
      ["commit-tree", "update-ref"],
    ];
    assert.deepStrictEqual(rebuilt, [
      ...start,
      "read-tree",
      "ls-files",
      "add",
      "write-tree",
      ...end,
    ]);
    // HEAD lacks untracked.txt, so check-ignore runs; the last diff-tree checks .gitattributes.
    assert.deepStrictEqual(commands, [
      ...start,
      "diff-tree",
      "check-ignore",
      "cat-file",
      "add",
      "write-tree",
      "diff-tree",
      ...end,
    ]);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect(
  "multi-turn dirty captures never run both full status and full add and resume clean-head fast path",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-capture-multi-turn-dirty-" });
      const liveProcess = yield* VcsProcess.VcsProcess;
      type RecordedCall = { readonly subcommand: string; readonly targeted: boolean };
      let calls: RecordedCall[] = [];
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (input.operation === VcsProcess.CHECKPOINT_CAPTURE_OPERATION) {
              let index = 0;
              while (index < input.args.length) {
                const arg = input.args[index]!;
                if (arg === "-c" || arg === "-C") {
                  index += 2;
                  continue;
                }
                if (arg.startsWith("-")) {
                  index += 1;
                  continue;
                }
                break;
              }
              const subcommand = input.args[index]!;
              calls.push({
                subcommand,
                targeted: input.args.includes("--pathspec-from-file=-"),
              });
            }
            return liveProcess.run(input);
          },
        }),
      );
      const { git, checkpointRef } = yield* makeCleanCheckpointFixture(driver, cwd);
      const verifyTreeMatchesFresh = Effect.gen(function* () {
        const freshRef = CheckpointRef.make("refs/t3/fresh/check");
        yield* (yield* GitVcsDriver.makeVcsDriverShape()).checkpoints.captureCheckpoint({
          cwd,
          checkpointRef: freshRef,
        });
        assert.strictEqual(
          (yield* git(["rev-parse", `${checkpointRef}^{tree}`])).stdout,
          (yield* git(["rev-parse", `${freshRef}^{tree}`])).stdout,
        );
      });

      // Turn 1 (first dirty capture): status probe + O(dirty) targeted add, no full add.
      yield* fs.writeFileString(path.join(cwd, "in/file.txt"), "turn-1\n");
      calls = [];
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.isTrue(calls.some((call) => call.subcommand === "status"));
      assert.isTrue(calls.some((call) => call.subcommand === "add" && call.targeted));
      assert.isFalse(calls.some((call) => call.subcommand === "add" && !call.targeted));
      yield* verifyTreeMatchesFresh;

      // Turn 2 (dirty with kept index): single full add through kept index, zero status scan.
      yield* fs.writeFileString(path.join(cwd, "in/file.txt"), "turn-2\n");
      yield* fs.writeFileString(path.join(cwd, "untracked.txt"), "new-file\n");
      calls = [];
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.isFalse(calls.some((call) => call.subcommand === "status"));
      assert.isFalse(calls.some((call) => call.subcommand === "read-tree"));
      assert.strictEqual(calls.filter((call) => call.subcommand === "add").length, 1);
      yield* verifyTreeMatchesFresh;

      // Turn 3 (staged + unstaged edits with kept index): still single add, zero status scan.
      yield* git(["add", "in/file.txt"]);
      yield* fs.writeFileString(path.join(cwd, "in/file.txt"), "turn-3\n");
      calls = [];
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.isFalse(calls.some((call) => call.subcommand === "status"));
      assert.isFalse(calls.some((call) => call.subcommand === "read-tree"));
      assert.strictEqual(calls.filter((call) => call.subcommand === "add").length, 1);
      yield* verifyTreeMatchesFresh;

      // Commit everything so the workspace becomes clean; after the clean capture drops the kept
      // index, subsequent clean captures resume the HEAD-tree fast path without staging.
      yield* git(["add", "-A"]);
      yield* git(["commit", "-m", "clean up"]);
      calls = [];
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.isFalse(calls.some((call) => call.subcommand === "status"));
      yield* verifyTreeMatchesFresh;

      calls = [];
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.isTrue(calls.some((call) => call.subcommand === "status"));
      assert.isFalse(calls.some((call) => call.subcommand === "add"));
      assert.isFalse(calls.some((call) => call.subcommand === "read-tree"));
      yield* verifyTreeMatchesFresh;
    }).pipe(Effect.scoped, withIsolatedGitConfig, Effect.provide(layerGitContract)),
);

it.effect.each([
  { name: "a linked worktree", args: ["worktree", "add", "--detach"] },
  { name: "a clone", args: ["clone", "."] },
])(
  "a capture through a kept index runs no git status inside $name and sees racy edits",
  ({ args }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveRunner = yield* ProcessRunner.ProcessRunner;
      const traces: string[] = [];
      let observeTrace = false;
      const liveProcess = yield* VcsProcess.make.pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) => {
            const onChunk = input.onFd3Chunk;
            if (!observeTrace || !onChunk) return liveRunner.run(input);
            const chunks: Buffer[] = [];
            return liveRunner
              .run({
                ...input,
                onFd3Chunk: (chunk) => {
                  chunks.push(Buffer.from(chunk));
                  onChunk(chunk);
                },
              })
              .pipe(
                Effect.tap(() => Effect.sync(() => traces.push(Buffer.concat(chunks).toString()))),
              );
          },
        }),
      );
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-capture-index-nested-" });
      const data = path.join(cwd, "data.txt");
      // 2000-01-01, in seconds.
      const past = 946_684_800;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (!observeTrace || !input.args.includes("add")) return liveProcess.run(input);
            // Same size and mtime, after the claim: only Git's racy check can see this edit.
            return fs
              .writeFileString(data, "after!\n")
              .pipe(
                Effect.andThen(fs.utimes(data, past, past)),
                Effect.orDie,
                Effect.andThen(liveProcess.run(input)),
              );
          },
        }),
      );
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* git(["config", "core.trustctime", "false"]);
      yield* fs.writeFileString(data, "before\n");
      yield* fs.utimes(data, past, past);
      yield* git([...args, "worktrees/nested"]);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      // In the file's second, the kept index leaves the file's entry racy.
      const keptIndexes = path.join(cwd, ".git", "t3-checkpoint-indexes");
      const keptIndex = yield* fs.glob("*/index.*", { root: keptIndexes });
      assert.strictEqual(keptIndex.length, 1);
      yield* fs.utimes(path.join(keptIndexes, keptIndex[0]!), past, past);
      observeTrace = true;
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      observeTrace = false;
      const events = traces.flatMap((trace) => trace.split("\n"));
      const starts = events.filter((line) => line.includes('"event":"start"'));
      assert.isTrue(starts.some((line) => line.includes('"add"')));
      assert.isFalse(starts.some((line) => line.includes('"read-tree"')));
      assert.deepEqual(
        events.filter(
          (line) => line.includes('"event":"child_start"') && line.includes('"status"'),
        ),
        [],
      );
      assert.strictEqual((yield* git(["show", `${checkpointRef}:data.txt`])).stdout, "after!\n");
      const nestedHead = (yield* git([
        "-C",
        "worktrees/nested",
        "rev-parse",
        "HEAD",
      ])).stdout.trim();
      assert.strictEqual(
        (yield* git(["ls-tree", "-r", checkpointRef, "--", "worktrees"])).stdout,
        `160000 commit ${nestedHead}\tworktrees/nested\n`,
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitCaptureContract)),
);

it.effect.each(["sha1", "sha256"] as const)(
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
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      const worktree = path.join(sandbox, "linked");
      yield* git(["worktree", "add", "-b", "linked", worktree]);
      yield* fs.writeFileString(path.join(worktree, "untracked.txt"), "linked worktree\n");
      const originalIndex = yield* fs.readFile(path.join(cwd, ".git/index"));
      yield* driver.checkpoints.captureCheckpoint({ cwd: worktree, checkpointRef });
      assert.strictEqual(
        (yield* git(["show", `${checkpointRef}:untracked.txt`])).stdout,
        "linked worktree\n",
      );
      assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git/index")), originalIndex);
      yield* git(["fsck", "--full"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture skips untracked nested repositories without a commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-unborn-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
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

    assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
    assert.strictEqual((yield* git(["show", `${checkpointRef}:untracked.txt`])).stdout, "new\n");
    assert.strictEqual((yield* git(["ls-tree", "-r", checkpointRef, "--", nested])).stdout, "");
    assert.strictEqual((yield* git(["ls-tree", checkpointRef, "--", "another empty"])).stdout, "");
    assert.strictEqual(
      (yield* git(["ls-tree", checkpointRef, "--", "committed"])).stdout,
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
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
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

      assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
      assert.strictEqual((yield* git(["show", `${checkpointRef}:untracked.txt`])).stdout, "new\n");
      assert.strictEqual(
        (yield* git(["show", `${checkpointRef}:locked.txt`])).stdout,
        "committed\n",
      );
      assert.strictEqual((yield* git(["ls-tree", checkpointRef, "--", "secret.txt"])).stdout, "");
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture keeps the shared index a split index still uses", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-split-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["config", "core.splitIndex", "true"]);
    yield* git(["config", "splitIndex.sharedIndexExpire", "now"]);
    yield* git(["update-index", "--split-index"]);
    yield* fileSystem.writeFileString(path.join(cwd, "untracked.txt"), "new\n");

    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    assert.strictEqual((yield* git(["show", `${checkpointRef}:untracked.txt`])).stdout, "new\n");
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
    const { git } = yield* makeCheckpointFixture(driver, parent);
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

    assert.strictEqual((yield* git(["show", `${keepRef}:keep/new.txt`])).stdout, "new\n");
    assert.strictEqual((yield* git(["ls-tree", "-r", keepRef, "--", "ignored"])).stdout, "");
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
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, parent);
      yield* fs.writeFileString(path.join(parent, ".gitignore"), "a.txt\r\n\r\nb.txt\r\n");
      const cwd = path.join(parent, subdirectory);
      yield* fs.makeDirectory(cwd, { recursive: true });
      yield* fs.writeFileString(path.join(cwd, "notes.md"), "notes\n");
      const notesPath = subdirectory === "" ? "notes.md" : `${subdirectory}/notes.md`;

      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      assert.include(
        (yield* git(["ls-tree", "-r", "--name-only", checkpointRef])).stdout.split("\n"),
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
      const { git } = yield* makeCheckpointFixture(driver, cwd);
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
          assert.strictEqual((yield* git(["show", `${ref}:${name}`])).stdout, content);
        }
        const files = (yield* git(["ls-tree", "-rz", "--name-only", ref])).stdout.split("\0");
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

it.effect.each(
  (["normal", "skip-worktree", "assume-unchanged", "sparse"] as const).flatMap((indexMode) =>
    [1, 3, 4096].flatMap((chunkSize) =>
      (indexMode === "sparse" ? [false, true] : [false]).map((legacyGit) => ({
        indexMode,
        chunkSize,
        legacyGit,
      })),
    ),
  ),
)(
  "checkpoint index inspection handles entries beyond the output cap (index=$indexMode, chunk=$chunkSize, legacy=$legacyGit)",
  ({ indexMode, chunkSize, legacyGit }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveProcess = yield* VcsProcess.VcsProcess;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-inspection-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "stable filter=probe\n");
      yield* fs.writeFileString(path.join(cwd, "stable"), "unchanged\n");
      yield* fs.writeFileString(path.join(cwd, "z-skipped"), "original\n");
      yield* fs.writeFileString(path.join(cwd, "z-deleted"), "original\n");
      yield* fs.makeDirectory(path.join(cwd, "excluded"));
      yield* fs.writeFileString(path.join(cwd, "excluded/file"), "absent\n");
      yield* fs.writeFileString(
        path.join(cwd, ".git/filter.cjs"),
        'require("node:fs").appendFileSync(".git/reads", "read\\n"); process.stdin.pipe(process.stdout);',
      );
      yield* git(["config", "filter.probe.clean", "node .git/filter.cjs"]);
      yield* git(["config", "core.trustctime", "false"]);
      yield* fs.utimes(path.join(cwd, "stable"), 1_700_000_000, 1_700_000_000);
      yield* fs.utimes(path.join(cwd, "z-skipped"), 1_700_000_000, 1_700_000_000);
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "inspection fixture"]);
      const flagged = indexMode === "skip-worktree" || indexMode === "assume-unchanged";
      if (flagged) {
        yield* git(["update-index", `--${indexMode}`, "z-skipped", "z-deleted"]);
        yield* git(["config", "core.ignorestat", "true"]);
        yield* fs.remove(path.join(cwd, "z-deleted"));
      }
      if (indexMode === "sparse")
        yield* git(["sparse-checkout", "set", "--cone", "--no-sparse-index", "included"]);
      yield* fs.writeFileString(path.join(cwd, "z-skipped"), "modified\n");
      // A flagged edit with the indexed size and mtime is invisible to Git's stat check.
      if (flagged) yield* fs.utimes(path.join(cwd, "z-skipped"), 1_700_000_000, 1_700_000_000);
      yield* fs.writeFileString(path.join(cwd, ".git/reads"), "");
      const originalIndex = yield* fs.readFile(path.join(cwd, ".git/index"));
      let freshReadTrees = 0;
      const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (input.args.includes("read-tree") && !input.args.includes("--reset"))
              freshReadTrees++;
            if (legacyGit && input.args.includes("check-rules"))
              return Effect.fail(
                new VcsProcessExitError({
                  operation: input.operation,
                  command: "git",
                  cwd: input.cwd,
                  exitCode: 129,
                  detail: "unknown subcommand: check-rules",
                }),
              );
            return liveProcess.run(
              input.args.includes("ls-files")
                ? {
                    ...input,
                    maxOutputBytes: 8,
                    onStdoutChunk: (chunk) => {
                      for (let i = 0; i < chunk.length; i += chunkSize)
                        input.onStdoutChunk?.(chunk.subarray(i, i + chunkSize));
                    },
                  }
                : input,
            );
          },
        }),
      );
      yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual((yield* git(["show", `${checkpointRef}:z-skipped`])).stdout, "modified\n");
      const files = (yield* git(["ls-tree", "-z", "--name-only", checkpointRef])).stdout.split(
        "\0",
      );
      if (flagged) assert.notInclude(files, "z-deleted");
      else assert.include(files, "z-deleted");
      assert.strictEqual(freshReadTrees, 0);
      assert.strictEqual(yield* fs.readFileString(path.join(cwd, ".git/reads")), "");
      assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git/index")), originalIndex);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint captures reuse validated stat data without rereading an unchanged file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-cached-index-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "stable filter=probe\n");
    yield* fs.writeFileString(path.join(cwd, "stable"), "unchanged\n");
    yield* fs.writeFileString(
      path.join(cwd, ".git/filter.cjs"),
      'require("node:fs").appendFileSync(".git/reads", "read\\n"); process.stdin.pipe(process.stdout);',
    );
    yield* git(["config", "core.untrackedCache", "true"]);
    yield* git(["config", "filter.probe.clean", "node .git/filter.cjs"]);
    yield* fs.utimes(path.join(cwd, "stable"), 1_700_000_000, 1_700_000_000);
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "cache fixture"]);
    const indexPath = path.join(cwd, ".git/index");
    yield* fs.utimes(indexPath, 1_700_000_000, 1_700_000_000);
    const originalIndex = yield* fs.readFile(indexPath);
    yield* fs.writeFileString(path.join(cwd, ".git/reads"), "");
    const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: Effect.fn(function* (input: VcsProcess.VcsProcessInput) {
          const result = yield* liveProcess.run(input);
          // Model a capture after file creation without waiting for the filesystem clock.
          if (input.args.includes("write-tree") && input.env?.GIT_INDEX_FILE)
            yield* fs
              .utimes(input.env.GIT_INDEX_FILE, 2_000_000_000, 2_000_000_000)
              .pipe(Effect.orDie);
          return result;
        }),
      }),
    );
    yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    assert.strictEqual(yield* fs.readFileString(path.join(cwd, ".git/reads")), "read\n");
    yield* fs.writeFileString(path.join(cwd, ".git/reads"), "");
    yield* fs.writeFileString(path.join(cwd, "file.txt"), "next turn\n");
    yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    assert.strictEqual(yield* fs.readFileString(path.join(cwd, ".git/reads")), "");
    assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "next turn\n");
    assert.strictEqual((yield* git(["show", `${checkpointRef}:stable`])).stdout, "unchanged\n");
    assert.deepEqual(yield* fs.readFile(indexPath), originalIndex);
    yield* fs.writeFileString(path.join(cwd, "stable"), "modified!\n");
    yield* fs.utimes(path.join(cwd, "stable"), 1_700_000_000, 1_700_000_000);
    yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    assert.strictEqual((yield* git(["show", `${checkpointRef}:stable`])).stdout, "modified!\n");
    yield* git(["update-index", "--assume-unchanged", "stable"]);
    const flaggedIndex = yield* fs.readFile(indexPath);
    yield* fs.writeFileString(path.join(cwd, "stable"), "again!!!!\n");
    yield* fs.utimes(path.join(cwd, "stable"), 1_700_000_000, 1_700_000_000);
    yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    assert.strictEqual((yield* git(["show", `${checkpointRef}:stable`])).stdout, "again!!!!\n");
    assert.deepEqual(yield* fs.readFile(indexPath), flaggedIndex);
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect(
  "concurrent checkpoints keep separate indexes and cannot replace a newer cached index",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveProcess = yield* VcsProcess.VcsProcess;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-cache-race-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "stable filter=probe\n");
      yield* fs.writeFileString(path.join(cwd, "stable"), "unchanged\n");
      yield* fs.writeFileString(
        path.join(cwd, ".git/filter.cjs"),
        'require("node:fs").appendFileSync(".git/reads", "read\\n"); process.stdin.pipe(process.stdout);',
      );
      yield* git(["config", "filter.probe.clean", "node .git/filter.cjs"]);
      yield* fs.utimes(path.join(cwd, "stable"), 1_700_000_000, 1_700_000_000);
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "concurrent cache fixture"]);
      const indexPath = path.join(cwd, ".git/index");
      const originalIndex = yield* fs.readFile(indexPath);
      const staged = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const indexes = new Set<string>();
      let holdNextAdd = false;
      const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: Effect.fn(function* (input: VcsProcess.VcsProcessInput) {
            const privateIndex = input.env?.GIT_INDEX_FILE;
            if (privateIndex) indexes.add(privateIndex);
            const result = yield* liveProcess.run(input);
            if (input.args.includes("write-tree") && privateIndex)
              yield* fs.utimes(privateIndex, 2_000_000_000, 2_000_000_000).pipe(Effect.orDie);
            if (input.args.includes("add") && holdNextAdd) {
              holdNextAdd = false;
              yield* Deferred.succeed(staged, undefined);
              yield* Deferred.await(release);
            }
            return result;
          }),
        }),
      );
      yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      yield* fs.writeFileString(path.join(cwd, "file.txt"), "older snapshot\n");
      holdNextAdd = true;
      const olderRef = CheckpointRef.make("refs/t3/checkpoints/older");
      const older = yield* captureDriver.checkpoints
        .captureCheckpoint({ cwd, checkpointRef: olderRef })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(staged);
      yield* fs.writeFileString(path.join(cwd, "file.txt"), "newer snapshot\n");
      yield* fs.writeFileString(path.join(cwd, "stable"), "unchanged\n");
      yield* fs.utimes(path.join(cwd, "stable"), 1_700_000_000, 1_700_000_000);
      yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(older);
      assert.strictEqual((yield* git(["show", `${olderRef}:file.txt`])).stdout, "older snapshot\n");
      assert.strictEqual(
        (yield* git(["show", `${checkpointRef}:file.txt`])).stdout,
        "newer snapshot\n",
      );
      yield* fs.writeFileString(path.join(cwd, ".git/reads"), "");
      yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual(yield* fs.readFileString(path.join(cwd, ".git/reads")), "");
      assert.strictEqual(indexes.size, 4);
      for (const index of indexes) {
        assert.isFalse(yield* fs.exists(index));
        assert.isFalse(yield* fs.exists(`${index}.lock`));
      }
      assert.deepEqual(yield* fs.readFile(indexPath), originalIndex);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([1_700_000_000, 1_700_000_000.9999])(
  "checkpoint capture preserves same-size edits with racy index timestamps (%s)",
  (timestamp) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-racy-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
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
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      yield* fileSystem.writeFileString(filePath, "after!\n");
      yield* fileSystem.utimes(filePath, timestamp, timestamp);

      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "after!\n");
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

it.effect("checkpoint authorship reads only reflogs of refs holding the turn's commits", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const liveProcess = yield* VcsProcess.VcsProcess;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-imports-" });
    const upstream = path.join(root, "upstream");
    const primary = path.join(root, "primary");
    const cwd = path.join(root, "turn");
    const git = (repo: string, args: ReadonlyArray<string>, stdin?: string) =>
      driver.execute({
        operation: "checkpoint-test",
        cwd: repo,
        args: ["-c", "user.name=Test", "-c", "user.email=test@test.com", ...args],
        ...(stdin === undefined ? {} : { stdin }),
      });
    const commitFile = (repo: string, file: string) =>
      Effect.gen(function* () {
        yield* fs.writeFileString(path.join(repo, file), `${file}\n`);
        yield* git(repo, ["add", "."]);
        yield* git(repo, ["commit", "-m", file]);
      });
    yield* fs.makeDirectory(upstream);
    yield* git(upstream, ["init"]);
    yield* commitFile(upstream, "base.txt");
    yield* git(root, ["clone", upstream, primary]);
    yield* git(primary, ["worktree", "add", cwd, "-b", "turn"]);
    const fromCheckpointRef = CheckpointRef.make("refs/t3/checkpoints/imports/from");
    const toCheckpointRef = CheckpointRef.make("refs/t3/checkpoints/imports/to");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: fromCheckpointRef });

    // Refs updated during the turn that hold none of its commits.
    const base = (yield* git(cwd, ["rev-parse", "HEAD"])).stdout.trim();
    const unrelated = Array.from({ length: 200 }, (_, index) => [
      `create refs/remotes/origin/unrelated-${index} ${base}`,
      `create refs/heads/unrelated-${index} ${base}`,
      `create refs/t3/checkpoints/unrelated-${index} ${base}`,
    ]).flat();
    yield* git(
      cwd,
      ["update-ref", "--create-reflog", "-m", "fetch origin: storing head", "--stdin"],
      `${unrelated.join("\n")}\n`,
    );

    // Fetched and fast-forwarded: imported.
    yield* git(upstream, ["checkout", "-b", "release"]);
    yield* commitFile(upstream, "fetched.txt");
    // Made in another worktree that then moved on, pushed, and fetched back: local.
    yield* git(primary, ["checkout", "--detach"]);
    yield* commitFile(primary, "own.txt");
    yield* git(primary, ["push", "origin", "HEAD:refs/heads/pushed"]);
    yield* git(primary, ["checkout", "-"]);
    yield* git(upstream, ["merge", "pushed", "--no-edit"]);
    yield* git(upstream, ["checkout", "-b", "feature"]);
    yield* commitFile(upstream, "picked.txt");
    yield* git(cwd, ["fetch", "origin"]);
    yield* git(cwd, ["merge", "--ff-only", "origin/release"]);
    // Cherry-picked from a fetched branch: a new local commit.
    yield* git(cwd, ["cherry-pick", "origin/feature"]);
    yield* commitFile(cwd, "local.txt");
    // Pushing imported commits elsewhere must not make them look local.
    yield* git(cwd, ["push", "origin", "HEAD:refs/heads/mirror"]);
    yield* driver.checkpoints.captureCheckpoint({
      cwd,
      checkpointRef: toCheckpointRef,
      previousCheckpointRef: fromCheckpointRef,
    });

    const reflogWalks: Array<{ args: ReadonlyArray<string>; refs: ReadonlyArray<string> }> = [];
    const queryDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          if (input.args.includes("--walk-reflogs")) {
            reflogWalks.push({ args: input.args, refs: (input.stdin ?? "").split("\n") });
          }
          return liveProcess.run(input);
        },
      }),
    );
    assert.deepEqual(
      yield* queryDriver.checkpoints.listAuthoredPaths({ cwd, fromCheckpointRef, toCheckpointRef }),
      new Set(["own.txt", "picked.txt", "local.txt"]),
    );
    assert.isNotEmpty(reflogWalks);
    for (const { args, refs } of reflogWalks) {
      // Refs come only from the explicit list; --all is limited to worktree HEADs.
      const selectors = args.filter((arg) => /^--(?:all|branches|remotes|glob|tags)\b/.test(arg));
      assert.deepEqual(selectors, args.includes("--all") ? ["--all"] : []);
      if (args.includes("--all")) assert.include(args, "--exclude=refs/*");
      for (const ref of refs) assert.notInclude(ref, "unrelated");
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("an unchanged checkpoint advances the next turn's commit authorship cutoff", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-authorship-cutoff-" });
    const other = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-other-worktree-" });
    const { git } = yield* makeCheckpointFixture(driver, cwd);
    const gitAt = (cwd: string, args: ReadonlyArray<string>, date?: string) =>
      driver.execute({
        operation: "checkpoint-test",
        cwd,
        args,
        ...(date === undefined ? {} : { env: { GIT_COMMITTER_DATE: `@${date} +0000` } }),
      });
    const fromCheckpointRef = CheckpointRef.make("refs/t3/checkpoints/cutoff/0");
    const unchangedRef = CheckpointRef.make("refs/t3/checkpoints/cutoff/1");
    const toCheckpointRef = CheckpointRef.make("refs/t3/checkpoints/cutoff/2");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: fromCheckpointRef });

    // Backdate the source while preserving the captured tree, parent and reflog mark.
    const message = (yield* git(["show", "-s", "--format=%B", fromCheckpointRef])).stdout;
    const original = yield* gitAt(
      cwd,
      ["commit-tree", `${fromCheckpointRef}^{tree}`, "-p", `${fromCheckpointRef}^`, "-m", message],
      "1700000000",
    );
    yield* git(["update-ref", fromCheckpointRef, original.stdout.trim()]);

    yield* git(["worktree", "add", "--detach", other, "HEAD"]);
    yield* fs.writeFileString(path.join(other, "earlier.txt"), "from earlier\n");
    yield* gitAt(other, ["add", "earlier.txt"]);
    yield* gitAt(other, ["commit", "-m", "earlier work"], "1700000100");
    const earlier = (yield* gitAt(other, ["rev-parse", "HEAD"])).stdout.trim();

    assert.isTrue(
      yield* driver.checkpoints.copyCheckpointRefIfUnchanged({
        cwd,
        fromCheckpointRef,
        toCheckpointRef: unchangedRef,
      }),
    );
    yield* git(["merge", "--ff-only", earlier]);
    yield* driver.checkpoints.captureCheckpoint({
      cwd,
      checkpointRef: toCheckpointRef,
      previousCheckpointRef: unchangedRef,
    });

    assert.deepEqual(
      yield* driver.checkpoints.listAuthoredPaths({
        cwd,
        fromCheckpointRef: unchangedRef,
        toCheckpointRef,
      }),
      new Set(["file.txt"]),
    );
  }).pipe(Effect.scoped, withIsolatedGitConfig, Effect.provide(layerGitContract)),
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

it.effect("a branch switch landing after the snapshot belongs to the next checkpoint", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const liveProcess = yield* VcsProcess.VcsProcess;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-switch-race-" });
    const git = (args: ReadonlyArray<string>) =>
      driver.execute({ operation: "checkpoint-test", cwd, args });
    yield* git(["init"]);
    yield* git(["config", "user.name", "Test"]);
    yield* git(["config", "user.email", "test@test.com"]);
    yield* fileSystem.writeFileString(path.join(cwd, "f.txt"), "A\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "a"]);
    yield* git(["checkout", "-b", "b"]);
    yield* fileSystem.writeFileString(path.join(cwd, "f.txt"), "B\n");
    yield* git(["commit", "-am", "b"]);
    yield* git(["checkout", "-"]);
    const [first, second, third] = ["1", "2", "3"].map((turn) =>
      CheckpointRef.make(`refs/t3/checkpoints/switch-race/${turn}`),
    ) as [CheckpointRef, CheckpointRef, CheckpointRef];
    const racedDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: Effect.fn(function* (input: VcsProcess.VcsProcessInput) {
          const result = yield* liveProcess.run(input);
          if (input.args.includes("commit-tree")) yield* git(["checkout", "b"]).pipe(Effect.orDie);
          return result;
        }),
      }),
    );
    const changedSince = (fromCheckpointRef: CheckpointRef, toCheckpointRef: CheckpointRef) =>
      Effect.gen(function* () {
        const refs = { cwd, fromCheckpointRef, toCheckpointRef };
        return {
          patch: yield* driver.checkpoints.diffCheckpoints({ ...refs, ignoreWhitespace: false }),
          authored: yield* driver.checkpoints.listAuthoredPaths(refs),
        };
      });

    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: first });
    yield* racedDriver.checkpoints.captureCheckpoint({
      cwd,
      checkpointRef: second,
      previousCheckpointRef: first,
    });
    assert.strictEqual((yield* git(["branch", "--show-current"])).stdout.trim(), "b");
    yield* driver.checkpoints.captureCheckpoint({
      cwd,
      checkpointRef: third,
      previousCheckpointRef: second,
    });

    assert.deepEqual(yield* changedSince(first, second), { patch: "", authored: null });
    assert.deepEqual(yield* changedSince(second, third), { patch: "", authored: null });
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

it.effect.each(["default", "minimal"] as const)(
  "checkpoint capture preserves racy edits after cached validation (checkStat=%s)",
  (checkStat) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveProcess = yield* VcsProcess.VcsProcess;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-checkpoint-racy-reset-",
      });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      const racyPath = path.join(cwd, "racy.txt");
      const indexPath = path.join(cwd, ".git", "index");
      const timestamp = 1_700_000_000;
      yield* git(["config", "core.trustctime", "false"]);
      yield* git(["config", "core.checkstat", checkStat]);
      yield* fileSystem.writeFileString(racyPath, "before\n");
      yield* fileSystem.utimes(racyPath, timestamp, timestamp);
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "record racy file"]);
      yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "staged\n");
      yield* git(["add", "file.txt"]);
      yield* fileSystem.utimes(indexPath, timestamp, timestamp);
      const originalIndex = yield* fileSystem.readFile(indexPath);
      const originalIndexMtime = (yield* fileSystem.stat(indexPath)).mtime;
      let editBeforeStage = false;
      const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: Effect.fn(function* (input: VcsProcess.VcsProcessInput) {
            // The retained-index path does not need ls-files. Pause immediately before add
            // instead, after either seed has been validated.
            if (editBeforeStage && input.args.includes("add") && input.env?.GIT_INDEX_FILE) {
              editBeforeStage = false;
              yield* fileSystem.writeFileString(racyPath, "after!\n").pipe(Effect.orDie);
              yield* fileSystem.utimes(racyPath, timestamp, timestamp).pipe(Effect.orDie);
            }
            const result = yield* liveProcess.run(input);
            if (input.args.includes("write-tree") && input.env?.GIT_INDEX_FILE)
              yield* fileSystem
                .utimes(input.env.GIT_INDEX_FILE, 2_000_000_000, 2_000_000_000)
                .pipe(Effect.orDie);
            return result;
          }),
        }),
      );

      yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      editBeforeStage = true;
      yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      assert.strictEqual((yield* git(["show", `${checkpointRef}:racy.txt`])).stdout, "after!\n");
      assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "staged\n");
      assert.deepEqual(yield* fileSystem.readFile(indexPath), originalIndex);
      assert.deepEqual((yield* fileSystem.stat(indexPath)).mtime, originalIndexMtime);
      assert.strictEqual(
        (yield* git(["config", "--get", "core.trustctime"])).stdout.trim(),
        "false",
      );
      assert.strictEqual(
        (yield* git(["config", "--get", "core.checkstat"])).stdout.trim(),
        checkStat,
      );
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
      const { git } = yield* makeCheckpointFixture(driver, cwd);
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
        assert.strictEqual((yield* git(["show", `${first}:${name}`])).stdout, "working\n");
      }
      assert.strictEqual(
        (yield* git(["show", `${first}:outside`])).stdout,
        nested ? "original\n" : "working\n",
      );
      const files = (yield* git(["ls-tree", "-r", "--name-only", first])).stdout.split("\n");
      assert.notInclude(files, "scope/deleted");
      assert.notInclude(files, "scope/new-deleted");
      assert.include(files, "scope/new");

      yield* write("scope/staged", "second\n");
      yield* fileSystem.remove(path.join(cwd, "scope/new"));
      yield* write("scope/second", "added in second turn\n");
      yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef: second });
      assert.strictEqual(
        (yield* git(["diff", "--name-only", first, second])).stdout,
        "scope/new\nscope/second\nscope/staged\n",
      );
      assert.strictEqual((yield* git(["show", `${second}:scope/staged`])).stdout, "second\n");
      assert.strictEqual(
        (yield* git(["show", `${second}:scope/second`])).stdout,
        "added in second turn\n",
      );
      assert.deepEqual(yield* fileSystem.readFile(path.join(cwd, ".git", "index")), originalIndex);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

const captureRecordingGitCommands = Effect.fn("test.captureRecordingGitCommands")(function* (
  cwd: string,
  checkpointRef: CheckpointRef,
) {
  const liveProcess = yield* VcsProcess.VcsProcess;
  const commands: Array<string | undefined> = [];
  const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
    Effect.provideService(VcsProcess.VcsProcess, {
      run: (input) => {
        let index = 0;
        while (input.args[index] === "-C" || input.args[index] === "-c") index += 2;
        commands.push(input.args[index]);
        return liveProcess.run(input);
      },
    }),
  );
  yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
  return commands;
});

it.effect.each(["committed", "unborn"] as const)(
  "checkpoint capture reads the repository with one rev-parse (HEAD=%s)",
  (head) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-processes-" });
      const git = (args: ReadonlyArray<string>) =>
        driver.execute({ operation: "checkpoint-test", cwd, args });
      const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/test");
      if (head === "committed") {
        yield* makeCheckpointFixture(driver, cwd);
      } else {
        yield* git(["init"]);
        yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "unstaged\n");
      }

      const commands = yield* captureRecordingGitCommands(cwd, checkpointRef);

      assert.deepEqual(
        commands.filter((command) => command === "rev-parse"),
        ["rev-parse"],
      );
      assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
      const [, ...parents] = (yield* git([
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
        head === "committed" ? [(yield* git(["rev-parse", "HEAD"])).stdout.trim()] : [],
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("proves a checkout unchanged only while it matches the checkpoint", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-unchanged-checkpoint-" });
    const git = (args: ReadonlyArray<string>) =>
      driver.execute({ operation: "GitVcsDriver.contract.git", cwd, args });
    yield* git(["init"]);
    yield* git(["config", "user.email", "test@test.com"]);
    yield* git(["config", "user.name", "Test"]);
    const file = path.join(cwd, "file.txt");
    yield* fileSystem.writeFileString(file, "initial\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "initial"]);
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/unchanged");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    const unchanged = () => driver.checkpoints.isCheckpointUnchanged({ cwd, checkpointRef });
    assert.isTrue(yield* unchanged());
    assert.isFalse(
      yield* driver.checkpoints.isCheckpointUnchanged({
        cwd,
        checkpointRef,
        excludePaths: ["ignored"],
      }),
    );

    yield* fileSystem.writeFileString(file, "unstaged\n");
    assert.isFalse(yield* unchanged());
    yield* git(["add", "file.txt"]);
    assert.isFalse(yield* unchanged());
    yield* git(["reset", "--hard", "HEAD"]);
    assert.isTrue(yield* unchanged());

    const untracked = path.join(cwd, "untracked.txt");
    yield* fileSystem.writeFileString(untracked, "new\n");
    assert.isFalse(yield* unchanged());
    yield* fileSystem.remove(untracked);
    assert.isTrue(
      yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false }),
    );
    assert.isTrue(yield* unchanged());

    // A clean filter (such as machine-wide Git LFS on CI) disables the status fast path, so the
    // helper must conservatively report "changed" instead of trusting the probe.
    yield* git(["config", "filter.test-clean.clean", "cat"]);
    assert.isFalse(yield* unchanged());
    yield* git(["config", "--unset", "filter.test-clean.clean"]);
    assert.isTrue(yield* unchanged());
  }).pipe(Effect.scoped, withIsolatedGitConfig, Effect.provide(layerGitContract)),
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
    assert.strictEqual(yield* git(["cat-file", "blob", oid]), "first");
    assert.strictEqual(yield* git(["for-each-ref"]), "");
    assert.strictEqual(yield* git(["ls-files"]), "");

    yield* fs.writeFileString(file, "edited since preparation");
    const next = yield* GitVcsDriver.makeVcsDriverShape();
    yield* next.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    assert.strictEqual(
      yield* git(["show", `${checkpointRef}:work.txt`]),
      "edited since preparation",
    );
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
      yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "original\n");
      const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/unborn");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "changed\n");
      yield* fileSystem.writeFileString(path.join(cwd, "added.txt"), "new\n");

      assert.isTrue(
        yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false }),
      );

      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(cwd, "file.txt")),
        "original\n",
      );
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
    const cleanRef = CheckpointRef.make("refs/t3/checkpoints/clean-submodules");
    yield* driver.checkpoints.captureCheckpoint({
      cwd: root,
      checkpointRef: cleanRef,
    });
    assert.isTrue(
      yield* driver.checkpoints.hasCheckpointRef({
        cwd: path.join(root, "library", "nested"),
        checkpointRef: cleanRef,
      }),
    );
    yield* git(root, ["config", "submodule.library.ignore", "all"]);
    yield* fileSystem.writeFileString(files[1]!, "new submodule head\n");
    yield* git(path.join(root, "library"), [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@test.com",
      "commit",
      "-am",
      "advance submodule",
    ]);
    const libraryHead = (yield* git(path.join(root, "library"), [
      "rev-parse",
      "HEAD",
    ])).stdout.trim();
    yield* fileSystem.writeFileString(files[1]!, "captured\n");
    yield* driver.checkpoints.captureCheckpoint({ cwd: root, checkpointRef });
    assert.strictEqual(
      (yield* git(root, ["rev-parse", `${checkpointRef}:library`])).stdout.trim(),
      libraryHead,
    );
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

    // Left alone, submodules also get new checkpoints from their existing trees.
    const copyIfUnchanged = driver.checkpoints.copyCheckpointRefIfUnchanged({
      cwd: root,
      fromCheckpointRef: checkpointRef,
      toCheckpointRef: copyRef,
    });
    assert.isTrue(yield* copyIfUnchanged);
    for (const cwd of [root, path.join(root, "library"), path.join(root, "library", "nested")]) {
      assert.notStrictEqual(
        (yield* git(cwd, ["rev-parse", copyRef])).stdout,
        (yield* git(cwd, ["rev-parse", checkpointRef])).stdout,
      );
      assert.strictEqual(
        (yield* git(cwd, ["show", "-s", "--format=%T %P", copyRef])).stdout,
        (yield* git(cwd, ["show", "-s", "--format=%T %P", checkpointRef])).stdout,
      );
    }
    yield* driver.checkpoints.deleteCheckpointRefs({ cwd: root, checkpointRefs: [copyRef] });
    yield* fileSystem.writeFileString(files[2]!, "edited\n");
    assert.isFalse(yield* copyIfUnchanged);
    assert.isFalse(
      yield* driver.checkpoints.hasCheckpointRef({ cwd: root, checkpointRef: copyRef }),
    );

    for (const file of files) {
      yield* fileSystem.writeFileString(file, "changed\n");
      yield* fileSystem.writeFileString(`${file}.added`, "new\n");
    }
    assert.isTrue(
      yield* driver.checkpoints.restoreCheckpoint({
        cwd: root,
        checkpointRef,
        fallbackToHead: false,
      }),
    );

    assert.deepStrictEqual(
      yield* Effect.forEach(files, (file) => fileSystem.readFileString(file)),
      ["original\n", "captured\n", "original\n"],
    );
    for (const file of files) assert.isFalse(yield* fileSystem.exists(`${file}.added`));

    yield* git(root, ["rm", "--", ".gitmodules"]);
    yield* driver.checkpoints.deleteCheckpointRefs({
      cwd: root,
      checkpointRefs: [checkpointRef, cleanRef],
    });
    for (const cwd of [root, path.join(root, "library"), path.join(root, "library", "nested")]) {
      const ref = yield* git(cwd, ["for-each-ref", "refs/t3"]);
      assert.strictEqual(ref.stdout, "");
    }
  }).pipe(Effect.scoped, withIsolatedGitConfig, Effect.provide(layerGitContract)),
);

it.effect("copies a checkpoint under another name without making a commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-copy-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["reset", "--hard", "HEAD"]);
    const ref = (ordinal: number) => CheckpointRef.make(`${checkpointRef}/${ordinal}`);
    const commitOf = (ordinal: number) =>
      git(["rev-parse", ref(ordinal)]).pipe(Effect.map((result) => result.stdout));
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

    const tracked = path.join(cwd, "file.txt");
    yield* fileSystem.writeFileString(tracked, "user-edited before the new turn\n");
    assert.isFalse(yield* copy(2, 7), "an unstaged edit invalidates the old baseline");
    yield* git(["add", "file.txt"]);
    assert.isFalse(yield* copy(2, 7), "a staged edit invalidates the old baseline");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(8) });
    yield* git(["reset", "--hard", "HEAD"]);
    assert.isFalse(yield* copy(8, 7), "clean HEAD and the saved tree must agree");

    const untracked = path.join(cwd, "new.txt");
    yield* fileSystem.writeFileString(untracked, "new file before the new turn\n");
    assert.isFalse(yield* copy(2, 7), "an untracked file invalidates the old baseline");
    yield* fileSystem.remove(untracked);

    yield* git(["commit", "--allow-empty", "-m", "advance HEAD without changing files"]);
    assert.isFalse(yield* copy(2, 7), "a different HEAD invalidates checkpoint metadata");
    assert.isFalse(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: ref(7) }));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// A turn leaves most of a project's repositories alone, uncommitted work included.
it.effect("copies a checkpoint only while a capture would record the same files", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-unchanged-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const file = (name: string) => path.join(cwd, name);
    const write = (name: string, content: string) =>
      fileSystem.writeFileString(file(name), content);
    const ref = (ordinal: number) => CheckpointRef.make(`${checkpointRef}/${ordinal}`);
    const treeAndHeadOf = (ordinal: number) =>
      git(["rev-parse", `${ref(ordinal)}^{tree}`, `${ref(ordinal)}^1`]).pipe(
        Effect.map((result) => result.stdout),
      );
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
    const fixedTime = 1_700_000_000;
    const restoreFileTime = fileSystem.utimes(file("file.txt"), fixedTime, fixedTime);
    yield* restoreFileTime;

    let ordinal = 1;
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(ordinal), excludePaths });
    // After `change` the copy is refused; captured and left alone, it is made, and a capture agrees.
    const refusesAfter = Effect.fnUntraced(function* <E>(
      label: string,
      change: Effect.Effect<unknown, E>,
    ) {
      assert.isTrue(yield* copy(ordinal, { excludePaths }), `before ${label}`);
      assert.strictEqual(yield* treeAndHeadOf(ordinal + 1), yield* treeAndHeadOf(ordinal));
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

    yield* refusesAfter(
      "an edit that preserves file size and mtime",
      write("file.txt", "unstageD\n").pipe(Effect.andThen(restoreFileTime)),
    );
    yield* refusesAfter("a new file", write("added.txt", "added\n"));
    yield* refusesAfter("a deleted file", fileSystem.remove(file("tracked.log")));
    // Status lists neither: Git ignores the one, and the other is in the index it reads.
    yield* refusesAfter("an ignored file HEAD tracks coming back", write("tracked.log", "back\n"));
    yield* refusesAfter(
      "a captured file becoming ignored",
      write(".git/info/exclude", "*.log\nuntracked.txt\n"),
    );
    // Git hashes a file whose stat is unchanged by the rules it was first hashed under.
    yield* git(["config", "core.autocrlf", "input"]);
    assert.isFalse(yield* copy(ordinal, { excludePaths }));
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(ordinal), excludePaths });

    // The folder with its own checkpoints is another capture's to watch.
    yield* write("nested/file.txt", "edited\n");
    assert.isTrue(yield* copy(ordinal, { excludePaths }));
    assert.isTrue(yield* copy(ordinal + 1, { excludePaths }));
    assert.isFalse(yield* copy(ordinal, {}));
    // A commit of the same files still moves HEAD, which a checkpoint records.
    yield* git(["add", "--all", "--", ".", ":(exclude)nested"]);
    yield* git(["commit", "-m", "commit the work"]);
    assert.isFalse(yield* copy(ordinal, { excludePaths }));
    // Nothing to compare with: a checkpoint that is absent, and one whose index is gone.
    assert.isFalse(yield* copy(ordinal + 10, { excludePaths }));
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(ordinal), excludePaths });
    yield* fileSystem.remove(file(".git/t3-checkpoint-indexes"), { recursive: true });
    assert.isFalse(yield* copy(ordinal, { excludePaths }));
  }).pipe(Effect.scoped, withIsolatedGitConfig, Effect.provide(layerGitContract)),
);

it.effect.each([false, true])(
  "unchanged checkpoints keep stat data with core.filemode=false (retained=%s)",
  (retained) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveProcess = yield* VcsProcess.VcsProcess;
      const probedStat: string[] = [];
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) =>
            Effect.gen(function* () {
              if (
                input.args.includes("status") &&
                input.env?.GIT_INDEX_FILE?.includes("t3-checkpoint-status-")
              ) {
                const entry = yield* liveProcess.run({
                  ...input,
                  args: ["-C", input.cwd, "ls-files", "--debug", "--", "file.txt"],
                });
                probedStat.push(entry.stdout);
              }
              return yield* liveProcess.run(input);
            }),
        }),
      );
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-checkpoint-filemode-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* git(["reset", "--hard", "HEAD"]);
      yield* git(["config", "core.filemode", "false"]);
      // Give the index an executable bit without changing the working file's timestamps.
      yield* git(["update-index", "--chmod=+x", "file.txt"]);
      yield* git(["commit", "-m", "record executable mode"]);
      if (retained) yield* fs.writeFileString(path.join(cwd, "dirty.txt"), "working\n");
      const fromCheckpointRef = CheckpointRef.make(`${checkpointRef}/0`);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: fromCheckpointRef });

      const gitDir = path.join(cwd, ".git");
      let indexPath = path.join(gitDir, "index");
      if (retained) {
        const root = path.join(gitDir, "t3-checkpoint-indexes");
        const [scope] = yield* fs.readDirectory(root);
        const directory = path.join(root, scope!);
        const name = (yield* fs.readDirectory(directory)).find((entry) =>
          entry.startsWith("index."),
        );
        indexPath = path.join(directory, name!);
      }
      yield* fs.utimes(indexPath, racyFileTime, racyFileTime);

      assert.isTrue(
        yield* driver.checkpoints.copyCheckpointRefIfUnchanged({
          cwd,
          fromCheckpointRef,
          toCheckpointRef: CheckpointRef.make(`${checkpointRef}/1`),
        }),
      );
      assert.lengthOf(probedStat, 1);
      assert.match(probedStat[0]!, /size: 8\b/);
    }).pipe(Effect.scoped, withIsolatedGitConfig, Effect.provide(layerGitContract)),
);

it.effect("does not copy a checkpoint whose retained index file disappeared", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-index-lost-" });
    const { checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const fromCheckpointRef = CheckpointRef.make(`${checkpointRef}/1`);
    const toCheckpointRef = CheckpointRef.make(`${checkpointRef}/2`);
    const copy = driver.checkpoints.copyCheckpointRefIfUnchanged({
      cwd,
      fromCheckpointRef,
      toCheckpointRef,
    });
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: fromCheckpointRef });
    assert.isTrue(yield* copy);
    yield* driver.checkpoints.deleteCheckpointRefs({ cwd, checkpointRefs: [toCheckpointRef] });
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: fromCheckpointRef });

    const root = path.join(cwd, ".git/t3-checkpoint-indexes");
    const [scope] = yield* fileSystem.readDirectory(root);
    const directory = path.join(root, scope!);
    const [savedIndex] = (yield* fileSystem.readDirectory(directory)).filter((name) =>
      name.startsWith("index."),
    );
    yield* fileSystem.remove(path.join(directory, savedIndex!));
    yield* fileSystem.remove(path.join(cwd, "file.txt"));

    assert.isFalse(yield* copy);
    assert.isFalse(
      yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: toCheckpointRef }),
    );
  }).pipe(Effect.scoped, withIsolatedGitConfig, Effect.provide(layerGitContract)),
);

// Only Linux file systems take a name that is not UTF-8.
it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "does not copy a checkpoint over a deleted file whose name is not UTF-8",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-bytes-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      const gitWith = (stdin: string, args: ReadonlyArray<string>) =>
        driver.execute({ operation: "checkpoint-test", cwd, args, stdin });
      const ref = (ordinal: number) => CheckpointRef.make(`${checkpointRef}/${ordinal}`);
      // Git takes the name's bytes C-quoted. HEAD tracks the file, which is ignored and absent.
      const quoted = String.raw`"\377.log"`;
      yield* fileSystem.writeFileString(path.join(cwd, ".git/info/exclude"), "*.log\n");
      const blob = (yield* gitWith("tracked\n", ["hash-object", "-w", "--stdin"])).stdout.trim();
      yield* gitWith(`100644 ${blob}\t${quoted}\n`, ["update-index", "--add", "--index-info"]);
      yield* git(["commit", "-m", "track a log"]);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(1) });
      // Back again: status does not list an ignored file, and the decoded name finds none.
      yield* gitWith(`${quoted}\n`, ["checkout-index", "--stdin"]);
      assert.lengthOf(
        (yield* fileSystem.readDirectory(cwd)).filter((entry) => entry.endsWith(".log")),
        1,
      );

      assert.isFalse(
        yield* driver.checkpoints.copyCheckpointRefIfUnchanged({
          cwd,
          fromCheckpointRef: ref(1),
          toCheckpointRef: ref(2),
        }),
      );
    }).pipe(Effect.scoped, withIsolatedGitConfig, Effect.provide(layerGitContract)),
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
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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

// Git outputs CI's Git version cannot produce with a real repository.
const makeStubbedDriver = Effect.fn("test.makeStubbedDriver")(function* (output: {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}) {
  const process = yield* VcsProcess.make.pipe(
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: () =>
        Effect.succeed({
          ...output,
          code: ChildProcessSpawner.ExitCode(output.code),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        }),
    }),
  );
  return yield* GitVcsDriver.makeVcsDriverShape().pipe(
    Effect.provideService(VcsProcess.VcsProcess, process),
  );
});

it.effect("GitVcsDriver fails a checkpoint ref lookup when git cannot read its object", () =>
  Effect.gen(function* () {
    const driver = yield* makeStubbedDriver({
      code: 1,
      stdout: "",
      stderr: "error: unable to open loose object 0733271782d6: Permission denied\n",
    });
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/unreadable/0");

    const exit = yield* Effect.exit(
      driver.checkpoints.hasCheckpointRef({ cwd: globalThis.process.cwd(), checkpointRef }),
    );
    assert.isTrue(Exit.isFailure(exit), "an unreadable checkpoint object is not an absent ref");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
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
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Effect.provideService(Metric.MetricRegistry, new Map()),
  ),
);

it.effect(
  "marks read-only probes and statIndexFingerprint as routine spans without marking plain execute",
  () =>
    Effect.gen(function* () {
      const spans: Tracer.NativeSpan[] = [];
      const processInputs: Array<VcsProcess.VcsProcessInput> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) =>
            Effect.sync(() => {
              processInputs.push(input);
              if (input.args.includes("--is-inside-work-tree")) {
                return {
                  exitCode: ChildProcessSpawner.ExitCode(0),
                  stdout: "true\n/repo\n/repo/.git\n",
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }
              if (input.args.includes("--path-format=absolute")) {
                return {
                  exitCode: ChildProcessSpawner.ExitCode(0),
                  stdout: "/repo/.git\n/repo/.git/index\n/repo\nsub/\nabc123\n",
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }
              if (input.args.includes("--quiet")) {
                return {
                  exitCode: ChildProcessSpawner.ExitCode(1),
                  stdout: "",
                  stderr: "",
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }
              return {
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        }),
      );

      const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/routine/0");
      const indexCache = makeCheckpointIndexCache();

      yield* Effect.gen(function* () {
        assert.isNotNull(yield* driver.detectRepository("/repo"));
        assert.isFalse(yield* driver.checkpoints.hasCheckpointRef({ cwd: "/repo", checkpointRef }));
        yield* driver.checkpoints.resolveCleanHead("/repo");
        assert.isNull(
          yield* driver.checkpoints.listAuthoredPaths({
            cwd: "/repo",
            fromCheckpointRef: checkpointRef,
            toCheckpointRef: checkpointRef,
          }),
        );
        yield* indexCache.statIndexFingerprint("/nonexistent/.git/index");
        yield* driver.execute({
          operation: "GitVcsDriver.testNonRoutine",
          cwd: "/repo",
          args: ["status"],
        });
      }).pipe(Effect.withTracer(tracer));

      const detectSpan = spans.find((span) => span.name === "detectRepository");
      const probeWorkTreeSpan = spans.find((span) => span.name === "GitVcsDriver.probeWorkTree");
      const resolveCaptureSpan = spans.find(
        (span) => span.name === "GitVcsDriver.resolveCaptureRepository",
      );
      const listAuthoredSpan = spans.find(
        (span) => span.name === "GitVcsDriver.checkpoints.listAuthoredPaths",
      );
      const statIndexSpan = spans.find(
        (span) => span.name === "CheckpointIndexCache.statIndexFingerprint",
      );
      const gitCommandSpans = spans.filter((span) => span.name === "GitVcsDriver.gitCommand");

      assert.strictEqual(detectSpan?.attributes.get("t3.trace.routine"), true);
      assert.strictEqual(probeWorkTreeSpan?.attributes.get("t3.trace.routine"), true);
      assert.strictEqual(resolveCaptureSpan?.attributes.get("t3.trace.routine"), true);
      assert.strictEqual(listAuthoredSpan?.attributes.get("t3.trace.routine"), true);
      assert.strictEqual(statIndexSpan?.attributes.get("t3.trace.routine"), true);

      assert.strictEqual(gitCommandSpans.length, 6);
      assert.strictEqual(
        gitCommandSpans
          .slice(0, 5)
          .every((span) => span.attributes.get("t3.trace.routine") === true),
        true,
      );
      assert.strictEqual(gitCommandSpans[5]?.attributes.get("t3.trace.routine"), undefined);

      assert.strictEqual(processInputs[0]?.operation, "GitVcsDriver.detectRepository");
      assert.strictEqual(processInputs[0]?.routine, true);
      assert.strictEqual(
        processInputs[1]?.operation,
        "GitVcsDriver.checkpoints.resolveCheckpointCommit",
      );
      assert.strictEqual(processInputs[1]?.routine, true);
      assert.strictEqual(processInputs[2]?.operation, "GitVcsDriver.checkpoints.resolveCleanHead");
      assert.strictEqual(processInputs[2]?.routine, true);
      assert.strictEqual(processInputs[3]?.operation, "GitVcsDriver.checkpoints.resolveTurnStart");
      assert.strictEqual(processInputs[3]?.routine, true);
      assert.strictEqual(processInputs[4]?.operation, "GitVcsDriver.checkpoints.listAuthoredPaths");
      assert.strictEqual(processInputs[4]?.routine, true);
      assert.strictEqual(processInputs[5]?.operation, "GitVcsDriver.testNonRoutine");
      assert.strictEqual(processInputs[5]?.routine, undefined);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
