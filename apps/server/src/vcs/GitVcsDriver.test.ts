import * as NodeNet from "node:net";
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
import { ChildProcessSpawner } from "effect/process";
import * as Metric from "effect/Metric";
import { assert, it } from "@effect/vitest";

import { CheckpointRef, GitCommandError, VcsProcessExitError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerConfig from "../config.ts";
import { gitCommandDuration, gitCommandsTotal } from "../observability/Metrics.ts";
import * as ProcessLauncher from "../process/ProcessLauncher.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  captureRepoFidelity,
  createCheckpointRecoveryFidelity,
  restoreRepoFidelityWorktree,
  verifyRepoFidelity,
  type RepoFidelitySnapshot,
} from "./checkpointRecoveryFidelity.ts";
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
      const sharedPack = path.join(cwd, ".git/objects/pack/tmp_pack_other_operation");
      yield* fs.writeFileString(sharedPack, "owned by another Git operation");
      let objectDirectory = path.join(cwd, ".git/objects");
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
      const packs = (yield* fs.readDirectory(path.join(objectDirectory, "pack"))).filter(
        (name) => name.startsWith("tmp_pack_") && name !== "tmp_pack_other_operation",
      );
      assert.strictEqual(packs.length, 1);
      assert.isAbove(
        Number((yield* fs.stat(path.join(objectDirectory, "pack", packs[0]!))).size),
        1024 * 1024,
      );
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
      assert.isFalse(yield* fs.exists(path.join(objectDirectory, "pack", packs[0]!)));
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
  ({ file = "nested/large.txt", workspace = "", reuses, setup, change, during }) =>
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
      yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef });
      // Another scope has no kept index, so it captures the way every capture used to.
      const freshRef = CheckpointRef.make("refs/t3/fresh/0");
      yield* (yield* GitVcsDriver.makeVcsDriverShape()).checkpoints.captureCheckpoint({
        cwd: captureCwd,
        checkpointRef: freshRef,
      });

      assert.strictEqual(
        (yield* git(["rev-parse", `${checkpointRef}^{tree}`])).stdout,
        (yield* git(["rev-parse", `${freshRef}^{tree}`])).stdout,
      );
      assert.strictEqual(rebuilt === 0, reuses);
      yield* git(["fsck", "--connectivity-only"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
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

it.effect.each([1_700_000_000])(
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

      assert.deepStrictEqual(commands, [
        "rev-parse",
        ...(head === "committed" ? ["log"] : []),
        "config",
        ...(head === "committed" ? ["read-tree", "ls-files"] : []),
        "add",
        "write-tree",
        "commit-tree",
        "update-ref",
      ]);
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
    for (const cwd of [root, path.join(root, "library"), path.join(root, "library", "nested")]) {
      assert.strictEqual(
        (yield* git(cwd, ["rev-parse", copyRef])).stdout,
        (yield* git(cwd, ["rev-parse", checkpointRef])).stdout,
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
    yield* driver.checkpoints.deleteCheckpointRefs({ cwd: root, checkpointRefs: [checkpointRef] });
    for (const cwd of [root, path.join(root, "library"), path.join(root, "library", "nested")]) {
      const ref = yield* git(cwd, ["for-each-ref", "refs/t3"]);
      assert.strictEqual(ref.stdout, "");
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("copies a checkpoint under another name without making a commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkpoint-copy-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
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
    const commitOf = (ordinal: number) =>
      git(["rev-parse", ref(ordinal)]).pipe(Effect.map((result) => result.stdout));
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
    yield* fileSystem.remove(file(".git/t3-checkpoint-indexes"), { recursive: true });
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

it.live(
  "reports workspace unchanged only when restoreCheckpoint fails before modifying workspace files",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realVcsProcess = yield* VcsProcess.VcsProcess;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-git-restore-lock-" });
      const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/lock-check");
      let failResetWithLock = false;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) =>
            failResetWithLock && input.args.includes("reset")
              ? Effect.fail(
                  new VcsProcessExitError({
                    operation: input.operation,
                    command: input.command,
                    cwd: input.cwd,
                    exitCode: 128,
                    detail: VcsProcess.GIT_INDEX_LOCKED_DETAIL,
                    failureKind: "command-failed",
                  }),
                )
              : realVcsProcess.run(input),
        }),
      );
      const git = (...args: ReadonlyArray<string>) =>
        driver.execute({ operation: "test.git", cwd, args });

      yield* git("init", "-b", "main");
      yield* git("config", "user.email", "test@example.com");
      yield* git("config", "user.name", "Test");
      yield* fileSystem.writeFileString(path.join(cwd, "tracked.txt"), "v1\n");
      yield* git("add", "tracked.txt");
      yield* git("commit", "-m", "initial");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      yield* fileSystem.writeFileString(path.join(cwd, "tracked.txt"), "v2\n");
      const lockFile = path.join(cwd, ".git", "index.lock");
      yield* fileSystem.writeFileString(lockFile, "");

      let earlyUnchanged = false;
      const earlyErr = yield* driver.checkpoints
        .restoreCheckpoint({
          cwd,
          checkpointRef,
          fallbackToHead: false,
          onConfirmedWorkspaceUnchanged: () => {
            earlyUnchanged = true;
          },
        })
        .pipe(Effect.flip);
      assert.strictEqual(earlyErr._tag, "VcsProcessExitError");
      if (earlyErr._tag === "VcsProcessExitError") {
        assert.strictEqual(earlyErr.detail, VcsProcess.GIT_INDEX_LOCKED_DETAIL);
      }
      assert.isTrue(earlyUnchanged);
      assert.strictEqual(yield* fileSystem.readFileString(path.join(cwd, "tracked.txt")), "v2\n");

      yield* fileSystem.remove(lockFile);
      failResetWithLock = true;
      let lateUnchanged = false;
      const lateErr = yield* driver.checkpoints
        .restoreCheckpoint({
          cwd,
          checkpointRef,
          fallbackToHead: false,
          onConfirmedWorkspaceUnchanged: () => {
            lateUnchanged = true;
          },
        })
        .pipe(Effect.flip);
      assert.strictEqual(lateErr._tag, "VcsProcessExitError");
      if (lateErr._tag === "VcsProcessExitError") {
        assert.strictEqual(lateErr.detail, VcsProcess.GIT_INDEX_LOCKED_DETAIL);
      }
      assert.isFalse(lateUnchanged);
      assert.strictEqual(yield* fileSystem.readFileString(path.join(cwd, "tracked.txt")), "v1\n");
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.live(
  "strictSubmodules propagates submodule capture and restore failures without reporting unchanged",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realVcsProcess = yield* VcsProcess.VcsProcess;
      let failSubmoduleForeach = false;
      let failSubmoduleCapture = false;
      let libraryCwd = "";
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (
              failSubmoduleForeach &&
              (input.operation === "GitVcsDriver.checkpoints.listSubmodules" ||
                input.args.includes("submodule"))
            ) {
              return Effect.fail(
                new VcsProcessExitError({
                  operation: input.operation,
                  command: input.command,
                  cwd: input.cwd,
                  exitCode: 128,
                  detail: "submodule enumeration failed",
                  failureKind: "command-failed",
                }),
              );
            }
            if (
              failSubmoduleCapture &&
              libraryCwd !== "" &&
              input.cwd === libraryCwd &&
              input.args.includes("update-ref") &&
              !input.args.includes("-d")
            ) {
              return Effect.fail(
                new VcsProcessExitError({
                  operation: input.operation,
                  command: input.command,
                  cwd: input.cwd,
                  exitCode: 128,
                  detail: "submodule capture failed",
                  failureKind: "command-failed",
                }),
              );
            }
            return realVcsProcess.run(input);
          },
        }),
      );
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        driver.execute({ operation: "test.git", cwd, args });
      const makeRepo = Effect.fn("makeStrictSubmoduleRepo")(function* (prefix: string) {
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix });
        yield* git(cwd, ["init", "-b", "main"]);
        yield* git(cwd, ["config", "user.email", "test@example.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "v0\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "initial"]);
        return cwd;
      });
      const librarySrc = yield* makeRepo("t3-strict-sub-lib-");
      const root = yield* makeRepo("t3-strict-sub-root-");
      yield* git(root, ["-c", "protocol.file.allow=always", "submodule", "add", librarySrc, "lib"]);
      yield* git(root, ["commit", "-m", "add submodule"]);
      libraryCwd = path.join(root, "lib");

      // 1. Strict capture fails on submodule enumeration error and removes partial root ref.
      const enumFailRef = CheckpointRef.make("refs/t3/checkpoints/strict-enum-fail");
      failSubmoduleForeach = true;
      const enumErr = yield* driver.checkpoints
        .captureCheckpoint({ cwd: root, checkpointRef: enumFailRef, strictSubmodules: true })
        .pipe(Effect.flip);
      failSubmoduleForeach = false;
      assert.strictEqual(enumErr._tag, "VcsProcessExitError");
      assert.isFalse(
        yield* driver.checkpoints.hasCheckpointRef({ cwd: root, checkpointRef: enumFailRef }),
      );

      // 2. Strict capture fails on nested submodule capture error and removes partial root ref.
      const nestedFailRef = CheckpointRef.make("refs/t3/checkpoints/strict-nested-fail");
      failSubmoduleCapture = true;
      const nestedErr = yield* driver.checkpoints
        .captureCheckpoint({ cwd: root, checkpointRef: nestedFailRef, strictSubmodules: true })
        .pipe(Effect.flip);
      failSubmoduleCapture = false;
      assert.strictEqual(nestedErr._tag, "VcsProcessExitError");
      assert.isFalse(
        yield* driver.checkpoints.hasCheckpointRef({ cwd: root, checkpointRef: nestedFailRef }),
      );

      // 3. Strict restore preflights missing submodule refs and enumeration failures before mutating
      //    root, and never invokes onConfirmedWorkspaceUnchanged once root has been mutated.
      const targetRef = CheckpointRef.make("refs/t3/checkpoints/strict-target");
      yield* driver.checkpoints.captureCheckpoint({
        cwd: root,
        checkpointRef: targetRef,
        strictSubmodules: true,
      });
      yield* fileSystem.writeFileString(path.join(root, "file.txt"), "edited\n");
      yield* fileSystem.writeFileString(path.join(libraryCwd, "file.txt"), "edited\n");

      // 3a. Missing submodule ref is refused before mutating root.
      yield* git(libraryCwd, ["update-ref", "-d", targetRef]);
      let unchanged = false;
      const missingRefErr = yield* driver.checkpoints
        .restoreCheckpoint({
          cwd: root,
          checkpointRef: targetRef,
          fallbackToHead: false,
          strictSubmodules: true,
          onConfirmedWorkspaceUnchanged: () => {
            unchanged = true;
          },
        })
        .pipe(Effect.flip);
      assert.strictEqual(missingRefErr._tag, "VcsProcessExitError");
      if (missingRefErr._tag === "VcsProcessExitError") {
        assert.match(missingRefErr.detail, /Submodule checkpoint ref is unavailable/);
      }
      assert.isTrue(unchanged);
      assert.strictEqual(yield* fileSystem.readFileString(path.join(root, "file.txt")), "edited\n");
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(libraryCwd, "file.txt")),
        "edited\n",
      );

      // Re-capture cleanly so both root and submodule have targetRef.
      yield* fileSystem.writeFileString(path.join(root, "file.txt"), "v0\n");
      yield* fileSystem.writeFileString(path.join(libraryCwd, "file.txt"), "v0\n");
      yield* driver.checkpoints.captureCheckpoint({
        cwd: root,
        checkpointRef: targetRef,
        strictSubmodules: true,
      });
      yield* fileSystem.writeFileString(path.join(root, "file.txt"), "edited\n");
      yield* fileSystem.writeFileString(path.join(libraryCwd, "file.txt"), "edited\n");

      // 3b. Submodule index.lock occurs after root has been restored -> must report unchanged = false.
      const subGitDir = (yield* git(libraryCwd, ["rev-parse", "--git-dir"])).stdout.trim();
      const subLockFile = path.resolve(libraryCwd, subGitDir, "index.lock");
      yield* fileSystem.writeFileString(subLockFile, "");
      unchanged = false;
      const subLockErr = yield* driver.checkpoints
        .restoreCheckpoint({
          cwd: root,
          checkpointRef: targetRef,
          fallbackToHead: false,
          strictSubmodules: true,
          onConfirmedWorkspaceUnchanged: () => {
            unchanged = true;
          },
        })
        .pipe(Effect.flip);
      yield* fileSystem.remove(subLockFile);
      assert.strictEqual(subLockErr._tag, "VcsProcessExitError");
      if (subLockErr._tag === "VcsProcessExitError") {
        assert.strictEqual(subLockErr.detail, VcsProcess.GIT_INDEX_LOCKED_DETAIL);
      }
      assert.isFalse(unchanged);

      // 3c. Submodule enumeration failure is refused before mutating root.
      yield* fileSystem.writeFileString(path.join(root, "file.txt"), "edited-before-enum\n");
      failSubmoduleForeach = true;
      unchanged = false;
      const restoreEnumErr = yield* driver.checkpoints
        .restoreCheckpoint({
          cwd: root,
          checkpointRef: targetRef,
          fallbackToHead: false,
          strictSubmodules: true,
          onConfirmedWorkspaceUnchanged: () => {
            unchanged = true;
          },
        })
        .pipe(Effect.flip);
      failSubmoduleForeach = false;
      assert.strictEqual(restoreEnumErr._tag, "VcsProcessExitError");
      assert.isTrue(unchanged);
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(root, "file.txt")),
        "edited-before-enum\n",
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect(
  "preserves >515 ignored files across .gitignore changes and refuses ignored-file collisions before mutating",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        driver.execute({ operation: "test.git", cwd, args });

      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-many-ignored-" });
      yield* git(cwd, ["init", "-b", "main"]);
      yield* git(cwd, ["config", "user.email", "test@example.com"]);
      yield* git(cwd, ["config", "user.name", "Test"]);
      yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "*.log\n");
      yield* fileSystem.writeFileString(path.join(cwd, "tracked.txt"), "base\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "initial"]);

      // Baseline checkpoint does NOT ignore `*.env` or `ignored-dir/`.
      const baseRef = CheckpointRef.make("refs/t3/checkpoints/many-ignored/base");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: baseRef });

      // Update `.gitignore` and create 520 ignored files + an ignored directory + non-ignored untracked file.
      yield* fileSystem.writeFileString(
        path.join(cwd, ".gitignore"),
        "*.log\n*.env\nignored-dir/\n",
      );
      yield* fileSystem.writeFileString(path.join(cwd, "tracked.txt"), "edited\n");
      yield* fileSystem.writeFileString(path.join(cwd, "untracked-drop.txt"), "drop-me\n");
      yield* fileSystem.makeDirectory(path.join(cwd, "ignored-dir"), { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(cwd, "ignored-dir", "nested-secret.txt"),
        "nested-secret\n",
      );
      const ignoredCount = 520;
      for (let i = 0; i < ignoredCount; i += 1) {
        yield* fileSystem.writeFileString(path.join(cwd, `local_${i}.env`), `SECRET=${i}\n`);
      }

      let preserved = false;
      const restored = yield* driver.checkpoints.restoreCheckpoint({
        cwd,
        checkpointRef: baseRef,
        fallbackToHead: false,
        preserveIgnoredFiles: true,
        onConfirmedIgnoredFilesPreserved: () => {
          preserved = true;
        },
      });
      assert.isTrue(restored);
      assert.isTrue(preserved);
      assert.strictEqual(yield* fileSystem.readFileString(path.join(cwd, "tracked.txt")), "base\n");
      assert.isFalse(yield* fileSystem.exists(path.join(cwd, "untracked-drop.txt")));
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(cwd, "ignored-dir", "nested-secret.txt")),
        "nested-secret\n",
      );
      for (let i = 0; i < ignoredCount; i += 1) {
        assert.strictEqual(
          yield* fileSystem.readFileString(path.join(cwd, `local_${i}.env`)),
          `SECRET=${i}\n`,
        );
      }

      // Collision check: checkpoint tracks `.env` while workspace has an untracked ignored `.env`.
      yield* fileSystem.writeFileString(path.join(cwd, ".env"), "TEMPLATE=1\n");
      yield* git(cwd, ["add", ".env"]);
      yield* git(cwd, ["commit", "-m", "track env template"]);
      const trackedEnvRef = CheckpointRef.make("refs/t3/checkpoints/many-ignored/tracked-env");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: trackedEnvRef });

      yield* git(cwd, ["rm", "--cached", ".env"]);
      yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "*.log\n.env\n");
      yield* fileSystem.writeFileString(path.join(cwd, ".env"), "LOCAL_SECRET=keep\n");
      yield* fileSystem.writeFileString(path.join(cwd, "tracked.txt"), "unsaved-edit\n");
      yield* git(cwd, ["add", ".gitignore"]);
      yield* git(cwd, ["commit", "-m", "ignore local env"]);

      const preflightErr = yield* driver.checkpoints
        .hasCheckpointRef({
          cwd,
          checkpointRef: trackedEnvRef,
          strictSubmodules: true,
          preserveIgnoredFiles: true,
        })
        .pipe(Effect.flip);
      assert.strictEqual(preflightErr._tag, "VcsProcessExitError");

      let unchanged = false;
      const restoreErr = yield* driver.checkpoints
        .restoreCheckpoint({
          cwd,
          checkpointRef: trackedEnvRef,
          fallbackToHead: false,
          strictSubmodules: true,
          preserveIgnoredFiles: true,
          onConfirmedWorkspaceUnchanged: () => {
            unchanged = true;
          },
        })
        .pipe(Effect.flip);
      assert.strictEqual(restoreErr._tag, "VcsProcessExitError");
      assert.isTrue(unchanged);
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(cwd, ".env")),
        "LOCAL_SECRET=keep\n",
      );
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(cwd, "tracked.txt")),
        "unsaved-edit\n",
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect(
  "disables clean HEAD shortcut with populated submodules, captures submodule refs in captureHeadCheckpoint, and validates submodule refs strictly",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        driver.execute({ operation: "test.git", cwd, args });
      const initRepo = Effect.fn("initSubmoduleCleanHeadRepo")(function* (prefix: string) {
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix });
        yield* git(cwd, ["init", "-b", "main"]);
        yield* git(cwd, ["config", "user.email", "test@example.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "v0\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "initial"]);
        return cwd;
      });
      const subSrc = yield* initRepo("t3-clean-sub-src-");
      const root = yield* initRepo("t3-clean-sub-root-");
      yield* git(root, ["-c", "protocol.file.allow=always", "submodule", "add", subSrc, "sub"]);
      yield* git(root, ["commit", "-m", "add submodule"]);
      const subCwd = path.join(root, "sub");
      const head = (yield* git(root, ["rev-parse", "HEAD"])).stdout.trim();

      // Clean repos with populated submodules must not take the parent-only clean HEAD shortcut.
      assert.isNull(yield* driver.checkpoints.resolveCleanHead(root));

      // Direct captureHeadCheckpoint also captures populated submodule refs at their recorded gitlink commits.
      const headRef = CheckpointRef.make("refs/t3/checkpoints/clean-sub/head");
      yield* driver.checkpoints.captureHeadCheckpoint({ cwd: root, checkpointRef: headRef, head });
      assert.isTrue(
        yield* driver.checkpoints.hasCheckpointRef({
          cwd: root,
          checkpointRef: headRef,
          strictSubmodules: true,
        }),
      );
      assert.isTrue(
        yield* driver.checkpoints.hasCheckpointRef({ cwd: subCwd, checkpointRef: headRef }),
      );

      // Dropping the submodule ref makes strict hasCheckpointRef return false.
      yield* git(subCwd, ["update-ref", "-d", headRef]);
      assert.isTrue(
        yield* driver.checkpoints.hasCheckpointRef({ cwd: root, checkpointRef: headRef }),
      );
      assert.isFalse(
        yield* driver.checkpoints.hasCheckpointRef({
          cwd: root,
          checkpointRef: headRef,
          strictSubmodules: true,
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.live(
  "fails closed on escaping .gitmodules paths, symlink escapes, and submodule cycles without touching external worktrees",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        driver.execute({ operation: "test.git", cwd, args });

      const parentDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-sub-escape-" });
      const repo = path.join(parentDir, "repo");
      const sibling = path.join(parentDir, "sibling");
      yield* fileSystem.makeDirectory(repo, { recursive: true });
      yield* git(repo, ["init", "-b", "main"]);
      yield* git(repo, ["config", "user.email", "test@example.com"]);
      yield* git(repo, ["config", "user.name", "Test"]);
      yield* fileSystem.writeFileString(path.join(repo, "file.txt"), "v0\n");
      yield* git(repo, ["add", "."]);
      yield* git(repo, ["commit", "-m", "initial"]);

      // Create a linked sibling worktree with unsaved edits and untracked files.
      yield* git(repo, ["worktree", "add", "-b", "sibling-branch", sibling, "HEAD"]);
      yield* fileSystem.writeFileString(path.join(sibling, "file.txt"), "sibling-unsaved-edit\n");
      yield* fileSystem.writeFileString(
        path.join(sibling, "untracked-sibling.txt"),
        "sibling-untracked-secret\n",
      );

      const targetRef = CheckpointRef.make("refs/t3/checkpoints/escape/0");
      yield* driver.checkpoints.captureCheckpoint({
        cwd: repo,
        checkpointRef: targetRef,
        strictSubmodules: true,
      });
      yield* fileSystem.writeFileString(path.join(repo, "file.txt"), "repo-edited\n");

      const assertSiblingUntouched = Effect.gen(function* () {
        assert.strictEqual(
          yield* fileSystem.readFileString(path.join(sibling, "file.txt")),
          "sibling-unsaved-edit\n",
        );
        assert.strictEqual(
          yield* fileSystem.readFileString(path.join(sibling, "untracked-sibling.txt")),
          "sibling-untracked-secret\n",
        );
        assert.strictEqual(
          yield* fileSystem.readFileString(path.join(repo, "file.txt")),
          "repo-edited\n",
        );
      });

      const assertRejectedPreflightAndRestore = Effect.gen(function* () {
        const preflightErr = yield* driver.checkpoints
          .hasCheckpointRef({
            cwd: repo,
            checkpointRef: targetRef,
            strictSubmodules: true,
            preserveIgnoredFiles: true,
          })
          .pipe(Effect.flip);
        assert.strictEqual(preflightErr._tag, "VcsProcessExitError");

        let unchanged = false;
        const restoreErr = yield* driver.checkpoints
          .restoreCheckpoint({
            cwd: repo,
            checkpointRef: targetRef,
            fallbackToHead: false,
            strictSubmodules: true,
            preserveIgnoredFiles: true,
            onConfirmedWorkspaceUnchanged: () => {
              unchanged = true;
            },
          })
          .pipe(Effect.flip);
        assert.strictEqual(restoreErr._tag, "VcsProcessExitError");
        assert.isTrue(unchanged);
        yield* assertSiblingUntouched;
      });

      // 1. Parent traversal in `.gitmodules` (`path = ../sibling`) fails closed.
      yield* fileSystem.writeFileString(
        path.join(repo, ".gitmodules"),
        '[submodule "escape"]\n\tpath = ../sibling\n\turl = https://example.com/escape.git\n',
      );
      yield* assertRejectedPreflightAndRestore;

      // 2. Absolute, Windows drive/UNC, `.`, and empty paths in `.gitmodules` fail closed.
      for (const badPath of [sibling, "/etc/passwd", "C:\\sibling", "\\\\server\\share", ".", ""]) {
        yield* fileSystem.writeFileString(
          path.join(repo, ".gitmodules"),
          `[submodule "bad"]\n\tpath = ${badPath}\n\turl = https://example.com/bad.git\n`,
        );
        yield* assertRejectedPreflightAndRestore;
      }

      // 3. Symlink escape (both direct symlink and uncreated descendant beneath escaping symlink) fails closed.
      const escapeLink = path.join(repo, "escaped-link");
      yield* fileSystem.symlink(sibling, escapeLink);
      yield* fileSystem.writeFileString(
        path.join(repo, ".gitmodules"),
        '[submodule "symlink"]\n\tpath = escaped-link\n\turl = https://example.com/symlink.git\n',
      );
      yield* assertRejectedPreflightAndRestore;

      yield* fileSystem.writeFileString(
        path.join(repo, ".gitmodules"),
        '[submodule "symlink-nested"]\n\tpath = escaped-link/uncreated-nested\n\turl = https://example.com/symlink.git\n',
      );
      yield* assertRejectedPreflightAndRestore;
      yield* fileSystem.remove(escapeLink);

      // 4. Symlink cycle pointing back to workspace root fails closed.
      const cycleLink = path.join(repo, "loop");
      yield* fileSystem.symlink(repo, cycleLink);
      yield* fileSystem.writeFileString(
        path.join(repo, ".gitmodules"),
        '[submodule "loop"]\n\tpath = loop\n\turl = https://example.com/loop.git\n',
      );
      yield* assertRejectedPreflightAndRestore;
      yield* fileSystem.remove(cycleLink);
      yield* fileSystem.remove(path.join(repo, ".gitmodules"));

      // 5. Nested submodule symlink cycle (`sub/back -> ..` pointing back to `repo`) fails closed.
      const subSrc = path.join(parentDir, "sub-src");
      yield* fileSystem.makeDirectory(subSrc, { recursive: true });
      yield* git(subSrc, ["init", "-b", "main"]);
      yield* git(subSrc, ["config", "user.email", "test@example.com"]);
      yield* git(subSrc, ["config", "user.name", "Test"]);
      yield* fileSystem.writeFileString(path.join(subSrc, "sub.txt"), "sub-v0\n");
      yield* git(subSrc, ["add", "."]);
      yield* git(subSrc, ["commit", "-m", "sub initial"]);
      yield* git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", subSrc, "sub"]);
      yield* git(repo, ["commit", "-m", "add valid submodule"]);
      const nestedTargetRef = CheckpointRef.make("refs/t3/checkpoints/escape/with-sub");
      yield* driver.checkpoints.captureCheckpoint({
        cwd: repo,
        checkpointRef: nestedTargetRef,
        strictSubmodules: true,
      });
      const subDir = path.join(repo, "sub");
      const nestedBackLink = path.join(subDir, "back");
      yield* fileSystem.symlink(repo, nestedBackLink);
      yield* fileSystem.writeFileString(
        path.join(subDir, ".gitmodules"),
        '[submodule "back"]\n\tpath = back\n\turl = https://example.com/back.git\n',
      );
      const nestedCyclePreflight = yield* driver.checkpoints
        .hasCheckpointRef({
          cwd: repo,
          checkpointRef: nestedTargetRef,
          strictSubmodules: true,
          preserveIgnoredFiles: true,
        })
        .pipe(Effect.flip);
      assert.strictEqual(nestedCyclePreflight._tag, "VcsProcessExitError");
      let nestedUnchanged = false;
      const nestedCycleRestore = yield* driver.checkpoints
        .restoreCheckpoint({
          cwd: repo,
          checkpointRef: nestedTargetRef,
          fallbackToHead: false,
          strictSubmodules: true,
          preserveIgnoredFiles: true,
          onConfirmedWorkspaceUnchanged: () => {
            nestedUnchanged = true;
          },
        })
        .pipe(Effect.flip);
      assert.strictEqual(nestedCycleRestore._tag, "VcsProcessExitError");
      assert.isTrue(nestedUnchanged);
      yield* assertSiblingUntouched;
      yield* fileSystem.remove(nestedBackLink);
      yield* fileSystem.remove(path.join(subDir, ".gitmodules"));
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.live(
  "restores non-colliding sibling tracked files alongside ignored files while still rejecting true collisions via streaming enumeration",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realVcsProcess = yield* VcsProcess.VcsProcess;
      let sawStreamingIgnoredLsFiles = false;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (
              input.args.includes("ls-files") &&
              input.args.includes("--ignored") &&
              input.onStdoutChunk !== undefined
            ) {
              sawStreamingIgnoredLsFiles = true;
              assert.isFalse(input.args.includes("--directory"));
            }
            return realVcsProcess.run(input);
          },
        }),
      );
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        driver.execute({ operation: "test.git", cwd, args });

      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ignored-sibling-" });
      yield* git(cwd, ["init", "-b", "main"]);
      yield* git(cwd, ["config", "user.email", "test@example.com"]);
      yield* git(cwd, ["config", "user.name", "Test"]);
      yield* fileSystem.makeDirectory(path.join(cwd, "config"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "*.log\n");
      yield* fileSystem.writeFileString(path.join(cwd, "config", "sample.txt"), "sample-v0\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "initial"]);

      const targetRef = CheckpointRef.make("refs/t3/checkpoints/ignored-sibling/0");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: targetRef });

      // Delete tracked `config/sample.txt` (leaving `config/` with no tracked files), ignore `*.env`,
      // and place ignored `config/prod.env` + untracked `config/extra.txt`.
      yield* git(cwd, ["rm", "config/sample.txt"]);
      yield* fileSystem.makeDirectory(path.join(cwd, "config"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "*.log\n*.env\n");
      yield* fileSystem.writeFileString(path.join(cwd, "config", "prod.env"), "PROD_SECRET=1\n");
      yield* fileSystem.writeFileString(path.join(cwd, "config", "extra.txt"), "remove-me\n");
      yield* git(cwd, ["add", ".gitignore"]);
      yield* git(cwd, ["commit", "-m", "remove sample and ignore env"]);

      // 1. Preflight & restore succeed: `config/prod.env` does NOT block restoring `config/sample.txt`
      //    and `config/prod.env` is preserved even though the restored `.gitignore` no longer ignores `*.env`.
      assert.isTrue(
        yield* driver.checkpoints.hasCheckpointRef({
          cwd,
          checkpointRef: targetRef,
          preserveIgnoredFiles: true,
        }),
      );
      assert.isTrue(sawStreamingIgnoredLsFiles);
      assert.isTrue(
        yield* driver.checkpoints.restoreCheckpoint({
          cwd,
          checkpointRef: targetRef,
          fallbackToHead: false,
          preserveIgnoredFiles: true,
        }),
      );
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(cwd, "config", "sample.txt")),
        "sample-v0\n",
      );
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(cwd, "config", "prod.env")),
        "PROD_SECRET=1\n",
      );
      assert.isFalse(yield* fileSystem.exists(path.join(cwd, "config", "extra.txt")));

      // 2. True file-vs-directory collisions are still refused before mutating:
      //    (a) target file `config` replacing directory holding `config/prod.env`
      yield* fileSystem.remove(path.join(cwd, "config"), { recursive: true, force: true });
      yield* fileSystem.writeFileString(path.join(cwd, "config"), "config-as-file\n");
      yield* git(cwd, ["add", "config"]);
      yield* git(cwd, ["commit", "-m", "config as file"]);
      const fileReplacingDirRef = CheckpointRef.make(
        "refs/t3/checkpoints/ignored-sibling/file-dir",
      );
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: fileReplacingDirRef });

      yield* git(cwd, ["rm", "config"]);
      yield* fileSystem.makeDirectory(path.join(cwd, "config"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), "*.env\n");
      yield* fileSystem.writeFileString(path.join(cwd, "config", "prod.env"), "KEEP_PROD=2\n");
      yield* git(cwd, ["add", ".gitignore"]);
      yield* git(cwd, ["commit", "-m", "dir with ignored env"]);

      let unchanged = false;
      const collisionErr = yield* driver.checkpoints
        .restoreCheckpoint({
          cwd,
          checkpointRef: fileReplacingDirRef,
          fallbackToHead: false,
          preserveIgnoredFiles: true,
          onConfirmedWorkspaceUnchanged: () => {
            unchanged = true;
          },
        })
        .pipe(Effect.flip);
      assert.strictEqual(collisionErr._tag, "VcsProcessExitError");
      assert.isTrue(unchanged);
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(cwd, "config", "prod.env")),
        "KEEP_PROD=2\n",
      );

      //    (b) target file `config/prod.env/nested.txt` replacing ignored file `config/prod.env`
      yield* fileSystem.remove(path.join(cwd, "config", "prod.env"));
      yield* fileSystem.makeDirectory(path.join(cwd, "config", "prod.env"), { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(cwd, "config", "prod.env", "nested.txt"),
        "nested\n",
      );
      yield* git(cwd, ["add", "-f", "config/prod.env/nested.txt"]);
      yield* git(cwd, ["commit", "-m", "nested under prod.env"]);
      const dirReplacingFileRef = CheckpointRef.make(
        "refs/t3/checkpoints/ignored-sibling/dir-file",
      );
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: dirReplacingFileRef });

      yield* git(cwd, ["rm", "-rf", "config/prod.env"]);
      yield* fileSystem.makeDirectory(path.join(cwd, "config"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(cwd, "config", "prod.env"), "KEEP_PROD=3\n");
      yield* git(cwd, ["commit", "-m", "remove nested"]);

      unchanged = false;
      const dirCollisionErr = yield* driver.checkpoints
        .restoreCheckpoint({
          cwd,
          checkpointRef: dirReplacingFileRef,
          fallbackToHead: false,
          preserveIgnoredFiles: true,
          onConfirmedWorkspaceUnchanged: () => {
            unchanged = true;
          },
        })
        .pipe(Effect.flip);
      assert.strictEqual(dirCollisionErr._tag, "VcsProcessExitError");
      assert.isTrue(unchanged);
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(cwd, "config", "prod.env")),
        "KEEP_PROD=3\n",
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.live(
  "rejects regular .git files pointing outside owned submodule gitdirs and leaves sibling staged-only edits intact",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        driver.execute({ operation: "test.git", cwd, args });

      const parentDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-gitdir-own-" });
      const repo = path.join(parentDir, "repo");
      const subSrc = path.join(parentDir, "sub-src");
      const sibling = path.join(parentDir, "sibling");
      const linkedWt = path.join(parentDir, "linked-wt");

      const initRepo = Effect.fn("initGitdirOwnRepo")(function* (cwd: string, initialFile: string) {
        yield* fileSystem.makeDirectory(cwd, { recursive: true });
        yield* git(cwd, ["init", "-b", "main"]);
        yield* git(cwd, ["config", "user.email", "test@example.com"]);
        yield* git(cwd, ["config", "user.name", "Test"]);
        yield* fileSystem.writeFileString(path.join(cwd, initialFile), "v0\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-m", "initial"]);
      });

      yield* initRepo(subSrc, "sub.txt");
      yield* initRepo(repo, "root.txt");
      yield* initRepo(sibling, "sib.txt");

      // Create staged-only edit in the unrelated sibling repository.
      yield* fileSystem.writeFileString(path.join(sibling, "staged-only.txt"), "precious-staged\n");
      yield* git(sibling, ["add", "staged-only.txt"]);
      yield* fileSystem.remove(path.join(sibling, "staged-only.txt"));

      // Add a real submodule, capture an ordinary checkpoint, then tamper `sub/.git` to redirect into sibling.
      yield* git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", subSrc, "sub"]);
      yield* git(repo, ["commit", "-m", "add submodule"]);
      yield* git(repo, ["worktree", "add", "-b", "wt-branch", linkedWt, "HEAD"]);

      const targetRef = CheckpointRef.make("refs/t3/checkpoints/gitdir-own/0");
      yield* driver.checkpoints.captureCheckpoint({
        cwd: repo,
        checkpointRef: targetRef,
        strictSubmodules: true,
      });
      yield* fileSystem.writeFileString(path.join(repo, "root.txt"), "root-edited\n");

      const subDotGit = path.join(repo, "sub", ".git");
      const originalDotGit = yield* fileSystem.readFileString(subDotGit);

      const assertRejectedAndSiblingIntact = Effect.gen(function* () {
        const preflightErr = yield* driver.checkpoints
          .hasCheckpointRef({
            cwd: repo,
            checkpointRef: targetRef,
            strictSubmodules: true,
            preserveIgnoredFiles: true,
          })
          .pipe(Effect.flip);
        assert.strictEqual(preflightErr._tag, "VcsProcessExitError");

        let unchanged = false;
        const restoreErr = yield* driver.checkpoints
          .restoreCheckpoint({
            cwd: repo,
            checkpointRef: targetRef,
            fallbackToHead: false,
            strictSubmodules: true,
            preserveIgnoredFiles: true,
            onConfirmedWorkspaceUnchanged: () => {
              unchanged = true;
            },
          })
          .pipe(Effect.flip);
        assert.strictEqual(restoreErr._tag, "VcsProcessExitError");
        assert.isTrue(unchanged);
        assert.strictEqual(
          (yield* git(sibling, ["show", ":staged-only.txt"])).stdout,
          "precious-staged\n",
        );
        assert.isFalse(yield* fileSystem.exists(path.join(sibling, "staged-only.txt")));
        assert.strictEqual(
          yield* fileSystem.readFileString(path.join(repo, "root.txt")),
          "root-edited\n",
        );
      });

      // 1. Absolute `gitdir:` pointing to unrelated sibling repo `.git`.
      yield* fileSystem.writeFileString(subDotGit, `gitdir: ${path.join(sibling, ".git")}\n`);
      yield* assertRejectedAndSiblingIntact;

      // 2. Relative `gitdir:` pointing to unrelated sibling repo `.git`.
      yield* fileSystem.writeFileString(subDotGit, "gitdir: ../../sibling/.git\n");
      yield* assertRejectedAndSiblingIntact;

      // 3. `gitdir:` pointing to another linked worktree's gitdir.
      const linkedWtGitDir = (yield* git(linkedWt, [
        "rev-parse",
        "--absolute-git-dir",
      ])).stdout.trim();
      yield* fileSystem.writeFileString(subDotGit, `gitdir: ${linkedWtGitDir}\n`);
      yield* assertRejectedAndSiblingIntact;

      // 4. Two sibling submodules sharing the same owned module gitdir are rejected.
      yield* fileSystem.writeFileString(subDotGit, originalDotGit);
      yield* git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", subSrc, "sub2"]);
      yield* git(repo, ["commit", "-m", "add second submodule"]);
      const sharedTargetRef = CheckpointRef.make("refs/t3/checkpoints/gitdir-own/shared");
      yield* driver.checkpoints.captureCheckpoint({
        cwd: repo,
        checkpointRef: sharedTargetRef,
        strictSubmodules: true,
      });
      // Strip core.worktree from sub's gitdir and point sub2/.git at sub's gitdir.
      const subGitDir = (yield* git(path.join(repo, "sub"), [
        "rev-parse",
        "--absolute-git-dir",
      ])).stdout.trim();
      yield* git(repo, ["--git-dir", subGitDir, "config", "--unset", "core.worktree"]);
      yield* fileSystem.writeFileString(path.join(repo, "sub2", ".git"), `gitdir: ${subGitDir}\n`);

      const sharedErr = yield* driver.checkpoints
        .hasCheckpointRef({
          cwd: repo,
          checkpointRef: sharedTargetRef,
          strictSubmodules: true,
          preserveIgnoredFiles: true,
        })
        .pipe(Effect.flip);
      assert.strictEqual(sharedErr._tag, "VcsProcessExitError");
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.live(
  "rejects target-tree symlink submodule ancestors, staged-only .gitmodules traversals, embedded NULs, and non-canonical aliases in preflight",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        driver.execute({ operation: "test.git", cwd, args });

      const parentDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-sub-preflight-" });
      const repo = path.join(parentDir, "repo");
      const outside = path.join(parentDir, "outside");
      yield* fileSystem.makeDirectory(repo, { recursive: true });
      yield* fileSystem.makeDirectory(outside, { recursive: true });
      yield* fileSystem.writeFileString(path.join(outside, "keep.txt"), "outside-keep\n");

      yield* git(repo, ["init", "-b", "main"]);
      yield* git(repo, ["config", "user.email", "test@example.com"]);
      yield* git(repo, ["config", "user.name", "Test"]);
      yield* fileSystem.writeFileString(path.join(repo, "base.txt"), "v0\n");
      yield* git(repo, ["add", "."]);
      yield* git(repo, ["commit", "-m", "initial"]);

      // 1. Target checkpoint contains symlink `linked -> ../outside` and `.gitmodules` `path = linked/missing`,
      //    while current filesystem/HEAD has neither. Preflight must fail BEFORE checking out `linked`.
      yield* fileSystem.symlink("../outside", path.join(repo, "linked"));
      yield* fileSystem.writeFileString(
        path.join(repo, ".gitmodules"),
        '[submodule "bad"]\n\tpath = linked/missing\n\turl = https://example.com/bad.git\n',
      );
      yield* git(repo, ["add", "linked", ".gitmodules"]);
      yield* git(repo, ["commit", "-m", "target with symlink ancestor"]);
      const targetSymlinkRef = CheckpointRef.make("refs/t3/checkpoints/sub-preflight/symlink-tree");
      yield* driver.checkpoints.captureCheckpoint({
        cwd: repo,
        checkpointRef: targetSymlinkRef,
      });

      yield* git(repo, ["rm", "linked", ".gitmodules"]);
      yield* fileSystem.writeFileString(path.join(repo, "base.txt"), "v1\n");
      yield* git(repo, ["add", "base.txt"]);
      yield* git(repo, ["commit", "-m", "clean without symlink"]);

      const symlinkTreePreflightErr = yield* driver.checkpoints
        .hasCheckpointRef({
          cwd: repo,
          checkpointRef: targetSymlinkRef,
          strictSubmodules: true,
          preserveIgnoredFiles: true,
        })
        .pipe(Effect.flip);
      assert.strictEqual(symlinkTreePreflightErr._tag, "VcsProcessExitError");

      let symlinkTreeUnchanged = false;
      const symlinkTreeRestoreErr = yield* driver.checkpoints
        .restoreCheckpoint({
          cwd: repo,
          checkpointRef: targetSymlinkRef,
          fallbackToHead: false,
          strictSubmodules: true,
          preserveIgnoredFiles: true,
          onConfirmedWorkspaceUnchanged: () => {
            symlinkTreeUnchanged = true;
          },
        })
        .pipe(Effect.flip);
      assert.strictEqual(symlinkTreeRestoreErr._tag, "VcsProcessExitError");
      assert.isTrue(symlinkTreeUnchanged);
      assert.isFalse(yield* fileSystem.exists(path.join(repo, "linked")));
      assert.strictEqual(yield* fileSystem.readFileString(path.join(repo, "base.txt")), "v1\n");

      // Capture a clean target ref for staged/worktree `.gitmodules` rejection tests.
      const cleanRef = CheckpointRef.make("refs/t3/checkpoints/sub-preflight/clean");
      yield* driver.checkpoints.captureCheckpoint({
        cwd: repo,
        checkpointRef: cleanRef,
        strictSubmodules: true,
      });
      yield* fileSystem.writeFileString(path.join(repo, "base.txt"), "v2-dirty\n");

      const assertCleanRefRejected = Effect.gen(function* () {
        const preErr = yield* driver.checkpoints
          .hasCheckpointRef({
            cwd: repo,
            checkpointRef: cleanRef,
            strictSubmodules: true,
            preserveIgnoredFiles: true,
          })
          .pipe(Effect.flip);
        assert.strictEqual(preErr._tag, "VcsProcessExitError");
        let unchanged = false;
        const resErr = yield* driver.checkpoints
          .restoreCheckpoint({
            cwd: repo,
            checkpointRef: cleanRef,
            fallbackToHead: false,
            strictSubmodules: true,
            preserveIgnoredFiles: true,
            onConfirmedWorkspaceUnchanged: () => {
              unchanged = true;
            },
          })
          .pipe(Effect.flip);
        assert.strictEqual(resErr._tag, "VcsProcessExitError");
        assert.isTrue(unchanged);
        assert.strictEqual(
          yield* fileSystem.readFileString(path.join(repo, "base.txt")),
          "v2-dirty\n",
        );
      });

      // 2. Staged-only `.gitmodules` (in Git index ONLY, removed from worktree) with `path = ../sibling`.
      yield* fileSystem.writeFileString(
        path.join(repo, ".gitmodules"),
        '[submodule "staged-escape"]\n\tpath = ../sibling\n\turl = https://example.com/e.git\n',
      );
      yield* git(repo, ["add", ".gitmodules"]);
      yield* fileSystem.remove(path.join(repo, ".gitmodules"));
      yield* assertCleanRefRejected;
      yield* git(repo, ["rm", "--cached", ".gitmodules"]);

      // 3. Embedded NUL byte in worktree `.gitmodules` and staged-only `.gitmodules`.
      const nulBytes = Buffer.from(
        '[submodule "nul"]\n\tpath = sub\0../sibling\n\turl = https://example.com/n.git\n',
        "binary",
      );
      yield* fileSystem.writeFile(path.join(repo, ".gitmodules"), nulBytes);
      yield* assertCleanRefRejected;
      yield* git(repo, ["add", ".gitmodules"]);
      yield* fileSystem.remove(path.join(repo, ".gitmodules"));
      yield* assertCleanRefRejected;
      yield* git(repo, ["rm", "--cached", ".gitmodules"]);

      // 4. Non-canonical aliases (`./sub`, `sub/`, `a//b`) and duplicate canonical paths in `.gitmodules`.
      for (const content of [
        '[submodule "dot"]\n\tpath = ./sub\n\turl = https://example.com/a.git\n',
        '[submodule "trailing"]\n\tpath = sub/\n\turl = https://example.com/a.git\n',
        '[submodule "double"]\n\tpath = a//b\n\turl = https://example.com/a.git\n',
        '[submodule "a"]\n\tpath = sub\n\turl = https://example.com/a.git\n[submodule "b"]\n\tpath = sub\n\turl = https://example.com/b.git\n',
      ]) {
        yield* fileSystem.writeFileString(path.join(repo, ".gitmodules"), content);
        yield* assertCleanRefRejected;
      }
      yield* fileSystem.remove(path.join(repo, ".gitmodules"));
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.live(
  "cleans up the first recovery ref immediately when the second update-ref fails during captureCheckpoint",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realVcsProcess = yield* VcsProcess.VcsProcess;
      const worktreeRef = CheckpointRef.make("refs/t3/checkpoints/update-ref-cleanup/worktree");
      const indexRef = CheckpointRef.make("refs/t3/checkpoints/update-ref-cleanup/index");

      let failedSecondUpdateRef = false;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (input.args.includes("update-ref") && input.args.includes(indexRef)) {
              failedSecondUpdateRef = true;
              return Effect.fail(
                new VcsProcessExitError({
                  operation: input.operation,
                  command: "git update-ref",
                  cwd: input.cwd,
                  exitCode: 128,
                  detail: "simulated second update-ref failure",
                  failureKind: "command-failed",
                }),
              );
            }
            return realVcsProcess.run(input);
          },
        }),
      );
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        realVcsProcess.run({ operation: "test.git", command: "git", cwd, args });

      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-updateref-cleanup-" });
      yield* git(cwd, ["init", "-b", "main"]);
      yield* git(cwd, ["config", "user.email", "test@example.com"]);
      yield* git(cwd, ["config", "user.name", "Test"]);
      yield* fileSystem.writeFileString(path.join(cwd, "a.txt"), "hello\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "initial"]);

      const err = yield* driver.checkpoints
        .captureCheckpoint({
          cwd,
          checkpointRef: worktreeRef,
          indexCheckpointRef: indexRef,
          requireCompleteSnapshot: true,
          strictSubmodules: true,
        })
        .pipe(Effect.flip);

      assert.strictEqual(err._tag, "VcsProcessExitError");
      assert.isTrue(failedSecondUpdateRef);
      const refs = (yield* git(cwd, [
        "for-each-ref",
        "--format=%(refname)",
        "refs/t3/checkpoints/update-ref-cleanup/",
      ])).stdout
        .split("\n")
        .filter((line) => line.length > 0);
      assert.deepStrictEqual(refs, []);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.live(
  "refuses ancestor symlink traversal during fidelity restore and verification without touching external directories",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;

      const parentDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-fid-ancestor-" });
      const repo = path.join(parentDir, "repo");
      const outside = path.join(parentDir, "outside");
      const outsideNewDir = path.join(outside, "newdir");
      yield* fileSystem.makeDirectory(repo, { recursive: true });
      yield* fileSystem.makeDirectory(outsideNewDir, { recursive: true });
      yield* fileSystem.writeFileString(path.join(outsideNewDir, "precious.txt"), "keep-outside\n");
      yield* fileSystem.symlink("../outside", path.join(repo, "data"));

      const realRepo = yield* fileSystem.realPath(repo);
      const rootStat = yield* fileSystem.stat(realRepo);
      const snapshot: RepoFidelitySnapshot = {
        cwd: repo,
        realCwd: realRepo,
        workspaceRoot: realRepo,
        topLevel: realRepo,
        gitDirRealPath: path.join(realRepo, ".git"),
        gitCommonDirRealPath: path.join(realRepo, ".git"),
        rootMode: rootStat.mode & 0o7777,
        headCommit: null,
        indexPath: path.join(realRepo, ".git", "index"),
        index: { exists: false },
        entries: new Map([["data/newdir", { kind: "absent" }]]),
        untrackedPaths: [],
        ignoredDirs: new Set(),
        ignoredFiles: new Set(),
        preRestoreIgnoredRepoPaths: [],
        preRestoreIgnoredCwdPaths: [],
        excludePaths: [],
        nestedRepoDirs: new Set(),
        submoduleRealPaths: new Set(),
        submodules: [],
      };

      const restoreErr = yield* restoreRepoFidelityWorktree({
        operation: "test.fidelity.ancestor-symlink",
        snapshot,
        platform,
      }).pipe(Effect.flip);
      assert.strictEqual(restoreErr._tag, "VcsProcessExitError");
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(outsideNewDir, "precious.txt")),
        "keep-outside\n",
      );

      const verified = yield* verifyRepoFidelity({
        snapshot,
        currentHead: null,
        currentUntrackedPaths: [],
        platform,
      });
      assert.isFalse(verified);
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(outsideNewDir, "precious.txt")),
        "keep-outside\n",
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.live(
  "handles 150,000+ pre-restore ignored paths during compensation without stack overflow",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-large-ignored-compensation-",
      });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      const realCwd = yield* fileSystem.realPath(cwd);
      const gitDirRealPath = yield* fileSystem.realPath(path.join(realCwd, ".git"));
      const headCommit = (yield* git(["rev-parse", "HEAD"])).stdout.trim();
      const largeIgnoredCount = 160_000;
      const preRestoreIgnoredRepoPaths = Array.from(
        { length: largeIgnoredCount },
        (_, index) => `ignored-bulk/dir-${index % 100}/entry-${index}.log`,
      );
      // Add a final colliding entry so compensation fails cleanly after processing all 160k paths
      // without needing 160k real files on disk or mutating the workspace.
      preRestoreIgnoredRepoPaths.push("file.txt");

      const recoveryFidelity = createCheckpointRecoveryFidelity();
      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* captureRepoFidelity({
            handle: recoveryFidelity,
            operation: "test.large-ignored-compensation",
            cwd,
            realCwd,
            topLevel: realCwd,
            gitDirRealPath,
            gitCommonDirRealPath: gitDirRealPath,
            headCommit,
            indexPath: path.join(gitDirRealPath, "index"),
            preserveContentPaths: new Set(),
            preserveAllContent: false,
            untrackedPaths: [],
            ignoredDirs: new Set(),
            ignoredFiles: new Set(preRestoreIgnoredRepoPaths),
            preRestoreIgnoredRepoPaths,
            preRestoreIgnoredCwdPaths: [],
            excludePaths: [],
            submoduleRelPaths: new Set(),
            submoduleRealPaths: new Set(),
            submodules: [],
          });

          let workspaceUnchanged = false;
          const err = yield* driver.checkpoints
            .restoreCheckpoint({
              cwd,
              checkpointRef,
              preserveIgnoredFiles: true,
              recoveryFidelity,
              onConfirmedWorkspaceUnchanged: () => {
                workspaceUnchanged = true;
              },
            })
            .pipe(Effect.flip);

          assert.strictEqual(err._tag, "VcsProcessExitError");
          if (err._tag === "VcsProcessExitError") {
            assert.include(err.detail, "pre-existing ignored files collide");
          }
          assert.isTrue(workspaceUnchanged);
        }),
        recoveryFidelity.cleanup,
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);
